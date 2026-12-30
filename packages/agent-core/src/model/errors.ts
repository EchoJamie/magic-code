/**
 * 错误归一 —— 接缝的**分档**（技术方案 · 模型策略 · 错误分档）。
 *
 * 三档（共享语言 `ModelErrorTier`）与内核动作：
 * - `transient`（限流 / 网络）→ 退避重试；
 * - `context-limit`（上下文超限）→ 触发压缩后重发（不换模型）；
 * - `terminal`（内容策略等）→ 停下报告用户。
 *
 * 分工：**分档在接缝，处置在循环**（技术方案：回退逻辑放内核、不依赖 SDK 自动机制——
 * 故取件层关掉 SDK 自动重试，见 `ai-sdk.ts` 的 `maxRetries: 0`）；退避 / 压缩 / 停下的
 * 策略是重试与对话循环的事，本层只把「是哪一档」判准并归一成 `model.error`。
 *
 * 密钥纪律：本层产出的**一切文本**先经脱敏——key 永不入记录 / 事件（共享语言 · 配置形制）。
 */

import { APICallError, LoadAPIKeyError } from 'ai'
import type { ModelErrorTier } from '@magic/protocol'

/** 判档用的文本上限——足够容纳错误体，又不至于把整段回声喂进正则。 */
const CLASSIFY_TEXT_LIMIT = 4000

/** 报给用户的错误消息上限——错误也要能一屏读完。 */
const MESSAGE_TEXT_LIMIT = 500

/** 从 HTML 错误页提取 `<title>`/`<h1>` 时的明文长度上限。 */
const HTML_TITLE_LIMIT = 120

// —— 特征表（判档不绑单一措辞：供应商措辞各异，按特征匹配）——

/**
 * 上下文超限。
 * 先于 HTTP 码判定——它是最具体的信号，且对应**不同动作**（压缩重发，而非退避）。
 */
const CONTEXT_LIMIT_PATTERNS: readonly RegExp[] = [
  /context[\s_-]*(length|window|limit|size)/i,
  /(maximum|max)[\s_-]*context/i,
  /context[\s_-]*length[\s_-]*exceeded/i,
  /too[\s_-]*many[\s_-]*tokens/i,
  /(prompt|input|message|conversation)[\s_-]*(is[\s_-]*)?too[\s_-]*(long|large|big)/i,
  /(reduce|shorten|truncate)[\s_-]*(the[\s_-]*)?(prompt|input|messages?|length|conversation)/i,
  /exceed(s|ed)?[\s_-]*(the[\s_-]*)?(max|maximum)[\s_-]*(context|token)/i,
  /token[\s_-]*(limit|budget)[\s_-]*(exceeded|reached|over)/i,
]

/** 瞬时（限流 / 网络）——HTTP 码缺失或不堪用时的兜底判据。 */
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /rate[\s_-]*limit/i,
  /too[\s_-]*many[\s_-]*requests/i,
  /(requests?|tokens?)[\s_-]*per[\s_-]*(minute|second|hour|day)/i,
  /overloaded?/i,
  /temporar(y|ily)[\s_-]*(unavailable|failure|error|issue)/i,
  /service[\s_-]*unavailable/i,
  /timed?[\s_-]*out/i,
  /timeout/i,
  /(econnreset|econnrefused|etimedout|enotfound|eai_again|epipe|ehostunreach|econnaborted)/i,
  /socket[\s_-]*(hang[\s_-]*up|closed)/i,
  /(network|connection)[\s_-]*(error|reset|refused|closed|lost|failed)/i,
  /fetch[\s_-]*failed/i,
  /bad[\s_-]*gateway/i,
]

/** 瞬时档的 HTTP 状态码——限流 / 请求超时 / 上游故障。 */
function isTransientStatus(status: number | undefined): boolean {
  if (status === undefined) return false
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
}

// —— HTML 错误页识别与摘要 ——

function headerValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (headers === undefined) return undefined
  const direct = headers[name]
  if (direct !== undefined) return direct
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value
  }
  return undefined
}

function mediaTypeOf(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase()
  return mediaType && mediaType.length > 0 ? mediaType : undefined
}

function isHtmlContentType(contentType: string | undefined): boolean {
  const media = mediaTypeOf(contentType)
  return media === 'text/html' || media === 'application/xhtml+xml'
}

function isJsonContentType(contentType: string | undefined): boolean {
  const media = mediaTypeOf(contentType)
  return media === 'application/json' || (media !== undefined && /^application\/[a-z0-9.+-]+\+json$/.test(media))
}

function isJsonObjectText(text: string | undefined): boolean {
  if (text === undefined) return false
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

/** 剥除前导 BOM、空白、XML 声明与 HTML 注释，避免反代页头部注释干扰识别。 */
function stripHtmlPreamble(text: string): string {
  let rest = text.replace(/^\uFEFF/, '').trimStart()
  for (let i = 0; i < 8; i += 1) {
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->', 4)
      if (end < 0) break
      rest = rest.slice(end + 3).trimStart()
      continue
    }
    if (/^<\?xml\b/i.test(rest)) {
      const end = rest.indexOf('?>', 5)
      if (end < 0) break
      rest = rest.slice(end + 2).trimStart()
      continue
    }
    break
  }
  return rest
}

const HTML_DOC_START = /^(?:<!doctype\s+html\b|<html(?=[\s>/]|$)|<head(?=[\s>])|<body(?=[\s>]))/i

function looksLikeHtmlDocument(text: string | undefined): boolean {
  if (text === undefined) return false
  const head = stripHtmlPreamble(text.slice(0, CLASSIFY_TEXT_LIMIT))
  return HTML_DOC_START.test(head)
}

/** 检测非 JSON 错误文本中是否包含 HTML 文档（如网关响应体或内嵌 HTML 页）。 */
function containsHtmlDocument(text: string): boolean {
  if (looksLikeHtmlDocument(text)) return true
  if (isJsonObjectText(text)) return false
  if (/<!doctype\s+html\b/i.test(text)) return true
  return /<html(?=[\s>])/i.test(text) && /<(?:head|body|title|h1)(?=[\s>])|<\/html>/i.test(text)
}

/**
 * 区分确定性 API/模型 404（JSON 或结构化错误 → 终态）与非 API 网关/CDN/代理 HTML 404
 * （上游路由瞬时抖动或反代兜底页 → 瞬时，走有界退避重试）。
 */
function isHtmlGateway404(error: APICallError): boolean {
  if (error.statusCode !== 404) return false
  if (error.data !== undefined && error.data !== null) return false
  const contentType = headerValue(error.responseHeaders, 'content-type')
  if (isJsonContentType(contentType)) return false
  if (isJsonObjectText(error.responseBody)) return false
  if (isHtmlContentType(contentType)) return true
  const body = error.responseBody !== undefined && error.responseBody.trim().length > 0
    ? error.responseBody
    : error.message
  return containsHtmlDocument(body)
}

const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (match, dec, hex, named) => {
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10)
      if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCodePoint(code)
      }
      return ' '
    }
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16)
      if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCodePoint(code)
      }
      return ' '
    }
    const mapped = HTML_NAMED_ENTITIES[String(named).toLowerCase()]
    return mapped ?? match
  })
}

function sanitizeHtmlFragment(fragment: string, maxLength: number): string | undefined {
  // 先剥标签/脚本样式/注释，再解码实体，再剥解码后可能浮现的标签形态，确保永不残留原始 HTML 标签。
  const withoutTags = fragment
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
  const decoded = decodeHtmlEntities(withoutTags)
    .replace(/<\/?[a-z!][^>]*>/gi, ' ')
    .replace(/<\/?[a-z!][^>]*$/gi, ' ')
  const normalized = decoded.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return undefined
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`
}

function extractHtmlTitle(html: string): string | undefined {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  if (titleMatch !== null) {
    const title = sanitizeHtmlFragment(titleMatch[1] ?? '', HTML_TITLE_LIMIT)
    if (title !== undefined) return title
  }
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)
  if (h1Match !== null) {
    const heading = sanitizeHtmlFragment(h1Match[1] ?? '', HTML_TITLE_LIMIT)
    if (heading !== undefined) return heading
  }
  return undefined
}

function htmlErrorReason(statusCode: number | undefined): string {
  if (statusCode === 404) {
    return '上游返回了 HTML 错误页而非 API 响应，可能是网关/代理临时异常或接口路径有误'
  }
  if (statusCode === 401 || statusCode === 403) {
    return '上游返回了 HTML 错误页而非 API 响应，请检查鉴权配置、网络代理或访问限制'
  }
  if (statusCode !== undefined && statusCode >= 500) {
    return '上游网关/代理返回了 HTML 错误页，请稍后重试或检查服务状态'
  }
  return '上游返回了 HTML 错误页而非 API 响应，请检查网关/代理状态或端点配置'
}

function summarizeHtmlError(html: string, statusCode: number | undefined): string {
  const title = extractHtmlTitle(html)
  const reason = htmlErrorReason(statusCode)
  if (statusCode !== undefined) {
    const head = title === undefined ? `HTTP ${statusCode}` : `HTTP ${statusCode}（${title}）`
    return `${head}：${reason}`
  }
  if (title !== undefined) {
    return `HTML 错误页（${title}）：${reason}`
  }
  return reason
}

function htmlSourceOf(
  error: unknown,
  redactedText: string,
  secret?: string | undefined,
): { readonly html: string; readonly statusCode: number | undefined } | undefined {
  if (APICallError.isInstance(error)) {
    if (error.data !== undefined && error.data !== null) return undefined
    const contentType = headerValue(error.responseHeaders, 'content-type')
    if (isJsonContentType(contentType)) return undefined
    if (isJsonObjectText(error.responseBody)) return undefined
    const redactedBody = error.responseBody === undefined ? '' : redactSecrets(error.responseBody, secret)
    const redactedMessage = redactSecrets(error.message, secret)
    if (isHtmlContentType(contentType) || looksLikeHtmlDocument(redactedBody) || containsHtmlDocument(redactedBody)) {
      return { html: redactedBody.length > 0 ? redactedBody : redactedMessage, statusCode: error.statusCode }
    }
    if (looksLikeHtmlDocument(redactedMessage) || containsHtmlDocument(redactedMessage)) {
      return { html: redactedMessage, statusCode: error.statusCode }
    }
    if (containsHtmlDocument(redactedText)) {
      return { html: redactedText, statusCode: error.statusCode }
    }
    return undefined
  }

  if (containsHtmlDocument(redactedText)) {
    return { html: redactedText, statusCode: undefined }
  }
  return undefined
}

// —— 判档 ——

/**
 * 报错对象里可用的文本（消息 + 响应体 + data）——判档与报错共用一份。
 *
 * 去重：`APICallError` 的 `message` 常已内嵌响应体（真端点实测：MiniMax 的 400
 * 会把同一个 JSON 带三遍），原样拼出来是一屏废话——已在场的片段不再重复追加。
 */
function errorTextOf(error: unknown, limit: number): string {
  const chunks: string[] = []

  const push = (text: string | undefined): void => {
    const trimmed = text?.trim()
    if (trimmed === undefined || trimmed.length === 0) return
    if (chunks.some((chunk) => chunk.includes(trimmed))) return
    chunks.push(trimmed)
  }

  /** cause 链（限深 3）：子进程/网络层错误的根因常挂在 `cause` 上（undici 的 fetch failed→ECONNRESET 那条）——只看 message 会把根因整条丢掉。 */
  const pushCause = (error: unknown, depth: number): void => {
    if (depth > 3) return
    const cause = (error as { readonly cause?: unknown })?.cause
    if (cause === undefined || cause === null) return
    if (cause instanceof Error) {
      push(`${cause.name}: ${cause.message}`)
      pushCause(cause, depth + 1)
    } else if (typeof cause === 'string') {
      push(cause)
    } else if (cause !== null && typeof cause === 'object') {
      try { push(JSON.stringify(cause)) } catch { /* 循环引用——跳过 */ }
    }
  }

  if (error instanceof Error) {
    push(error.message)
    pushCause(error, 0)
  }
  else if (typeof error === 'string') push(error)
  else if (error !== null && error !== undefined && typeof error !== 'object') push(String(error))

  if (APICallError.isInstance(error)) {
    push(error.responseBody)
    if (error.data !== undefined) {
      try {
        push(JSON.stringify(error.data))
      } catch {
        // 循环引用等——跳过 data，不影响判档
      }
    }
  }

  return chunks.join(' — ').slice(0, limit)
}

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

/**
 * 错误分档——把任意的供应商 / SDK / 运行时错误收敛到三档。
 *
 * 判序：**上下文超限特征 → HTTP 码 → 网络特征 → 缺 key → 兜底终态**。
 * 兜底取终态（不取瞬时）：看不懂的错误宁可停下问人，也不要拿退避重试去撞——
 * 技术方案 · 错误分档的终态语义即「停下报告用户」。
 */
export function classifyModelError(error: unknown): ModelErrorTier {
  const text = errorTextOf(error, CLASSIFY_TEXT_LIMIT)

  if (matchesAny(CONTEXT_LIMIT_PATTERNS, text)) return 'context-limit'

  if (APICallError.isInstance(error)) {
    if (isTransientStatus(error.statusCode) || isHtmlGateway404(error)) return 'transient'
    // 无状态码＝请求未落地（网络层）——SDK 的 isRetryable 对此为真
    if (error.statusCode === undefined && error.isRetryable) return 'transient'
    return 'terminal'
  }

  if (matchesAny(TRANSIENT_PATTERNS, text)) return 'transient'

  if (LoadAPIKeyError.isInstance(error)) return 'terminal'

  return 'terminal'
}

// —— 中断 ——

/**
 * 中断判定——调用方主动 abort（Ctrl+C）。
 *
 * 中断**不是**模型错误：接缝不发 `model.error`，由结果上的 `aborted` 标记，
 * 处置归主循环（`turn.end` 的 `aborted` 收束方式）。
 */
const ABORT_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\b(?:this )?operation (?:was )?aborted\b/i,
  /\bsignal (?:is |was )?aborted\b/i,
  /\babort[\s_-]*signal\b/i,
  /\bthe user aborted\b/i,
  /\brequest aborted by (?:the )?user\b/i,
  /\baborted by (?:the )?user\b/i,
]

export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const named = error as { name?: unknown; message?: unknown; code?: unknown }
  if (named.name === 'AbortError') return true
  if (named.code === 'ECONNABORTED') return false
  const message = typeof named.message === 'string' ? named.message : ''
  if (message.length === 0 || message.length >= 200) return false
  if (/\beconnaborted\b/i.test(message)) return false
  return ABORT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
}

// —— 脱敏 ——

/** 兜底的令牌特征——即便调用方没把具体 key 传进来，也别把形似令牌的串写进记录。 */
const GENERIC_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/g,
  /\b(?:sk|api|key|token)[-_][A-Za-z0-9_-]{8,}/gi,
]

/**
 * 脱敏——把具体 key 与形似令牌的串换成 `***`。
 * key 永不入记录 / 事件（共享语言 · 配置形制 · 密钥纪律）——这是最后一道闸，不是唯一一道。
 */
export function redactSecrets(text: string, secret?: string | undefined): string {
  let out = text
  if (secret && secret.length > 0) {
    out = out.split(secret).join('***')
  }
  for (const pattern of GENERIC_SECRET_PATTERNS) {
    out = out.replace(pattern, '***')
  }
  return out
}

/** 归一后的错误消息——已脱敏、已摘要 HTML 错误页、已限长，可直接进事件 / 记录 / 屏幕。 */
export function describeModelError(error: unknown, secret?: string | undefined): string {
  // **先脱敏再摘要/截断**：先切片或先提取会让恰好跨边界的凭据残片漏过匹配
  // （完整串匹配不到、通用令牌特征也够不上剩余长度），前缀就原样进了记录 / 事件。
  const redacted = redactSecrets(errorTextOf(error, Number.MAX_SAFE_INTEGER), secret).trim()
  const htmlSource = htmlSourceOf(error, redacted, secret)
  if (htmlSource !== undefined) {
    const summary = redactSecrets(summarizeHtmlError(htmlSource.html, htmlSource.statusCode), secret)
      .trim()
      .slice(0, MESSAGE_TEXT_LIMIT)
    return summary.length > 0 ? summary : '模型调用失败（未提供错误详情）'
  }
  const raw = redacted.slice(0, MESSAGE_TEXT_LIMIT)
  const message = raw.length > 0 ? raw : '模型调用失败（未提供错误详情）'
  return message
}
