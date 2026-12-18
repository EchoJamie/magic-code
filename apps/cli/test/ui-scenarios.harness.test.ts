import { beforeEach, describe, expect, test } from 'bun:test'
import { HARNESS_SCENARIOS, runScenario, type ScenarioResult } from './ui/scenarios.ts'
import { sweepStaleTempDirs, tempDir } from './tmp.ts'

let artifacts: string
beforeEach(() => { sweepStaleTempDirs('magic-ui-harness-'); artifacts = tempDir('magic-ui-harness-') })

function failureLine(result: ScenarioResult): string | null {
  if (result.ok) return null

  const screen = (result.lastScreen ?? []).join('\n')
  return `${result.name} 挂在「${result.failure?.what}」：${result.failure?.detail}\n最后一眼：\n${screen}`
}

describe('UI 验收夹具自检场景', () => {
  for (const scenario of HARNESS_SCENARIOS) {
    test(`${scenario.name} · ${scenario.title}`, async () => {
      const result = await runScenario(scenario.name, { artifacts })
      expect(failureLine(result)).toBeNull()
      expect(result.checks.length).toBeGreaterThan(0)
      const failed = result.checks.filter(check => !check.ok).map(check => `${check.what}：${check.detail}`)
      expect(failed).toEqual([])
      expect(result.runDirs.length).toBeGreaterThan(0)
    }, 300_000)
  }
})
