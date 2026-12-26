/** SDK 协议接缝：模型域持有历史、认证和供应商差异，业务只消费统一流。 */
import { createHash } from 'node:crypto'
import { jsonSchema, streamText, tool } from 'ai'
import type { JSONSchema7, JSONValue, ModelMessage as AiSdkMessage, ToolSet, UserContent } from 'ai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createOpenAI } from '@ai-sdk/openai'
import { createAnthropic } from '@ai-sdk/anthropic'
import type { ModelMessage, ModelProtocol, ProviderAuth, ReasoningState, ToolSpec, UserMessageContent } from '@magic/protocol'
import type { ModelRequest } from '../ports.ts'
import type { ModelStreamOptions } from './call.ts'
import type { VendorStreamPart } from './normalize.ts'
import { CHAT_REASONING_METADATA } from './reasoning-metadata.ts'
import { reasoningParams } from './vendors.ts'
import type { VendorAdapter } from './vendors.ts'

/** 只有所有资料均缺少输出上限时使用的请求额度，不伪装成模型能力。 */
export const MAX_COMPLETION_TOKENS = 4096
export type FetchLike = (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => Promise<Response>
export type VendorStreamerOptions = {
  readonly providerId: string
  readonly baseURL: string
  readonly protocol: ModelProtocol
  readonly auth: ProviderAuth
  readonly apiKey: string
  readonly fetch?: FetchLike
  readonly adapter?: VendorAdapter
}
type VendorRequest = ModelRequest & { readonly model: string }
export type VendorStreamer = (request: VendorRequest, options?: ModelStreamOptions, maxOutputTokens?: number) => AsyncIterable<VendorStreamPart>

function sameSource(state: ReasoningState | undefined, options: VendorStreamerOptions, model: string): boolean {
  return state?.provider === options.providerId && state.model === model
    && state.protocol === options.protocol && state.endpoint === options.baseURL
}
function toUserContent(content: UserMessageContent): UserContent {
  return typeof content === 'string' ? content : content.map(part => part.type === 'text'
    ? { type: 'text', text: part.text } : { type: 'file', data: part.data, mediaType: part.mime })
}
function reasoningParts(state: ReasoningState | undefined, text: string | undefined, protocol: ModelProtocol) {
  if (state === undefined) return []
  if (protocol === 'chat-completions') return text ? [{ type: 'reasoning' as const, text }] : []
  return (state.items ?? []).map(item => {
    if (protocol === 'responses') {
      if (typeof item.id !== 'string') throw new Error('Responses 思考项缺少 id，无法安全回传')
      return { type: 'reasoning' as const, text: '', providerOptions: { openai: { itemId: item.id, reasoningEncryptedContent: typeof item.encrypted_content === 'string' ? item.encrypted_content : '' } } }
    }
    return { type: 'reasoning' as const, text: typeof item.thinking === 'string' ? item.thinking : '',
      providerOptions: { anthropic: item.type === 'redacted_thinking'
        ? { redactedData: item.data as string } : { signature: typeof item.signature === 'string' ? item.signature : '' } } }
  })
}
const RUNTIME_STATE_MARKER = '【当前运行态】'
const COMPACT_INSTRUCTION_MARKER = '【系统交接整理指令'
export const BTW_INSTRUCTION_MARKER = '【旁路只读快问'
const ANTHROPIC_EPHEMERAL_CACHE: Record<string, Record<string, JSONValue>> = {
  anthropic: { cacheControl: { type: 'ephemeral' } },
}

function stripDynamicTail(text: string): string {
  if (
    text === RUNTIME_STATE_MARKER ||
    text.startsWith(`${RUNTIME_STATE_MARKER}\n`) ||
    text.startsWith(BTW_INSTRUCTION_MARKER)
  ) {
    return ''
  }
  for (const marker of [`\n\n${RUNTIME_STATE_MARKER}\n`, `\n\n${BTW_INSTRUCTION_MARKER}`]) {
    const index = text.lastIndexOf(marker)
    if (index >= 0) return text.slice(0, index)
  }
  return text
}

function isDynamicTailText(text: string): boolean {
  return text === RUNTIME_STATE_MARKER
    || text.startsWith(`${RUNTIME_STATE_MARKER}\n`)
    || text.startsWith(`\n\n${RUNTIME_STATE_MARKER}\n`)
    || text.includes(`\n\n${RUNTIME_STATE_MARKER}\n`)
    || text.startsWith(COMPACT_INSTRUCTION_MARKER)
    || text.startsWith(BTW_INSTRUCTION_MARKER)
    || text.startsWith(`\n\n${BTW_INSTRUCTION_MARKER}`)
    || text.includes(`\n\n${BTW_INSTRUCTION_MARKER}`)
}

function hasDynamicTail(message: ModelMessage): boolean {
  if (message.role !== 'user') return false
  if (typeof message.content === 'string') return isDynamicTailText(message.content)
  const last = message.content.at(-1)
  return last?.type === 'text' && isDynamicTailText(last.text)
}

function isAnthropicCacheable(message: ModelMessage): boolean {
  switch (message.role) {
    case 'system': return false
    case 'user': return message.content.length > 0
    case 'tool': return true
    case 'assistant': return message.content.trim().length > 0 || (message.toolCalls?.length ?? 0) > 0
  }
}

function anthropicCacheIndex(nonSystem: readonly ModelMessage[]): number {
  if (nonSystem.length < 2) return -1
  const last = nonSystem.length - 1
  const start = hasDynamicTail(nonSystem[last]!) ? last - 1 : last
  for (let index = start; index >= 0; index--) {
    if (isAnthropicCacheable(nonSystem[index]!)) return index
  }
  return -1
}

function hashUserContent(hash: ReturnType<typeof createHash>, content: UserMessageContent): void {
  if (typeof content === 'string') {
    hash.update(stripDynamicTail(content))
    return
  }
  for (let index = 0; index < content.length; index++) {
    const part = content[index]!
    if (part.type === 'text') {
      const text = index === content.length - 1 ? stripDynamicTail(part.text) : part.text
      if (text !== '') {
        hash.update('text:')
        hash.update(text)
        hash.update('\0')
      }
    } else {
      hash.update(`image:${part.mime}:`)
      hash.update(part.data)
      hash.update('\0')
    }
  }
}

/** 生成稳定的会话级 Prompt Cache Key（静态系统前缀 + 首条用户输入，忽略每轮动态尾块）。 */
function computePromptCacheKey(request: ModelRequest): string {
  const hash = createHash('sha256')
  const systemText = request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
  hash.update(systemText)
  hash.update('\0')
  const firstUser = request.messages.find(m => m.role === 'user')
  if (firstUser !== undefined && firstUser.role === 'user') {
    hashUserContent(hash, firstUser.content)
  }
  return `magic:${hash.digest('hex').slice(0, 24)}`
}

function toAiSdkMessages(messages: readonly ModelMessage[], options: VendorStreamerOptions, model: string): AiSdkMessage[] {
  const nonSystem = messages.filter(message => message.role !== 'system')
  const cacheIndex = options.protocol === 'messages' ? anthropicCacheIndex(nonSystem) : -1
  return nonSystem.map((message, index): AiSdkMessage => {
    const cacheOptions = index === cacheIndex ? ANTHROPIC_EPHEMERAL_CACHE : undefined
    switch (message.role) {
      case 'user': return {
        role: 'user',
        content: toUserContent(message.content),
        ...(cacheOptions === undefined ? {} : { providerOptions: cacheOptions }),
      }
      case 'assistant': {
        const state = sameSource(message.reasoningState, options, model) ? message.reasoningState : undefined
        const details = options.protocol === 'chat-completions' ? state?.details : undefined
        const content = [
          ...reasoningParts(state, message.reasoning, options.protocol),
          ...(message.content ? [{ type: 'text' as const, text: message.content }] : []),
          ...(message.toolCalls ?? []).map(call => ({ type: 'tool-call' as const, toolCallId: call.id, toolName: call.name, input: call.args })),
        ]
        const providerOptions = {
          ...(details === undefined ? {} : { openaiCompatible: { reasoning_details: details as JSONValue[] } }),
          ...(cacheOptions ?? {}),
        }
        return {
          role: 'assistant',
          content: content.length ? content : message.content,
          ...(Object.keys(providerOptions).length === 0 ? {} : { providerOptions }),
        }
      }
      case 'tool': return {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: message.callId, toolName: message.name,
          output: { type: message.ok ? 'text' : 'error-text', value: message.output } }],
        ...(cacheOptions === undefined ? {} : { providerOptions: cacheOptions }),
      }
    }
  })
}
function toAiSdkTools(specs: readonly ToolSpec[], protocol: ModelProtocol): ToolSet {
  return Object.fromEntries(specs.map((spec, index) => [
    spec.name,
    tool({
      description: spec.summary,
      inputSchema: jsonSchema(spec.parameters as JSONSchema7),
      ...(protocol === 'messages' && index === specs.length - 1 ? { providerOptions: ANTHROPIC_EPHEMERAL_CACHE } : {}),
    }),
  ]))
}

/** 统一构造出站认证头，避免 SDK 自行读取环境变量或发出双认证头。 */
export function applyAuthHeaders(
  initHeaders: NonNullable<Parameters<typeof globalThis.fetch>[1]>['headers'],
  auth: ProviderAuth,
  apiKey: string,
): Headers {
  const headers = new Headers(initHeaders)
  headers.delete('authorization')
  headers.delete('x-api-key')
  if (auth === 'bearer') headers.set('authorization', `Bearer ${apiKey}`)
  if (auth === 'api-key') headers.set('x-api-key', apiKey)
  return headers
}

/** 构造各协议的原生 `providerOptions`，能交由 AI SDK 处理的字段不再经 fetch 改写请求体。 */
export function buildProviderOptions(
  request: ModelRequest,
  protocol: ModelProtocol,
  providerId: string,
  params: Record<string, JSONValue> | undefined,
): Record<string, Record<string, JSONValue>> | undefined {
  if (protocol === 'responses') {
    const effort = params?.reasoningEffort
    return {
      openai: {
        store: false,
        truncation: 'disabled',
        systemMessageMode: 'system',
        promptCacheKey: computePromptCacheKey(request),
        ...(effort === undefined
          ? {}
          : { forceReasoning: true, reasoningEffort: effort, reasoningSummary: null }),
      },
    }
  }
  if (protocol === 'messages') {
    const anthropic: Record<string, JSONValue> = {}
    if (params?.thinking !== undefined) anthropic.thinking = params.thinking
    if (params?.effort !== undefined) anthropic.effort = params.effort
    return { anthropic }
  }
  return params === undefined ? undefined : { [providerId]: params }
}

function sameSourceReasoningItems(
  request: VendorRequest,
  options: VendorStreamerOptions,
): readonly Readonly<Record<string, unknown>>[] {
  return request.messages.flatMap(message =>
    message.role === 'assistant' && sameSource(message.reasoningState, options, request.model)
      ? message.reasoningState?.items ?? []
      : [],
  )
}

/** SDK 不能表示的原协议私有思考项在本接缝回填；不把第三方私有字段套给另一协议。 */
export function restoreReasoningItems(
  body: Record<string, any>,
  protocol: ModelProtocol,
  items: readonly Readonly<Record<string, unknown>>[],
): void {
  if (items.length === 0) return
  if (protocol === 'responses' && Array.isArray(body.input)) {
    const originals = new Map(items.map(item => [item.id, item]))
    body.input = body.input.map((item: Record<string, unknown>) =>
      item.type === 'reasoning' && originals.has(item.id) ? originals.get(item.id) : item)
  } else if (protocol === 'messages' && Array.isArray(body.messages)) {
    let index = 0
    for (const message of body.messages) if (message.role === 'assistant' && Array.isArray(message.content)) {
      message.content = message.content.map((part: Record<string, unknown>) =>
        ['thinking', 'redacted_thinking'].includes(String(part.type)) ? items[index++] ?? part : part)
    }
  }
}

/**
 * 修正 `@ai-sdk/anthropic@4.0.54` 两处与 Magic 口径/兼容端点不符的改写：
 * 1) SDK 会将 `budget_tokens` 额外叠加到 `max_tokens`（Magic 输出额度已包含思考）；
 * 2) 当 `thinking.type === 'enabled'` 且未传 `budgetTokens`（如 DeepSeek/GLM Messages）时，
 *    SDK 会自动填入 `budget_tokens: 1024`。
 * 若上游 SDK 提供禁用自动叠加/默认预算的开关，可移除本补丁。
 */
export function patchAnthropicThinkingBody(
  body: Record<string, any>,
  params: Record<string, JSONValue> | undefined,
  effectiveMaxTokens: number,
): boolean {
  const thinking = params?.thinking
  if (typeof thinking !== 'object' || thinking === null || Array.isArray(thinking)) return false
  if (thinking.type !== 'enabled') return false
  let changed = false
  if (body.max_tokens !== effectiveMaxTokens) {
    body.max_tokens = effectiveMaxTokens
    changed = true
  }
  if (thinking.budgetTokens === undefined && body.thinking && typeof body.thinking === 'object' && 'budget_tokens' in body.thinking) {
    delete body.thinking.budget_tokens
    changed = true
  }
  return changed
}

const GPT6_ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

function needsResponsesEffortFallback(model: string, params: Record<string, JSONValue> | undefined): boolean {
  const effort = params?.reasoningEffort
  if (typeof effort !== 'string' || GPT6_ALLOWED_EFFORTS.has(effort)) return false
  return /^gpt-(?:[6-9]|\d{2,})(?:[.-]|$)/.test(model)
}

/**
 * 兜住 `@ai-sdk/openai@4.0.67` 对 `gpt-6+` 型号名的档位白名单剥离：
 * 当自定义网关恰好使用 `gpt-6*` 型号名且显式配置了 `none` 等非白名单档位时，补回 `reasoning.effort`。
 * 若上游 SDK 移除硬编码型号剥离，可删除本函数。
 */
export function patchResponsesReasoningIfStripped(
  body: Record<string, any>,
  params: Record<string, JSONValue> | undefined,
): boolean {
  const effort = params?.reasoningEffort
  if (effort === undefined) return false
  if (body.reasoning?.effort === effort) return false
  body.reasoning = { ...(typeof body.reasoning === 'object' && body.reasoning !== null ? body.reasoning : {}), effort }
  return true
}

/**
 * 对齐 `@ai-sdk/openai-compatible` 默认 `convertOpenAICompatibleChatUsage` 的 `noCache`/`text` 计算，
 * 并兼容 DeepSeek `prompt_cache_hit_tokens` 字段。
 */
export function convertOpenAICompatibleUsage(usage: {
  readonly prompt_tokens?: number | null
  readonly completion_tokens?: number | null
  readonly prompt_tokens_details?: { readonly cached_tokens?: number | null } | null
  readonly completion_tokens_details?: { readonly reasoning_tokens?: number | null } | null
  readonly prompt_cache_hit_tokens?: unknown
} | null | undefined) {
  const promptTokens = usage?.prompt_tokens ?? undefined
  const completionTokens = usage?.completion_tokens ?? undefined
  const cacheHit = typeof usage?.prompt_cache_hit_tokens === 'number' ? usage.prompt_cache_hit_tokens : undefined
  const cacheRead = usage?.prompt_tokens_details?.cached_tokens ?? cacheHit
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens ?? undefined
  return {
    inputTokens: {
      total: promptTokens,
      noCache: promptTokens !== undefined && cacheRead !== undefined ? Math.max(0, promptTokens - cacheRead) : promptTokens,
      cacheRead,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: completionTokens,
      text: completionTokens !== undefined && reasoning !== undefined ? Math.max(0, completionTokens - reasoning) : completionTokens,
      reasoning,
    },
    raw: (usage ?? undefined) as Record<string, JSONValue> | undefined,
  }
}

export function createVendorStreamer(options: VendorStreamerOptions): VendorStreamer {
  return (request, streamOptions, maxOutputTokens) => {
    const mapped = reasoningParams(options.adapter, streamOptions?.reasoning, request.model, options.protocol)
    if (mapped !== undefined && 'gap' in mapped) throw new Error(mapped.gap)
    const params = mapped?.params
    const protocol = options.protocol
    const effectiveMaxTokens = maxOutputTokens ?? MAX_COMPLETION_TOKENS
    const items = protocol === 'responses' || protocol === 'messages'
      ? sameSourceReasoningItems(request, options)
      : []
    const anthropicThinking = params?.thinking
    const needsAnthropicPatch = protocol === 'messages'
      && typeof anthropicThinking === 'object'
      && anthropicThinking !== null
      && !Array.isArray(anthropicThinking)
      && anthropicThinking.type === 'enabled'
    const needsResponsesFallback = protocol === 'responses' && needsResponsesEffortFallback(request.model, params)
    const needsBodyPatch = items.length > 0 || needsAnthropicPatch || needsResponsesFallback
    const fetch: FetchLike = async (url, init) => {
      const headers = applyAuthHeaders(init?.headers, options.auth, options.apiKey)
      if (!needsBodyPatch || typeof init?.body !== 'string') {
        return (options.fetch ?? globalThis.fetch)(url, { ...init, headers })
      }
      const body = JSON.parse(init.body) as Record<string, any>
      if (items.length > 0) restoreReasoningItems(body, protocol, items)
      if (needsAnthropicPatch) patchAnthropicThinkingBody(body, params, effectiveMaxTokens)
      if (needsResponsesFallback) patchResponsesReasoningIfStripped(body, params)
      return (options.fetch ?? globalThis.fetch)(url, { ...init, headers, body: JSON.stringify(body) })
    }
    // Empty explicit strings stop SDK key resolution from consulting OPENAI_API_KEY / ANTHROPIC_API_KEY.
    // The fetch boundary above is the sole authority for all emitted authentication headers.
    const sdkKey = options.auth === 'none' ? '' : options.apiKey
    const model = protocol === 'responses'
      ? createOpenAI({ baseURL: options.baseURL, apiKey: sdkKey, fetch: fetch as typeof globalThis.fetch }).responses(request.model)
      : protocol === 'messages'
      ? createAnthropic({ baseURL: options.baseURL, apiKey: sdkKey, fetch: fetch as typeof globalThis.fetch }).messages(request.model)
      : createOpenAICompatible({ name: options.providerId, baseURL: options.baseURL, apiKey: sdkKey, fetch: fetch as typeof globalThis.fetch,
          includeUsage: true,
          convertUsage: convertOpenAICompatibleUsage,
          transformRequestBody: options.adapter?.transformRequestBody,
          metadataExtractor: CHAT_REASONING_METADATA,
        }).chatModel(request.model)
    const systemText = request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
    const instructions = !systemText
      ? undefined
      : protocol === 'messages'
        ? { role: 'system' as const, content: systemText, providerOptions: ANTHROPIC_EPHEMERAL_CACHE }
        : systemText
    const providerOptions = buildProviderOptions(request, protocol, options.providerId, params)
    const result = streamText({ model, ...(instructions === undefined ? {} : { instructions }),
      messages: toAiSdkMessages(request.messages, options, request.model),
      ...(request.tools?.length ? { tools: toAiSdkTools(request.tools, protocol) } : {}),
      maxOutputTokens: effectiveMaxTokens,
      providerOptions,
      include: { rawChunks: true }, maxRetries: 0, onError: () => undefined,
      ...(streamOptions?.signal === undefined ? {} : { abortSignal: streamOptions.signal }),
    })
    return result.fullStream as AsyncIterable<VendorStreamPart>
  }
}
