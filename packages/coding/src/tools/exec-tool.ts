/**
 * `exec` —— 命令执行（阶段 1 唯一实装的工具；工具集 v1 到站后与六件文件 / 搜索工具并列，
 * 见 `toolset.ts`）。
 *
 * 出处：技术方案 · 工具「阶段 1 集」——命令执行：**经沙箱 · 工作目录约束**；危险归类
 * **按命令解析**（按调用判定）；输出上限为常量（超限截断；大块转存归调用方）。
 *
 * ⚠️ **超时不是常量、是参数**——原先这里钉着
 * `EXEC_TIMEOUT_MS = 120_000`，条条命令都拿它掐。撤掉的理由：「这条命令该等多久」
 * **只有发起那件事的模型知道**（它知道自己在跑 `ls` 还是在跑一次构建）——由它按手上的事给，
 * **不填＝一直等**。理由与代价见设计 ·工具执行与权限「超时」那两条。
 * 输出上限**照旧是常量**（`EXEC_MAX_OUTPUT_BYTES`）：那个量管的是「一次能看多少」，
 * 有全局答案；超时管的是「等多久」，没有。
 *
 * 四件事的分工（本文件只做前两件）：
 * ① **形态**——名称 / 描述 / 参数模式 / 危险归类。规格的静态三件**取自契约的
 *    `TOOLSET_V1` 冻结行**，本域不另抄一份（抄一份就有对不上的那天）；
 * ② **执行体**——把 `cmd` 交沙箱，把结果转成面向模型的文本；
 * ③ 危险判定（该不该问）——**归权限域**：本域只声明 `by-call`（按命令解析），
 *    机械分析在 `./gate/`。**不替它判、也不猜**；
 * ④ 大块转存 —— 归分发（机制层，对所有工具一视同仁）。
 *
 * **工作目录**：**始终是会话目录**（命令里的 `cd` 会更新它，见 `command` 的说明）——
 * 没有「这一次换个目录」的参数：换目录就写进命令里，一处状态，不必两条路。
 *
 * **超时参数**——`timeoutMs` 由模型按任务耗时自主指定；
 *
 * **后台执行**——`background` 布尔位将命令交给后台管理继续运行。本文件只做
 * **发起那一格**：起 · 停归执行域（`BackgroundRuns`），「跑完回一条给模型」归装配那一层
 * （登记在进程真退出时发）——三条界线都在各自那一处写着，此处不重复判。
 *
 * ⚠️ **两把别一起给**：交出去的命令没有「等它多久」这一说，`background` 那一支**不读**
 * `timeoutMs` ⇒ 一起给就是**参数错**——不静默把模型给的那个上界丢掉
 * （见 `OUTPUT_EXEC_BACKGROUND_WITH_TIMEOUT` 的注）。
 */

import type { ExecResult, SudoPlan } from '@magic/protocol'
import {
  defineTool,
  type ToolDefinition,
  type ToolRunContext,
  type ToolRunResult,
} from '@magic/agent-core'
import { codingToolContext } from './context.ts'
import {
  backgroundStarted,
  backgroundStartFailed,
  OUTPUT_BACKGROUND_UNSUPPORTED,
  OUTPUT_CANCELED_RUNNING,
  execMovedToBackground,
  execTimedOutOutput,
  execYieldedToBackground,
  OUTPUT_EXEC_BACKGROUND_WITH_TIMEOUT,
  OUTPUT_EXEC_BAD_TIMEOUT,
  OUTPUT_EXEC_DESCRIPTION_REQUIRED,
  OUTPUT_EXEC_DESCRIPTION_TOO_LONG,
  execNoCommandOutput,
  OUTPUT_SUDO_CANCELED,
  OUTPUT_SUDO_NO_CHANNEL,
  sudoAuthFailedOutput,
} from './messages.ts'
import { refused, specFromRow } from './toolkit.ts'

/**
 * 输出上限常量——每道流各 64 KiB（每道流各自独立计数）。
 *
 * 超时通过 `timeoutMs` 参数传入（默认 120s），不是编译期固定拦截常量。
 *
 * 注意它**不是**大块转存的阈值：上限管「命令能产出多少」——
 * 超了截断；阈值管「记录怎么存」——超了转存。两者互不代替。
 *
 * 越限时按头尾均等保留，中段省略并写明省略字节数。
 */
export const EXEC_TOOL_NAME = 'exec' as const
export const EXEC_MAX_OUTPUT_BYTES = 64 * 1024
const INLINE_BG_PREVIEW_BYTES = 4 * 1024
const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()

function clipUtf8Bytes(text: string, maxBytes: number): { readonly text: string; readonly trimmed: boolean; readonly bytes: number } {
  if (maxBytes <= 0 || text === '') return { text: '', trimmed: text !== '', bytes: 0 }
  const raw = UTF8_ENCODER.encode(text)
  if (raw.length <= maxBytes) return { text, trimmed: false, bytes: raw.length }
  let end = maxBytes
  while (end > 0 && end < raw.length && (raw[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return { text: UTF8_DECODER.decode(raw.subarray(0, end)), trimmed: true, bytes: end }
}

function buildInlineBgPreview(stdout: string, stderr: string, outputPath: string): string {
  const parts: string[] = []
  let remaining = INLINE_BG_PREVIEW_BYTES
  let trimmed = false
  if (stdout !== '') {
    const clipped = clipUtf8Bytes(stdout, remaining)
    if (clipped.text !== '') parts.push(clipped.text)
    remaining -= clipped.bytes
    trimmed = trimmed || clipped.trimmed
  }
  if (stderr !== '') {
    const header = '[stderr]\n'
    const headerBytes = UTF8_ENCODER.encode(header).length
    if (remaining > headerBytes) {
      const clipped = clipUtf8Bytes(stderr, remaining - headerBytes)
      if (clipped.text !== '') parts.push(`${header}${clipped.text}`)
      trimmed = trimmed || clipped.trimmed
    } else {
      trimmed = true
    }
  }
  if (parts.length === 0 && trimmed) return `（已截断，完整已读输出见 ${outputPath}）`
  const joined = parts.join('\n')
  return trimmed ? `${joined}${joined.endsWith('\n') ? '' : '\n'}（已截断，完整已读输出见 ${outputPath}）` : joined
}

/**
 * 参数模式——`JsonSchema` 在契约里是「可序列化的不透明模式」（承载形态未定），
 * 故这里写一份朴素的 JSON Schema：送得出去、也读得懂，不赌任何库。
 * 键名照契约「参数键」锚定：`command` 是**唯一必填**的那把（命令写在哪儿只有一处），
 * 其余三把都可省。
 *
 * **为什么是 `command` 而不是 `cmd`**：主流 shell 工具都用 `command`（Claude Code、Codex、
 * Gemini CLI、SWE-agent），模型被训练成写它；而 `cmd` 是全表唯一的缩写，工具集里其余键
 * 全是直白名词（path / pattern / content / old / new）。一次错键的代价是一整轮
 * （重写调用 ＋ 错误进上下文 ＋ 重新规划），远比键名本身那一个 token 贵。
 *
 * `description` 是给人看的：审批时屏上显示它、记录里也留一行——模型顺手把意图写成一句话，
 * 替审批者省掉「这串命令要干什么」的推断。
 */
export const EXEC_PARAMETERS = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      minLength: 1,
      pattern: '\\S',
      description:
        '要执行的命令（经 shell 解释）。默认在当前会话目录下执行；命令里的 cd 会更新会话目录，' +
        '下一条命令接着在那里跑。命令里的 export 只影响本条。',
    },
    description: {
      type: 'string',
      minLength: 1,
      maxLength: 50,
      pattern: '\\S',
      description: '这条命令要做什么，一句话（最多 50 字；工具行上显示给用户看，也进执行记录）；不参与执行。',
    },
    /**
     * 超时——**管的是「等它多久」**，不是「它能跑多久」：到点命令已跑出的输出照样带回。
     *
     * `['number', 'null']` 是**有意的**：`null` 就是「不设上界」那个写法，写进模式里，
     * 模型才看得见「一直等」是一条**正当的**选择，而不是「忘了填」。`required` 不含它
     * ——**不填就是默认上界 120000**（见 `readTimeout`），`null` 才是「一直等」。
     * 不用 `0`：读起来像「立刻超时」。
     */
    timeoutMs: {
      type: ['number', 'null'],
      exclusiveMinimum: 0,
      // 描述是**给模型读的说明书**（同 `file-tools.ts` 那一节的口径：它就是「这个键怎么用」），
      // 故与其余七件的描述同一副行文——**不夹 Markdown 记号**（星号会原样落到模型那边）。
      description:
        '最多等这条命令多久（毫秒）。不填＝120000（两分钟）：到点命令还没结束，就把它转成后台运行' +
        '（回执给你后台编号与输出文件，结束后会通知你），不是「没执行」，也不是「杀掉了」。' +
        '要它一直等到自己结束就写 null。如果预计跑得久、而下一步不急着用它的结果，background:true 往往更合适' +
        '（这一轮可以接着做别的，跑完会有一条消息回来）；如果就要在这一轮等结果，把上界写够即可。' +
        '给 0 或负数不算「不设」，是参数错误。',
    },
  },
  required: ['command', 'description'],
  additionalProperties: false,
} as const

/**
 * **`exec` 后台扩展参数**——在基础参数上叠加 `background` 开关。
 *
 * 命令字段沿用 `command`，`background` 仅控制是否转入后台运行。
 *
 * ## 描述里要说清的三件
 *
 * 模型只有这一段话可读，而这一形的用法全在这一段里：
 * - **交出去就不占着这一轮**（命令接着跑，这一轮可以接着干别的）——这一形存在的理由；
 * - **立刻回「id ＋ 输出文件路径」**，看进展用 `read` 读那个文件；
 * - **跑完会有一条消息回来**（带那个路径）——故**不要轮着读它等结束**。
 *
 * 另有一句得说：**它没有超时**（别把这一形当「避免超时的绕法」使唤——要等结果的命令
 * 照旧前台跑）。
 */
const EXEC_PARAMETERS_WITH_BACKGROUND = {
  ...EXEC_PARAMETERS,
  properties: {
    ...EXEC_PARAMETERS.properties,
    background: {
      type: 'boolean',
      description:
        'dev server / watch 这类要跨后续工具调用持续运行的命令适合 background:true；命令本身保持前台写法，不用加 nohup 或末尾 &。' +
        '立刻回 id 与输出路径，仅表示已受理；是否真的起来了，另用带明确超时的健康检查确认。日志按需要用 read、tail、grep 或 sed 读取。' +
        '它跑完时会有一条消息带那个路径回来，通常不必轮着读它等结束。' +
        '这一形没有超时；如果下一步马上就要用结果，前台等待更直接。缺省＝跟前台一样。',
    },
  },
} as const

/**
 * 把沙箱的判别式结果转成**面向模型的文本**。
 *
 * 形态是本实现选的（技术方案只定到「超限截断」「命令退出码」，没定排版），三条理由：
 * - **正文在前**——模型先看内容，再看元信息；
 * - **元信息带方括号**——一眼分辨「这是输出」还是「这是本域加的注」，不会被当成命令输出；
 * - **失败与成功同一形状**——`ok` 是独立字段，文本里不重复判断，只补齐「为什么非 0」。
 *
 * `ok` 的口径：**命令跑到头且 exit 0** 才算成功。exit 非 0 = 命令失败；
 * 被信号收掉（137）= 命令失败；**超时**（跑过了、被掐断）= 失败；没跑成（目标改变 ·
 * 启动失败）= 失败。**条条都不是「成功」**——回填一个 ok:true 会让模型以为事情办成了。
 *
 * ⚠️ 但**「失败」不止一种**：`ok:false` 只说明「这一趟没有一次成功的执行」，
 * 它**不区分**「跑了但没成」与「压根没跑」——那件事由 `reason` 说，措辞遂分两支
 * （见下面的注释）。若把两者混为一谈，就会误导模型以为未执行或已成功。
 */
function composeOutcome(result: ExecResult, cwd: string | undefined): ToolRunResult {
  if (!result.ok && result.reason === 'spawn') return refused(`exec 未能执行（spawn）：${result.message}`)
  if (!result.ok && result.reason === 'backgrounded') {
    const blocks = [execYieldedToBackground(result.background.id, result.background.outputPath)]
    const preview = buildInlineBgPreview(result.stdout, result.stderr, result.background.outputPath)
    if (preview !== '') blocks.push(preview)
    const fact = cwd === undefined ? `[已转后台 ${result.background.id}]` : `[已转后台 ${result.background.id} · ${cwd}]`
    const body = blocks.join('\n')
    // 绝不写入 ToolRunResult.background，避免 assertEntryShape 拒绝非 BackgroundWait/BackgroundFinish 载荷。
    return { ok: true, output: `${body}${body.endsWith('\n') ? '' : '\n'}${fact}` }
  }
  const blocks: string[] = []
  let status: string
  if (result.ok) status = `退出 ${result.exit}`
  else if (result.reason === 'timeout' && result.background !== undefined) {
    // 到点没跑完 ≠ 这条命令该被删掉：它接着跑，模型拿到编号与输出文件
    status = `未结束，已转后台 ${result.background.id}`
    blocks.push(execMovedToBackground(result.background.id, result.background.outputPath, result.timeoutMs))
  } else if (result.reason === 'timeout') {
    status = '超时，已按进程组收掉'
    blocks.push(result.cleanup?.confirmed !== false ? execTimedOutOutput(result.timeoutMs) : result.message)
  } else if (result.reason === 'canceled' && result.cleanup.confirmed) {
    status = '已取消'
    blocks.push(OUTPUT_CANCELED_RUNNING)
  } else {
    status = '未完成'
    blocks.push(result.message)
  }
  if (!result.ok && result.outputIncomplete) blocks.push('输出未收全；以下仅为已读取内容')
  if (result.stdout !== '') blocks.push(result.stdout)
  if (result.stderr !== '') blocks.push(`[stderr]\n${result.stderr}`)
  // 事实行（每次都有）：退出状态 ＋ **命令结束时真正所在的目录**——不必猜「我刚才在哪跑」。
  // **跑完的放最前面**（像终端的提示符）：正文一行不少地跟在后面，屏上那行摘要取的也是
  // 正文的末行。**没跑完的放最后**：那一趟首先要看的是「为什么」（超时 / 被拒 / 被取消），
  // 事实行是补充。
  // 目录取沙箱从 shell 退出钩子报回的那一个（`result.cwd`）；取不到才退回调用方给的。
  const actual = result.ok && result.cwd !== undefined ? result.cwd : cwd
  const fact = actual === undefined ? `[${status}]` : `[${status} · ${actual}]`
  const body = blocks.join('\n')
  const done = result.ok && result.exit === 0
  if (done) return { ok: true, output: body === '' ? fact : `${fact}\n${body}` }
  return { ok: false, output: body === '' ? fact : `${body}${body.endsWith('\n') ? '' : '\n'}${fact}` }
}

/**
 * **后台那一形**——把命令交给后台登记，当场把回执交回模型。
 *
 * 三件各归各位：
 * - **本文件**只转手（起在哪、停在哪儿归执行域；跑完怎么投一条消息回来归装配那一层）；
 * - **「跑完 ⇒ 回一条给模型」不在这儿**——那一声由登记在**进程真退出**时发（见
 *   `BackgroundRuns.start` 的 `onFinish`），这一跳**不等它**（等了就又不占着这一轮了）；
 * - ⚠️ **「输出安静了」不等于「它结束了」**：本文件**一个字都不据输出判结束**。
 *
 * 没接后台能力时**不静默退回前台**——那是改了这一条调用的意思（见 `OUTPUT_BACKGROUND_UNSUPPORTED`）。
 */
async function startBackground(
  cmd: string,
  ctx: ToolRunContext,
  cwd: string | undefined,
  env?: Readonly<Record<string, string>>,
  dispose?: () => void,
): Promise<ToolRunResult> {
  const runs = codingToolContext(ctx).background
  if (runs === undefined) {
    dispose?.()
    return refused(OUTPUT_BACKGROUND_UNSUPPORTED)
  }

  let started
  try {
    started = await runs.start(cmd, {
      cwd,
      ...(env === undefined ? {} : { env }),
      ...(dispose === undefined ? {} : { onFinish: () => dispose() }),
    })
  } catch (error) {
    dispose?.()
    throw error
  }
  if (!started.ok) {
    dispose?.()
    return refused(backgroundStartFailed(started.reason))
  }

  // `ok: true`——**交出去这件事做成了**（命令后来跑成什么样是另一件事，由那一声回执说）。
  // 这里报 false 会让模型以为「没跑」，而它其实正在跑。
  return { ok: true, output: backgroundStarted(started.id, started.outputPath) }
}

/**
 * 超时参数取用——**模型给的外部输入**，故验在边界（与 `cmd` 同一处）。
 *
 * 三档（与 `sandbox.ts` 那侧的归一同一个口径，但那一侧宽容、这一侧要**报错**）：
 * 不填 / `null` ＝ 不设上界；正有限数 ＝ 等它这么久；**其余一律参数错**。
 * 这一侧**不宽容**是对的：模型写错了，它应当收到一句能照着改的话，
 * 而不是让它以为「反正沙箱会兜住」——兜出来的那一种语义（无上界）也不是它想要的那个。
 */
function readTimeout(value: unknown): { readonly ms: number | null; readonly given: boolean } | { readonly bad: true } {
  if (value === undefined) return { ms: DEFAULT_TIMEOUT_MS, given: false }
  if (value === null) return { ms: null, given: true }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return { bad: true }
  return { ms: value, given: true }
}

/** 缺省上界——两分钟（与 Claude Code 的 Bash 同一个数）。 */
const DEFAULT_TIMEOUT_MS = 120_000

/**
 * **sudo 专用认证**——密码只交给认证端口，工具域从不持有它。
 *
 * 认证通过才返回 `ok`；取消与失败各说各的，**都不启动原命令**、也不自动重试。
 */
type SudoAuthOutcome =
  | {
      readonly ok: true
      readonly env?: Readonly<Record<string, string>>
      readonly dispose?: () => void
    }
  | { readonly ok: false; readonly outcome: ToolRunResult }

async function authenticateSudo(
  plan: SudoPlan,
  ctx: ToolRunContext,
  cwd: string | undefined,
): Promise<SudoAuthOutcome> {
  const auth = codingToolContext(ctx).sudoAuth
  if (auth === undefined) return { ok: false, outcome: refused(OUTPUT_SUDO_NO_CHANNEL) }
  try {
    const result = await auth.authenticate({
      command: plan.command,
      ...(cwd === undefined ? {} : { cwd }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    })
    if (result.ok) {
      return {
        ok: true,
        ...(result.env === undefined ? {} : { env: result.env }),
        ...(result.dispose === undefined ? {} : { dispose: result.dispose }),
      }
    }
    return { ok: false, outcome: refused(result.reason === 'cancelled' ? OUTPUT_SUDO_CANCELED : sudoAuthFailedOutput(result.detail)) }
  } catch (error) {
    return { ok: false, outcome: refused(sudoAuthFailedOutput(error instanceof Error ? error.message : String(error))) }
  }
}

/** 造 `exec` 的工具定义。 */
export function defineExecTool(): ToolDefinition {
  return defineTool({
    access: { readonlyWorker: false },
    spec: specFromRow(EXEC_TOOL_NAME, EXEC_PARAMETERS_WITH_BACKGROUND),
    prepare(args) {
      const command = args.command
      if (typeof command !== 'string' || command.trim() === '') throw new Error(execNoCommandOutput(Object.keys(args)))
      const description = args.description
      // **必填**：这一句是给人看的（工具行、审批、记录），模型省掉它等于让人去读命令猜意图。
      if (typeof description !== 'string' || description.trim() === '') throw new Error(OUTPUT_EXEC_DESCRIPTION_REQUIRED)
      // 上限按**码点**数（与模式里的 `maxLength` 同一口径）：超了当场说，不截断也不静默收下
      if ([...description].length > 50) throw new Error(OUTPUT_EXEC_DESCRIPTION_TOO_LONG)
      const timeout = readTimeout(args.timeoutMs)
      if ('bad' in timeout) throw new Error(OUTPUT_EXEC_BAD_TIMEOUT)
      const background = args.background
      if (background !== undefined && typeof background !== 'boolean') throw new Error('参数错误：background 须为布尔值')
      // 只拦**显式**给了上界又要求后台的一对；不填超时现在有缺省值，不该因此判错
      if (background === true && timeout.given && timeout.ms !== null) throw new Error(OUTPUT_EXEC_BACKGROUND_WITH_TIMEOUT)
      return { command, description, background, timeoutMs: background === true ? null : timeout.ms }
    },
    async run(args, ctx): Promise<ToolRunResult> {
      const { sandbox, background: backgroundRuns, sudo: plan, yieldToBackground } = codingToolContext(ctx)
      const cwd = sandbox.sessionCwd?.()
      let sudoEnv: Readonly<Record<string, string>> | undefined
      let sudoDispose: (() => void) | undefined
      if (plan !== undefined) {
        const authenticated = await authenticateSudo(plan, ctx, cwd)
        if (!authenticated.ok) return authenticated.outcome
        sudoEnv = authenticated.env
        sudoDispose = authenticated.dispose
      }
      const command = plan === undefined
        ? args.command
        : sudoEnv?.['SUDO_ASKPASS'] !== undefined
          ? plan.run.replace(/^sudo -n(?=\s|$)/, 'sudo -A')
          : plan.run

      if (args.background === true) return startBackground(command, ctx, cwd, sudoEnv, sudoDispose)
      const adopter = typeof backgroundRuns?.adopt === 'function' ? backgroundRuns : undefined
      let disposed = false
      const disposeOnce = sudoDispose === undefined
        ? undefined
        : (): void => {
            if (disposed) return
            disposed = true
            try { sudoDispose?.() } catch { /* 清理异常不影响工具返回 */ }
          }
      let sudoHandedOff = false
      try {
        // 不传 cwd 给 sandbox.exec：由沙箱修复失效的 sessionCwd 并在命令结束后持久化 result.cwd。
        const result = await sandbox.exec(command, {
          ...(sudoEnv === undefined ? {} : { env: sudoEnv }),
          timeoutMs: args.timeoutMs, maxOutputBytes: EXEC_MAX_OUTPUT_BYTES,
          onTimeout: adopter === undefined ? 'kill' : 'background',
          ...(adopter === undefined ? {} : {
            adopt: async (run) => {
              const adopted = await adopter.adopt!(run, disposeOnce === undefined ? undefined : { onFinish: () => disposeOnce() })
              if (adopted.ok) sudoHandedOff = true
              return adopted
            },
          }),
          ...(adopter !== undefined && yieldToBackground !== undefined ? { yieldToBackground } : {}),
          onOutput: ctx.onOutput, signal: ctx.signal,
        })
        const outcome = composeOutcome(result, cwd)
        // **会话目录变了**才报给外壳（命令里的 `cd` 改了它）
        return result.ok && result.cwd !== undefined ? { ...outcome, cwd: result.cwd } : outcome
      } finally {
        if (!sudoHandedOff) disposeOnce?.()
      }
    },
  })
}
