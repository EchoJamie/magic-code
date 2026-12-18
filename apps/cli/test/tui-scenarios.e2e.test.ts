import { beforeEach, describe, expect, test } from 'bun:test'
import { runScenario, type ScenarioName, type ScenarioResult } from './ui/scenarios.ts'
import { sweepStaleTempDirs, tempDir } from './tmp.ts'

let artifacts: string
beforeEach(() => { sweepStaleTempDirs('magic-ui-test-'); artifacts = tempDir('magic-ui-test-') })
// 产物根不在 afterEach 里清理：失败或超时的帧与步进现场需保留排查；过期清扫在 beforeEach 完成。

async function assertProductScenario(name: ScenarioName): Promise<void> {
  const result = await runScenario(name, { artifacts })
  expect(failureLine(result)).toBeNull()
  expect(result.checks.length).toBeGreaterThan(0)
  const failed = result.checks.filter(check => !check.ok).map(check => `${check.what}：${check.detail}`)
  expect(failed).toEqual([])
  expect(result.runDirs.length).toBeGreaterThan(0)
}

function failureLine(result: ScenarioResult): string | null {
  if (result.ok) return null

  const screen = (result.lastScreen ?? []).join('\n')
  return `${result.name} 挂在「${result.failure?.what}」：${result.failure?.detail}\n最后一眼：\n${screen}`
}

describe('界面产品场景（真实 CLI 与 PTY）', () => {
  test('boot-input-exit · 启动 → 输入 → 清空 → 退出', () => assertProductScenario('boot-input-exit'), 300_000)
  test('drawer-open-close · 抽屉开关 → 状态行退让 → 关闭后全归位', () => assertProductScenario('drawer-open-close'), 300_000)
  test('model-stream-approval · 模型流式输出 → 审批卡 → 同意 → 命令真跑', () => assertProductScenario('model-stream-approval'), 300_000)
  test('mcp-underscore-name · MCP 下划线工具名不丢失', () => assertProductScenario('mcp-underscore-name'), 300_000)
  test('stop-not-rollback · Esc 中止：真跑掉的留库、中断写明、输入立即可用', () => assertProductScenario('stop-not-rollback'), 300_000)
  test('exit-command · /exit 立退不回问、ctrl+c 要按两次', () => assertProductScenario('exit-command'), 300_000)
  test('packed-enter · 多字节键位与提交模式在真实 PTY 中正确解析', () => assertProductScenario('packed-enter'), 300_000)
})
