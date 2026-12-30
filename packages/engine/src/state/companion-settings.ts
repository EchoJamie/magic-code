import { ConfigError, sanitizePreferences, type CompanionResult, type CompanionSettings, type MagicHome } from '@magic/protocol'
import type { CodingOrInjection } from '../coding-defaults.ts'
import { createSettings } from './settings.ts'
import { configStamp } from './fingerprint.ts'
import { loadPreferences } from './preferences.ts'
import { createWorkEnvironment } from './work-environment.ts'

export async function companionSettings(
  magic: MagicHome,
  message: CompanionSettings,
  environment: Readonly<Record<string, string | undefined>>,
  coding?: CodingOrInjection,
  clientPreferences = false,
): Promise<Omit<CompanionResult, 't' | 'request'>> {
  const network = createWorkEnvironment(environment)
  try {
    const settings = createSettings({ magic, environment, fetch: network.fetch, coding })
    if (message.t === 'companion.settings.search') return await settings.searchModelsDev(message.query)
    let note: string | undefined
    if (message.t === 'companion.settings.apply') {
      if ((message.action.type === 'prefs.set') !== clientPreferences) throw new Error('客户端偏好仅在本机修改')
      note = await settings.apply(message.action, message.stamp)
    }
    if (clientPreferences) {
      const { preferences, stamp: preferencesStamp } = loadPreferences({ magic })
      return { note, preferencesStamp, preferences: sanitizePreferences(preferences, environment) }
    }
    return { note, snapshot: await settings.read() }
  } catch (error) {
    // 配置未通过解析时只暴露修正所需的路径与版本，不回显含凭据的原文。
    if (!clientPreferences && error instanceof ConfigError) {
      return { error: error.message, snapshot: {
        configPath: error.path, base: magic.base, stamp: configStamp(error.path),
        configuration: {}, catalog: [], vendors: [], sources: [],
      } }
    }
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    await network.close()
  }
}
