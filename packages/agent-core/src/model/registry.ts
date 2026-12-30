/** 每个 Agent 独立持有已解析的模型组合；连接网关按需构造。 */
import type { AgentModelConfig, KernelEvent, ModelCapabilities, ModelInfo, ProviderConfig } from '@magic/protocol'
import type { EventStamper, ModelRequest } from '../ports.ts'
import type { FetchLike } from './ai-sdk.ts'
import type { ModelGateway, ModelStream, ModelStreamOptions } from './call.ts'
import type { ModelMiddleware } from './middleware.ts'
import type { RetryPolicy, Sleeper } from './retry.ts'
import { createModelGateway, effectiveCapabilitiesOf, effectiveSpecOf } from './gateway.ts'
import type { EffectiveSpec } from './gateway.ts'
import { modelCallStart, modelErrorEvent } from './events.ts'
import { vendorOf } from './vendors.ts'
import type { VendorAdapter } from './vendors.ts'
import { selectModel } from './selection.ts'
import { ownOf } from './capacity.ts'

export type ProviderEntry = { readonly id: string }
export type ModelSelection = AgentModelConfig
export type ModelSwitchResult = { readonly ok: true; readonly selection: ModelSelection } | { readonly ok: false; readonly reason: string }
export interface ModelRegistry extends ModelGateway {
  list(): readonly ProviderEntry[]
  capacityOf(provider: string, model: string): EffectiveSpec | undefined
  capabilityOf(provider: string, model: string): ModelCapabilities | undefined
  current(): ModelSelection | undefined
  has(id: string): boolean
  use(selection: Omit<ModelSelection, 'protocol' | 'endpoint'> & Partial<import('@magic/protocol').ModelSource>): ModelSwitchResult
}

function errorStream(stamper: EventStamper, model: string, message: string): ModelStream {
  const detail = { tier: 'terminal' as const, message }
  const events = (async function* (): AsyncGenerator<KernelEvent> {
    yield modelCallStart(stamper, model)
    // 「哪个模型」照样报——这一条是「没走到任何一条连接」，故**没有 `provider` 那一位**：
    // 缺它就是「一条都没选中」这件事本身，不是没记
    yield modelErrorEvent(stamper, detail.tier, detail.message, { model })
  })()

  return {
    events,
    result: Promise.resolve({
      model,
      text: '',
      thinking: '',
      toolCalls: [],
      usage: undefined,
      finishReason: undefined,
      error: detail,
      aborted: false,
      complete: true,
    }),

  }
}

export type ModelRegistryOptions = {
  /** 配置里的 `providers` 原样（形制见共享语言 · 配置形制）——也是 `providersOf` 缺席时的回落。 */
  readonly providers: Readonly<Record<string, ProviderConfig>>
  /**
   * **当下的连接资料**——给了就按需现取，而不是认构造时的那一份快照。
   *
   * 「下一次请求按当前配置重新组装」靠它：每个 `stream()` 在启动那一刻取一次连接资料、
   * 重新解析来源并固定下来；进行中的请求不受之后的变化影响。
   */
  readonly providersOf?: (() => Readonly<Record<string, ProviderConfig>>) | undefined
  /** 信封铸造器——**按会话实例构造**，各条目的网关共用同一个（见 `createModelGateway`）。 */
  readonly stamper: EventStamper
  /** 中间件链——逐条目的网关共用（横切逻辑与「走哪家」无关）。 */
  readonly middleware?: readonly ModelMiddleware[] | undefined
  /** 瞬时档退避重试的策略——缺省 `DEFAULT_RETRY_POLICY`（见 `retry.ts`）。 */
  readonly retry?: RetryPolicy | undefined
  /** 退避等待的实现——注入用（测试不真等）；缺省真等。 */
  readonly sleep?: Sleeper | undefined
  /** 显式 key（测试用）——按条目给；优先于配置与环境变量。 */
  readonly apiKeys?: Readonly<Record<string, string | undefined>> | undefined
  /** 注入用 fetch（测试：假端点回放 SSE，不经网络）。 */
  readonly fetch?: FetchLike | undefined
  /** 环境变量来源——缺省 `process.env`。 */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /**
   * **实际读的那一份配置文件**——只往下递给缺 key 那句提示用
   * （见 `MissingApiKeyError`：配置文件落点随 `MAGIC_HOME` 走，不能写死一处）。
   */
  readonly configPath?: string | undefined
  /** 输出上限覆盖（取件层常量，见 `ai-sdk.ts`）。 */
  readonly maxCompletionTokens?: number | undefined
  /**
   * **某连接某模型已知的资料**（来自模型信息缓存）——装配给（它才够得着那份缓存）。
   *
   * 有效规格的一处来路（优先级：用户覆盖 → **供应商 API 当前有效信息** → 缺项补充 → 未知）。
   * 缺省＝没有缓存可看，规格只由配置与适配补齐（与加它之前一字不差）。
   */
  readonly modelInfoOf?:
    | ((provider: string, model: string) => ModelInfo | undefined)
    | undefined
}

type ActiveModel = {
  readonly selection: ModelSelection
  readonly gateway: ModelGateway
  readonly spec: EffectiveSpec
  readonly capabilities: ModelCapabilities | undefined
}

export function createModelRegistry(options: ModelRegistryOptions): ModelRegistry {
  const { stamper } = options
  /** 当前连接资料——配置读面给了现值就用它，否则认构造时那一份。 */
  const providersNow = (): Readonly<Record<string, ProviderConfig>> => options.providersOf?.() ?? options.providers
  let active: ActiveModel | undefined
  const adapterFor = (id: string): VendorAdapter | undefined => {
    const vendor = ownOf(providersNow(), id)?.vendor
    return vendor === undefined ? undefined : vendorOf(vendor)
  }

  /**
   * 按已校验的选择造一份目标 ＋ 调用端口。调用方拿到的是**这一刻**的连接资料；
   * 之后配置怎么变都影响不到它（进行中的请求按启动时来源结束）。
   */
  const activate = (
    chosen: ModelSelection,
    providers: Readonly<Record<string, ProviderConfig>>,
  ): { readonly ok: true; readonly active: ActiveModel } | { readonly ok: false; readonly reason: string } => {
    try {
      const configured = providers[chosen.provider]!
      const adapter = configured.vendor === undefined ? undefined : vendorOf(configured.vendor)
      const config = structuredClone({ ...configured, protocol: chosen.protocol })
      const known = structuredClone(options.modelInfoOf?.(chosen.provider, chosen.model))
      const spec = effectiveSpecOf({ model: chosen.model, config, adapter, known, fallbackOutputTokens: options.maxCompletionTokens })
      const capabilities = effectiveCapabilitiesOf(chosen.model, config, known)
      const gateway = createModelGateway({
        ...options, providerId: chosen.provider, model: chosen.model, reasoning: chosen.reasoning,
        config, apiKey: options.apiKeys?.[chosen.provider],
        modelInfoOf: () => known,
      })
      // 凭据、能力和网关构造全部成功才算数；一份状态同时持有目标和调用端口。
      return { ok: true, active: { selection: chosen, gateway, spec: Object.freeze(spec), capabilities: capabilities === undefined ? undefined : Object.freeze(capabilities) } }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  return {
    list: () => Object.keys(providersNow()).map(id => ({ id })),
    current: () => active?.selection,
    has: id => ownOf(providersNow(), id) !== undefined,

    capacityOf(provider, model): EffectiveSpec | undefined {
      if (active?.selection.provider === provider && active.selection.model === model) return active.spec
      const config = ownOf(providersNow(), provider)
      return config === undefined ? undefined : effectiveSpecOf({
        model, config, adapter: adapterFor(provider), known: options.modelInfoOf?.(provider, model),
        fallbackOutputTokens: options.maxCompletionTokens,
      })
    },

    capabilityOf(provider, model): ModelCapabilities | undefined {
      if (active?.selection.provider === provider && active.selection.model === model) return active.capabilities
      const config = ownOf(providersNow(), provider)
      return config === undefined ? undefined : effectiveCapabilitiesOf(model, config, options.modelInfoOf?.(provider, model))
    },

    use(selection): ModelSwitchResult {
      const providers = providersNow()
      const checked = selectModel({ providers, modelInfoOf: options.modelInfoOf }, selection)
      if (!checked.ok) return checked
      const built = activate(checked.selection, providers)
      if (!built.ok) return built
      active = built.active
      return checked
    },

    stream(request: ModelRequest, streamOptions?: ModelStreamOptions): ModelStream {
      const effectiveStamper = streamOptions?.stamper ?? stamper
      const current = active
      if (current === undefined) return errorStream(effectiveStamper, '', '还没有有效模型选择——请在 /config · 模型与连接 配置模型档位，/model 切到档位')
      // 每一次请求边界都按当前配置重新解析来源；旧记录里的 protocol／endpoint 只作诊断。
      const providers = providersNow()
      const checked = selectModel({ providers, modelInfoOf: options.modelInfoOf }, current.selection)
      const built = checked.ok ? activate(checked.selection, providers) : checked
      if (!built.ok) return errorStream(effectiveStamper, current.selection.model, `按当前配置无法组装模型请求：${built.reason}`)
      // 这一刻定下的来源跟着这一趟走完；下一次请求再看当时配置。
      const chosen = built.active
      active = chosen
      const stream = chosen.gateway.stream(request, streamOptions)
      return { ...stream, events: (async function* () {
        for await (const event of stream.events) yield event.kind === 'model.call.start'
          ? { ...event, data: { ...event.data, choice: chosen.selection.choice } } : event
      })() }
    },
  }
}
