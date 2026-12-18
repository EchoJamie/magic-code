import { describe, expect, test } from 'bun:test'
import { BREATH_MS } from '../src/motion.ts'
import { event, TEST_AT } from './events.ts'
import { createStage, showScreen } from './screen.ts'

// U125 替换思考标签、局部计时与呼吸；工具及计划动效仍由各自规格测试覆盖。
describe('思考块 · 静态细竖线', () => {
  for (const style of ['starburst', 'off'] as const) {
    test(`流式与收束均静态，动效风格=${style}`, async () => {
      const stage = createStage({ spinnerStyle: style })
      stage.feed([event('model.delta', { channel: 'thinking', text: '先想一下。\n再想一下。' }, { id: 10 })])
      const colors = []
      for (const at of [0, BREATH_MS / 2, BREATH_MS, BREATH_MS * 2]) {
        stage.at(TEST_AT + 10 + at)
        const frame = await stage.screen({ columns: 100, rows: 40 })
        const line = frame.rowOf('∴ Thinking…')
        colors.push(frame.cellsOf(line)[2]?.fg)
        expect(frame.textAt(line).trim()).toBe(`∴ Thinking… ${Math.floor(at / 1000)}s`)
        expect(frame.has('先想一下。')).toBe(false)
      }
      expect(new Set(colors).size).toBe(1)
      stage.feed([event('model.delta', { channel: 'text', text: '回答。' }, { id: 20 })])
      const full = await showScreen(stage.shell.getView())
      expect(full.has('│ 先想一下。')).toBe(true)
      expect(full.has('│ 再想一下。')).toBe(true)
      stage.shell.dispose()
    })
  }
})
