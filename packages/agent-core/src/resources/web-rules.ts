export const WEB_SCHEMES: readonly string[] = ['http:', 'https:']

export const WEB_CACHE_TTL_MS = 15 * 60 * 1000

export const WEB_SERVICE_HOST = 'api.deepseek.com'

export type WebTarget = {
  readonly ok: true
  readonly url: string
  readonly host: string
}

export type WebTargetRefusal = {
  readonly ok: false
  readonly reason: string
}

export function webTargetOf(raw: unknown): WebTarget | WebTargetRefusal {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: '参数错误：url 须为非空字符串' }
  }

  const text = raw.trim()
  const explicit = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(text)
  const withScheme = explicit ? text : `https://${text}`

  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    return { ok: false, reason: `取不得「${text}」——这不是一个能用的网址` }
  }

  if (!WEB_SCHEMES.includes(parsed.protocol)) {
    return {
      ok: false,
      reason: `取不得「${text}」——「取网页」只认 http / https（这个是 ${parsed.protocol.replace(':', '')}）`,
    }
  }

  parsed.username = ''
  parsed.password = ''
  parsed.protocol = 'https:'

  const host = parsed.hostname.toLowerCase().replace(/\.$/u, '')

  if (host === '') {
    return { ok: false, reason: `取不得「${text}」——里面没有主机名` }
  }
  if (isLocalHost(host)) {
    return {
      ok: false,
      reason: `取不得「${text}」——本机地址（localhost）不走「取网页」这条路；要访问本地服务用 exec ＋ curl`,
    }
  }
  if (isIpLiteral(host)) {
    return { ok: false, reason: `取不得「${text}」——这串地址是直接写的 IP（${host}），只取域名` }
  }
  if (!host.includes('.')) {
    return { ok: false, reason: `取不得「${text}」——「${host}」不是一个完整域名（没有点的主机名一律不取）` }
  }

  return { ok: true, url: parsed.toString(), host }
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost')
}

function isIpLiteral(host: string): boolean {
  if (host.startsWith('[') && host.endsWith(']')) return true
  return /^[0-9.]+$/u.test(host)
}

export type SearchItem = {
  readonly title?: string
  readonly url: string
  readonly date?: string
  readonly summary?: string
}

export type SearchReceiptInput = {
  readonly query: string
  readonly results: readonly SearchItem[]
}

const SEARCH_RECEIPT_LEAD = 'Web search results for query: '

export function searchReceiptOf(input: SearchReceiptInput): string {
  const head = `${SEARCH_RECEIPT_LEAD}"${headlineOf(input.query)}"`
  const count = `结果：${input.results.length} 条 · 搜索服务摘要（不是页面全文；需要细节用 web_fetch 取那一页）`
  const items = input.results.map((item, index) => itemLines(item, index + 1).join('\n'))

  return `${head}\n\n${count}${items.length === 0 ? '' : `\n\n${items.join('\n\n')}`}`
}

function headlineOf(query: string): string {
  return query.trim().replace(/\s+/gu, ' ')
}

function itemLines(item: SearchItem, index: number): readonly string[] {
  const title = item.title?.trim() ?? ''
  const date = item.date?.trim() ?? ''
  const summary = item.summary?.trim() ?? ''

  return [
    `${index}. 标题：${title}`,
    `   链接：${item.url}`,
    `   日期：${date === '' ? '未知' : date}`,
    `   摘要：${summary === '' ? '该条未提供摘要' : summary}`,
  ]
}
