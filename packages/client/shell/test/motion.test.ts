/**
 * 规格即测试 · **符号 ＋ 动效（一套）＋ 状态行可配**（U112）。
 *
 * 出处：设计 · 终端交互「符号 ＋ 动效：一套」（含取字准则、逐条取舍、字形白名单、三条例）
 * 与「状态行可配置：给一列可选项，不给脚本」。
 *
 * ## 这一层量的是「屏」，不是「视图对象」
 *
 * 那两节写的全是**用户看得见的东西**：「助手正文去记号」「`▸ ✓ 名(参数)`」「状态格分形状」
 * 「进行中在动、成/败定住」——这些话在视图对象里一个字都读不出来。故走真链路真终端
 * （`createStage` → `AppView` → Ink → `@xterm/headless` → 屏幕矩阵 ＋ 每格的色），
 * 与 `log-presentation.test.ts` / `sessions.test.ts` 同一套取景。
 *
 * ## 骨架（三条例 · 设计原文）
 *
 * ① **表示「正在发生」的那一行/那一位可以动**（2026-10-01 口径说准：工具行那一位 ·
 * 思考行 · 状态格 · 计划步这四处；**身份符号 `›` `▸` `⋯` `│` 永不动**）；
 * ② **「动 → 静」就是完成信号**；③ **一切动效
 * 可停**（减少动效 · 不可见/等答/错误/空闲 ⇒ 停），**不用闪烁**，**不为动效新增第二个
 * 常驻计时器**。
 */

import { describe, expect, test } from 'bun:test'
import { resolveTheme, SYMBOLS } from '../src/theme/tokens.ts'
import { spinnerFrameAt } from '../src/ui/primitives/Spinner.tsx'
import { BREATH_MS, PULSE_MS, breathColor, breathOf, pulseOf } from '../src/motion.ts'
import { event } from './events.ts'
import { createStage } from './screen.ts'
import type { Frame } from './screen.ts'
import { collaborationFixture } from './work-graph-fixture.ts'

const AT = 1_700_000_000_000

/** 取景那一屏多大——工具行折行与状态行降级都跟它有关。 */
const SCREEN = { columns: 100, rows: 40 } as const

/** 起一个壳（空手——这一层多数用例只要一个能画的地方）。 */
function live() {
  return createStage()
}

/** 一次工具调用的两条事件（发起 ＋ 结果）——`result` 不给就不落地（跑动着）。 */
function toolCall(
  name: string,
  args: Readonly<Record<string, unknown>>,
  result?: { readonly ok: boolean; readonly text: string },
) {
  const call = event('tool.call', { name, args }, { id: 71 })

  return result === undefined
    ? [call]
    : [
        call,
        event('tool.result', { call: 71, ok: result.ok, output: { text: result.text } }, { id: 72 }),
      ]
}

/** 一条行的**色**（那一格吃的是什么色）——`null` ＝ 默认色。 */
function fgAt(frame: Frame, row: number, column: number): string | null {
  return frame.cellsOf(row)[column]?.fg ?? null
}

/**
 * 一位成员挂着待批——协作状态行进「等你定夺」。
 *
 * U129 之后「等你定夺」只从协作待批来（单次调用的审批卡已移除）；这里量的是**状态格**
 * 的形状与动效，与审批从哪里来无关。
 */
function waitingView() {
  return event('collaboration.view', {
    ...collaborationFixture,
    members: collaborationFixture.members.map((member, index) =>
      index === 1
        ? {
            ...member,
            member: { ...member.member, state: 'waiting', lastError: '等待确认' },
            runtime: undefined,
            merged: { state: 'waiting', reason: '等待确认' },
          }
        : member,
    ),
  })
}

// ══ 一 · 记号：身份与状态两维 ═════════════════════════════════════════

const theme = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

describe('记号 · 身份与状态两维', () => {
  test('助手正文**去记号**：`⏺` 不上屏，正文**顶格**（首行与续行都在同一条线上）', async () => {
    const stage = live()
    stage.feed([event('model.delta', { channel: 'text', text: '第一行的话\n第二行的话' })])

    const frame = await stage.screen()

    expect(frame.has('⏺')).toBe(false)
    expect(frame.cellsOf(frame.rowOf('第一行的话'))[2]?.text).toBe('第')
    expect(frame.cellsOf(frame.rowOf('第二行的话'))[2]?.text).toBe('第')
  })

  test('工具行＝`● 工具名(关键参数)` + `  ⎿  摘要`；**不贴原始 JSON**', async () => {
    const stage = live()
    stage.feed(toolCall('exec', { cmd: 'ls -la' }, { ok: true, text: '14 项' }))

    const frame = await stage.screen(SCREEN)
    const row = frame.rowOf('● exec(ls -la)')
    const cells = frame.cellsOf(row)

    expect(cells[0]?.text).toBe(' ')
    expect(cells[2]).toMatchObject({ text: SYMBOLS.dot, fg: theme.semantic.ok!.toLowerCase() })
    expect(cells[3]?.text).toBe(' ')
    expect(cells[4]?.text).toBe('e')
    expect(frame.has('⎿  14 项')).toBe(true)
    expect(frame.has('{"')).toBe(false)
    expect(frame.has('"cmd"')).toBe(false)
  })

  test('字形字典与禁用符号检查：`⏺` `⟳` `✘` `⚙` 不上屏', async () => {
    const stage = live()
    stage.feed([
      ...toolCall('exec', { cmd: 'echo hi' }, { ok: true, text: 'hi' }),
      event('model.delta', { channel: 'text', text: '说完了。' }),
    ])

    const frame = await stage.screen()

    for (const banned of ['⏺', '⟳', '✘', '⚙']) expect(frame.has(banned)).toBe(false)
    expect(frame.has(SYMBOLS.tree)).toBe(true)
    expect(SYMBOLS.spinnerFrames).toEqual(['·', '✢', '✳', '✶', '✳', '✢'])
  })
})

describe('I5 单一动效源 · ActivityBar 舒缓星芒 & 动效风格档', () => {
  test('运行中的工具行本身完全静态（I5：不加第二个计时器/呼吸动画）', async () => {
    const stage = live()
    stage.feed(toolCall('exec', { cmd: 'sleep 9' }))

    const shades: string[] = []
    for (const phase of [0, BREATH_MS / 4, BREATH_MS / 2]) {
      stage.at(AT + 71 + phase)
      const frame = await stage.screen(SCREEN)
      shades.push(fgAt(frame, frame.rowOf('● exec(sleep 9)'), 2) ?? '')
    }

    expect(new Set(shades).size).toBe(1)
    expect(shades[0]).toBe(theme.accent.brand!.toLowerCase())
  })

  test('状态格**分形状与语义词**：Working `●` · Waiting `◆`（无色也分得出）', async () => {
    const working = live()
    working.feed([event('turn.start', {}, { id: 90 })])
    const asked = await working.screen()
    expect(asked.statusLine).toContain(`${SYMBOLS.dot} Working`)

    const waiting = live()
    waiting.feed([waitingView()])
    const held = await waiting.screen()
    expect(held.statusLine).toContain(`${SYMBOLS.attention} Waiting`)
    expect(held.statusLine).not.toContain(`${SYMBOLS.dot} Waiting`)
  })

  test('ActivityBar 星芒 220ms 舒缓循环；`breathe` 定住为 `●`，仍保整秒可读耗时', async () => {
    const frames = [0, 220, 440, 660].map((t) => spinnerFrameAt(t, 'starburst', false))
    expect(frames).toEqual(['·', '✢', '✳', '✶'])
    expect(spinnerFrameAt(220, 'starburst', true)).toBe('●')

    const stage = createStage({ spinnerStyle: 'off' })
    stage.feed([
      event('turn.start', {}, { id: 70 }),
      event('tool.call', { name: 'exec', args: { cmd: 'sleep 9' } }, { id: 71 }),
    ])

    stage.at(AT + 71 + 1_400)
    const later = await stage.screen(SCREEN)
    expect(later.has('1s')).toBe(true)
    expect(later.has('●')).toBe(true)
  })
})

// ══ 三 · 纯函数那几件（亮度从哪儿来）══════════════════════════════════

describe('动效 · 纯函数（可重放）', () => {
  test('呼吸是**三角波**：两端最暗、中点最亮，且一轮正好 `BREATH_MS`', () => {
    expect(breathOf(0)).toBe(0)
    expect(breathOf(BREATH_MS / 2)).toBe(1)
    expect(breathOf(BREATH_MS)).toBe(0)
    // 负的「此刻」（钟回拨过）也走得通——取模那条不能漏
    expect(breathOf(-BREATH_MS / 2)).toBe(1)
  })

  test('脉冲**单调升、走完定住**（不闪烁、不回摆）', () => {
    expect(pulseOf(AT, AT)).toBe(0)
    expect(pulseOf(AT, AT + PULSE_MS / 2)).toBeGreaterThan(0)
    expect(pulseOf(AT, AT + PULSE_MS)).toBe(1)
    expect(pulseOf(AT, AT + PULSE_MS * 5)).toBe(1)
  })

  test('亮度 1 ＝**原色本身**（不是「差不多」——不然进行中与已完成在色上就对不齐）', () => {
    expect(breathColor('#98c379', 1)).toBe('#98c379')
    // 暗端仍在（「轻微」，不熄灭）
    expect(breathColor('#98c379', 0)).not.toBe('#000000')
  })
})
