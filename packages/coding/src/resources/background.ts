import { reapOwned, spawnOwned, type DetachedToolTaskOutcome, type DetachedToolTaskRequest, type DetachedToolTaskResult, type ProcessLedger } from '@magic/agent-core'
import { assertIdentity } from './workspace.ts'
/**
 * **后台运行登记**——`exec` 与后台控制共用的登记表与生命周期管理。
 *
 * 出处：设计 · 工具执行与权限「**`exec` 有「后台」那一形**」——命令**交出去就不占着这一轮**，
 * 进程接着跑（dev server · watch · 长时间构建）。六格里本文件管**第一格（发起）**
 * 与**第五格（停）**，另加第六格那句「不搞无限期」的另一半（没有事件订阅，只有一次回执）：
 *
 * | 那一格 | 落在哪儿 |
 * | --- | --- |
 * | 发起 | `start` —— 起进程组、开输出文件、回 id ＋ 路径，**当场返回** |
 * | 还在跑的那些 | `running()` —— 读面：照 `live` 现读，**只列真没退出的** |
 * | 交接 | `onFinish` —— 它**真退出了**才响一次（dev server 一直挂着就一直不响） |
 * | 取输出 | **不在本文件**：模型用既有的 `read` 读那个文件（权限闸门认这处只读落点） |
 * | 停 | `stop(id)` —— 按**进程组**终止并清理，复用公共组回收逻辑 |
 *
 * ## 三件与在轮内的 `exec` **同源**（不是另写一套）
 *
 * - **经 shell 跑**（`sh -c`）——「命令不存在」于是成为 exit 127，不是启动失败；
 * - **自成进程组**（`detached`）——收命时按**组**收，连孙进程一起（设计：「不许留一窝
 *   逃逸的孤儿」）；故「按 id 停」落到实处就是「按组停」；
 * - **记账**（`ProcessLedger`）——起的这一组记一笔：执行者被 `SIGKILL` 时它自己来
 *   不及收尾，**管理者照着登记来收**。后台进程尤其要记：它比发起它的那一轮活得久。
 *
 * ## 两处**刻意不同**
 *
 * - **无超时**：超时是「在轮内等多久」的刻度（设计：它是 `exec` 的一个参数、由模型按
 *   手上的事给）。后台这一形本来就是「不占着这一轮」，再给它一个上界就是自相矛盾——
 *   到点了收回来的东西，恰恰是用户要它一直跑的那一类。**结束只有两条路**：它自己跑完，
 *   或按 id 停。
 * - **输出不截断**：在轮内的那个 64 KiB 上限，管的是「回填进上下文的那一段有多大」；
 *   后台的输出**不进上下文**（它落在文件里，模型按需 `read`，读多大由 `read` 那一处管）。
 *   故这里不设上限——截掉的话，dev server 挂久了后面那段日志就没了。
 *
 * ## ⚠️ 「输出安静了」不等于「它结束了」
 *
 * 本文件**不**据「多久没输出」判结束——那是设计点名不许的（dev server 跑着就没结束）。
 * `onFinish` 只由 `proc.exited` 触发，而那件事只发生在进程**真退出**时。
 */

import { closeSync, mkdirSync, openSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import type {
  BackgroundFinish,
  BackgroundRunning,
  BackgroundStart,
  BackgroundStop,
} from '@magic/protocol'
import type {
  BackgroundRuns,
  HandoverResult,
  HandoverRun,
  WorkspaceService,
} from '../ports.ts'
import { mergeEnv, resolveShell } from './exec.ts'

/**
 * 运行目录的权限——`0700`（与引擎运行目录同法：**本机 socket 限该用户访问**靠的是
 * 目录 mode）。后台输出照着办：它可能带着命令吐出来的任何东西（含密钥一类），
 * 不该比运行目录本身更宽。
 */
const DIR_MODE = 0o700

/** 输出文件自己的权限——`0600`（同上，目录那道门之外再补一手）。 */
const FILE_MODE = 0o600

/** 一句 `what`（记进归属账的那串）留多长——够认出来就行，与 `exec.ts` 同一个数。 */
const LEDGER_WHAT_CHARS = 40

/**
 * **结束之后那条记录还留多久**（留几条）。
 *
 * 为什么留：`stop(id)` 要能把「**它本来就结束了**」与「**认不出这个 id**」分开说
 * ——两句话对用户不是同一件事（前者不用查，后者得回头看自己是不是记错了）。
 * 为什么有界：一场会话里跑几百条后台命令是常事，账不该越记越长（同 `ProcessLedger` 那条）。
 */
const KEPT_FINISHED = 32
const DEFAULT_STOP_TIMEOUT_MS = 2_000
export const MAX_BG_TOOL_OUTPUT_BYTES = 16 * 1024 * 1024

/** 装配期构造入参（技术方案 · 领域划分 · 装配视图 2：执行域——工作区根注册）。 */
export type BackgroundOptions = {
  readonly env?: Readonly<Record<string, string>>
  /** 执行命令的 shell——与前台同一路（见 `CommandOptions.shell`）。缺省 `sh`。 */
  readonly shell?: string
  readonly signal?: AbortSignal
  /** stop() 等待目标退出的上限毫秒数（默认 2000，单测可注入短超时）。 */
  readonly stopTimeoutMs?: number | undefined
  /** 时钟注入（默认 Date.now）。 */
  readonly now?: (() => number) | undefined

  /**
   * **输出落在哪儿**——**工作区之外**（`MAGIC_HOME` 的运行目录下，由装配算好递进来）。
   *
   * 为什么不由本域自己算：算运行目录要读 `MAGIC_HOME` 与 `dataDir`，而「环境怎么读」
   * 是外壳 / 装配那一层的事（执行域不读 `process.env`——同 `runPathsOf` 那条分工）。
   * 目录不存在时本域建（`0700`）。
   */
  readonly dir: string
  /** 工作区端口——cwd 的解析规则**与沙箱同源**（相对按默认根，真实 cwd 由工具入口裁决）。 */
  readonly workspace: WorkspaceService
  /** 归属账——与沙箱、MCP 传输共用同一本（「哪些进程是我们起的」只该有一本账）。 */
  readonly ledger?: ProcessLedger | undefined
}

/**
 * 账上要的只是进程的「身份」与「什么时候没的」两件——**不收整个 Subprocess 类型**：
 * 起它的那两处（本文件 `start` 用 fd 接输出、`exec.ts` 用管道）泛型不同，
 * 收窄成这两格，两边都能交进来。
 */
type OwnedProcess = { readonly pid: number; readonly exited: Promise<number> }

type BaseRun = {
  readonly id: string
  readonly command: string
  readonly outputPath: string
  done: boolean
  stopping: boolean
  failure?: string
  readonly at: number
  readonly onFinish: ((finish: BackgroundFinish) => void) | undefined
  readonly settled: Promise<void>
  readonly markSettled: () => void
}

/** 后台命令运行记录。 */
type CommandRun = BaseRun & {
  readonly kind: 'command'
  readonly cwd: string
  readonly pgid: number
  readonly startedAt: number | undefined
  readonly proc: OwnedProcess
  fd?: number
  readonly outputSettled?: Promise<unknown>
  readonly abortReaders?: () => void
  readonly cwdFile?: string
}

/** 脱钩在途异步工具运行记录（严禁携带 `cwd`，防止误锁 Git Worktree）。 */
type ToolRun = BaseRun & {
  readonly kind: 'tool'
  readonly tool: string
  readonly cancel: () => void
  readonly onSettle?: (outcome: DetachedToolTaskOutcome) => void
}

type Run = CommandRun | ToolRun

export type AdoptToolTaskRequest = DetachedToolTaskRequest & {
  readonly onFinish?: (finish: BackgroundFinish) => void
}

/** 收尾最多等「流读干」这么久（见 `settle`）——命令已退，这一刻之后不会再有它自己的输出。 */
const SETTLE_DRAIN_GRACE_MS = 1000
const SETTLE_WAIT_CAP_MS = SETTLE_DRAIN_GRACE_MS + 500

async function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function awaitSettled(settled: Promise<void>): Promise<void> {
  await waitWithTimeout(settled, SETTLE_WAIT_CAP_MS)
}

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()

function clipToolOutputBytes(text: string): string {
  const raw = UTF8_ENCODER.encode(text)
  if (raw.length <= MAX_BG_TOOL_OUTPUT_BYTES) return text
  const note = `\n…（已截断：工具输出超过 ${MAX_BG_TOOL_OUTPUT_BYTES} 字节，原文共 ${raw.length} 字节）`
  const budget = Math.max(0, MAX_BG_TOOL_OUTPUT_BYTES - UTF8_ENCODER.encode(note).length)
  let end = budget
  while (end > 0 && end < raw.length && (raw[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return `${UTF8_DECODER.decode(raw.subarray(0, end))}${note}`
}

/** 移交的入参——契约的 `HandoverRun` ＋ 结束时那一声通知（由装配那一侧补上）。 */
export type AdoptRequest = HandoverRun & { readonly onFinish?: (finish: BackgroundFinish) => void }

/** 移交结果——就是契约的 `HandoverResult`。 */
export type AdoptedRun = HandoverResult

/** 造一个后台运行登记。 */
/**
 * 执行域自己的后台面——契约端口 ＋ 只给执行域用的「接管一条已经跑起来的命令」。
 *
 * 契约端口上 `adopt` 是可选的（不认识它的实现照旧能用）；**执行域的实现一定有**，
 * 故这里收成必填：装配那一层据它判断「这个引擎支不支持超时转后台」。
 */
export type BackgroundRegistry = Omit<BackgroundRuns, 'adopt'> & {
  adopt(request: AdoptRequest): Promise<AdoptedRun>
  adoptToolTask?(request: AdoptToolTaskRequest): Promise<DetachedToolTaskResult>
  closeOwned?(ids: ReadonlySet<string>): Promise<void>
  close?(): Promise<void>
}

export function createBackgroundRuns(options: BackgroundOptions): BackgroundRegistry {
  const { workspace } = options
  const dir = resolvePath(options.dir)
  const now = options.now ?? Date.now
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS

  /** 还站着的那些——按 id 取。 */
  const live = new Map<string, Run>()
  /** 已经结束的那些——**有界**保留（见 `KEPT_FINISHED`），只为把「本来就结束了」说得出口。 */
  const finished = new Map<string, true>()
  let seq = 0
  let registryClosed = false

  const cancelToolRuns = (ids?: ReadonlySet<string>): Promise<void>[] => {
    const waiting: Promise<void>[] = []
    for (const run of live.values()) {
      if (run.kind !== 'tool' || run.done) continue
      if (ids !== undefined && !ids.has(run.id)) continue
      run.stopping = true
      try { run.cancel() } catch { /* 单工具取消异常不阻断其余工具收尾 */ }
      waiting.push(run.settled)
    }
    return waiting
  }
  const onScopeAbort = (): void => {
    cancelToolRuns()
  }
  if (options.signal?.aborted === true) {
    onScopeAbort()
  } else {
    options.signal?.addEventListener('abort', onScopeAbort, { once: true })
  }

  /** 把目录立起来——`0700`，失败时返回错误原因而不是外抛。 */
  const ensureDir = (): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
    try {
      mkdirSync(dir, { recursive: true, mode: DIR_MODE })
      try {
        realpathSync(dir)
      } catch {
        // 目录刚建、`realpath` 偶发读不到——后续 openSync 仍会报真错。
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: `建不了后台输出目录（${dir}）：${reasonOf(error)}` }
    }
  }

  const recordFinished = (id: string): void => {
    live.delete(id)
    finished.set(id, true)
    while (finished.size > KEPT_FINISHED) {
      const oldest = finished.keys().next()
      if (oldest.done === true) break
      finished.delete(oldest.value)
    }
  }

  const settleTool = (run: ToolRun, outcome: DetachedToolTaskOutcome): void => {
    if (run.done) return
    run.done = true
    recordFinished(run.id)
    try {
      writeFileSync(run.outputPath, clipToolOutputBytes(outcome.output), { encoding: 'utf8', mode: FILE_MODE })
    } catch {
      // 落盘失败不得阻止终态通知与 settled 屏障完成。
    }
    if (run.onSettle !== undefined) {
      try { run.onSettle(outcome) } catch { /* 回调异常隔离 */ }
    }
    const stopped = run.stopping
    if (run.onFinish !== undefined) {
      try {
        run.onFinish({
          kind: 'tool',
          tool: run.tool,
          id: run.id,
          command: run.command,
          outputPath: run.outputPath,
          ok: outcome.ok && !stopped,
          exit: null,
          ...(stopped ? { stopped: true as const } : {}),
        })
      } catch {
        // 通报异常隔离。
      }
    }
    run.markSettled()
  }

  const settle = (run: CommandRun, exit: number | null): void => {
    if (run.done) return
    run.done = true
    recordFinished(run.id)

    // **关文件与通报都排在「流读干」之后**：进程退出那一下，管道里还卡着最后一块字节，
    // 此时关 fd 就等于把那一段丢掉（评审：时序偶然，取决于收进程组与 drain 谁先）。
    // 没有这一格（`start` 那一支）就是进程退出即收尾——那边没有「外来写入」要等。
    let closed = false
    const closing = () => {
      // **只收一次**：等流读干与宽限计时器是两条路，谁先到都从这里过一遍；
      // 没有这个判据，「结束」会响两次（评审实测 1.2s 与 4.2s 各一次）。
      if (closed) return
      closed = true
      if (run.fd !== undefined) { closeQuietly(run.fd); run.fd = undefined }
      if (run.cwdFile !== undefined) {
        try { rmSync(run.cwdFile, { force: true }) } catch { /* 清理失败不影响终态 */ }
      }
      const stopped = run.stopping
      if (run.onFinish !== undefined) {
        try {
          run.onFinish({
            id: run.id,
            command: run.command,
            outputPath: run.outputPath,
            ok: exit === 0 && !stopped,
            exit,
            ...(stopped ? { stopped: true as const } : {}),
          })
        } catch {
          // 通报那一侧的岔子（会话已经不在 / 屏已经关了一类）——收尾这一跳照旧走完
        }
      }
      run.markSettled()
    }
    if (run.outputSettled === undefined) { closing(); return }
    // 读那一侧出岔子也算「没有更多了」：不能因此永远不关文件、不报结束
    //
    // **但有上界**：命令自己退了、它起的孙进程还攥着管道时，两条流永远读不干——
    // 那时若一直等，文件不关、「结束」也不说（模型永远等不到那一声）。故最多等一秒：
    // 一秒之后还没读干，那就是「没有这一条进程的话可等了」，照旧收尾。
    let linger: ReturnType<typeof setTimeout> | undefined
    const stopWaiting = () => { if (linger !== undefined) clearTimeout(linger) }
    linger = setTimeout(() => {
      stopWaiting()
      run.abortReaders?.()
      closing()
    }, SETTLE_DRAIN_GRACE_MS)
    // 这一秒是兜底，不是活儿：别为它把事件循环多留一会儿（测试与退出都受影响）
    linger.unref?.()
    void run.outputSettled.then(
      () => { stopWaiting(); closing() },
      () => { stopWaiting(); closing() },
    )
  }

  return {
    async start(cmd, opts): Promise<BackgroundStart> {
      if (registryClosed || options.signal?.aborted === true) {
        return { ok: false, reason: '执行范围已停止，不能启动新的后台命令' }
      }
      // **cwd 与沙箱同源**（相对按默认根，真实 cwd 由工具入口裁决）——只核对本次目标身份，失败时进程不启动
      let cwd: string
      try {
        const target = opts?.target ?? workspace.resolve(opts?.cwd ?? '.')
        if (opts?.target !== undefined && resolvePath(workspace.defaultRoot(), opts?.cwd ?? '.') !== target.absolute) throw new Error('操作目标与裁决不一致')
        assertIdentity(target)
        cwd = target.absolute
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }

      const dirOk = ensureDir()
      if (!dirOk.ok) return dirOk

      const id = `bg-${(seq += 1)}`
      const outputPath = join(dir, `${id}.log`)

      // 输出文件**开在这里**（截断重来）：只有 `stdout` 与 `stderr` 两路的顺序问题，
      // 交给**同一个 fd** 就自然消解了（分成两个文件反而要在读的人那一头拼）
      let fd: number
      try {
        fd = openSync(outputPath, 'w', FILE_MODE)
      } catch (error) {
        return { ok: false, reason: `开不了输出文件（${outputPath}）：${reasonOf(error)}` }
      }

      let startedAt: number
      let commandExited: Promise<number | null>
      let proc: Bun.Subprocess<'pipe', number, number>
      const shell = resolveShell(options.shell)
      try {
        const started = await spawnOwned([shell.path, '-c', cmd], {
          cwd, env: mergeEnv(options.env, opts?.env), signal: options.signal, ledger: options.ledger,
          stdout: fd, stderr: fd, kind: 'background',
          what: `exec(bg):${cmd.split('\n', 1)[0]?.trim().slice(0, LEDGER_WHAT_CHARS) ?? ''}`,
        })
        proc = started.process
        startedAt = started.startedAt
        commandExited = started.commandExited
      } catch (error) {
        closeQuietly(fd)
        // 报文里点出 cwd——同 `exec.ts` 那一处（ENOENT 指向 `sh`，而真凶多半是 cwd）
        return { ok: false, reason: `启动失败（cwd: ${cwd}）：${reasonOf(error)}` }
      }

      // 子进程已经拿到自己的那一份——父进程这一份当场关掉（留着只是占一个 fd）
      closeQuietly(fd)

      const pgid = proc.pid
      const settlement = Promise.withResolvers<void>()
      const run: CommandRun = {
        kind: 'command',
        id,
        command: cmd,
        outputPath,
        cwd,
        pgid,
        // **记账那一刻**读一次组长身份——等收尾再读，读到的可能是别人（PID 重用）
        startedAt,
        proc,
        done: false,
        stopping: false,
        at: now(),
        onFinish: opts?.onFinish,
        settled: settlement.promise,
        markSettled: settlement.resolve,
      }
      live.set(id, run)

      // 记账——**后台进程尤其要记**：它比发起它的那一轮活得久，
      // 执行者被杀时正是「没人认领的后台」最容易出现的那一形
      void Promise.all([commandExited, proc.exited]).then(
        ([exit]) => settle(run, exit),
        // `exited` 本身抛（极罕见：平台不给退出码）——按**读不到**处置，不编一个 0 出来
        () => settle(run, null),
      )

      return { ok: true, id, outputPath }
    },

    /**
     * **接管一条已经跑起来的命令**——超时转后台用这一格。
     *
     * 与 `start` 的唯一区别是「进程是谁起的」：`start` 自己起，这里收一个现成的。
     * 之后照旧记账（`live` / `running` / `stop` / `onFinish` 一套不换），故模型看到的
     * 是同一个世界：编号、输出文件、结束那一声通知，与直接 `background:true` 起的没有分别。
     *
     * 输出文件**当场写进已读到的那一段**（`prefix`），之后每一块原文由调用方经 `write`
     * 追加——两条流仍按到达顺序落进同一个文件（与 `start` 那一支同一个理由）。
     */
    async adopt(request: AdoptRequest): Promise<AdoptedRun> {
      if (registryClosed || options.signal?.aborted === true) {
        return { ok: false, reason: '执行范围已停止，不能托管新的后台命令' }
      }
      const dirOk = ensureDir()
      if (!dirOk.ok) return dirOk
      const id = `bg-${(seq += 1)}`
      const outputPath = join(dir, `${id}.log`)
      let fd: number
      try {
        fd = openSync(outputPath, 'w', FILE_MODE)
      } catch (error) {
        return { ok: false, reason: `开不了输出文件（${outputPath}）：${reasonOf(error)}` }
      }
      try {
        if (request.prefix !== '') writeSync(fd, request.prefix)
      } catch (error) {
        closeQuietly(fd)
        return { ok: false, reason: `写不了输出文件（${outputPath}）：${reasonOf(error)}` }
      }

      const settlement = Promise.withResolvers<void>()
      const run: CommandRun = {
        kind: 'command',
        id,
        command: request.command,
        outputPath,
        cwd: request.cwd ?? workspace.defaultRoot(),
        pgid: request.proc.pid,
        startedAt: request.startedAt,
        proc: request.proc,
        done: false,
        stopping: false,
        at: now(),
        onFinish: request.onFinish,
        fd,
        outputSettled: request.outputSettled,
        ...(request.abortReaders === undefined ? {} : { abortReaders: request.abortReaders }),
        ...(request.cwdFile === undefined ? {} : { cwdFile: request.cwdFile }),
        settled: settlement.promise,
        markSettled: settlement.resolve,
      }
      live.set(id, run)

      void request.proc.exited.then(
        exit => settle(run, exit),
        () => settle(run, null),
      )

      return {
        ok: true,
        id,
        outputPath,
        // 写不动了就不再写（进程还在跑；文件短一段比抛出去打断移交强）
        write: (chunk: Uint8Array) => {
          if (run.fd === undefined) return
          try { writeSync(run.fd, chunk) } catch { /* 见上 */ }
        },
      }
    },

    /**
     * **还在跑的那些**——照 `live` 那本账现读一遍，按交出去的次序（`Map` 的插入序）。
     *
     * 三件事各归各位，这一跳一个都不多做：
     * - **不另立一本账**——`live` 就是「还站着」的账（`settle` 摘它、`start` 添它）；
     *   读面另存一份快照＝两处迟早对不上（摘账那一刻起它就不该再出现）。
     * - **不判「输出安静了」**——同文件头注那条：安静不等于结束，故这里**一个字都不看输出**，
     *   只看进程还在不在账上。
     * - **给的是读数不是引用**（`command` / `outputPath` 那两串原样照抄，不截断、不改写）：
     *   显示怎么裁是消费方的事（模型那一侧只截首行），执行域不做那个决定。
     */
    async adoptToolTask(request: AdoptToolTaskRequest): Promise<DetachedToolTaskResult> {
      if (registryClosed || options.signal?.aborted === true) {
        return { ok: false, reason: '执行范围已停止，不能托管新的后台工具任务' }
      }
      const dirOk = ensureDir()
      if (!dirOk.ok) return dirOk
      const id = `bg-${(seq += 1)}`
      const outputPath = join(dir, `${id}.log`)
      try {
        writeFileSync(
          outputPath,
          `[后台工具 ${request.tool} 仍在运行中；完成后将覆写完整结果]\n`,
          { encoding: 'utf8', mode: FILE_MODE },
        )
      } catch (error) {
        return { ok: false, reason: `写不了输出文件（${outputPath}）：${reasonOf(error)}` }
      }
      const settlement = Promise.withResolvers<void>()
      const run: ToolRun = {
        kind: 'tool',
        id,
        tool: request.tool,
        command: request.label,
        outputPath,
        done: false,
        stopping: false,
        at: request.startedAt,
        cancel: request.cancel,
        ...(request.onSettle === undefined ? {} : { onSettle: request.onSettle }),
        onFinish: request.onFinish,
        settled: settlement.promise,
        markSettled: settlement.resolve,
      }
      live.set(id, run)
      void request.promise.then(
        (outcome) => settleTool(run, outcome),
        (error: unknown) => settleTool(run, { ok: false, output: `工具执行异常：${reasonOf(error)}` }),
      )
      return { ok: true, id, outputPath }
    },

    async closeOwned(ids: ReadonlySet<string>): Promise<void> {
      const pending = cancelToolRuns(ids)
      if (pending.length === 0) return
      await waitWithTimeout(Promise.allSettled(pending), stopTimeoutMs)
    },

    async close(): Promise<void> {
      registryClosed = true
      options.signal?.removeEventListener('abort', onScopeAbort)
      const pending = cancelToolRuns()
      if (pending.length === 0) return
      await waitWithTimeout(Promise.allSettled(pending), stopTimeoutMs)
    },

    running(): readonly BackgroundRunning[] {
      return [...live.values()].map((run) => ({
        id: run.id,
        command: run.command,
        outputPath: run.outputPath,
        ...(run.kind === 'tool' ? { kind: 'tool' as const, tool: run.tool } : { cwd: run.cwd }),
        startedAt: run.at,
        state: run.failure ? 'unconfirmed' : run.stopping ? 'stopping' : 'running',
        ...(run.failure ? { reason: run.failure } : {}),
      }))
    },

    async stop(id): Promise<BackgroundStop> {
      const run = live.get(id)
      if (run === undefined) {
        return finished.has(id)
          ? { ok: true, already: true, note: `${id} 本来就结束了——这一下没有动它` }
          : { ok: false, reason: `没有找到后台命令 ${id}（可能编号有误，或属于之前的运行实例）` }
      }

      run.stopping = true
      delete run.failure
      const failed = (reason: string): BackgroundStop => {
        run.stopping = false
        run.failure = reason
        return { ok: false, reason }
      }

      if (run.kind === 'tool') {
        try { run.cancel() } catch { /* 取消异常仍继续等待有界落定 */ }
        if (!run.done) {
          const exited = await waitWithTimeout(run.settled, stopTimeoutMs)
          if (!exited) {
            return failed(`${id} 发出取消后还没结束——状态待确认（${run.tool}）`)
          }
        }
        return { ok: true, note: `已停掉后台工具 ${id}（${run.tool}）` }
      }

      // **按组收**，按进程组收尾（有界等待 → TERM → 等 → KILL → 等），且**先核对身份**
      // ——号会被系统回收再分配，核对不上就一个信号都不发
      const outcome = await reapOwned({ pgid: run.pgid, startedAt: run.startedAt, what: `exec(bg):${id}` })

      // 落定之后再回话：收命是**发出去了**，而「它退出没有」由 `exited` 说了算
      if (!run.done) {
        const exited = await waitWithTimeout(run.proc.exited, stopTimeoutMs)
        if (!exited) {
          return failed(`${id} 收到信号之后还没退——没能收干净（${describe(outcome)}）`)
        }
      }

      if (outcome.kind === 'left') return failed(`${id} 没停掉：${outcome.note}`)
      if (outcome.kind === 'unprovable') {
        return failed(`${id} 没能确认是它：${outcome.note}`)
      }
      if (outcome.kind === 'gone' || outcome.kind === 'stranger') {
        // 组本来就没了＝它自己跑完的：把那个标记撤回——**那一声回执不该说成「停的」**
        // （收尾这一跳与 `settle` 谁先谁后不定，撤了才不会有那一线的误报）
        run.stopping = false
        await awaitSettled(run.settled)
        return { ok: true, already: true, note: `${id} 本来就结束了——这一下没有动它` }
      }

      await awaitSettled(run.settled)
      return { ok: true, note: `已停掉 ${id}（连它起的孙进程一并收了）` }
    },
  }
}

/** 收尾那四种结局的一句话（回执里带上它——「停不掉」得说得出是卡在哪一档）。 */
function describe(outcome: { readonly kind: string; readonly note?: string }): string {
  return outcome.kind === 'left' || outcome.kind === 'unprovable' || outcome.kind === 'stranger'
    ? String(outcome.note)
    : outcome.kind
}

/** 关一个 fd——关不掉（已经关了 / 平台不给）不该让发起那一跳失败。 */
function closeQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // 见上
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
