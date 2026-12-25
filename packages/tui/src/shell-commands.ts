/**
 * 命令解析——`/help` 文案、命令串引用、交代正文的纯解析，以及 **slash 分发**（`runSlash`）。
 *
 * 从 `shell.ts` 拆出的静态解析与命令分发层（`createSlashRouter`——外壳状态经 `SlashHost` 取存器进出，
 * 接线写法与既有 picker 工厂同一模式，行为不变）。
 * 这一层**返回待发的命令、自己不 `send`**（顺序由外壳的 `submit` 决定，见那段注）。
 */
import type { AgentId, Command, KernelEvent } from '@magic/protocol'
import { reasoningText } from './boards/capabilities/models.ts'
import { createModelSettings } from './boards/capabilities/model-settings.ts'
import { currentMember, workTabs } from './boards/conversation/work-graph.ts'
import { durationText, goalElapsedMs } from './boards/conversation/round.ts'
import type { DraftRef } from './components/inline.ts'
import { statusRows } from './shell-status.ts'
import { COMMANDS, appendOutput, appendReceipt, isTargetOffline, openPicker, type PageTurn, type ShellView } from './view.ts'

/** `/help` 沿用记录区输出；命令用法与候选共用登记表。 */
export const HELP_TITLE = '使用帮助'

const HELP_COMMAND_WIDTH = Math.max(...COMMANDS.map(command => command.name.length))

export const HELP_LINES: readonly string[] = [
  '输入任务描述开始工作；/ 查找命令，@ 引用文件或会话。',
  '命令：',
  ...COMMANDS.map(command => `  ${command.name.padEnd(HELP_COMMAND_WIDTH + 2)}${command.summary}`),
  '参数用法：',
  '  /rename <名称> · /skills [关键词] · /compact [本次重点]',
  '  /wt · /wt leave             查看或退出当前 worktree',
  '  /model connect              接入模型连接',
  '  /model manage               管理连接与档位',
  '  /model refresh [连接]       刷新模型列表',
  '  /mcp [服务器]               查看服务器详情',
  '  /mcp reconnect <服务器>     重连服务器',
  '  /target [节点] [路径]       切换工作节点与工作区（/target local 返回本机）',
  '快捷键：',
  '  Enter                发送',
  '  Shift+Enter          换行',
  '  Tab                  补全',
  '  ↑ / ↓                选择候选',
  '  Esc                  临时层返回；主输入运行中停止，保留草稿',
  '  Ctrl+R / /connect    重连当前会话并刷新',
  '  Ctrl+P / Ctrl+N      召回上一条 / 下一条输入',
  '  Ctrl+O               查看记录',
  '  Ctrl+T               展开或收起计划',
  '  Alt+Enter            选择本条输入用途',
  'Ctrl+C：工作中时选择停止、转后台或退出。',
  '空闲时 1 秒内连按两次 Ctrl+C 退出界面，App 继续运行。',
]

export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`
}

/**
 * 一句交代里**用户说的话**——去掉已有的引用区间，再去掉句首那个还没绑上的技能名。
 *
 * 与 `bodyOf` 分开的理由：句首那个斜杠词**此刻还不是引用**（用户正按回车让它变成引用），
 * 故它自己那一截要从「有没有别的话」这笔账里去掉——不去掉的话，`/pdf` 单独一条会被
 * 当成「说了点什么」而直接发出去（一次一个字都没有的交代）。
 */
export function spokenOf(draft: string, refs: readonly DraftRef[], word: string): string {
  const spoken = bodyOf(draft, refs)

  return spoken.startsWith(word) ? spoken.slice(word.length) : spoken
}

export function submittable(draft: string, refs: readonly DraftRef[]): boolean {
  if (bodyOf(draft, refs).trim() !== '') return true

  return refs.some((ref) => ref.kind !== 'skill')
}

function bodyOf(draft: string, refs: readonly DraftRef[]): string {
  let out = ''
  let cursor = 0

  for (const ref of [...refs].sort((left, right) => left.start - right.start)) {
    out += draft.slice(cursor, Math.max(cursor, Math.min(ref.start, draft.length)))
    cursor = Math.max(cursor, Math.min(ref.end, draft.length))
  }

  return out + draft.slice(cursor)
}

/**
 * 模型之外的「等内核回话再开选择器」意图；模型入口由 model-settings 自持。
 *
 * ⚠️ **`'config'` 是唯一一个等三份答复的**（见 `CONFIG_READINGS`）：那一屏的四行里三行的
 * 当前值各有自己的读侧命令，缺一份那一格就只能写「还没问到」。
 */
export type PendingPicker =
  | 'session'
  | 'skills'
  | 'mcp'
  | 'web'
  | 'config'

/**
 * `/config` 开屏要问的那三份读数——**一份都不能少**（少一份，那一格就成了「还没问到」）。
 *
 * ⚠️ **命令与它回来的那一发事件成对写在一处**：分两处写（一处列命令、一处列事件）就有
 * 「加了一份读数、忘了加那条命令」那一类静默失配——而它的表现是**这一屏再也开不出来**
 * （等一份永远不来的答复），最难查的那一形。条数也从这一处取（`CONFIG_READINGS.length`）。
 */
export const CONFIG_READINGS: readonly {
  readonly command: Command
  readonly event: KernelEvent['kind']
}[] = [
  { command: { type: 'model.list' }, event: 'model.catalog' },
  { command: { type: 'mcp.list' }, event: 'mcp.catalog' },
  { command: { type: 'web.list' }, event: 'web.state' },
]

/**
 * 分发层要摸的外壳状态——**只给 slash 命令要动的那几格**，不递整个壳。
 * 取存器由外壳接线（同 picker 工厂的模式）；外壳那侧被写过的意图
 * （`waiting` / `configPending` / `mcpServer` / `turn` / `collaborationQuery`）住在壳上，
 * 这里只记账、不持有。
 */
export type SlashHost = {
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly workspaceRoots: readonly string[] | undefined
  readonly setWaiting: (waiting: PendingPicker | null) => void
  readonly setSkillSeed: (seed: string) => void
  readonly setConfigPending: (pending: ReadonlySet<KernelEvent['kind']>) => void
  readonly setMcpServer: (server: string) => void
  readonly setTurn: (turn: { readonly kind: PageTurn; readonly label: string | null } | null) => void
  readonly setCollaborationQuery: (query: { readonly member?: AgentId } | null) => void
  readonly openSchedule: (from: ShellView) => { readonly view: ShellView; readonly commands: readonly Command[] }
  readonly models: ReturnType<typeof createModelSettings>
  readonly noteResult: (from: ShellView, text: string) => ShellView
}

/**
 * slash 分发——**两种走法在这一处落定**。
 *
 * ⚠️ **返回待发的命令、自己不 `send`**（顺序见外壳 `submit` 里那段注）：进程内传输是
 * **同步**直连的——命令一发出，答复**当场**回到 `onEvent` 改视图；命令若发在 `commit`
 * **之前**，外层那次**基于旧快照**的 `commit` 会把答复的改动整个盖掉。
 * （`/model` 的选择器就这么一直开不出来：`model.catalog` 明明到了，又被盖回输入区。）
 */
export function createSlashRouter(host: SlashHost): (
  from: ShellView,
  text: string,
) => { readonly next: ShellView; readonly commands: readonly Command[]; readonly leaving: boolean } {
  const runSlash = (
    from: ShellView,
    text: string,
  ): { readonly next: ShellView; readonly commands: readonly Command[]; readonly leaving: boolean } => {
    const [word, ...rest] = text.split(/\s+/)
    const arg = rest.join(' ').trim()
    // 命令把这一行整个吃掉了（交互配置型不带正文）——**引用也跟着走**：
    // 它们指向的那段文字已经不在草稿里了（留着就是「正文没了、材料还在」的暗带）。
    const cleared: ShellView = { ...from, draft: '', caret: 0, refs: [] }
    /** 本地这一下的改动 ＋ 待发的命令——两件一起交回调用方（它决定次序）。 */
    const only = (
      next: ShellView,
      ...commands: Command[]
    ): { next: ShellView; commands: readonly Command[]; leaving: boolean } => ({
      next,
      commands,
      leaving: false,
    })

    /**
     * 断线时先检查连接：需要引擎的命令不在本地留下半开页面或等待态，
     * 直接回一句说明并保留草稿；纯壳命令（`/help`、`/status`、`/exit`）照常可用。
     */
    const needs: readonly Command['type'][] = word === '/clear' ? ['session.new']
      : word === '/ps' ? ['collaboration.read', 'background.list']
        : word === '/schedule' ? ['schedule.list', 'schedule.runs']
        : word === '/resume' ? ['session.list']
          : word === '/rename' ? ['session.rename']
            : word === '/skills' ? ['skills.list']
              : word === '/config' ? ['model.list', 'mcp.list', 'web.list']
                : word === '/mcp' ? ['mcp.list']
                  : word === '/web' ? ['model.list', 'web.list']
                    : word === '/model' ? ['model.list']
                      : word === '/effort' ? (arg === '' ? ['model.list'] : [])
                        : word === '/wt' ? (arg === 'leave' ? ['worktree.leave'] : ['worktree.list'])
                          : word === '/goal' ? (
                            arg.trim() === 'stop' ? ['goal.stop']
                              : arg.trim() === 'pause' ? ['goal.pause']
                                : arg.trim() === '' ? (from.goal?.status === 'paused' ? ['goal.resume'] : [])
                                  : ['goal.set']
                          )
                            : []
    const offline = (): { next: ShellView; commands: readonly Command[]; leaving: boolean } =>
      only({ ...cleared, toast: { message: 'Engine 未连接；草稿保留，按 Ctrl+R 重连', tone: 'warn' as const } })
    if (!host.isConnected() && needs.length > 0) return offline()

    const remoteRoundtripCommands = new Set([
      '/clear', '/ps', '/schedule', '/resume', '/rename', '/skills', '/config', '/mcp',
      '/web', '/model', '/effort', '/wt', '/goal',
    ])
    if (isTargetOffline(from) && remoteRoundtripCommands.has(word ?? '')) {
      const nodeName = from.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = from.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      return only({
        ...cleared,
        toast: { message: `远端节点 ${nodeName} ${stateText}，无法执行 ${word}；请按 Ctrl+R 重连或执行 /target 切换`, tone: 'warn' as const },
      })
    }

    // —— 本地结果进记录区，原文已按用户输入回显 ——
    if (word === '/help') return only(appendOutput(cleared, HELP_TITLE, HELP_LINES))
    // /status：**输入区临时换成只读面板**（2026-12-04 用户定稿）——不进记录区（状态快照
    // 落进会话历史就是一份过时的假档案），开屏后按键归屏、`Esc` 收起，不误发。
    if (word === '/status') {
      return only(openPicker(cleared, {
        source: 'status',
        title: '状态',
        selected: 0,
        rows: statusRows(cleared, host.workspaceRoots),
        hint: 'Esc 返回',
      }))
    }

    if (word === '/wt') {
      if (arg === '') {
        return only({ ...cleared, loading: { command: '/wt', label: 'Loading worktrees…' } }, { type: 'worktree.list', requestId: `wt-${Date.now()}` })
      }
      if (arg === 'leave') {
        return only(cleared, { type: 'worktree.leave', ...(from.sessionId === null ? {} : { session: from.sessionId }) })
      }
      return only({ ...cleared, toast: { message: '认得的用法：/wt · /wt leave', tone: 'warn' as const } })
    }

    if (word === '/clear') {
      // 开一条新的——**清屏由内核那一声答复触发**（页号一变，渲染层就翻页，见
      // `components/app.ts`）：这一侧只发命令。内核忙时会把它挡回（`BUSY_NOTE`），
      // 那时活跃位不动、页也不翻，屏幕上落的是那行 note（见 `onEvent`）——
      // 说出来的话就都是真发生过的。
      //
      // ⚠️ **不带参数**：`/clear` 是个动作，不是一族动作的入口（`/session new` 那套
      // 「同一入口下挂动作」的姿势留给 `/model`）。多写的词照 `submit` 那一侧的老规矩
      // 如实回一句，不当交代发出去。
      if (arg !== '') return only({ ...cleared, toast: { message: '认得的用法：/clear（不带参数）', tone: 'warn' as const } })

      host.setTurn({ kind: 'new', label: null })
      return only(cleared, { type: 'session.new' })
    }

    if (word === '/ps') {
      if (arg) return only({ ...cleared, toast: { message: '用法：/ps', tone: 'warn' as const } })
      host.setCollaborationQuery({})
      return only(openPicker(cleared, { source: 'collaboration', title: '整件工作', tabs: workTabs('collaboration'), rows: [], selected: 0, hint: '正在读取 · Tab/Shift+Tab 切换 · Esc 返回' }), { type: 'collaboration.read' }, { type: 'background.list' })
    }

    if (word === '/schedule') {
      if (arg !== '') return only({ ...cleared, toast: { message: '认得的用法：/schedule（不带参数）', tone: 'warn' as const } })
      const opened = host.openSchedule(cleared)
      return only(opened.view, ...opened.commands)
    }

    if (word === '/resume') {
      if (arg === '') {
          host.models.cancelOpen()
        host.setWaiting('session')
        return only({ ...cleared, loading: { command: '/resume', label: 'Loading sessions…' } }, { type: 'session.list' })
      }
      // **`/resume <参数>` 先不做**（设计明文）：标题就是第一句交代，又长又会重名——
      // 「有参数」得先定一个不含糊的认法（序号？名字前缀？）。故如实说一句，
      // **不按字面猜一条切过去**（猜错就是「切到了另一条上」而用户以为敲的是名字）。
      return only({ ...cleared, toast: { message: '认得的用法：/resume——空着回车＝列出可选（带名字找那一路还没定）', tone: 'warn' as const } })
    }

    if (word === '/rename') {
      // 名字取**这一行剩下的全部**（名字里可以有空格）；两头空白不算——空到没有
      // （`/rename` 或 `/rename   `）就照「没给」办，**不静默**（设计明文）。
      const title = arg.trim()
      if (title === '') return only({ ...cleared, toast: { message: '要改成什么？/rename <文本>', tone: 'warn' as const } })
      // 还没有会话＝没有「当下这条」可改（空手开机就是这个状态）——如实说一句，不静默，
      // 也不替他把会话开出来（改名不是开张的动作）。
      if (from.sessionId === null) {
        return only({ ...cleared, toast: { message: '还没有会话可改名——先交代一句开张', tone: 'warn' as const } })
      }
      return only(cleared, { type: 'session.rename', session: from.sessionId, title })
    }

    if (word === '/goal') {
      // 四态交互：
      // - `/goal <目标>`：设置并开启（空闲立即执行，运行中不中断）；
      // - `/goal pause`：仅暂停外层监工与计时（不中断运行中轮次）；
      // - `/goal stop`：解除外层监工并清除轨迹（不中断运行中轮次）；
      // - `/goal`（空）：无目标仅用法提示；已暂停则恢复；运行中/已完成展示当前目标与真实用时。
      const trimmedGoalArg = arg.trim()
      if (trimmedGoalArg === 'stop') {
        if (from.sessionId === null && from.goal == null) {
          return only({ ...cleared, toast: { message: '当前尚未设定 /goal', tone: 'warn' as const } })
        }
        return only(cleared, { type: 'goal.stop', ...(from.sessionId === null ? {} : { session: from.sessionId }) })
      }
      if (trimmedGoalArg === 'pause') {
        if (from.goal == null) {
          return only({ ...cleared, toast: { message: '当前尚未设定 /goal', tone: 'warn' as const } })
        }
        if (from.goal.status === 'done') {
          return only({ ...cleared, toast: { message: '当前 /goal 已完成，无需暂停', tone: 'info' as const } })
        }
        if (from.goal.status === 'paused') {
          return only({ ...cleared, toast: { message: '当前 /goal 已暂停；输入 /goal 恢复执行', tone: 'info' as const } })
        }
        return only(cleared, { type: 'goal.pause', ...(from.sessionId === null ? {} : { session: from.sessionId }) })
      }
      if (trimmedGoalArg === '') {
        if (from.goal == null) {
          return only({ ...cleared, toast: { message: '认得的用法：/goal <目标> · /goal pause · /goal stop', tone: 'warn' as const } })
        }
        if (from.goal.status === 'paused') {
          return only(cleared, { type: 'goal.resume', ...(from.sessionId === null ? {} : { session: from.sessionId }) })
        }
        const elapsed = durationText(goalElapsedMs(from.goal))
        const statusLabel = from.goal.status === 'done' ? '已达成' : '进行中'
        const hintLine = from.goal.status === 'done'
          ? '用法：/goal <新目标> 开启新目标 · /goal stop 清除'
          : '用法：/goal pause 暂停外层监工 · /goal stop 清除'
        return only(appendOutput(cleared, '/goal 状态', [
          `目标：${from.goal.text}`,
          `状态：${statusLabel} · 真实用时 ${elapsed}`,
          hintLine,
        ]))
      }
      return only(cleared, {
        type: 'goal.set',
        ...(from.sessionId === null ? {} : { session: from.sessionId }),
        text: trimmedGoalArg,
      })
    }

    if (word === '/exit') {
      if (arg !== '') return only({ ...cleared, toast: { message: '认得的用法：/exit（不带参数）', tone: 'warn' as const } })
      // 本地这一下只有一个意图：**退场**。怎么走由外壳那一头定（`onExitCommand`）：没活在跑
      // 直接走（与双击 Ctrl+C 同路）；有活在跑开「当前任务去向」三选——与 Ctrl+C 同一门，
      // 只少空闲那道双击（敲命令本身就是显式行为）。**当场不留回执**——三选的文案就是那句话。
      return { next: cleared, commands: [], leaving: true }
    }

    if (word === '/skills') {
      host.models.cancelOpen()
      host.setWaiting('skills')
      host.setSkillSeed(arg)
      return only({ ...cleared, loading: { command: '/skills', label: 'Loading skills…' } }, { type: 'skills.list' })
    }

    if (word === '/web') {
      if (arg !== '') return only({ ...cleared, toast: { message: '认得的用法：/web（不带参数）', tone: 'warn' as const } })
      host.models.cancelOpen()
      host.setWaiting('web')
      return only({ ...cleared, loading: { command: '/web', label: 'Loading web providers…' } }, { type: 'model.list' }, { type: 'web.list' })
    }

    if (word === '/config') {
      if (arg !== '') return only({ ...cleared, toast: { message: '认得的用法：/config（不带参数）', tone: 'warn' as const } })
      host.models.cancelOpen()
      host.setWaiting('config')
      host.setConfigPending(new Set(CONFIG_READINGS.map(one => one.event)))
      return only({ ...cleared, loading: { command: '/config', label: 'Loading settings…' } }, ...CONFIG_READINGS.map((one) => one.command))
    }

    if (word === '/effort') {
      if (arg !== '') {
        host.models.clearTarget()
        const effortMember = currentMember(from)
        if (effortMember !== undefined) host.models.target(effortMember.member.sessionId)
        // 纯校验（声明了什么就认什么）；结果按会话状态落：没有会话留在窗口，有会话发切换
        const outcome = host.models.validateReasoningArg(arg)
        if (!outcome.ok) return only(appendReceipt(cleared, outcome.note))
        if (host.getView().sessionId === null) {
          return only({ ...cleared, modelChoice: { ...(cleared.modelChoice ?? {}), reasoning: outcome.setting }, toast: { message: `已选定 ${reasoningText(outcome.setting)}`, tone: 'ok' } })
        }
        return only(cleared, { type: 'model.switch', reasoning: outcome.setting })
      }
      // 已开着就原样刷新；否则登记作用对象（子会话只改该成员）
      if (!(from.dock.kind === 'picker' && from.dock.picker.source === 'model-reasoning')) {
        host.models.clearTarget()
        const effortMember = currentMember(from)
        if (effortMember !== undefined) host.models.target(effortMember.member.sessionId)
      }
      host.setWaiting(null)
      return only({ ...cleared, loading: { command: '/effort', label: 'Loading reasoning capabilities…' } }, host.models.openReasoning())
    }

    if (word === '/model') {
      const member = currentMember(from)
      // 切换器已开着 ⇒ 原样刷新，不动作用对象；否则登记作用对象（子会话只改该成员）。
      if (!(from.dock.kind === 'picker' && from.dock.picker.source === 'model-choice')) {
        host.models.clearTarget()
        if (member !== undefined) host.models.target(member.member.sessionId)
      }

      // 先登记开页意图，外层落下草稿后再发送；同步回执不能被旧视图覆盖。
      host.setWaiting(null)
      if (arg === 'refresh' || arg.startsWith('refresh ')) {
        return only(cleared, host.models.request('refresh', arg.slice('refresh'.length).trim()))
      }
      if (arg === 'connect' || arg === 'manage') {
        return only({ ...cleared, loading: { command: '/model', label: 'Loading providers…' } }, host.models.request(arg))
      }
      if (arg === '') {
        return only({ ...cleared, loading: { command: '/model', label: 'Loading model tiers…' } }, host.models.openSwitcher())
      }

      return only({ ...cleared, toast: { message: '认得的用法：/model · /model refresh [连接] · /model connect · /model manage', tone: 'warn' as const } })
    }

    if (word === '/mcp') {
      // ⚠️ 按**完整命令词**认（`reconnect` / `reconnect <名字>`）：服务器名可以长成
      // `reconnect-db` 那样，`startsWith('reconnect')` 会把 `/mcp reconnect-db` 误当重连指令
      if (arg === 'reconnect' || arg.startsWith('reconnect ')) {
        const who = arg.slice('reconnect'.length).trim()
        if (who === '') return only({ ...cleared, toast: { message: '要重连哪一台？/mcp reconnect <名字>', tone: 'warn' as const } })

          host.models.cancelOpen()
        host.setWaiting('mcp')
        host.setMcpServer(who)
        return only({ ...cleared, loading: { command: '/mcp', label: `Reconnecting ${who}…` } }, { type: 'mcp.reconnect', server: who })
      }

      host.models.cancelOpen()
      host.setWaiting('mcp')
      host.setMcpServer(arg)
      return only({ ...cleared, loading: { command: '/mcp', label: 'Loading MCP servers…' } }, { type: 'mcp.list' })
    }

    return only({ ...cleared, toast: { message: `不认得的命令「${word}」——试试 /help，或到 /skills 里找`, tone: 'warn' as const } })
  }

  return runSlash
}
