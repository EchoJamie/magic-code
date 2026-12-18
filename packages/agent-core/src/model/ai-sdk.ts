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

export const MINIMAX_PROVIDER_ID = 'minimax'
export const MINIMAX_BASE_URL = 'https://api.minimaxi.com/v1'
export const MINIMAX_MODEL = 'MiniMax-M3'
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
const ANTHROPIC_EPHEMERAL_CACHE: Record<string, Record<string, JSONValue>> = {
  anthropic: { cacheControl: { type: 'ephemeral' } },
}

function stripDynamicTail(text: string): string {
  if (text === RUNTIME_STATE_MARKER || text.startsWith(`${RUNTIME_STATE_MARKER}\n`)) return ''
  const marker = `\n\n${RUNTIME_STATE_MARKER}\n`
  const index = text.lastIndexOf(marker)
  return index >= 0 ? text.slice(0, index) : text
}

function isDynamicTailText(text: string): boolean {
  return text === RUNTIME_STATE_MARKER
    || text.startsWith(`${RUNTIME_STATE_MARKER}\n`)
    || text.startsWith(`\n\n${RUNTIME_STATE_MARKER}\n`)
    || text.includes(`\n\n${RUNTIME_STATE_MARKER}\n`)
    || text.startsWith(COMPACT_INSTRUCTION_MARKER)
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
    case 'assistant': return message.content.length > 0 || (message.toolCalls?.length ?? 0) > 0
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

/** SDK 不能表示的原协议数据在本接缝回填；不把第三方私有字段套给另一协议。 */
function restoreItems(body: Record<string, any>, request: VendorRequest, options: VendorStreamerOptions) {
  const items = request.messages.flatMap(message => message.role === 'assistant' && sameSource(message.reasoningState, options, request.model)
    ? message.reasoningState?.items ?? [] : [])
  if (options.protocol === 'responses') {
    const originals = new Map(items.map(item => [item.id, item]))
    body.input = body.input.map((item: Record<string, unknown>) => item.type === 'reasoning' && originals.has(item.id) ? originals.get(item.id) : item)
    // 历史始终由 Magic 发送；不启用服务端持久化、接续、截断或压缩。
    body.store = false
    delete body.previous_response_id
    delete body.conversation
    delete body.context_management
    body.truncation = 'disabled'
  } else if (options.protocol === 'messages') {
    let index = 0
    for (const message of body.messages) if (message.role === 'assistant' && Array.isArray(message.content)) {
      message.content = message.content.map((part: Record<string, unknown>) =>
        ['thinking', 'redacted_thinking'].includes(String(part.type)) ? items[index++] ?? part : part)
    }
  }
}

export function createVendorStreamer(options: VendorStreamerOptions): VendorStreamer {
  return (request, streamOptions, maxOutputTokens) => {
    const mapped = reasoningParams(options.adapter, streamOptions?.reasoning, request.model, options.protocol)
    if (mapped !== undefined && 'gap' in mapped) throw new Error(mapped.gap)
    const params = mapped?.params
    const fetch: FetchLike = async (url, init) => {
      const headers = new Headers(init?.headers)
      headers.delete('authorization')
      headers.delete('x-api-key')
      if (options.auth === 'bearer') headers.set('authorization', `Bearer ${options.apiKey}`)
      if (options.auth === 'api-key') headers.set('x-api-key', options.apiKey)
      const body = JSON.parse(String(init?.body))
      restoreItems(body, request, options)
      // 参数由模型域已核实的协议映射负责，SDK 的官方型号表不改写自定义原始型号的设置。
      if (options.protocol === 'responses') {
        body.max_output_tokens = maxOutputTokens ?? MAX_COMPLETION_TOKENS
        if (params?.reasoningEffort !== undefined) body.reasoning = { effort: params.reasoningEffort }
        else delete body.reasoning
      } else if (options.protocol === 'messages') {
        // SDK 会将 thinking budget 再加到 max_tokens；Magic 的输出额度已包含思考。
        body.max_tokens = maxOutputTokens ?? MAX_COMPLETION_TOKENS
        if (params?.thinking !== undefined) {
          const { budgetTokens, ...thinking } = params.thinking as Record<string, JSONValue>
          body.thinking = { ...thinking, ...(budgetTokens === undefined ? {} : { budget_tokens: budgetTokens }) }
        } else delete body.thinking
        if (params?.effort !== undefined) body.output_config = { ...body.output_config, effort: params.effort }
      }
      return (options.fetch ?? globalThis.fetch)(url, { ...init, headers, body: JSON.stringify(body) })
    }
    // Empty explicit strings stop SDK key resolution from consulting OPENAI_API_KEY / ANTHROPIC_API_KEY.
    // The fetch boundary above is the sole authority for all emitted authentication headers.
    const sdkKey = options.auth === 'none' ? '' : options.apiKey
    const protocol = options.protocol
    const model = protocol === 'responses'
      ? createOpenAI({ baseURL: options.baseURL, apiKey: sdkKey, fetch: fetch as typeof globalThis.fetch }).responses(request.model)
      : protocol === 'messages'
      ? createAnthropic({ baseURL: options.baseURL, apiKey: sdkKey, fetch: fetch as typeof globalThis.fetch }).messages(request.model)
      : createOpenAICompatible({ name: options.providerId, baseURL: options.baseURL, apiKey: sdkKey, fetch: fetch as typeof globalThis.fetch,
          includeUsage: true,
          convertUsage: usage => {
            const rawUsage = usage as { readonly prompt_cache_hit_tokens?: unknown } | undefined
            const cacheHit = typeof rawUsage?.prompt_cache_hit_tokens === 'number' ? rawUsage.prompt_cache_hit_tokens : undefined
            return {
              inputTokens: { total: usage?.prompt_tokens ?? undefined, noCache: undefined, cacheRead: usage?.prompt_tokens_details?.cached_tokens ?? cacheHit, cacheWrite: undefined },
              outputTokens: { total: usage?.completion_tokens ?? undefined, text: undefined, reasoning: usage?.completion_tokens_details?.reasoning_tokens ?? undefined },
              raw: (usage ?? undefined) as Record<string, JSONValue> | undefined,
            }
          },
          transformRequestBody: options.adapter?.transformRequestBody,
          metadataExtractor: CHAT_REASONING_METADATA,
        }).chatModel(request.model)
    const systemText = request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
    const instructions = !systemText
      ? undefined
      : protocol === 'messages'
        ? { role: 'system' as const, content: systemText, providerOptions: ANTHROPIC_EPHEMERAL_CACHE }
        : systemText
    const providerOptions: Record<string, Record<string, JSONValue>> | undefined = protocol === 'responses'
      ? { openai: { store: false, systemMessageMode: 'system', promptCacheKey: computePromptCacheKey(request) } }
      : protocol === 'messages' ? { anthropic: {} }
      : params === undefined ? undefined : { [options.providerId]: params }
    const result = streamText({ model, ...(instructions === undefined ? {} : { instructions }),
      messages: toAiSdkMessages(request.messages, options, request.model),
      ...(request.tools?.length ? { tools: toAiSdkTools(request.tools, protocol) } : {}),
      maxOutputTokens: maxOutputTokens ?? MAX_COMPLETION_TOKENS,
      providerOptions,
      include: { rawChunks: true }, maxRetries: 0, onError: () => undefined,
      ...(streamOptions?.signal === undefined ? {} : { abortSignal: streamOptions.signal }),
    })
    return result.fullStream as AsyncIterable<VendorStreamPart>
  }
}
