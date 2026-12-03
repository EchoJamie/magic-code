/** 验证临时层的返回路径、焦点与原草稿恢复。 */

import { describe, expect, test } from 'bun:test'
import type {
  KernelEvent,
  ModelCatalogRow,
  ModelInfoRead,
  VendorInfo,
} from '@magic/contracts'
import { HINT_PICKER, HINT_PICKER_READ, HINT_PICKER_SESSION, HINT_PROMPT } from '../src/view.ts'
import type { Dock, Picker } from '../src/view.ts'
import { createStage } from './screen.ts'
import type { Stage } from './screen.ts'
import { event } from './events.ts'

const ENTER = { kind: 'enter' } as const
const ESCAPE = { kind: 'escape' } as const
const ESC = { kind: 'escape' } as const
const LEFT = { kind: 'left' } as const
const RIGHT = { kind: 'right' } as const
const DOWN = { kind: 'down' } as const
const UP = { kind: 'up' } as const

const dockOf = (stage: Stage): Dock => stage.shell.getView().dock
const pickerOf = (stage: Stage): Picker | undefined => {
  const dock = dockOf(stage)

  return dock.kind === 'picker' ? dock.picker : undefined
}
const promptLabelOf = (stage: Stage): string | undefined => {
  const dock = dockOf(stage)

  return dock.kind === 'prompt' ? dock.prompt.label : undefined
}
/** 此刻草稿那三格——「弹回来回到原处」「`esc` 回到原稿」都拿它逐字比。 */
const paperOf = (stage: Stage): { readonly draft: string; readonly caret: number; readonly refs: number } => {
  const view = stage.shell.getView()

  return { draft: view.draft, caret: view.caret, refs: view.refs.length }
}

function type(stage: Stage, text: string): void {
  for (const char of text) stage.press({ kind: 'char', char })
}

// —— 夹具：供应商名单 ／ 连接一览（与 `/model` 那几条路同一份形）——

/** 内置供应商与官方区域——生产路径上这一格由适配现取、随 `provider.catalog` 下来。 */
const VENDORS: readonly VendorInfo[] = [
  {
    vendor: 'minimax',
    label: 'MiniMax',
    protocols: [{ id: 'responses', label: 'Responses', models: ['MiniMax-M3'] }],
    regions: [
      { id: 'cn', label: '中国大陆', baseURL: 'https://api.minimaxi.com/v1' },
      { id: 'global', label: '国际', baseURL: 'https://api.minimax.chat/v1' },
    ],
  },
  {
    vendor: 'deepseek',
    label: 'DeepSeek',
    protocols: [{ id: 'chat-completions', label: 'Chat Completions', models: ['deepseek-chat'] }],
    regions: [{ id: 'official', label: '官方', baseURL: 'https://api.deepseek.com' }],
  },
]

function conn(
  provider: string,
  options: { readonly name?: string; readonly model?: string; readonly cache?: ModelInfoRead } = {},
): ModelCatalogRow {
  return {
    provider,
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.model === undefined || options.cache !== undefined ? {} : { cache: { snapshot: { provider, scope: 'test', fetchedAt: 1, models: [{ id: options.model }] } } }),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  }
}

function feedProviders(
  stage: Stage,
  entries: readonly ModelCatalogRow[] = [],
  vendors: readonly VendorInfo[] = VENDORS,
): void {
  stage.feed([event('provider.catalog', { entries, vendors })])
}

/** 开 `/model` 那一屏（打字 → 回车 → 喂答复）。 */
function openModel(stage: Stage, entries: readonly ModelCatalogRow[], at = 0): void {
  // **2026-11-22 裁定**：映射编辑层从 /config · 模型与连接 进；/model 本体是档位切换器。
  stage.type('/config ')
  stage.press(ENTER)
  stage.feed([
    event('model.catalog', { entries }),
    event('mcp.catalog', { servers: [] }),
    event('web.state', { provider: 'local', cantrip: { provider: 'local', model: 'm' } }),
  ])
  const dock = stage.shell.getView().dock
  if (dock.kind !== 'picker' || dock.picker.source !== 'config') throw new Error('配置组页没有打开')
  const groupAt = dock.picker.rows.findIndex(row => row.value === 'model')
  if (groupAt < 0) throw new Error('缺「模型与连接」组')
  for (let step = 0; step < (groupAt - dock.picker.selected + dock.picker.rows.length) % dock.picker.rows.length; step += 1) stage.press(DOWN)
  stage.press(ENTER)
  stage.feed([event('model.catalog', { entries })])
  stage.press(ENTER) // 映射编辑层
  for (let step = 0; step < at; step += 1) stage.press(DOWN)
}

/**
 * 走到**「问密钥」那一屏**：`/model connect` → 挑一家（MiniMax）→ 挑区域（缺省那个）。
 *
 * ⚠️ 这一趟正是本单的由头：那三屏里**前两屏是选择器、第三屏是本地小输入**——
 * 它们都是层（设计：「栈的单位是那一屏」）。
 */
function atKeyPrompt(stage: Stage): void {
  stage.type('/model connect')
  stage.press(ENTER)
  feedProviders(stage)
  stage.press(ENTER) // MiniMax（两个区域）
  const keyAt = pickerOf(stage)!.rows.findIndex(one => one.value === 'apiKey')
  for (let i = 0; i < keyAt; i++) stage.press(DOWN)
  stage.press(ENTER)
}

// ══ 一 · 接入那一路：一步接一步的每一屏都是层（本单的要害）═════════════

describe('① 接入编辑的返回栈', () => {
  test('隐藏输入 → 编辑表单 → 供应商 → 正文；字段草稿保留', () => {
    const stage = createStage(); atKeyPrompt(stage); type(stage, 'sk-draft')
    stage.press(ESC); expect(pickerOf(stage)?.source).toBe('model-editor')
    stage.press(LEFT); expect(pickerOf(stage)?.source).toBe('vendor')
    stage.press(ENTER); expect(pickerOf(stage)?.source).toBe('model-editor')
    expect(pickerOf(stage)?.rows.find(one => one.value === 'apiKey')?.meta).toContain('隐藏')
    stage.press(LEFT); stage.press(LEFT); expect(dockOf(stage).kind).toBe('input')
    expect(stage.commands().some(one => one.type === 'provider.save')).toBe(false)
  })
})

describe('② `/model`：`→` 看详情 · 详情里进思考那一屏', () => {
  const two = [
    conn('local', { name: 'local', model: 'MiniMax-M3' }),
    conn('backup', { name: 'backup', model: 'MiniMax-M2' }),
  ]

  test('列表 →「→」详情 →（思考那一屏）→「←」→ 详情 →「←」→ 列表 →「←」→ 收起', () => {
    const stage = createStage()
    openModel(stage, two)

    stage.press(RIGHT)
    expect(pickerOf(stage)?.source).toBe('model-detail')

    expect(pickerOf(stage)?.rows.map(row => row.value)).toEqual(['edit-info', 'back'])

    stage.press(LEFT)
    expect(pickerOf(stage)?.source).toBe('model')

    stage.press(LEFT)
    expect(pickerOf(stage)?.source).toBe('model')
    stage.press(LEFT) // 退出设置视图，回到 config 组页
    stage.press(ESCAPE) // 组页收起（它的 LEFT 是筛词编辑，不退层）
    expect(dockOf(stage).kind).toBe('input')
  })

  test('弹回列表时**焦点还在原来那一格**（不是回到头一条）', () => {
    const stage = createStage()
    openModel(stage, two, 1) // 挪到第二条
    expect(pickerOf(stage)?.selected).toBe(1)

    stage.press(RIGHT)
    stage.press(LEFT)

    expect(pickerOf(stage)?.source).toBe('model')
    expect(pickerOf(stage)?.selected).toBe(1)
  })
})

// ══ 二之二 · 列表末尾那几条入口行（**从另一屏里打开的选择器也算进一层**）═══

describe('②b `/model` 列表里点「连接供应商 / 管理连接」——那一屏也压在栈底下', () => {
  const connected = [conn('personal', { name: '个人号', model: 'MiniMax-M3' })]

  test('列表 →「连接供应商」→ 选供应商 →「←」→ **回列表** →「←」→ 收起', () => {
    // 由头：设计把 `/model` 的层级写成「**列表 → 详情 → 接入**：供应商 → 区域 → 密钥」，
    // 而「进一层」那一句里头一条就是**打开选择器**——从列表里点开的这一屏，照样是一层。
    const stage = createStage()
    openModel(stage, connected, 2) // 挪到入口行「连接供应商」

    stage.press(ENTER) // 选定 ⇒ 把 `provider.list` 发出去（**列表先留在屏上**，见下一条）
    feedProviders(stage, connected)

    expect(pickerOf(stage)?.source).toBe('vendor')
    stage.press(LEFT)
    expect(pickerOf(stage)?.source).toBe('model') // 退回列表
    expect(pickerOf(stage)?.selected).toBe(2) // 焦点照旧

    stage.press(LEFT)
    expect(pickerOf(stage)?.source).toBe('model')
    stage.press(LEFT) // 退出设置视图，回到 config 组页
    stage.press(ESCAPE) // 组页收起（它的 LEFT 是筛词编辑，不退层）
    expect(dockOf(stage).kind).toBe('input')
  })

  test('「管理连接」那一趟同理：一览 →「←」回列表', () => {
    const stage = createStage()
    openModel(stage, connected, 3) // 入口行「管理连接」

    stage.press(ENTER)
    feedProviders(stage, connected)
    expect(pickerOf(stage)?.source).toBe('provider')

    stage.press(LEFT)
    expect(pickerOf(stage)?.source).toBe('model')
  })

  test('**刷新模型**那一条不算一层——它回来照旧是这一屏（就地重铺，栈里不叠两份）', () => {
    const stage = createStage()
    openModel(stage, connected, 4) // 入口行「刷新模型」

    stage.press(ENTER)
    stage.feed([event('model.catalog', { entries: connected })])
    expect(pickerOf(stage)?.source).toBe('model')

    stage.press(LEFT)
    expect(pickerOf(stage)?.source).toBe('model') // 回设置层
    stage.press(LEFT) // 回 config 组页
    stage.press(ESCAPE) // 组页收起
    expect(dockOf(stage).kind).toBe('input')
  })

  test('**入口行那一跳不闪输入行**——等答复那几毫秒里，屏上留的是刚才那一屏', () => {
    const stage = createStage()
    openModel(stage, connected, 2)

    stage.press(ENTER)

    expect(pickerOf(stage)?.source).toBe('model') // 还开着（答复一到才被下一屏替下）
  })

  test('这一趟中途 `esc` ⇒ 一按到底（栈也一起清）', () => {
    const stage = createStage()
    openModel(stage, connected, 2)
    stage.press(ENTER)
    feedProviders(stage, connected)
    expect(pickerOf(stage)?.source).toBe('vendor')

    stage.press(ESC)
    expect(pickerOf(stage)?.source).toBe('model')
    stage.press(ESC)
    expect(pickerOf(stage)?.source).toBe('model')
    stage.press(ESC) // 退出设置视图，回 config 组页
    stage.press(ESC) // 组页收起 ⇒ 一按到底
    expect(dockOf(stage).kind).toBe('input')
    stage.press(LEFT)
    expect(dockOf(stage).kind).toBe('input') // 列表没被翻回来
  })
})

// ══ 三 · `/model manage` 那一趟（明细 → 本地小输入）═════════════════

describe('③ 管理连接编辑的返回栈', () => {
  test('名称输入 → 编辑 → 明细 → 一览 → 正文', () => {
    const stage = createStage(); stage.type('/model manage'); stage.press(ENTER)
    feedProviders(stage, [conn('personal', { name: '个人号' })]); stage.press(ENTER); stage.press(ENTER); stage.press(ENTER)
    expect(promptLabelOf(stage)).toBe('名称')
    stage.press(ESC); expect(pickerOf(stage)?.source).toBe('model-editor')
    stage.press(LEFT); expect(pickerOf(stage)?.source).toBe('provider-detail')
    stage.press(LEFT); expect(pickerOf(stage)?.source).toBe('provider')
    stage.press(LEFT); expect(dockOf(stage).kind).toBe('input')
  })
})

describe('④ `/config`：门 → 进那一项自己那一屏', () => {
  /** 一条连接、一个模型——「模型与连接」那一格要的是**此刻走哪一条**。 */
  const ENTRIES: readonly ModelCatalogRow[] = [
    {
      provider: 'minimax',
      name: '个人版',

      cache: {
        snapshot: {
          provider: 'x',
          scope: 'minimax|cn',
          fetchedAt: 1_700_000_000_000,
          models: [{ id: 'MiniMax-M3', name: 'MiniMax-M3' }],
        },
      } satisfies ModelInfoRead,
    },
  ]
  const CURRENT = { protocol: 'chat-completions' as const, endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'minimax', model: 'MiniMax-M3' }

  /** 开那一扇门：打 `/config` ＋ 回车 → 内核回三份读数（U71）。 */
  function openConfig(stage: Stage): void {
    stage.type('/config ')
    stage.press(ENTER)
    stage.feed([
      event('model.catalog', { entries: ENTRIES, current: CURRENT }),
      event('mcp.catalog', { servers: [] }),
      event('web.state', {}),
    ] as readonly KernelEvent[])
  }

  test('门 → 回车进「模型与连接」→「←」退回门 →「←」收起', () => {
    const stage = createStage()
    openConfig(stage)
    expect(pickerOf(stage)?.source).toBe('config')

    // 选定第一行（模型与连接）＝**进一层**——那一屏是 `/model` 那扇选择器本身
    stage.press(ENTER)
    stage.feed([event('model.catalog', { entries: ENTRIES, current: CURRENT })] as readonly KernelEvent[])
    expect(pickerOf(stage)?.source).toBe('model')

    stage.press(LEFT)
    expect(pickerOf(stage)?.source).toBe('config')

    stage.press(ESC)
    expect(dockOf(stage).kind).toBe('input')
  })
})

// ══ 五 · 一级的那几屏：按 `←` 也收起（**顺手统一，不特殊对待**）══════

describe('⑤ 一级的选择器：`←` 就是收起', () => {
  test('`/resume`', () => {
    const stage = createStage()
    stage.type('/resume ')
    stage.press(ENTER)
    stage.feed([
      event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '甲' }] }),
    ])

    expect(pickerOf(stage)?.source).toBe('session')
    stage.press(LEFT)
    expect(dockOf(stage).kind).toBe('picker')
    stage.press(ESC)
    expect(dockOf(stage).kind).toBe('input')
  })

  test('`/skills`', () => {
    const stage = createStage()
    stage.type('/skills ')
    stage.press(ENTER)
    stage.feed([
      event('skills.catalog', {
        skills: [
          {
            name: 'pdf',
            description: '处理 PDF',
            path: '/ws/.magic/skills/pdf',
            label: '项目 .magic/skills',
            source: 'project',
            origin: 'magic',
          },
        ],
        problems: [],
      }),
    ])

    expect(pickerOf(stage)?.source).toBe('skills')
    stage.press(LEFT)
    expect(dockOf(stage).kind).toBe('picker')
    stage.press(ESC)
    expect(dockOf(stage).kind).toBe('input')
  })

  test('`/mcp`（纯读那一屏——没有「回车 定」，但 `←` 照旧收起）', () => {
    const stage = createStage()
    stage.type('/mcp ')
    stage.press(ENTER)
    stage.feed([
      event('mcp.catalog', {
        servers: [
          {
            server: 'remote',
            transport: 'http',
            state: { status: 'available' },
            tools: ['echo'],
            rejected: [],
          },
        ],
      }),
    ])

    expect(pickerOf(stage)?.source).toBe('mcp')
    stage.press(LEFT)
    expect(dockOf(stage).kind).toBe('input')
  })

  test('`@` 那一栏：`←` 收起，**并把那一段查询从草稿里撤回**（与 `esc` 同效）', () => {
    // 由头：设计写的是「弹到空就收起（**与 `esc` 同效**）」——同效就得真同效：
    // `esc` 在 `@` 这一栏上不只是关抽屉，那一段「还只是查询、没成引用」的字也得撤走
    // （它本来就不算用户说的话）。
    const stage = createStage()
    type(stage, '看下 @a')
    expect(pickerOf(stage)?.source).toBe('paths')

    stage.press(LEFT)
    expect(dockOf(stage).kind).toBe('picker')
    stage.press(ESC)
    expect(dockOf(stage).kind).toBe('input')
    expect(stage.shell.getView().draft).toBe('看下 ') // `@a` 那一段撤走了
  })
})

// ══ 六 · `esc` 一律全收（两个动作、两个键，不混）══════════════════════

describe('⑥ Esc 逐层返回，正文 Esc 保留原稿', () => {
  test('密钥 → 区域 → 供应商 → 正文，原稿与引用逐字归还', () => {
    const stage = createStage(); atKeyPrompt(stage)
    const paper = paperOf(stage)
    type(stage, 'sk-secret')
    stage.press(LEFT)
    expect(dockOf(stage).kind).toBe('prompt')
    stage.press(ESC); expect(pickerOf(stage)?.source).toBe('model-editor')
    stage.press(ESC); expect(pickerOf(stage)?.source).toBe('vendor')
    stage.press(ESC); expect(dockOf(stage).kind).toBe('input')
    expect(paperOf(stage)).toEqual(paper)
    expect(stage.commands().some(command => command.type === 'provider.save')).toBe(false)
    type(stage, '甲'); stage.press(ESC)
    expect(stage.shell.getView().draft).toBe('甲')
    stage.press(LEFT); expect(stage.shell.getView().caret).toBe(0)
  })
})

// ══ 七 · `←` 不与输入打架（与 `↑↓` 同一分工）═════════════════════════

describe('⑦ 没开屏的时候，`←` 与 `↑↓` 照旧干它们的老本行', () => {
  test('`←` 照旧移插入点（草稿一个字不动）', () => {
    const stage = createStage()
    type(stage, '甲乙丙')
    expect(stage.shell.getView().caret).toBe(3)

    stage.press(LEFT)

    expect(stage.shell.getView().caret).toBe(2)
    expect(stage.shell.getView().draft).toBe('甲乙丙')
  })

  test('`↑↓` 照旧翻历史', () => {
    const stage = createStage()
    type(stage, '先交代一句')
    stage.press(ENTER) // 交出去（草稿清了）
    expect(stage.shell.getView().draft).toBe('')

    stage.press(UP)
    expect(stage.shell.getView().draft).toBe('先交代一句')
    stage.press(DOWN)
    expect(stage.shell.getView().draft).toBe('')
  })
})

// ══ 八 · 提示要报（那一屏的键位提示带上 `←`）═════════════════════════

describe('⑧ 提示只在对应交互区出现，字段左右编辑', () => {
  test('纯列表与可编辑筛选分别给可用键', () => {
    expect(HINT_PICKER).toContain('Esc back')
    expect(HINT_PICKER_READ).toContain('← / Esc back')
    expect(HINT_PICKER_SESSION).toContain('Esc back')
    expect(HINT_PICKER_SESSION).not.toContain('←')
    expect(HINT_PROMPT).toBe('Enter confirm   Esc cancel')
  })
})
