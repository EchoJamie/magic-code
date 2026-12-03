/**
 * 规格即测试 · **状态行可配**（U112）——入口走 `/config`，挑格 ＋ 顺序 ＋ 上色开关。
 *
 * 出处：设计 · 终端交互「状态行可配置：给一列可选项，不给脚本」（2026-10-01 用户定 · 参照 Codex）：
 * 一条**具名项**的清单——用户挑**哪几格、什么顺序**，另有一个**上色开关**；
 * **某项当时不可用就整格省掉**；**默认给一条**；**配置入口走既有 `/config`**；
 * ⛔ **不做**「跑一条命令、把会话 JSON 喂给它」那种。
 *
 * 这一层测**键位语义与视图**（不起 Ink）——那一屏画出来是什么样由 `motion.test.ts`
 * 那一头（真终端）量。两半合起来才是完整的那一条。
 */

import { describe, expect, test } from 'bun:test'
import type { Command, SpinnerStyle } from '@magic/contracts'
import type { PickerRow } from '../src/view.ts'
import { event } from './events.ts'
import { createStage } from './screen.ts'
import type { Stage } from './screen.ts'

const ROOT = '/home/echo/ns/proj'

/** 开 `/config` 那一屏（三份读数一次喂齐——与真内核同形）。 */
function openConfig(over: { readonly statusLine?: { cells: readonly string[]; color?: boolean } } = {}): Stage {
  const stage = createStage({
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    statusLine: over.statusLine as never,
  })
  stage.type('/config ')
  stage.press({ kind: 'enter' })
  stage.feed([
    event('model.catalog', {
      entries: [{ provider: 'minimax', name: '个人版', cache: { snapshot: { provider: 'minimax', scope: 'fixture', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } }, }],
      current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'minimax', model: 'MiniMax-M3' },
    }),
    event('mcp.catalog', { servers: [] }),
    event('web.state', { provider: 'deepseek-web' }),
  ])

  return stage
}

/** 这一屏此刻铺着的行。 */
function rowsOf(stage: Stage): readonly PickerRow[] {
  const dock = stage.shell.getView().dock

  return dock.kind === 'picker' ? dock.picker.rows : []
}

/** 这一屏此刻指着第几行。 */
function atOf(stage: Stage): number {
  const dock = stage.shell.getView().dock

  return dock.kind === 'picker' ? dock.picker.selected : -1
}

/** 走到某一格上并按下去（按名字找——不按序号写死）。 */
function enter(stage: Stage, name: string): void {
  const rows = rowsOf(stage)
  const at = rows.findIndex((row) => row.label.trim() === name)
  expect(at, `这一屏上没有「${name}」这一行`).toBeGreaterThan(-1)

  // 从当前焦点走（`down` 是环绕的，故先把差额算成「往下走几步」）
  while (atOf(stage) !== at) stage.press({ kind: 'down' })
  stage.press({ kind: 'enter' })
}

/** 这一次发出去的 `prefs.set`（没有就 `undefined`）。 */
function sent(stage: Stage): Extract<Command, { type: 'prefs.set' }> | undefined {
  return stage
    .commands()
    .filter((one): one is Extract<Command, { type: 'prefs.set' }> => one.type === 'prefs.set')
    .at(-1)
}

/** 此刻那两格在视图里的样子。 */
function prefsOf(stage: Stage): { readonly cells: readonly string[]; readonly color: boolean; readonly style: SpinnerStyle } {
  const view = stage.shell.getView()

  return {
    cells: view.statusLine?.cells ?? [],
    color: view.statusLine?.color !== false,
    style: view.spinnerStyle,
  }
}

describe('状态行可配 · 入口走 /config', () => {
  test('`/config` 里的行：主题与明暗拆开、动效图标换掉「减少动效」——没配过时那一行**明写「默认」**', () => {
    const stage = openConfig()

    expect(rowsOf(stage).map((row) => row.label.trim())).toEqual([
      '模型与连接',
      '外部工具',
      '网页查询与搜索',
      '状态行',
      '动效图标',
      '本轮耗时',
      '数据目录与工作区根',
      '主题',
      '明暗',
      // 实验性功能那一组（D75）——组头是渲染层的 `group`，这里只列那一项
      '语音输入',
    ])
    // **明写「默认」**：「你没配」与「你配的正好等于默认」在这一格上分得开
    expect(rowsOf(stage).find((row) => row.label.trim() === '状态行')?.meta).toBe('默认 · 会话名 · 分支 · 模型 · 上下文占用 · Enter 进入')
    expect(rowsOf(stage).find((row) => row.label.trim() === '动效图标')?.meta).toBe('星芒 · Enter 切换')
    expect(rowsOf(stage).find((row) => row.label.trim() === '主题')?.meta).toBe('Crisp Obsidian · Enter 切换')
    expect(rowsOf(stage).find((row) => row.label.trim() === '明暗')?.meta).toBe('Auto · Enter 切换')
  })

  /**
   * **实验性功能 › 语音输入**（D75）——一按就发 `prefs.set`，**生效以回话为准**。
   *
   * 这一条量三件：缺省关 · 按一下只发「语音」这一格（不夹带别的） · 回话落定后屏上跟着变
   * 且抽屉不关。真正的起停（监听器与 `?1004h`）在 `run.ts`，由那里按同一个读数走。
   */
  test('「语音输入」：缺省关，按一下发 `prefs.set`；回话落定后那一格变「已开 · 仅 Ghostty」', () => {
    const stage = openConfig()

    expect(stage.shell.getView().voiceEnabled).toBe(false)
    expect(rowsOf(stage).find((row) => row.value === 'voice')?.meta).toBe('已关 · 仅 Ghostty · Enter 切换')

    enter(stage, '语音输入')
    expect(sent(stage)).toEqual({ type: 'prefs.set', voice: true } as never)

    // **回话之前不动**（不能把提前回显当保存成功）
    expect(stage.shell.getView().voiceEnabled).toBe(false)
    stage.feed([event('prefs.state', { voice: true, spinnerStyle: 'starburst' })])
    expect(stage.shell.getView().voiceEnabled).toBe(true)
    expect(rowsOf(stage).find((row) => row.value === 'voice')?.meta).toBe('已开 · 仅 Ghostty · Enter 切换')
    // 抽屉不关：接着还能勾别的
    expect(stage.shell.getView().dock.kind).toBe('picker')

    // 再按一下＝关
    enter(stage, '语音输入')
    expect(sent(stage)).toEqual({ type: 'prefs.set', voice: false } as never)
    stage.feed([event('prefs.state', { voice: false, spinnerStyle: 'starburst' })])
    expect(stage.shell.getView().voiceEnabled).toBe(false)
  })

  test('选定「状态行」⇒ 进它自己那一屏：六格 ＋ 上色开关；**锚不在这张表里**', () => {
    const stage = openConfig()
    enter(stage, '状态行')

    const rows = rowsOf(stage)

    expect(rows.map((row) => row.label.trim())).toEqual(['会话名', '分支', '模型', '思考档', '上下文占用', '工作区', '颜色'])
    // **锚那两格不在这一屏**（运行状态 · 全放行）——挑不了的东西摆进可选项清单就是骗人
    expect(rows.some((row) => row.label.includes('工作中'))).toBe(false)
    expect(rows.some((row) => row.label.includes('全放行'))).toBe(false)
    // 默认那条在屏上标着「已放上 · 第 N 格」（顺序＝挑的先后）
    expect(rows.find((row) => row.label.trim() === '会话名')?.meta).toBe('已放上 · 第 1 格')
    expect(rows.find((row) => row.label.trim() === '分支')?.meta).toBe('已放上 · 第 2 格')
    expect(rows.find((row) => row.label.trim() === '模型')?.meta).toBe('已放上 · 第 3 格')
    expect(rows.find((row) => row.label.trim() === '上下文占用')?.meta).toBe('已放上 · 第 4 格')
    expect(rows.find((row) => row.label.trim() === '思考档')?.meta).toBe('未放上')
  })

  test('回车＝放上／拿下；**顺序＝放上的先后**；每一次都发一条 `prefs.set`', () => {
    const stage = openConfig()
    enter(stage, '状态行')

    enter(stage, '工作区')
    expect(sent(stage)?.statusLine?.cells).toEqual(['session', 'branch', 'model', 'context', 'workspace'])
    expect(rowsOf(stage).find((row) => row.label.trim() === '工作区')?.meta).not.toBe('已放上 · 第 5 格')
    stage.feed([event('prefs.state', { statusLine: sent(stage)!.statusLine!, spinnerStyle: 'starburst' })])
    expect(rowsOf(stage).find((row) => row.label.trim() === '工作区')?.meta).toBe('已放上 · 第 5 格')

    enter(stage, '上下文占用')
    expect(sent(stage)?.statusLine?.cells).toEqual(['session', 'branch', 'model', 'workspace'])
    stage.feed([event('prefs.state', { statusLine: sent(stage)!.statusLine!, spinnerStyle: 'starburst' })])
    // 拿掉一格 ⇒ 后面那几格**跟着前移**
    expect(rowsOf(stage).find((row) => row.label.trim() === '工作区')?.meta).toBe('已放上 · 第 4 格')
    // **抽屉不关**（连勾几格是常态）
    expect(stage.shell.getView().dock.kind).toBe('picker')
  })

  test('**上色开关**（末行常驻）：回车即切，发的是 `color` 那一位', () => {
    const stage = openConfig()
    enter(stage, '状态行')

    enter(stage, '颜色')

    expect(sent(stage)?.statusLine?.color).toBe(false)
    expect(rowsOf(stage).find((row) => row.label.trim() === '颜色')?.meta).toBe('已开')
    stage.feed([event('prefs.state', { statusLine: sent(stage)!.statusLine!, spinnerStyle: 'starburst' })])
    expect(rowsOf(stage).find((row) => row.label.trim() === '颜色')?.meta).toBe('已关')
  })

  test('「动效图标」那一行：回车**循环四档**（星芒 → 点阵 → 呼吸 → 无），发的是 `motionStyle`', () => {
    const stage = openConfig()
    enter(stage, '动效图标')

    // 缺省星芒（动效默认提供）——第一下切到点阵，再两下到「无动效」
    expect(sent(stage)).toEqual({ type: 'prefs.set', motionStyle: 'dots' } as never)
    expect(prefsOf(stage).style).toBe('starburst')
    stage.feed([event('prefs.state', { spinnerStyle: 'dots' })])
    expect(prefsOf(stage).style).toBe('dots')
    // 那一行当场跟着换（还留在 `/config` 这一屏上）
    expect(rowsOf(stage).find((row) => row.label.trim() === '动效图标')?.meta).toBe('点阵 · Enter 切换')

    enter(stage, '动效图标')
    expect(sent(stage)).toEqual({ type: 'prefs.set', motionStyle: 'breathe' } as never)
    stage.feed([event('prefs.state', { spinnerStyle: 'breathe' })])
    enter(stage, '动效图标')
    expect(sent(stage)).toEqual({ type: 'prefs.set', motionStyle: 'off' } as never)
    stage.feed([event('prefs.state', { spinnerStyle: 'off' })])
    expect(rowsOf(stage).find((row) => row.label.trim() === '动效图标')?.meta).toBe('无动效 · Enter 切换')
  })

  /**
   * **回话是权威的**——写不成时把屏上那两格**摆回真的样子**（不是把用户刚点的当成成了），
   * 并留一行回执。这是那一趟写盘唯一看得见的地方：静默吞掉是最难查的那一形。
   */
  test('`prefs.state` 回来 ⇒ **以回话为准**落定那两格 ＋ 落一行回执', () => {
    const stage = openConfig()
    enter(stage, '动效图标')

    // 内核说：没写成（配置文件被外面改过那类），此刻盘上那两格是「什么都没配」
    stage.feed([event('prefs.state', { spinnerStyle: 'starburst', note: '动效图标没改成——配置文件在这一趟之后被改过' })])

    expect(prefsOf(stage).style).toBe('starburst') // 摆回真的样子（用户点的是下一档）
    expect(rowsOf(stage).find((row) => row.label.trim() === '动效图标')?.meta).toBe('星芒 · Enter 切换')
    expect(stage.shell.getView().settled.at(-1)).toMatchObject({ kind: 'receipt' })
  })

  test('配过之后再开 `/config`：那一行报的是**配的那一份**（不再写「默认」）', () => {
    const stage = openConfig({ statusLine: { cells: ['model', 'session'] } })

    expect(rowsOf(stage).find((row) => row.label.trim() === '状态行')?.meta).toBe('模型 · 会话名 · Enter 进入')
  })
})


test('本轮耗时沿 prefs 回执切换，保存失败保持原口径', () => {
  const stage = openConfig()
  enter(stage, '本轮耗时')
  expect(sent(stage)).toEqual({ type: 'prefs.set', turnDuration: 'active' })
  expect(stage.shell.getView().turnDuration).toBe('elapsed')
  stage.feed([event('prefs.state', { turnDuration: 'elapsed', note: '保存失败' })])
  expect(stage.shell.getView().turnDuration).toBe('elapsed')
  enter(stage, '本轮耗时')
  stage.feed([event('prefs.state', { turnDuration: 'active' })])
  expect(rowsOf(stage).find(row => row.value === 'turnDuration')?.meta).toBe('扣除等待用户 · Enter 切换')
  enter(stage, '本轮耗时')
  expect(sent(stage)).toEqual({ type: 'prefs.set', turnDuration: 'elapsed' })
  stage.shell.dispose()
})


test('配置读数按种类到齐，重复回话不提前开屏、不关闭配置', () => {
  const stage = createStage()
  stage.type('/config '); stage.press({kind:'enter'})
  const mcp = event('mcp.catalog', {servers:[]})
  stage.feed([event('model.catalog',{entries:[]}), mcp, mcp])
  expect(stage.shell.getView().dock.kind).toBe('input')
  stage.feed([event('web.state',{})])
  expect(stage.shell.getView().dock.kind).toBe('picker')
  expect(rowsOf(stage).some(row=>row.value==='turnDuration')).toBe(true)
  stage.feed([mcp])
  expect(rowsOf(stage).some(row=>row.value==='turnDuration')).toBe(true)
  stage.shell.dispose()
})
