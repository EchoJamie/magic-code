/** 验证配置列表、筛选、取消和子菜单，以及当前值的终端呈现。 */

import { describe, expect, test } from 'bun:test'
import stringWidth from 'string-width'
import type { EventDataOf, ModelCatalogRow, ModelInfoRead, ModelSelectionRef } from '@magic/protocol'
import {
  HINT_IDLE,
  HINT_PICKER,
  HINT_PICKER_CONFIG,
} from '../src/view.ts'
import {
  configRows,
} from '../src/boards/settings/config.ts'
import { createStage } from './screen.ts'
import type { Stage } from './screen.ts'
import { event } from './events.ts'

const HOME = '/home/echo'
const DATA_DIR = `${HOME}/.magic`
const ROOT = `${HOME}/ns/proj`

const ENTER = { kind: 'enter' } as const
const ESC = { kind: 'escape' } as const
const DOWN = { kind: 'down' } as const
const LEFT = { kind: 'left' } as const
const BACKSPACE = { kind: 'backspace' } as const

/** 起一台取景台——`/config` 第 4 行那三件（数据目录 · 家目录 · 工作区根）由入参给。 */
function live(roots: readonly string[] = [ROOT]): Stage {
  return createStage({ dataDir: DATA_DIR, home: HOME, workspaceRoots: roots })
}

// —— 三份读数（内核那一边的产物，用例里得有人代发）——

function cacheOf(ids: readonly { readonly id: string; readonly name?: string }[]): ModelInfoRead {
  return {
    snapshot: {
      provider: 'x',
      scope: 'minimax|cn',
      fetchedAt: 1_700_000_000_000,
      models: ids.map((one) => (one.name === undefined ? { id: one.id } : one)),
    },
  }
}

/** 两条连接、各一个模型——「模型与连接」那一格要的是**此刻走哪一条**。 */
const ENTRIES: readonly ModelCatalogRow[] = [
  {
    provider: 'minimax',
    name: '个人版',

    cache: cacheOf([{ id: 'MiniMax-M3', name: 'MiniMax-M3' }]),
  },
  {
    provider: 'deepseek',
    name: '深度求索',

    cache: cacheOf([{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]),
  },
]

const CURRENT: ModelSelectionRef = { protocol: 'chat-completions' as const, endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'minimax', model: 'MiniMax-M3' }

const MCP: EventDataOf['mcp.catalog'] = {
  servers: [
    { server: 'files', transport: 'stdio', state: { status: 'available' }, tools: ['read'], rejected: [] },
  ],
}

const WEB: EventDataOf['web.state'] = {
  provider: 'deepseek',
  cantrip: { provider: 'deepseek', model: 'deepseek-chat' },
}

/** 开那一屏：打 `/config` ＋ 回车 → 内核回三份读数。 */
function open(
  stage: Stage,
  over: {
    readonly entries?: readonly ModelCatalogRow[]
    readonly current?: ModelSelectionRef | null
    /** 「取网页用的模型」那一格——不给＝**还没配**（答复上不给这一位）。 */
    readonly mcp?: EventDataOf['mcp.catalog']
    readonly web?: EventDataOf['web.state']
  } = {},
): void {
  stage.type('/config ')
  stage.press(ENTER)
  stage.feed([
    event('model.catalog', {
      entries: over.entries ?? ENTRIES,
      ...(over.current === undefined
        ? { current: CURRENT }
        : over.current === null
          ? {}
          : { current: over.current }),
    }),
    event('mcp.catalog', over.mcp ?? MCP),
    event('web.state', over.web ?? WEB),
  ])
}

/** 此刻开着的那扇抽屉（没开着就是 `undefined`）。 */
function pickerOf(stage: Stage) {
  const dock = stage.shell.getView().dock
  return dock.kind === 'picker' ? dock.picker : undefined
}

/**
 * 记录区里那几行字（去掉启动字标那一块——它不是这一屏说的话）。
 *
 * 三种行各写各的：纯输出是 `lines`（一块，`/status` 那种）、回执是 `text`、其余（会话内容）
 * 不在这几条判据里。照旧**一行一行读**——这一屏要判的正是「用户看得见的那几行是什么」。
 */
function rowsOf(stage: Stage): readonly string[] {
  const view = stage.shell.getView()

  return [...view.settled, ...view.rows]
    .filter((row) => row.kind !== 'banner')
    .flatMap((row) =>
      row.kind === 'output' ? row.lines : 'text' in row ? [row.text] : [],
    )
}

/** 抽屉里那一列名称（**去掉补齐用的全角空格**）。 */
function labelsOf(stage: Stage): readonly string[] {
  const picker = stage.shell.getView()
  const dock = picker.dock
  return dock.kind === 'picker' ? dock.picker.rows.map((row) => row.label.trim()) : []
}

/** 某一项那一格（当前值）——按名称找。 */
function valueOf(stage: Stage, name: string): string | undefined {
  const dock = stage.shell.getView().dock
  if (dock.kind !== 'picker') return undefined

  return dock.picker.rows.find((row) => row.label.trim() === name)?.meta
}

const hintOf = (stage: Stage): string | undefined => {
  const dock = stage.shell.getView().dock
  return dock.kind === 'picker' ? dock.picker.hint : undefined
}

const draftOf = (stage: Stage): string => stage.shell.getView().draft
const statusHintOf = (stage: Stage): string => stage.shell.getView().status.hint

// ══ 一 · 开屏 ═════════════════════════════════════════════════════════

describe('`/config` · 开屏', () => {
  test('一次问三份读数（连接 · 外部工具 · 网页服务）；**齐了才开屏**', () => {
    const stage = live()
    stage.type('/config ')
    stage.press(ENTER)

    // ⚠️ 头一条是打 `/` 那一下的技能目录查询（输入行候选要它）——与这一屏无关
    expect(stage.commands()).toEqual([{ type: 'skills.list' }, {"local":true,ref:expect.any(String),"refs":[],"text":"/config ","type":"input.submit"}, { type: 'model.list' }, { type: 'mcp.list' }, { type: 'web.list' }])

    // 来一份：还差几份 ⇒ **不开**（少问一份，那一格就只能写「还没问到」，而「一眼看全」
    // 正是这一屏存在的理由），记录区也一个字都不进
    stage.feed([event('model.catalog', { entries: ENTRIES, current: CURRENT })])
    expect(pickerOf(stage)).toBeUndefined()
    expect(rowsOf(stage)).toEqual(['/config '])

    stage.feed([event('mcp.catalog', MCP)])
    expect(pickerOf(stage)).toBeUndefined()

    // 三份齐了才开
    stage.feed([event('web.state', WEB)])
    expect(labelsOf(stage)).toEqual([
      '模型与连接',
      '外部工具',
      '网页查询与搜索',
      '状态行', // 状态行可配项——排在末行那份账之前
      '动效图标', // 2026-12-04：「减少动效」换成功风格四档
      '本轮耗时',
      '输入方式',
      '数据目录与工作区根',
      '主题', // 2026-12-04：「主题配色」拆成主题 ＋ 明暗两行（六档循环裁掉）
      '明暗',
      '语音输入', // 实验性功能那一组
    ])
    expect(statusHintOf(stage)).toBe('')
  })

  test('每行都看得到当前值，且与那几份读数对得上', () => {
    const stage = live()
    open(stage)

    expect(valueOf(stage, '模型与连接')).toBe('MiniMax-M3 · 个人版 · Enter 进入')
    expect(valueOf(stage, '外部工具')).toBe('1 台 · Enter 进入')
    expect(valueOf(stage, '网页查询与搜索')).toBe('deepseek · Fetch 提炼 deepseek-chat · Enter 进入')
    // 末行：家目录下那一截缩成 `~`（省那一格的地方），根只有一个就直接摆出来
    expect(valueOf(stage, '数据目录与工作区根')).toBe('~/.magic · ~/ns/proj · Enter 查看路径')
  })

  test('**右列对齐**——各行的值在屏上起于同一列（布局那一关）', async () => {
    const stage = live()
    open(stage)

    const frame = await stage.screen({ columns: 100, rows: 40 })
    const values = [
      'MiniMax-M3  个人版  Enter 进入',
      '1 台  Enter 进入',
      'deepseek  Fetch 提炼 deepseek-chat  Enter 进入',
      '~/.magic  ~/ns/proj  Enter 查看路径',
    ]
    const at = values.map((value) => {
      const line = frame.dock.find((one) => one.text.includes(value))
      if (line === undefined) return -1
      const index = line.text.indexOf(value)
      return index < 0 ? -1 : stringWidth(line.text.slice(0, index))
    })

    // 找得到（`-1` 也算「起于同一列」——那样这条判据会空转过去）
    expect(at.every((one) => one > 0)).toBe(true)
    expect(new Set(at).size).toBe(1)
  })

  test('值随实际状态变——换过模型之后再看一遍，那一格跟着变', () => {
    const stage = live()
    open(stage)
    expect(valueOf(stage, '模型与连接')).toBe('MiniMax-M3 · 个人版 · Enter 进入')

    stage.press(ESC)
    // 「此刻走哪一条」是内核的读数（`model.catalog` 的 `current`）——换过之后它变了，
    // 而 `/config` 每次开屏**现问一次**，故那一格跟着变（不是开局那一份的陈账）
    open(stage, { current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip', provider: 'deepseek', model: 'deepseek-chat' } })
    expect(valueOf(stage, '模型与连接')).toBe('DeepSeek Chat · 深度求索 · Enter 进入')
  })

  test('`/config` 不带参数——多写的词如实回一句，不当交代发出去', () => {
    const stage = live()
    stage.type('/config 模型')
    stage.press(ENTER)

    expect(stage.commands()).toEqual([{ type: 'skills.list' }, {"local":true,ref:expect.any(String),"refs":[],"text":"/config 模型","type":"input.submit"}])
    expect(rowsOf(stage)).toEqual(['/config 模型'])
    expect(stage.shell.getView().toast).toMatchObject({ message: '认得的用法：/config（不带参数）' })
  })
})

// ══ 二 · 筛（打字即过滤 · 退格清过滤）═════════════════════════════════

describe('`/config` · 筛', () => {
  test('打字即过滤——**没有第二个搜索框**，打进去的字也不进草稿', () => {
    const stage = live()
    open(stage)

    stage.type('外部')
    expect(labelsOf(stage)).toEqual(['外部工具'])
    // ⚠️ 「不设专门的搜索模式」：打进去的字**一个都不进草稿**（草稿照旧空着——这一屏接管了
    // 输入，而它没有另开一个输入框），筛词报在列表下方那行说明里（用户看得见自己在筛什么）
    expect(draftOf(stage)).toBe('')
    expect(hintOf(stage)).toBe(`筛选「外部」——接着打收窄，退格删一个字\n${HINT_PICKER_CONFIG}`)
  })

  test('筛按**屏上看得见的字**（名称 ＋ 当前值那一格）——打值里的字也找得到', () => {
    const stage = live()
    open(stage)

    // 「个人版」是第 1 行**值**里的一截（名称里没有）——照样筛得中
    stage.type('个人版')
    expect(labelsOf(stage)).toEqual(['模型与连接'])
  })

  test('退格清过滤——退到空＝**全表**（抽屉照旧开着）', () => {
    const stage = live()
    open(stage)
    stage.type('外部')
    expect(labelsOf(stage)).toHaveLength(1)

    stage.press(BACKSPACE)
    // 「外」还在筛（一个字也是筛词）
    expect(hintOf(stage)).toBe(`筛选「外」——接着打收窄，退格删一个字\n${HINT_PICKER_CONFIG}`)
    stage.press(BACKSPACE)

    // 十项常态设置 ＋ 实验性功能那一组下的「语音输入」
    expect(labelsOf(stage)).toHaveLength(11)
    expect(hintOf(stage)).toBe(HINT_PICKER_CONFIG)
    expect(statusHintOf(stage)).toBe('') // 抽屉照旧开着
  })

  test('筛空了**照开**（0 行是一个回答，不是死胡同）——说得出「没有这一项」', () => {
    const stage = live()
    open(stage)

    stage.type('zzz')
    expect(labelsOf(stage)).toEqual([])
    expect(hintOf(stage)).toBe(`没有匹配「zzz」的项——退格删一个字\n${HINT_PICKER_CONFIG}`)
    // 抽屉没被收起：接着退格、或 `esc` 走人——两个动作都还在
    expect(statusHintOf(stage)).toBe('')
  })

  test('`esc` **不负责清过滤**（清过滤归退格）——筛词只活在这一屏里', () => {
    const stage = live()
    open(stage)
    stage.type('外部')

    // 一下 `esc` 就全收（**不是**「先清过滤再收起」的两段键）
    stage.press(ESC)
    expect(pickerOf(stage)).toBeUndefined()
    expect(statusHintOf(stage)).toBe(HINT_IDLE)

    // 再开一次 ⇒ 全表（开一屏就是一屏新，筛词不跟着活下来）
    open(stage)
    // 十项常态设置 ＋ 实验性功能那一组下的「语音输入」
    expect(labelsOf(stage)).toHaveLength(11)
    expect(hintOf(stage)).toBe(HINT_PICKER_CONFIG)
  })
})

// ══ 三 · 选中 ⇒ 进那一项自己那一屏 ════════════════════════════════════

describe('`/config` · 选中即进那一屏', () => {
  test('「模型与连接」⇒ 设置视图（映射编辑）；/model 本体＝档位切换器（两趟分工对着看）', async () => {
    // **2026-11-22 裁定 + 2026-12-03 收紧**：/model＝三档直选且是切换当前工作的唯一入口；
    // 映射编辑、思考、连接动作归 /config · 模型与连接
    const viaConfig = live()
    open(viaConfig)
    viaConfig.press(ENTER) // 选中第 1 行
    // **同一条命令**（不是另走一条捷径）：那一条读侧命令原样发出去
    expect(viaConfig.commands().at(-1)).toEqual({ type: 'model.list' })
    viaConfig.feed([event('model.catalog', { entries: ENTRIES, current: CURRENT })])

    // 设置视图：三档映射编辑 ＋ 思考 ＋ 连接动作（没有「选择模型」）
    expect(pickerOf(viaConfig)?.source).toBe('model')
    const values = pickerOf(viaConfig)?.rows.map((row) => row.value) ?? []
    expect(values.slice(0, 3)).toEqual(['edit:cantrip', 'edit:spell', 'edit:arcane'])
    expect(values).not.toContain('choose')
    expect(values).toContain('reasoning')
    expect(values).toContain('connect')

    // /model 本体：三档直选，与设置视图分工
    const direct = live()
    direct.type('/model ')
    direct.press(ENTER)
    direct.feed([event('model.catalog', { entries: ENTRIES, current: CURRENT })])
    expect((pickerOf(direct)?.rows.map((row) => row.value) ?? [])).toEqual(['cantrip', 'spell', 'arcane'])
    expect(pickerOf(direct)?.rows.some((row) => row.value === 'edit:cantrip')).toBe(false)
    const a = await direct.screen({ columns: 100, rows: 40 })
    const b = await viaConfig.screen({ columns: 100, rows: 40 })
    expect(a.content.map((one) => one.text.trim())).toEqual(['❯ /model'])
    expect(b.content.map((one) => one.text.trim())).toEqual(['❯ /config'])
  })

  test('「外部工具」⇒ `/mcp` 那一屏（总览）', () => {
    const mcp = live()
    open(mcp)
    mcp.press(DOWN)
    mcp.press(ENTER)
    expect(mcp.commands().at(-1)).toEqual({ type: 'mcp.list' })
    mcp.feed([event('mcp.catalog', MCP)])
    expect(labelsOf(mcp)).toEqual(['files'])
  })

  test('「数据目录与工作区根」⇒ 自己那一屏：一块输出，报的是**没缩过的全路径**', () => {
    const stage = live()
    open(stage)
    for (let step = 0; step < 7; step += 1) stage.press(DOWN) // 末行（位于第 8 行）
    stage.press(ENTER)

    // 收屏（回输入行），记录区里留一块
    expect(pickerOf(stage)?.source).toBe('paths-info')
    expect(pickerOf(stage)?.detail).toEqual([
      `  数据目录  ${DATA_DIR}`,
      `  工作区根  ${ROOT}`,
    ])
  })

  test('多根时头一条标「默认根」（相对路径与新文件落它）', () => {
    const stage = live([ROOT, `${HOME}/ns/sub`])
    open(stage)

    // 列表那一格报个数（一格里摆不下两条全路径），它自己那一屏逐条写全
    expect(valueOf(stage, '数据目录与工作区根')).toBe('~/.magic · 2 个根 · Enter 查看路径')

    for (let step = 0; step < 7; step += 1) stage.press(DOWN) // 末行（位于第 8 行）
    stage.press(ENTER)
    expect(pickerOf(stage)?.detail).toEqual([
      `  数据目录  ${DATA_DIR}`,
      `  工作区根  ${ROOT}（默认根）`,
      `  工作区根  ${HOME}/ns/sub`,
    ])
  })

  test('`←` 从那一项退回来 ⇒ 还是 `/config`（栈的单位是那一屏）', () => {
    const stage = live()
    open(stage)
    stage.press(ENTER)
    stage.feed([event('model.catalog', { entries: ENTRIES, current: CURRENT })])
    expect(pickerOf(stage)).toEqual(expect.objectContaining({ source: 'model' }))

    stage.press(LEFT)
    expect(pickerOf(stage)).toEqual(expect.objectContaining({ source: 'config' }))
    // 十项常态设置 ＋ 实验性功能那一组下的「语音输入」
    expect(labelsOf(stage)).toHaveLength(11)
  })
})

// ══ 四 · 取值规则（纯函数那一层）═════════════════════════════════════

describe('`/config` · 那一格写什么（纯函数）', () => {
  const paths = { dataDir: '/d', home: '/home/echo', workspaceRoots: ['/home/echo/ws'] }
  const base: Parameters<typeof configRows>[0] = {
    paths,
    models: ENTRIES,
    current: CURRENT,
    // 缺省＝**还没配**（要验配上了的形就显式给一个）
    web: null,
    mcp: MCP,
    // 界面偏好两项：状态行**没配过**（`undefined` ＝ 走默认那条）＋ 动效缺省星芒。
    statusLine: undefined,
    spinnerStyle: 'starburst',
    filter: '',
  }

  const rowOf = (
    over: Partial<Parameters<typeof configRows>[0]> = {},
  ): Readonly<Record<string, string | undefined>> =>
    Object.fromEntries(
      configRows({ ...base, ...over }).map((row) => [row.label.trim(), row.meta]),
    )

  test('一条连接都没有 / 有连接却没选过模型——**两种「没有去向」分开说**', () => {
    expect(rowOf({ models: [], current: null })['模型与连接']).toBe('还没接入 · Enter 进入')
    expect(rowOf({ current: null })['模型与连接']).toBe('还没选模型 · Enter 进入')
  })

  test('当前那个模型不在缓存里（换过、又被移除了）⇒ 照实报精确 id，不拿别的顶上', () => {
    expect(rowOf({ current: { provider: 'minimax', model: '老的-01' } })['模型与连接']).toBe(
      '老的-01 · 个人版 · Enter 进入',
    )
  })

  test('外部工具报的是**数量**（连接状态 / 工具数留在各自那一屏）', () => {
    expect(rowOf()['外部工具']).toBe('1 台 · Enter 进入')
    expect(rowOf({ mcp: { servers: [] } })['外部工具']).toBe('还没配 · Enter 进入')
  })

  test('路径那一格：不在家目录下的照旧写绝对路径（缩不了就不缩）', () => {
    expect(
      rowOf({ paths: { dataDir: '/var/magic', home: '/home/echo', workspaceRoots: ['/srv/ws'] } })[
        '数据目录与工作区根'
      ],
    ).toBe('/var/magic · /srv/ws · Enter 查看路径')
  })

  test('网页服务那一格：未配置 / 连接 ＋ Fetch 提炼模型分开说', () => {
    expect(rowOf({ web: { provider: 'deepseek-web', cantrip: { provider: 'local', model: 'deepseek-v4-pro' } } })['网页查询与搜索'])
      .toBe('deepseek-web · Fetch 提炼 deepseek-v4-pro · Enter 进入')
    expect(rowOf({ web: { provider: 'deepseek-web' } })['网页查询与搜索'])
      .toBe('deepseek-web · Fetch 提炼 未配置 · Enter 进入')
    expect(rowOf({ web: {} })['网页查询与搜索'])
      .toBe('还没配置 · Fetch 提炼 未配置 · Enter 进入')
  })

  test('筛词空＝全表（十一行）；筛不中＝空表（退到空就是全表）', () => {
    expect(configRows(base)).toHaveLength(11)
    expect(configRows({ ...base, filter: '没有这一项' })).toEqual([])
  })

  test('实验性功能那一组：语音输入**缺省关**，值那一格写着边界（仅 Ghostty）', () => {
    const voice = configRows(base).find((row) => row.value === 'voice')
    expect(voice?.group).toBe('实验性功能')
    expect(voice?.label.trim()).toBe('语音输入')
    expect(voice?.meta).toBe('已关 · 仅 Ghostty · Enter 切换')

    const on = configRows({ ...base, voice: true }).find((row) => row.value === 'voice')
    expect(on?.meta).toBe('已开 · 仅 Ghostty · Enter 切换')
    // 常态那几项**不带组头**（分组只属于实验性那一栏）
    expect(configRows(base).filter((row) => row.group === '实验性功能')).toHaveLength(1)
  })

  test('每一行都**担保只占一行**（长值由渲染层截断——账与屏才不会分家）', () => {
    for (const row of configRows(base)) expect(row.oneLine).toBe(true)
  })
})

describe('`/config` · 键位提示', () => {
  test('右位那句是**这一屏能做的**：比通用那句多一个「Type filter」', () => {
    expect(HINT_PICKER_CONFIG).toBe('↑↓ select   Type filter   Esc back')
    expect(HINT_PICKER).not.toContain('Type filter')
  })
})

describe('`/config` · Space 快捷切换与 Theme 预设', () => {
  test('过滤词为空时，Space 直接切换动效图标、输入方式、主题与明暗且不发 prefs.set 命令', async () => {
    const stage = live()
    open(stage)
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

    // 移动 4 次到达 index 4 (`motion`: 0 model, 1 mcp, 2 web, 3 statusLine, 4 motion)
    for (let i = 0; i < 4; i++) stage.press(DOWN)
    stage.press({ kind: 'char', char: ' ' })
    await flush()

    expect(stage.commands().some((m) => (m as { type: string }).type === 'prefs.set')).toBe(false)
    expect(stage.shell.getView().spinnerStyle).toBe('dots')
    expect(pickerOf(stage)?.filter).toBe('')

    // 再移动 2 次到达 index 6 (`inputMode`: 5 turnDuration, 6 inputMode)
    stage.press(DOWN)
    stage.press(DOWN)
    stage.press({ kind: 'char', char: ' ' })
    await flush()
    expect(stage.shell.getView().inputMode).toBe('insert')
    expect(valueOf(stage, '输入方式')).toBe('插队（Alt+Enter 排队） · Enter 切换')

    // 再移动 2 次到达 index 8 (`theme`: 7 paths, 8 theme)
    stage.press(DOWN)
    stage.press(DOWN)
    stage.press({ kind: 'char', char: ' ' })
    await flush()
    expect(stage.shell.getView().themePreset).toBe('warm-carbon')

    // index 9（`mode`）：明暗行只发明暗位
    stage.press(DOWN)
    stage.press(ENTER)
    await flush()
    expect(stage.shell.getView().themeMode).toBe('light')
    expect(stage.commands().some((m) => (m as { type: string }).type === 'prefs.set')).toBe(false)
  })

  test('mcp/web 为空时不出现前导分隔符；engineUnavailable 时隐藏「还没接入」与「Enter 进入」', () => {
    const nullRows = configRows({
      paths: { dataDir: DATA_DIR, home: HOME, workspaceRoots: [ROOT] },
      models: [],
      current: null,
      mcp: null,
      web: null,
      statusLine: undefined,
      spinnerStyle: 'starburst',
      filter: '',
    })
    expect(nullRows.find((r) => r.value === 'mcp')?.meta).toBe('Enter 进入')
    expect(nullRows.find((r) => r.value === 'web')?.meta).toBe('Enter 进入')

    const offlineRows = configRows({
      paths: { dataDir: DATA_DIR, home: HOME, workspaceRoots: [ROOT] },
      models: [],
      current: null,
      mcp: null,
      web: null,
      statusLine: undefined,
      spinnerStyle: 'starburst',
      engineUnavailable: '未连接会话',
      filter: '',
    })
    for (const key of ['model', 'mcp', 'web']) {
      expect(offlineRows.find((r) => r.value === key)?.meta).toBe('未连接会话')
    }
    const filteredOffline = configRows({
      paths: { dataDir: DATA_DIR, home: HOME, workspaceRoots: [ROOT] },
      models: [],
      current: null,
      mcp: null,
      web: null,
      statusLine: undefined,
      spinnerStyle: 'starburst',
      engineUnavailable: '未连接会话',
      filter: '还没接入',
    })
    expect(filteredOffline).toEqual([])
  })
})
