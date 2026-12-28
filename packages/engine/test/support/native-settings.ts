import { join } from 'node:path'
import type { CompanionResult, CompanionSettings, SettingsAction } from '@magic/protocol'

export const nativeModelsDevCatalog = {
  deepseek: {
    api: 'https://api.deepseek.com',
    models: {
      'deepseek-flash': {
        id: 'deepseek-flash',
        reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }],
      },
    },
  },
  'minimax-cn': {
    api: 'https://api.minimax.cn/anthropic/v1',
    models: {
      'MiniMax-M3.1-Flash': {
        id: 'MiniMax-M3.1-Flash',
        limit: { context: 1_000_000, output: 512_000 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        tool_call: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
      },
    },
  },
}

export async function runOfflineSettings(
  input: { home: string; action?: SettingsAction; stamp?: string | null; preferences?: boolean; query?: string },
  environment: Readonly<Record<string, string | undefined>> = {},
): Promise<CompanionResult> {
  const { home, stamp, action, query } = input
  const request = crypto.randomUUID()
  const message: CompanionSettings = action
    ? { t: 'companion.settings.apply', request, stamp: stamp ?? null, action }
    : query !== undefined
      ? { t: 'companion.settings.search', request, query }
      : { t: 'companion.settings.read', request }
  const args = [process.execPath, join(import.meta.dir, '../../../../apps/engine/src/engine.ts'), 'settings', '--home', home, '--stdin']
  if (input.preferences || action?.type === 'prefs.set') args.push('--preferences')
  const child = Bun.spawn(args, {
    env: { HOME: home, PATH: process.env.PATH, ...environment },
    stdin: new Blob([JSON.stringify(message)]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (!stdout) throw new Error(stderr)
  const result = JSON.parse(stdout) as CompanionResult
  if (code !== (result.error ? 1 : 0) || result.t !== 'companion.result' || result.request !== request) throw new Error('设置进程返回无效')
  return result
}
