import { describe, expect, test } from 'bun:test'
import { PERMISSION_GATE_HOOK_ORDER, type HookDiagnostic } from '@magic/agent-core'
import { attachShell, createFauxGateway } from '@magic/faux'
import { eventsOfKind, makeEngineStage } from '../support/faux-stage.ts'

describe('assembly · 会话钩子诊断转发', () => {
  test('onHookDiagnostic 接收扩展钩子 warn 诊断（throw 与非法返回），且不向会话流发射 error 内核事件', async () => {
    const diagnostics: HookDiagnostic[] = []
    const stage = makeEngineStage()
    const assembly = stage.assemble({
      coding: {
        codingSession: () => ({
          tools: [],
          gate: { decide: async () => 'approve' as const },
          toolExtension: {},
          ownNoteCall: () => false,
          promptSections: () => [],
          formatRules: (baseText) => baseText,
          tailBlocks: [],
          registerHooks(hooks) {
            hooks.register('beforeToolCall', {
              id: 'coding.permission-gate',
              tier: 'builtin',
              order: PERMISSION_GATE_HOOK_ORDER,
              run: () => ({ action: 'continue' }),
            })
            hooks.register('beforeModelCall', {
              id: 'ext.throws',
              tier: 'extension',
              order: 1,
              run() {
                throw new Error('extension boom')
              },
            })
            hooks.register('beforeModelCall', {
              id: 'ext.invalid',
              tier: 'extension',
              order: 2,
              run: () => ({ action: 'continue', result: 'not-an-array' as unknown as readonly string[] }),
            })
          },
        }),
      },
      onHookDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic)
      },
      modelGateway: (stamper) => createFauxGateway({ stamper, turns: [{ text: 'ok' }] }),
    })
    const shell = attachShell(assembly.shell)
    try {
      await shell.submit('触发扩展钩子诊断')
      expect(eventsOfKind(shell.events, 'error')).toEqual([])
      expect(diagnostics.map((d) => ({ level: d.level, code: d.code, point: d.point, hookId: d.hookId, tier: d.tier }))).toEqual([
        { level: 'warn', code: 'hook.extension.error', point: 'beforeModelCall', hookId: 'ext.throws', tier: 'extension' },
        { level: 'warn', code: 'hook.extension.invalid', point: 'beforeModelCall', hookId: 'ext.invalid', tier: 'extension' },
      ])
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
      stage.dispose()
    }
  })
})
