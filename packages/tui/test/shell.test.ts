/**
 * 会话壳（缺陷轮 II 重画）——**键位语义**的判据。
 *
 * 这一层测的是「按键 → 视图 ＋ 命令」：slash 两种走法 · 接管三兜底（看得见 / 草稿不丢 /
 * 不静默吞键）· 选择器 · 重建分块。**不起 Ink**（键是喂进去的，规矩是纯的）——
 * 这正是把键位语义收进外壳的理由。
 */

import { describe, expect, test } from 'bun:test'
import type { Command, KernelEvent, SessionId, StopPhase, StopScope } from '@magic/protocol'
import type { StopReport } from '../src/shell.ts'
import { createShell } from '../src/shell.ts'
import { createHistoryAccumulator } from '../src/shell-reduce.ts'
import type { ShellKey, ShellOptions } from '../src/shell.ts'
import { createView, type ShellView } from '../src/view.ts'
import { event } from './events.ts'
import { createSpyTransport } from './fakes.ts'
import { withFakeTimers } from './timers.ts'

/** 起一个壳 ＋ 间谍传输（`options` 给「停止那条线」这类外部来路——缺省＝一个都不接）。 */
function live(options: Omit<ShellOptions, 'magicBase'> = {}) {
  const spy = createSpyTransport()
  const shell = createShell(spy.transport, { magicBase: '/test/.magic', ...options })

  let included = 500
  return {
    shell,
    spy,
    /** **并入队列条**（一期）：把排队输入按新契约上屏（模拟内核 message.user）。 */
    include() {
      const queued = shell.getView().queued
      if (queued.length === 0) return
      included += 1
      spy.emit(event('message.user', { entry: included, refs: queued.map(one => one.ref) }))
    },
    /** 敲一串字符。 */
    type(text: string) {
      for (const char of text) shell.key({ kind: 'char', char })
    },
    press(key: ShellKey) {
      return shell.key(key)
    },
    view: () => shell.getView(),
    /**
     * **屏上的全部行**（定局那侧 ＋ 本轮）——「屏上有没有这一行」的断言用它。
     *
     * ⚠️ **不含启动字标**（TUI Banner）——见 `view.test.ts` 的 `onScreen` 里那三条注
     * （原锚 / 为何变 / 新锚 同源：字标恒在 `settled[0]`，问「进了什么」时它不是「进的」）。
     */
    rows: () =>
      [...shell.getView().settled, ...shell.getView().rows].filter((row) => row.kind !== 'banner'),
    /** 仅本轮（还在流式、还会变）那些行。 */
    live: () => shell.getView().rows,
    /** 收到的命令（不含订阅动作）。 */
    commands: () => spy.commands as readonly Command[],
  }
}

const ENTER: ShellKey = { kind: 'enter' }

/**
 * **打 `/` 那一下，外壳先问一次技能目录**——`skills.list`。
 *
 * 为什么要问：输入行的候选要按技能名筛（`/ui` 能认出 `/ui-review`），而技能目录在外壳
 * 够不着的那一头，只能问（见 `shell.ts` 的 `askSkills`）。**每屏只问一次**，故它出现在
 * 「这一下发了什么命令」那些判据的**最前面**——它不是被测那一跳发的，别把它记在那一跳账上。
 *
 * 下面凡是有 `ASK_SKILLS` 的地方，判据说的都是「除这次目录查询之外」的命令序列。
 */
const ASK_SKILLS: Command = { type: 'skills.list' }

// ══ 交代 ═════════════════════════════════════════════════════════════

describe('交代（输入 → input.submit）', () => {
  test('打字落进草稿；回车进队列条，并入那一刻才上屏', () => {
    const app = live()

    app.type('看下目录')
    expect(app.view().draft).toBe('看下目录')

    app.press(ENTER)
    // `ref` ＝ 提交的配对键：`input.settled` 按它认回这份草稿（失败时原样还回来）
    expect(app.commands()).toEqual([{ type: 'input.submit', text: '看下目录', purpose: 'current', ref: expect.any(String) }])
    // **并入才显示**（一期）：提交只进队列条，记录区还没有这一行
    expect(app.view().queued.map(one => one.text)).toEqual(['看下目录'])
    expect(app.rows().some(row => row.kind === 'user')).toBe(false)
    expect(app.view().draft).toBe('')

    app.include()
    // 并入那一刻整组上屏，队列摘除
    expect(app.rows().at(-1)).toMatchObject({ kind: 'user', text: '看下目录', echoed: false })
    expect(app.view().queued).toEqual([])
  })

  test('空白不发命令、不清屏', () => {
    const app = live()

    app.press(ENTER)
    expect(app.commands()).toEqual([])
    expect(app.rows()).toEqual([])
  })

  test('退格删一个字符；Esc 保留未发送草稿', () => {
    const app = live()

    app.type('abc')
    app.press({ kind: 'backspace' })
    expect(app.view().draft).toBe('ab')

    app.press({ kind: 'escape' })
    expect(app.view().draft).toBe('ab')
  })

  test('`↑` 取上一条交代；`ctrl+o` 只喊一声「开那一屏」（不在外壳里改任何状态）', () => {
    const app = live()

    app.type('第一条')
    app.press(ENTER)
    app.type('第二条')
    app.press(ENTER)
    app.press({ kind: 'up' })
    expect(app.view().draft).toBe('第二条')
    app.press({ kind: 'up' })
    expect(app.view().draft).toBe('第一条')

    // 内联的「展开位」整条撤了——`ctrl+o` 只回一个「开查看那一屏」的信号
    // （那一屏怎么开、怎么画全在组件那一侧，见 `components/app.ts`；备用屏与键在 `src/screen.ts`）。
    const before = app.view()
    expect(app.press({ kind: 'ctrl+o' })).toEqual({ exit: false, screen: true })
    expect(app.view()).toBe(before)
  })
})

// ══ slash 两种走法 ═══════════════════════════════════════════════════

describe('slash（纯输出型 / 交互配置型）', () => {
  test('/help 原文作为本地输入记录，帮助结果不发送模型', () => {
    const app = live()

    app.type('/help ')
    app.press(ENTER)

    // **`/help` 本身一条都不发**——列里那一条是打 `/` 时那次目录查询（见 `ASK_SKILLS`）
    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/help ","type":"input.submit"}])
    expect(app.rows()).toHaveLength(2)
    expect(app.rows()[0]).toMatchObject({ kind: 'user', text: '/help ' })
    expect(app.rows()[1]).toMatchObject({ kind: 'output' })
  })

  test('/resume 原文记录后查询会话目录', () => {
    const app = live()

    app.type('/resume ')
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/resume ","type":"input.submit"}, { type: 'session.list' }])
    expect(app.rows()).toEqual([{"echoed":true,"key":"user.echo:0","kind":"user","text":"/resume "}])
  })

  test('`/model refresh [连接]`——刷新意图，不进记录区', () => {
    // **原锚**：`/model <条目>` ＝ 直接发一条 `model.switch { provider }`（换到那个条目）。
    // **为何变**：列表的取材从「配置条目」换成「模型」，同一个词
    //   现在既可能是连接也可能是模型——按字面猜一个再切过去，猜错就是「换到了另一个
    //   模型上」而用户以为只是敲了个名字。故那条直达**取消**，`/model` 后面改认**子动作**
    //   （`refresh` / `connect` / `manage`——设计：三个动作沿 `/model` 展开）。
    // **新锚**：`/model refresh` 发刷新意图；带不带连接各一条（缺省＝当前那条连接）。
    const app = live()

    app.type('/model refresh')
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/model refresh","type":"input.submit"}, { type: 'model.refresh' }])
    expect(app.rows()).toEqual([{"echoed":true,"key":"user.echo:0","kind":"user","text":"/model refresh"}])
  })

  test('`/model <不认得的词>`——如实说一句（不猜、不当交代发出去）', () => {
    const app = live()

    app.type('/model minimax-m2')
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/model minimax-m2","type":"input.submit"}])
    expect(app.view().toast?.message.startsWith('认得的用法')).toBe(true)
  })

  /**
   * 未注册 slash 保持普通正文并提交。
   *
   * ⚠️ **原锚是 `/grants`**（那时内核还没有它，它正是「不认得」的那个例子）。
   * `/grants` 进表并被识别后，改用真正未注册的 `/nope` 作为测试输入——
   * 判据本身（说一句、不发命令）一字不改，换的只是那件道具。
   */
  test('未注册 slash 保持普通正文并提交', () => {
    const app = live()

    app.type('/nope')
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, { type: 'input.submit', text: '/nope', ref: expect.any(String), purpose: 'current' }])
    app.include()
    expect(app.rows().at(-1)).toMatchObject({ kind: 'user', text: '/nope' })
  })
  test('目录命令明确路由到各自读侧，不将已注册命令作为模型输入', () => {
    const routes = [
      ['/resume ', ['session.list']],
      ['/model ', ['model.list']],
      ['/skills ', ['skills.list']],
      ['/mcp ', ['mcp.list']],
      ['/web ', ['model.list', 'web.list']],
      ['/config ', ['model.list', 'mcp.list', 'web.list']],
    ] as const
    for (const [text, expected] of routes) {
      const app = live()
      try {
        // 粘贴整份草稿，排除输入 slash 时另一次候选目录查询。
        app.press({ kind: 'paste', text })
        const before = app.commands().length
        app.press(ENTER)
        const sent = app.commands().slice(before)
        expect(sent[0]).toMatchObject({ type: 'input.submit', local: true, text })
        expect(sent.slice(1).map(command => command.type)).toEqual([...expected])
        expect(sent.some(command => command.type === 'input.submit' && command.local !== true)).toBe(false)
      } finally {
        app.shell.dispose()
      }
    }
  })
})

// ══ 选择器 ═══════════════════════════════════════════════════════════

describe('选择器（`/resume` · `/model`）', () => {
  const state = (active: string, rows: readonly { id: string; title?: string }[]) =>
    event('session.state', {
      active,
      sessions: rows.map((row) => ({ archived: false, id: row.id, at: 0, ...(row.title === undefined ? {} : { title: row.title }) })),
    })

  test('/resume 记录原文，目录到手后才开选择器', () => {
    const app = live()

    app.type('/resume ')
    app.press(ENTER)
    app.spy.emit(state('s1', [{ id: 's1', title: '甲的事' }, { id: 's2', title: '乙的事' }]))

    expect(app.view().dock.kind).toBe('picker')
    expect(app.rows()).toEqual([{"echoed":true,"key":"user.echo:0","kind":"user","text":"/resume "}])
  })

  /**
   * 选定之后**不再当场发回执**——回执挪到**答复**那一侧。
   *
   * 由头：换会话要**翻页**（清可见屏），而清屏发生在「页号一变」那一瞬——选定那一刻写下的
   * 字会被一并推进 scrollback，新那一页的界上就没有它了。故这里连着判两跳：
   * **选定＝发命令 ＋ 收起抽屉**（还没回执）→ **答复到了＝留回执**。
   */
  test('上下选 ＋ 回车选定 —— 发 `session.open`；**回执等答复到了才留**', () => {
    const app = live()

    app.type('/resume ')
    app.press(ENTER)
    app.spy.emit(state('s1', [{ id: 's1', title: '甲的事' }, { id: 's2', title: '乙的事' }]))
    app.press({ kind: 'down' })
    app.press(ENTER)

    expect(app.commands()).toContainEqual({ type: 'session.open', session: 's2' })
    expect(app.view().dock.kind).toBe('input')
    // 还没答复：一个字都不许说（说了就是「切过去」这句谎话先落地）
    expect(app.rows().some((row) => row.kind === 'receipt')).toBe(false)

    // 答复到了（活跃位真换了）⇒ 留一行，且**带上那条的名字**（不是拿 id 顶上）
    app.spy.emit(state('s2', [{ id: 's1', title: '甲的事' }, { id: 's2', title: '乙的事' }]))
    expect(app.view().toast).toMatchObject({ message: '已切到 乙的事', tone: 'info' })
  })

  test('选的是**当下这条**——当场回执，不发命令（内核那一侧本就不发事件）', () => {
    const app = live()

    app.type('/resume ')
    app.press(ENTER)
    app.spy.emit(state('s1', [{ id: 's1', title: '甲的事' }, { id: 's2', title: '乙的事' }]))
    app.press(ENTER) // 光标起点就是当下这条

    expect(app.commands()).not.toContainEqual(expect.objectContaining({ type: 'session.open' }))
    expect(app.view().toast).toMatchObject({ message: '已切到 甲的事', tone: 'info' })
  })

  /** 内核忙时切不动（`BUSY_NOTE`）——**不说「已切到」**，照内核那句说（接上 `note`）。 */
  test('答复带 `note`（切不动）——留的是那句 note，不冒「已切到」', () => {
    const app = live()

    app.type('/resume ')
    app.press(ENTER)
    app.spy.emit(state('s1', [{ id: 's1', title: '甲的事' }, { id: 's2', title: '乙的事' }]))
    app.press({ kind: 'down' })
    app.press(ENTER)

    app.spy.emit(
      event('session.state', {
        active: 's1',
        sessions: [{ archived: false, id: 's1', at: 0, title: '甲的事' }],
        note: '正在跑一轮——先 Ctrl+C 中断，再切会话（同一时刻只有一个活跃会话）',
      }),
    )

    const last = app.rows().at(-1)
    expect(last).toMatchObject({ kind: 'receipt' })
    expect(last?.kind === 'receipt' ? last.text : '').toContain('正在跑一轮')
    expect(app.view().toast?.message.startsWith('已切到') ?? false).toBe(false)
  })

  test('`esc` 取消 —— **不留痕迹**（记录区与回执都没有）', () => {
    const app = live()

    app.type('/resume ')
    app.press(ENTER)
    app.spy.emit(state('s1', [{ id: 's1' }]))
    app.press({ kind: 'escape' })

    expect(app.view().dock.kind).toBe('input')
    expect(app.rows()).toEqual([{"echoed":true,"key":"user.echo:0","kind":"user","text":"/resume "}])
  })

  /**
   * ⚠️ **本条已按模型目录读侧契约更新**——早期曾以空参 `model.switch` 触发失败提示来打开列表，
   * （发空参的 `model.switch`、拿**失败缘由**当列表说明）。
   *
   * - **原锚**：`command: model.switch`（空参）＋ `model.switched{ok:false}` 开选择器；
   * - **规格为什么变**：立了**读侧命令** `model.list`（答复 `model.catalog`，**不落库**），
   *   并给了**注册表全量**——契约注里明写这条与 `model.switch` 的分工：「读面不该以
   *   『换失败了』作答，也不该因此落库一笔」；
   * - **新锚**：`/model` 不带参数 ⇒ 发 `model.list`；答复 `model.catalog` 开选择器，
   *   列表＝**全量**（含这趟会话从未调用过的条目）。
   */
  test('`/model` 不带参数 —— **问一次条目表**（读侧命令），答复开选择器', () => {
    const app = live()

    app.type('/model ')
    app.press(ENTER)
    expect(app.commands()).toContainEqual({ type: 'model.list' })
    // **不是**换模型：读面以「换失败了」作答是旧形状（见上）
    expect(app.commands()).not.toContainEqual({ type: 'model.switch' })

    app.spy.emit(
      event('model.catalog', {
        entries: [
          { provider: 'minimax', cache: { snapshot: { provider: 'minimax', scope: 'fixture', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } }, },
          { provider: 'local', cache: { snapshot: { provider: 'local', scope: 'fixture', fetchedAt: 1, models: [{ id: 'qwen3' }] } }, },
        ],
        current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'minimax', model: 'MiniMax-M3' },
      }),
    )

    app.press(ENTER) // **2026-11-22 裁定**：/model 本体＝档位切换器（映射编辑移去 /config）
    expect(app.view().dock.kind).toBe('picker')
    const dock = app.view().dock
    // 三档直选：当前档带 ●（`current`），未配置的档也可见（说明怎么去配）
    const rows = dock.kind === 'picker' ? dock.picker.rows : []
    expect(rows.map((row) => row.value)).toEqual(['cantrip', 'spell', 'arcane'])
    expect(rows.find((row) => row.value === 'cantrip')?.current).toBe(true)
    expect(rows.find((row) => row.value === 'spell')?.meta).toContain('尚未配置')
  })

  /**
   * **顺序判据**（命令结果读数回归）。
   *
   * 钉的规格＝「先接订阅、后放开输入」那条**顺序纪律**在「命令 → 答复」这一跳上的另一面：
   * 答复可能在 `send` **之内**就回来——进程内传输是**直连**的（`createInProcessTransportPair`
   * 的 `send` 直接 publish）。故提交 slash 必须**先落地、后发命令**：反过来，外层那次
   * **基于旧快照**的 `commit` 会把答复刚写进视图的东西**整个盖掉**。
   *
   * ⚠️ 判据必须**同步应答**才咬得住——在回车**之后**再投答复是模拟异步回话，那样旧实现也绿。
   * （既有那几条正是那么写的，所以这个缺陷在真机上活了下来：`/model` 的选择器**一直开不出来**，
   * `model.catalog` 到了、`view.models` 也写上了，随即被盖回输入区。）
   */
  test('答复**在 `send` 之内**同步回来时，`/model` 的选择器照样开（顺序）', () => {
    const commands: Command[] = []
    const listeners: ((event: KernelEvent) => void)[] = []
    const transport = {
      send: (command: Command) => {
        commands.push(command)
        // **同步应答**——进程内传输的真样子（直连，不经队列）
        if (command.type === 'model.list') {
          const reply = event('model.catalog', {
            entries: [
              { provider: 'minimax', cache: { snapshot: { provider: 'minimax', scope: 'fixture', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } }, },
              { provider: 'minimax-m2', cache: { snapshot: { provider: 'minimax-m2', scope: 'fixture', fetchedAt: 1, models: [{ id: 'MiniMax-M2' }] } }, },
            ],
            current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'minimax', model: 'MiniMax-M3' },
            // 分母随答复来（按 `current` 算的那一格，不从默认行推算）
            currentInputBudget: 200_000,
          })
          for (const listener of [...listeners]) listener(reply)
        }
      },
      subscribe: (listener: (event: KernelEvent) => void) => {
        listeners.push(listener)
        return () => {}
      },
    }

    const shell = createShell(transport as never, { magicBase: '/test/.magic' })
    for (const char of '/model ') shell.key({ kind: 'char', char })
    shell.key({ kind: 'enter' })

    const view = shell.getView()

    // 头一条是打 `/` 时那次目录查询（见 `ASK_SKILLS`）；被测的是**它的答复与 `model.list`
    // 的答复都在 `send` 之内同步回来**时，视图有没有被盖回去
    expect(commands.map((command) => command.type)).toEqual(['skills.list', 'input.submit', 'model.list'])
    expect(view.dock.kind).toBe('picker') // **没被盖回输入区**
    expect(view.models).toHaveLength(2) // 条目表留住了
    // ④ 的分母也留住了——**数值来自答复那一格**（按 `current` 算，不从默认行推算）
    expect(view.status.window).toBe(200_000)
  })
})

// ══ Ctrl+C ═══════════════════════════════════════════════════════════

describe('Ctrl+C（空闲按两次退出 · 有在途工作开三选）', () => {
  test('空闲第一下**不退出**——只把那一行挂上；第二下才走', () => {
    const idle = live()

    expect(idle.press({ kind: 'ctrl+c' }).exit).toBe(false)
    expect(idle.view().exitArmed).toBe(true) // 那一行挂上了（画不画是渲染层的事）

    expect(idle.press({ kind: 'ctrl+c' }).exit).toBe(true) // 第二下：交回组件去退
    expect(idle.commands()).toEqual([]) // 两下都没惊动内核
  })

  test('两下之间**敲一个字** ⇒ 那一行撤掉，且「再按一次」不作数了（要重新按两下）', () => {
    const idle = live()

    idle.press({ kind: 'ctrl+c' })
    idle.type('甲') // 用户又不想走了
    expect(idle.view().exitArmed).toBe(false)
    expect(idle.view().draft).toBe('甲') // 那一个字正常落进草稿

    // 有稿先清空；清稿不计入双按退出。
    expect(idle.press({ kind: 'ctrl+c' }).exit).toBe(false)
    expect(idle.view().draft).toBe('')
    expect(idle.view().exitArmed).toBe(false)
    expect(idle.press({ kind: 'ctrl+c' }).exit).toBe(false)
    expect(idle.view().exitArmed).toBe(true)
    expect(idle.press({ kind: 'ctrl+c' }).exit).toBe(true)
  })

  test('两下之间**别的键**（`esc` 这类不落草稿的）同样把它撤掉', () => {
    const idle = live()

    idle.press({ kind: 'ctrl+c' })
    idle.press({ kind: 'escape' })

    expect(idle.view().exitArmed).toBe(false)
    expect(idle.press({ kind: 'ctrl+c' }).exit).toBe(false) // 又从第一下起算
  })

  /**
   * ⚠️ **判**（原锚 / 为何变 / 新锚）——下面三条原先都锚在 `turn.interrupt` 上。
   *
   * - **原锚**：工作中／接管中那一下**替用户发一次中断**，且「门当场撤掉」。
   * - **为何变**：有在途工作那一下从「替用户决定」改成「**把问题摆出来**」（设计 · 会话与
   *   运行管理「Ctrl+C：选择当前任务去向」）：停掉 / 转后台 / 停掉并退出，由用户在那一屏上选。
   * - **新锚**：那一下开三选（`dock.source === 'task'`），**一个命令都不发**；那一道空闲的
   *   门（`exitArmed`）照旧当场撤掉——它说的是「再按一次就退出」，而屏上换的是三选，
   *   留着它就是一句不再为真的话。
   *
   * ⚠️ 三选那一屏自己的键位（↑↓ / 回车 / esc / 再按 ctrl+c）归 `idle-exit.test.ts` 那一节，
   * 这里只量「那一下把哪一条路挑起来了」。
   */
  test('挂上之后这一轮又跑起来了 ⇒ 开三选，**不是「第二次按」**（门也当场撤掉）', () => {
    // ⚠️ 常态下够不着（提交那一跳是按键，已经把门撤了）；够得着的情形是「恢复跑出在途
    //    那一轮」——第一下按在恢复跑完之前。这一条钉的是：真碰上了也**不许**直接退出。
    const app = live()
    app.press({ kind: 'ctrl+c' })
    app.spy.emit(event('turn.start', {}))
    expect(app.view().exitArmed).toBe(true) // 起手挂上的那一下还在

    expect(app.press({ kind: 'ctrl+c' }).exit).toBe(false) // 不退
    expect(app.view().exitArmed).toBe(false)
    expect(app.view().dock).toMatchObject({ kind: 'picker', picker: { source: 'task' } })
    expect(app.commands()).toEqual([]) // **不发中断**（旧锚钉的那一条）
  })

  test('工作中按 Ctrl+C ⇒ 开三选，一个命令都不发（不停、不退）', () => {
    const busy = live()
    busy.spy.emit(event('turn.start', {}))

    expect(busy.press({ kind: 'ctrl+c' }).exit).toBe(false)
    expect(busy.view().dock).toMatchObject({ kind: 'picker', picker: { source: 'task' } })
    expect(busy.commands()).toEqual([])
  })

})

// ══ `/exit`══════════════════════════════════════════════════════

/**
 * **`/exit` 一次就走**（设计 · 命令行与配置的会话入口表 ＋ 会话与运行管理的
 * 「离开、停止与异常退出」）。
 *
 * 那三条判据的由来：**「按两次」那条规矩针对的是 Ctrl+C 这个随手按的键**（它在
 * 「工作中＝中断／空闲＝退出」之间跳，用户没法预期）；`/exit` 是**打出来的词**，
 * 本来就已经是「有意的」。故它**不挂 `exitArmed`**——那一格是给 Ctrl+C 的。
 *
 * ⚠️ **它退的方式与 Ctrl+C 不同**（2026-09-24 用户裁）：`/exit`＝**停掉当前这条会话，
 * 资源确认退出之后才退界面**；Ctrl+C 两次＝**只离开**，工作继续。故下面这组用例判的是
 * **两跳**：敲下去那一跳只把停止的意图发出去（**不退**），等 `done` 到了才放行。
 */
describe('/exit（退场：与 Ctrl+C 同一门，只少空闲的双击）', () => {
  /** 打一整条 slash 并回车——回的是**回车那一下**的效果。 */
  function run(app: ReturnType<typeof live>, text: string) {
    app.type(text.endsWith(' ') ? text : text + ' ')
    return app.press(ENTER)
  }

  /** 一条会话在场（`session.state` 把活跃位定下来）。 */
  function withSession(app: ReturnType<typeof live>, id = 's1'): void {
    app.spy.emit(event('session.state', { active: id, sessions: [{ archived: false, id, at: 0, title: '甲的事' }] }))
  }

  /**
   * **停止那条线的假来路**（`stop` 发意图、`stopped` 回报告）。
   *
   * 它就是外壳与「本机管理者」之间的那两格——用例据此**按拍子**把报告喂回去，
   * 判「等到了没有」。
   */
  function stopWire() {
    const asked: { readonly session: string; readonly scope: StopScope }[] = []
    let report: ((one: StopReport) => void) | undefined

    return {
      asked,
      stop: (session: SessionId, scope: StopScope) => {
        asked.push({ session, scope })
      },
      stopped: (listener: (one: StopReport) => void) => {
        report = listener
      },
      /**
       * 管理者回一拍（`accepted` / `done` / `unconfirmed`）——scope 缺省**按这条会话实际
       * 被发的档位**回（真管理者回执就是按所发档位回的；没有发过才落到 `run`）。
       */
      tell: (session: string, phase: StopPhase, extra: { scope?: StopScope; note?: string } = {}) => {
        const last = [...asked].reverse().find(one => one.session === session)?.scope ?? 'run'
        report?.({
          session,
          scope: extra.scope ?? last,
          phase,
          ...(extra.note === undefined ? {} : { note: extra.note }),
        })
      },
    }
  }

  test('空闲敲下 ⇒ **当场就退**（与双击 Ctrl+C 同路：没活在跑，一条停止都不发）', () => {
    const wire = stopWire()
    const app = live({ stop: wire.stop, stopped: wire.stopped })
    withSession(app)

    expect(run(app, '/exit').exit).toBe(true) // 敲命令本身就是显式行为——不走「再按一次」那道武装
    expect(app.view().exitArmed).toBe(false) // 那道门是给 ctrl+c 的
    // 2026-12-08 裁定：/exit ≡ 双击 Ctrl+C——没活在跑就没有可停的东西，一条停止都不发
    expect(wire.asked).toEqual([])
    // 这一条**不发** `turn.interrupt`，目录查询那一条是打 `/` 发的
    expect(app.commands()).toEqual([{ type: 'history.read', session: 's1' }, ASK_SKILLS, { type: 'input.submit', local: true, text: '/exit ', refs: [], ref: expect.any(String) }])
  })

  test('在跑敲下 ⇒ **与 Ctrl+C 同一门**：开「当前任务去向」三选，一项都不自动执行', () => {
    const wire = stopWire()
    const app = live({ stop: wire.stop, stopped: wire.stopped })
    withSession(app)
    app.spy.emit(event('turn.start', {})) // 这一轮在跑

    expect(run(app, '/exit').exit).toBe(false) // 开的是门，不是退场
    expect(app.view().dock).toMatchObject({ picker: { source: 'task' } })
    // 打开本身不改变执行（同一条：没有倒计时或自动确认）
    expect(wire.asked).toEqual([])
  })

  /**
   * **首条消息正跑着的那几百毫秒**（在真 PTY 上撞到的）：这一轮在跑，而外壳手上
   * **还没有会话 id**（`session.state` 那一声答复还没到）。
   *
   * 2026-12-08 裁定：`/exit` 此刻与 Ctrl+C 同一门——**照样开三选**，不猜一条、也不降级成
   * 「只离开」。从三选里明选「停止并退出」才挂上等待，活跃位一到接着办。
   */
  test('**会话还没认出来时敲**：照样开三选；选「停止并退出」⇒ 挂上等，活跃位一到再停', () => {
    const wire = stopWire()
    const app = live({ stop: wire.stop, stopped: wire.stopped })
    app.spy.emit(event('turn.start', {})) // 这一轮在跑，但 `session.state` 还没来

    expect(run(app, '/exit').exit).toBe(false)
    expect(app.view().dock).toMatchObject({ picker: { source: 'task' } }) // 与 Ctrl+C 同一门
    expect(wire.asked).toEqual([]) // 还不知道是哪一条，一条都不停

    // 从三选里明选「停止并退出」（第三项）
    app.press({ kind: 'down' })
    app.press({ kind: 'down' })
    app.press(ENTER)
    expect(wire.asked).toEqual([]) // 会话 id 仍未到——挂上等（`waitsForSession`），不猜一条

    // 活跃位到了（这一声答复把会话 id 带出来）⇒ 接着把刚才那一下办完（按角色发重档）
    app.spy.emit(
      event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '甲的事' }] }),
    )
    expect(wire.asked).toEqual([{ session: 's1', scope: 'collaboration' }])

    wire.tell('s1', 'done')
    expect(app.view().leaving).toBe(true)
  })

  /**
   * **那道门不活过头**：三选开着、等的那一轮自己收场了 ⇒ 选哪一项都不执行（「不误停」）。
   *
   * 不带这条的话，收场后随手一格就会停一条**已经不在的运行**——或者更坏：停到刚派出去的
   * 下一代。三选的身份校验（`stillBound`）管的就是这个。
   */
  test('在跑开了三选、那一轮**自己收场**了 ⇒ 选哪一项都不执行、菜单收起（不误停下一代）', () => {
    const wire = stopWire()
    const app = live({ stop: wire.stop, stopped: wire.stopped })
    app.spy.emit(event('turn.start', {}))
    run(app, '/exit')
    expect(app.view().dock).toMatchObject({ picker: { source: 'task' } })

    app.spy.emit(event('turn.end', { reason: 'settled' })) // 这一轮自己收束了
    app.press(ENTER) // 默认第一项「停止当前工作」——身份已不成立

    expect(wire.asked).toEqual([]) // 一条停止都不发
    expect(app.view().dock.kind).toBe('input') // 菜单也收了
    expect(app.view().leaving).toBe(false)

    // 而且**不会**在后来的那一条上补一刀
    app.spy.emit(
      event('session.state', { active: 's2', sessions: [{ archived: false, id: 's2', at: 0, title: '乙的事' }] }),
    )
    expect(wire.asked).toEqual([])
  })

  test('**真·空手开机**（一个会话都没有、也没在跑）：没有可停的东西——直接走', () => {
    const wire = stopWire()
    const app = live({ stop: wire.stop, stopped: wire.stopped })

    expect(run(app, '/exit').exit).toBe(true)
    expect(wire.asked).toEqual([]) // 一条停止都不发
  })

  test('多写了词 ⇒ 如实回一句，**不退也不停**（不带参数，同 `/clear` 的姿势）', () => {
    const wire = stopWire()
    const app = live({ stop: wire.stop, stopped: wire.stopped })
    withSession(app)

    expect(run(app, '/exit 现在').exit).toBe(false)
    expect(app.view().leaving).toBe(false)
    expect(wire.asked).toEqual([])
    expect(app.view().toast).toMatchObject({ message: '认得的用法：/exit（不带参数）' })
  })

  // ══ 「停止并退出」的核销闸（三选第三项——重停按角色发，核销之后才放行）══════════

  describe('「停止并退出」的核销闸', () => {
    const ARM: ShellKey = { kind: 'ctrl+c' }
    const DOWN: ShellKey = { kind: 'down' }

    /** 工作中开三选、明选第三项「停止并退出」。 */
    const pickStopExit = (app: ReturnType<typeof live>): void => {
      app.press(ARM)
      app.press(DOWN)
      app.press(DOWN)
      app.press(ENTER)
    }

    test('**受理了还不走**——`done` 到了才放行（「资源确认退出之后」）', () => {
      const wire = stopWire()
      const app = live({ stop: wire.stop, stopped: wire.stopped })
      withSession(app)
      app.spy.emit(event('turn.start', {}))
      pickStopExit(app)

      expect(wire.asked).toEqual([{ session: 's1', scope: 'collaboration' }])
      wire.tell('s1', 'accepted')
      // 这一拍只是「受理」——此刻走出门就是「发出去就走」，正是设计防的那件事
      // （2026-12-04：受理拍不再落行——过程态归状态行，见 stopReceiptOf）
      expect(app.view().leaving).toBe(false)
      expect(app.rows().some((row) => row.kind === 'receipt' && row.text.includes('正在停'))).toBe(false)

      wire.tell('s1', 'done')
      expect(app.view().leaving).toBe(true) // 可以走了（界面那一层看着这一格收摊）
      expect(app.rows().some((row) => row.kind === 'receipt' && row.text.includes('停了'))).toBe(false)
    })

    /**
     * ⚠️ **判**（原锚 / 为何变 / 新锚）——
     *
     * - **原锚**：「停不掉：如实说『没能停掉…』，**也照样放行**」（由头是「不把用户卡在这儿」）。
     * - **为何变**：2026-09-26 规划裁决——「**停止未完成时留在界面如实说明**；不得自动退场
     *   或伪报转后台成功」。停没停成还没证实就走人，屏上留下的是一句已经不作数的「正在停…」，
     *   而用户走出门时以为停了：那正是「伪报已停止」的另一种写法。
     * - **新锚**：**不放行**（`leaving` 照旧为假），实话照说；要只离开，另有一扇门
     *   ——三选里的「转到后台」（它不假装停过）。判据从「照样放行」翻成「**留在界面**」，
     *   「不谎称已停」那半句一字未改。
     */
    test('**停不掉**：如实说「没能停掉…」，**留在界面**（不伪报已停、也不自动走）', () => {
      const wire = stopWire()
      const app = live({ stop: wire.stop, stopped: wire.stopped })
      withSession(app)
      app.spy.emit(event('turn.start', {}))
      pickStopExit(app)

      wire.tell('s1', 'accepted')
      wire.tell('s1', 'unconfirmed', { note: '那一个进程认不出归属——一个信号都没发' })

      expect(app.rows().at(-1)).toMatchObject({
        kind: 'receipt',
        text: '没能停掉「甲的事」：那一个进程认不出归属——一个信号都没发',
      })
      // **不谎称已停**（那一行说的是「没能停掉」）· **也不走出去**（等的那一拍没来）
      expect(app.view().leaving).toBe(false)
      // 而「现在能去哪儿」由**另一条路**说：要只离开，走三选里的「转到后台」（见工作中断退出测试）
    })

    test('**别的报告不放行**——别的会话 / 局部那一档都与我这一趟无关', () => {
      const wire = stopWire()
      const app = live({ stop: wire.stop, stopped: wire.stopped })
      withSession(app)
      app.spy.emit(event('turn.start', {}))
      pickStopExit(app)

      wire.tell('s2', 'done') // 别的窗口停的 —— 与我这一趟无关
      expect(app.view().leaving).toBe(false)

      // 同一会话、但**局部**那一档（`turn`）——那不是「这条停了」（那条运行还在）
      wire.tell('s1', 'done', { scope: 'turn' })
      expect(app.view().leaving).toBe(false)

      // 正等的那一条、那一档来了才放行
      wire.tell('s1', 'accepted')
      expect(app.view().leaving).toBe(false)
      wire.tell('s1', 'done')
      expect(app.view().leaving).toBe(true)
    })

  })

})

// ══ 重建 ═════════════════════════════════════════════════════════════

describe('重建（`session.history` 分块）', () => {
  const entry = (id: number, text: string) => ({ id, kind: 'user' as const, content: { text }, at: id })

  test('分块攒、`done` 到了才铺屏；条目按序成行', () => {
    const app = live()

    app.spy.emit(state1('s1'))
    app.spy.emit(event('session.history', { session: 's1', entries: [entry(1, '第一句')], done: false }))
    expect(app.rows()).toEqual([]) // 还没收齐——不铺

    app.spy.emit(event('session.history', { session: 's1', entries: [entry(2, '第二句')], done: true }))
    expect(app.rows().map((row) => row.kind === 'user' && row.text)).toEqual(['第一句', '第二句'])
  })

  test('**不是当下那条的块直接丢**（分块会跨切换）', () => {
    const app = live()

    app.spy.emit(state1('s1'))
    app.spy.emit(event('session.history', { session: '别的会话', entries: [entry(9, '不该出现')], done: true }))

    expect(app.rows()).toEqual([])
  })

  test('切换 ⇒ 主动读一次历史（重建由那次触发）', () => {
    const app = live()

    app.spy.emit(state1('s1'))
    app.spy.emit(event('session.state', { active: 's2', sessions: [{ archived: false, id: 's2', at: 0 }] }))

    expect(app.commands()).toContainEqual({ type: 'history.read', session: 's2' })
  })

  test('空白页首输建会话：不再发多余 history.read，不丢失首轮流式文本', () => {
    const app = live()
    app.type('你好')
    app.press(ENTER)
    const submit = app.commands().find(cmd => cmd.type === 'input.submit') as { type: 'input.submit'; ref: string }
    expect(submit).toBeDefined()

    app.spy.emit(state1('s-new'))
    expect(app.commands().some(cmd => cmd.type === 'history.read')).toBe(false)

    app.spy.emit(event('message.user', { entry: 1, refs: [submit.ref] }, { session: 's-new' }))
    app.spy.emit(event('model.delta', { channel: 'text', text: '收到，' }, { session: 's-new', id: 2 }))
    app.spy.emit(event('model.delta', { channel: 'text', text: '我在。' }, { session: 's-new', id: 3 }))

    expect(app.shell.getView().queued).toEqual([])
    expect(app.rows().find(row => row.kind === 'assistant')).toMatchObject({ text: '收到，我在。' })
  })

  test('流式期间收到 session.history 仍保留在途增量，并按已入库条目清理 queued', () => {
    const app = live()
    app.type('你好')
    app.press(ENTER)
    const submit = app.commands().find(cmd => cmd.type === 'input.submit') as { type: 'input.submit'; ref: string }

    app.spy.emit(state1('s1'))
    app.spy.emit(event('input.pending', {
      inputs: [{ ref: submit.ref, purpose: 'current', input: { text: '你好', ref: submit.ref }, state: 'consumed', entry: 1, turn: 1, at: 1, revision: 2 }],
    }, { session: 's1' }))
    app.spy.emit(event('model.delta', { channel: 'text', text: '收到，' }, { session: 's1', id: 10 }))

    app.spy.emit(event('session.history', { session: 's1', entries: [entry(1, '你好')], done: true }, { session: 's1' }))
    app.spy.emit(event('model.delta', { channel: 'text', text: '我在。' }, { session: 's1', id: 11 }))

    expect(app.shell.getView().queued).toEqual([])
    expect(app.rows().find(row => row.kind === 'assistant')).toMatchObject({ text: '收到，我在。' })
  })

  test('resumed 快照与水位后增量在 session.history 收尾时按序合并不丢前段', () => {
    let resumeHandler: ((gen: number, snapshot: import('@magic/protocol').RunSnapshot) => void) | undefined
    const app = live({
      resumed: { subscribe(listener) { resumeHandler = listener; return () => { resumeHandler = undefined } } },
    })

    app.spy.emit(state1('s1'))
    resumeHandler?.(1, {
      watermark: 5,
      turnOpen: true,
      text: '收到',
      tools: [],
      thinking: '',
    } as import('@magic/protocol').RunSnapshot)
    app.spy.emit(event('model.delta', { channel: 'text', text: '，我在。' }, { session: 's1', id: 6 }))
    app.spy.emit(event('session.history', { session: 's1', entries: [entry(1, '你好')], done: true }, { session: 's1' }))

    expect(app.rows().find(row => row.kind === 'assistant')).toMatchObject({ text: '收到，我在。' })
  })

  test('接回快照先铺了行再落 session.state（满载下的到达顺序）：history.read 不被误判省掉', async () => {
    let resumeHandler: ((gen: number, snapshot: import('@magic/protocol').RunSnapshot) => void) | undefined
    const app = live({
      resumed: { subscribe(listener) { resumeHandler = listener; return () => { resumeHandler = undefined } } },
    })

    await withFakeTimers(async (clock) => {
      // **另一扇窗接回**：resumed 快照先到手（300ms settle 后落屏），此刻本窗没提交过任何
      // 输入（lastSubmit 空、队列为空）——历史得照常读，不能把快照行误认成「空白页首输」。
      resumeHandler?.(1, {
        watermark: 4,
        turnOpen: false,
        text: '离开前那一句的尾巴',
        tools: [],
        thinking: '',
      } as import('@magic/protocol').RunSnapshot)
      await clock.advance(360)
    })

    app.spy.emit(state1('s-resume'))
    expect(app.commands().some(cmd => cmd.type === 'history.read')).toBe(true)
  })
})

function state1(active: string) {
  return event('session.state', { active, sessions: [{ archived: false, id: active, at: 0 }] })
}

// ══ 补：会话命令与粘贴的其余分支 ═════════════════════════════════════

describe('会话命令的其余分支', () => {
  /**
   * `/clear`——**回执就是清屏本身**，不另发文案（设计 · 命令行与配置）。
   *
   * ⚠️ **条那句 `· 已开一条新会话` 随之作废**（工单明文）：换个会话要翻页，
   * 屏上那一下**已经说明了一切**，再补一句「开了」就是把同一件事说两遍。
   */
  test('`/clear`——发 `session.new`；记录区**一行都不添**', () => {
    const app = live()

    app.type('/clear ')
    const before = app.rows().length
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/clear ","type":"input.submit"}, { type: 'session.new' }])
    expect(app.rows().length).toBe(before + 1)
    expect(app.rows().at(-1)).toMatchObject({ kind: 'user', text: '/clear ' })
    expect(app.rows().some((row) => row.kind === 'receipt')).toBe(false)
  })

  /** `/clear` 是**一个动作**，不是一族动作的入口——多写的词照实说一句，不当交代发出去。 */
  test('`/clear <多余>`——只说用法，不发命令', () => {
    const app = live()

    app.type('/clear 别的')
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/clear 别的","type":"input.submit"}])
    expect(app.view().toast).toMatchObject({ message: '认得的用法：/clear（不带参数）' })
  })

  test('`/rename <文本>`——发 `session.rename`（带上当下那条的 id）', () => {
    const app = live()
    app.spy.emit(
      event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0, title: '甲的事' }] }),
    )

    app.type('/rename 换个名字')
    app.press(ENTER)

    expect(app.commands()).toEqual([
      { type: 'history.read', session: 's1' }, ASK_SKILLS,
      { type: 'input.submit', local: true, text: '/rename 换个名字', refs: [], ref: expect.any(String) },
      { type: 'session.rename', session: 's1', title: '换个名字' },
    ])
  })

  test('`/rename` 不带文本——只提示用法，不发命令', () => {
    const app = live()

    app.type('/rename ')
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/rename ","type":"input.submit"}])
    expect(app.view().toast).toMatchObject({ message: '要改成什么？/rename <文本>' })
  })

  test('`/rename` 还没有会话——如实说一句，不发命令（改名不是开张的动作）', () => {
    const app = live()

    app.type('/rename 叫个名字')
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/rename 叫个名字","type":"input.submit"}])
    expect(app.view().toast).toMatchObject({ message: '还没有会话可改名——先交代一句开张' })
  })

  test('`/resume <不认得>`——如实说一句，不发命令', () => {
    const app = live()

    app.type('/resume 乱写的')
    app.press(ENTER)

    expect(app.commands()).toEqual([ASK_SKILLS, {"local":true,ref:expect.any(String),"refs":[],"text":"/resume 乱写的","type":"input.submit"}])
    expect(app.view().toast).toMatchObject({ message: '认得的用法：/resume——空着回车＝列出可选（带名字找那一路还没定）' })
  })
})

describe('粘贴（非接管）', () => {
  test('落进草稿——不当作按键序列', () => {
    const app = live()

    app.press({ kind: 'paste', text: '粘一段' })
    expect(app.view().draft).toBe('粘一段')

    app.press(ENTER)
    expect(app.commands()).toEqual([{ type: 'input.submit', text: '粘一段', purpose: 'current', ref: expect.any(String) }])
  })
})

describe('选择器选定模型', () => {
  test('选定 ⇒ 发 `model.switch`（回执由内核的 `model.switched` 给）', () => {
    const app = live()
    // 已有会话时才发 `model.switch`；还没有会话的那条路见「还没有会话：选择留在窗口」。
    app.spy.emit(event('session.state', { active: 'fixture', sessions: [{ archived: false, id: 'fixture', title: '夹具会话', at: 1 }] }))
    app.spy.emit(event('model.call.start', { choice: 'cantrip', model: 'MiniMax-M3', provider: 'minimax' }))

    app.type('/model ')
    app.press(ENTER)
    // 条目表回来了才开选择器（`model.catalog` 的读侧答复）——选定那一步与入口无关，故这条判据不变
    app.spy.emit(
      event('model.catalog', {
        entries: [{ provider: 'minimax', cache: { snapshot: { provider: 'minimax', scope: 'test', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } } }],
        configuredModels: { cantrip: { provider: 'minimax', model: 'MiniMax-M3' } },
        current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'minimax', model: 'MiniMax-M3' },
      }),
    )
    for (let i = 0; i < 3; i++) app.press({ kind: 'down' })
    app.press(ENTER) // 工作选择只列配置来源
    app.press(ENTER)

    // **原锚**：`{ type: 'model.switch', provider: 'minimax' }`（选择键＝条目名一件）。
    // **为何变**：选择键是**连接 id ＋ 精确模型 id** 两件（设计明文——合法的两条
    //   连接可以有同名模型，只报连接名认不出是谁）。契约的 `ModelSwitchRequest.model`
    //   本来就是给这个用的。
    // **新锚**：两件一起给。
    expect(app.commands()).toContainEqual({
      type: 'model.switch',
      choice: 'cantrip',
    })
    expect(app.view().dock.kind).toBe('input')
  })
})

describe('还没有会话：模型选择留在窗口', () => {
  test('选定不发命令；回执说清下一条消息起用它，发送时随交代带上', () => {
    const app = live()
    // 连接已经有了、会话还没建立——窗口自己记下选择（用户 2026-11-19 定）
    app.type('/model ')
    app.press(ENTER)
    app.spy.emit(
      event('model.catalog', {
        entries: [{ provider: 'minimax', cache: { snapshot: { provider: 'minimax', scope: 'test', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } } }],
        configuredModels: { cantrip: { provider: 'minimax', model: 'MiniMax-M3' } },
        current: { protocol: 'chat-completions', endpoint: 'https://fixture.invalid/v1', choice: 'cantrip' as const, provider: 'minimax', model: 'MiniMax-M3' },
      }),
    )
    for (let i = 0; i < 3; i++) app.press({ kind: 'down' })
    app.press(ENTER) // 工作选择
    app.press(ENTER) // cantrip 现在是选择器首行

    expect(app.commands().some(command => command.type === 'model.switch')).toBe(false)
    expect(app.view().modelChoice).toEqual({ choice: 'cantrip' })
    expect(app.view().toast?.message).toContain('Cantrip')
    expect(app.view().toast?.message).toContain('next message')

    app.type('开始干活')
    app.press(ENTER)
    expect(app.commands().at(-1)).toMatchObject({ type: 'input.submit', model: { choice: 'cantrip' } })
  })
})

describe('createHistoryAccumulator 重启读取与去重', () => {
  test('大于 50 条的历史读取中途重来时重置暂存并按 entry.id 去重', () => {
    let view: ShellView = { ...createView(), sessionId: 's-long' }
    const makeEntry = (id: number) => ({
      id,
      at: id * 10,
      kind: 'user' as const,
      content: { text: `msg-${id}` },
    })
    const acc = createHistoryAccumulator({
      getView: () => view,
      commit: (next) => { view = next },
      send: () => {},
      hasEmptyHistory: () => true,
      appendHistory: () => {},
      drawResumed: () => {},
    })

    const chunk1 = Array.from({ length: 50 }, (_, idx) => makeEntry(idx + 1))
    const chunk2 = Array.from({ length: 15 }, (_, idx) => makeEntry(idx + 51))
    // 第一轮读取只送到前 50 条，随后重启新一轮读取并重复送 1..50 再送 51..65
    acc.accumulate({ session: 's-long', entries: chunk1, done: false })
    acc.accumulate({ session: 's-long', entries: chunk1, done: false })
    acc.accumulate({ session: 's-long', entries: chunk2, done: true })

    const userRows = view.settled.filter((row) => row.kind === 'user')
    expect(userRows).toHaveLength(65)
    expect(userRows[0]?.kind === 'user' ? userRows[0].text : '').toBe('msg-1')
    expect(userRows[64]?.kind === 'user' ? userRows[64].text : '').toBe('msg-65')
  })
})
