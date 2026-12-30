import type { MagicConfig, ModelChoice } from '@magic/protocol'

/** 未显式配置 `defaultTier` 时的统一兜底优先级：主力档 `spell` → `arcane` → `cantrip`。 */
export const FALLBACK_TIER_ORDER: readonly ModelChoice[] = ['spell', 'arcane', 'cantrip']

/**
 * 在未指定 `defaultTier` 时选择兜底档位：优先 `spell`，其次 `arcane`，最后 `cantrip`；
 * 当仅配置单个档位时回退到该已配置档位，三档均空时返回 `'spell'`。
 */
export function fallbackTier(configuredModels?: MagicConfig['models']): ModelChoice {
  if (configuredModels !== undefined) {
    for (const tier of FALLBACK_TIER_ORDER) {
      if (configuredModels[tier] !== undefined) return tier
    }
  }
  return 'spell'
}

/** 统一解析有效默认档位：优先显式 `defaultTier`，缺省走 `fallbackTier(configuredModels)`。 */
export function effectiveDefaultTier(
  defaultTier: ModelChoice | undefined,
  configuredModels?: MagicConfig['models'],
): ModelChoice {
  return defaultTier ?? fallbackTier(configuredModels)
}
