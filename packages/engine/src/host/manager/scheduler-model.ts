/**
 * 定时任务模型选择校验、主会话模型继承与运行时档位解析。
 *
 * 模型持久化不变量：
 * - 工具创建省略 `model` 时继承调用方当前会话模型（并显式写回计划与确认卡）；
 * - 直建/UI 省略 `model` 时持久化为 `null`，运行期每次动态按当前 `defaultTier` 解析；
 * - 显式指定 `model` 时补齐档位并校验可用性（无任何供应商配置时允许先落盘、运行期再按环境解析）。
 */

import type { ModelChoice, ModelSwitchRequest, ReasoningSetting } from '@magic/protocol'
import { effectiveDefaultTier, loadConfig } from '../../state/index.ts'
import { resolveManagedModelSync } from '../../state/agent-models.ts'
import { tierForModel } from '../../state/observation.ts'
import type { Executor } from '../executor-control.ts'
import type {
  ManagerCollaborationSlice,
  ManagerCommandsCapabilities,
  ManagerExecutorsSlice,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type SchedulerModelContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options' | 'store'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'storeClosed'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'sessionEffectiveModel'>>
  & Readonly<Pick<ManagerCommandsCapabilities, 'workerEnvironment'>>
import type { ScheduleModelResolution } from './scheduler-types.ts'

const VALID_MODEL_CHOICES: readonly ModelChoice[] = ['cantrip', 'spell', 'arcane']
const VALID_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'auto', 'minimal'] as const

function validateReasoningInput(raw: unknown): ReasoningSetting {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('model.reasoning 须为对象')
  }
  const obj = raw as Readonly<Record<string, unknown>>
  for (const key of Object.keys(obj)) {
    if (key !== 'mode' && key !== 'level' && key !== 'budgetTokens') {
      throw new Error(`model.reasoning 不接受字段 ${key}`)
    }
  }
  if (obj.mode === 'default' || obj.mode === 'off') {
    if (obj.level !== undefined || obj.budgetTokens !== undefined) {
      throw new Error(`model.reasoning mode=${obj.mode} 时不接受 level/budgetTokens`)
    }
    return { mode: obj.mode }
  }
  if (obj.mode === 'level') {
    if (obj.budgetTokens !== undefined) throw new Error('model.reasoning mode=level 时不接受 budgetTokens')
    if (typeof obj.level !== 'string' || !(VALID_REASONING_LEVELS as readonly string[]).includes(obj.level)) {
      throw new Error(`model.reasoning.level 须为 ${VALID_REASONING_LEVELS.join(' / ')}`)
    }
    return { mode: 'level', level: obj.level as (typeof VALID_REASONING_LEVELS)[number] }
  }
  if (obj.mode === 'budget') {
    if (obj.level !== undefined) throw new Error('model.reasoning mode=budget 时不接受 level')
    if (typeof obj.budgetTokens !== 'number' || !Number.isSafeInteger(obj.budgetTokens) || obj.budgetTokens <= 0) {
      throw new Error('model.reasoning.budgetTokens 须为正整数')
    }
    return { mode: 'budget', budgetTokens: obj.budgetTokens }
  }
  throw new Error('model.reasoning.mode 须为 default / off / level / budget')
}

export function validateModelSwitchInput(model: unknown): ModelSwitchRequest {
  if (typeof model !== 'object' || model === null || Array.isArray(model)) {
    throw new Error('model 须为对象')
  }
  const obj = model as Readonly<Record<string, unknown>>
  for (const key of Object.keys(obj)) {
    if (key !== 'choice' && key !== 'reasoning') {
      throw new Error(`模型选择不接受 ${key}；请选择 Cantrip、Spell 或 Arcane`)
    }
  }
  let choice: ModelChoice | undefined
  if (obj.choice !== undefined) {
    if (typeof obj.choice !== 'string' || !(VALID_MODEL_CHOICES as readonly string[]).includes(obj.choice)) {
      throw new Error('未知模型档位；只能选择 cantrip / spell / arcane')
    }
    choice = obj.choice as ModelChoice
  }
  const reasoning = obj.reasoning === undefined ? undefined : validateReasoningInput(obj.reasoning)
  if (choice === undefined && reasoning === undefined) {
    throw new Error('请选择模型档位，或设置思考等级')
  }
  return {
    ...(choice === undefined ? {} : { choice }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

export type ScheduleModelResolver = {
  readonly defaultTier: () => ModelChoice
  readonly resolveCallerModel: (executor: Executor) => ModelSwitchRequest | undefined
  readonly resolveScheduleModel: (
    model: ModelSwitchRequest | undefined,
    environment?: Readonly<Record<string, string>>,
  ) => ScheduleModelResolution
  readonly normalizeExplicitModel: (
    raw: ModelSwitchRequest,
    resolveFallbackChoice?: () => ModelChoice | undefined,
    environment?: Readonly<Record<string, string>>,
  ) => ModelSwitchRequest
}

export function createScheduleModelResolver(ctx: SchedulerModelContext): ScheduleModelResolver {
  const { store } = ctx

  function loadConfigSafe() {
    try {
      return loadConfig({ magic: ctx.options.magic })
    } catch {
      return undefined
    }
  }

  function defaultTier(): ModelChoice {
    const loaded = loadConfigSafe()
    return effectiveDefaultTier(loaded?.config.defaultTier, loaded?.config.models)
  }

  function resolveCallerModel(executor: Executor): ModelSwitchRequest | undefined {
    const live = executor.run.model
    if (live !== undefined) {
      return {
        choice: live.choice,
        ...(live.reasoning === undefined ? {} : { reasoning: live.reasoning }),
      }
    }
    const session = executor.run.session
    if (session === null || ctx.storeClosed) return undefined
    const effective = ctx.sessionEffectiveModel?.(session)
    if (effective !== undefined) {
      return {
        choice: effective.choice,
        ...(effective.reasoning === undefined ? {} : { reasoning: effective.reasoning }),
      }
    }
    const member = store.collaboration.getMemberBySession(session)
    const summary = store.readSessionSummary(session)
    if (summary?.modelChoice !== undefined) {
      const reasoning = member?.model !== undefined && member.model.choice === summary.modelChoice
        ? member.model.reasoning
        : undefined
      return {
        choice: summary.modelChoice,
        ...(reasoning === undefined ? {} : { reasoning }),
      }
    }
    if (summary?.model !== undefined && summary.modelProvider !== undefined) {
      const loaded = loadConfigSafe()
      const choice = tierForModel(loaded?.config.models, summary.modelProvider, summary.model, loaded?.config.defaultTier)
      const reasoning = member?.model !== undefined
        && member.model.choice === choice
        && member.model.provider === summary.modelProvider
        && member.model.model === summary.model
        ? member.model.reasoning
        : undefined
      return { choice, ...(reasoning === undefined ? {} : { reasoning }) }
    }
    if (member?.model !== undefined) {
      return {
        choice: member.model.choice,
        ...(member.model.reasoning === undefined ? {} : { reasoning: member.model.reasoning }),
      }
    }
    return undefined
  }

  function resolveScheduleModel(
    model: ModelSwitchRequest | undefined,
    environment?: Readonly<Record<string, string>>,
  ): ScheduleModelResolution {
    let emptyProviders = true
    try {
      const loaded = loadConfig({ magic: ctx.options.magic })
      emptyProviders = Object.keys(loaded.config.providers).length === 0
      const normalizedRequest = model === undefined
        ? undefined
        : {
            choice: model.choice ?? effectiveDefaultTier(loaded.config.defaultTier, loaded.config.models),
            ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
          }
      const selection = resolveManagedModelSync({
        magic: ctx.options.magic,
        environment: environment ?? ctx.workerEnvironment?.() ?? {},
        ...(normalizedRequest === undefined ? {} : { model: normalizedRequest }),
        requireApiKey: false,
      })
      return { ok: true, selection }
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
        emptyProviders,
      }
    }
  }

  function normalizeExplicitModel(
    raw: ModelSwitchRequest,
    resolveFallbackChoice?: () => ModelChoice | undefined,
    environment?: Readonly<Record<string, string>>,
  ): ModelSwitchRequest {
    const sanitized = validateModelSwitchInput(raw)
    const normalized: ModelSwitchRequest = {
      choice: sanitized.choice ?? resolveFallbackChoice?.() ?? defaultTier(),
      ...(sanitized.reasoning === undefined ? {} : { reasoning: sanitized.reasoning }),
    }
    const validated = resolveScheduleModel(normalized, environment)
    if (!validated.ok && !validated.emptyProviders) {
      throw new Error(validated.reason)
    }
    return normalized
  }

  return {
    defaultTier,
    resolveCallerModel,
    resolveScheduleModel,
    normalizeExplicitModel,
  }
}
