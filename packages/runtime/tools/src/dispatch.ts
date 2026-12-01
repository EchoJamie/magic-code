/**
 * 分发 —— 机制的第二件：**请求 → 闸门 → 执行 → 回填**。
 *
 * 出处：技术方案 · 领域划分（工具域规则）「**闸门在执行路径内、不可绕过**；机制在内、
 * 工具集在外（可插拔）；分发即『请求 → 闸门 → 执行 → 回填』」。
 *
 * 一条链路，四步各留其痕：
 * ① **请求**——铸 `tool.call` 并发出。这一步**无条件**：模型请求过什么是事实，
 *    且链引用（`callRef`）就在这里拿到，后面三步都靠它；
 * ② **闸门**——`decide(call, ctx, callRef, signal)`。**批准才可能执行**——没有第二条路能走到
 *    执行体（这是「不可绕过」的全部内容：不是文档里的承诺，而是代码里唯一的入口）；
 * ③ **执行**——注册表查定义、交沙箱。执行体**不碰**闸门与事件面（职责单一）；
 * ④ **回填**——终值定记录侧形态（大块转存经记录域），发 `tool.result`，再返回给调用方。
 *
 * 返回的那一份就是契约 `ToolResult` 的三件（`ok` / `output` ／ `content` / `callRef`），
 * **本域不自造补充**：`content` 与 `tool.result` 事件的 `output` **同物**（同一个值），
 * `callRef` 与传给闸门的 `callRef` **同一次调用的同一个 id**——两处都由这里一次算出。
 *
 * 无效工具与参数在权限判断之前回填失败，不产生授权事实。
 * - **入口即中止则连问都不问**——用户刚按了 Ctrl-C，再弹一个「要不要跑 rm -rf」是骚扰，
 *   答复也只会落到一个已经结束的轮上。与沙箱「已中止的信号不启动进程」同一姿势。
 * - **闸门在途被中止则不再等**（U07 备案把这一环交给本域：`invoke` 的 `signal` 竞速）。
 *
 * **外部工具的身份在这儿附上**（U38）：注册表查到定义之后，定义里写着的 `external`
 * （服务器 ＋ 工具名）随调用交给闸门——**权限域只认这一份来源**，模型参数里的自报不作数。
 * 真实目标与注册身份都在裁决前固定，执行沿用同一份事实。
 */

import type {
  OutputDelta,
  ResolvedPath,
  RecordId,
  ToolCall,
  ToolResult,
  ToolRuntime,
} from '@magic/contracts'
import { toContent } from './blobs.ts'
import { toolCallEvent, toolOutputDeltaEvent, toolResultEvent } from './events.ts'
import {
  crashedOutput,
  OUTPUT_CANCELED_BEFORE_RUN,
  OUTPUT_INVALID_ARGS,
  OUTPUT_REJECTED,
  refusalOutput,
  unknownToolOutput,
} from './messages.ts'
import { createRegistry } from './registry.ts'
import type { ToolDefinition, ToolRegistry, ToolRunResult } from './registry.ts'
import type { ToolInvokeOptions, ToolRuntimeOptions } from './runtime.ts'
import { refused, reasonOf } from './toolkit.ts'
import { defineToolsetV1 } from './toolset.ts'

/** 竞速的哨兵——与任何裁决值都不同型，收窄时不会与 `Decision` 撞。 */
const ABORTED = Symbol('aborted')

/**
 * **放行区那几件读与搜索的工具**（U63）——名字 → 「这一趟读多宽」。
 *
 * 名字取自工具集 v1 的冻结行（契约 `TOOLSET_V1`：`read` / `ls` / `grep` / `glob`），
 * 只列**真读了内容**的那三件：
 * - `read` / `ls` —— 读的就是 `path` 那一处（文件 / 目录）；
 * - `grep` —— 在 `path` 以内**搜内容**：落在它下面的材料都算碰过。
 *
 * ⚠️ **`glob` 不在此列**：它只按名字列，看见名字不等于读过内容。宁可在「没读」那一侧
 * 多说一句，也不把「列了个名字」说成「读过了」——后者会让用户以为材料进了模型眼前，
 * 而它没有（那正是这一位要防的那件事）。
 *
 * 认的是**工具名**而不是「有没有 `path` 参数」：`write` / `edit` 也带路径，
 * 但它们不是「读了哪份材料」。
 */
const READ_TOOLS: ReadonlyMap<string, 'exact' | 'subtree'> = new Map([
  ['read', 'exact'],
  ['ls', 'exact'],
  ['grep', 'subtree'],
])

/** 读取回执沿用本次已裁定目标，不再按可能变化的路径重新解析。 */
function readPlaceOf(call: ToolCall, target?: ResolvedPath): ToolResult['read'] {
  const covers = READ_TOOLS.get(call.name)
  return covers === undefined || target === undefined ? undefined : { path: target.absolute, covers }
}

/**
 * 取消时立即结束本次等待。真实闸门同时用 signal 完成原 pending 的拒绝并移除；
 * 这里的竞速保证工具层不会因替身或自定义闸门未响应取消而继续等待或执行。
 */
async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | typeof ABORTED> {
  if (signal === undefined) return promise
  if (signal.aborted) return ABORTED

  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED)
    signal.addEventListener('abort', onAbort, { once: true })

    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * 造一个工具域实例。
 *
 * 默认工具集＝**工具集 v1（七件）**——`options.tools` 是**追加**出口（自定义 / 未来的 MCP
 * 集从这里进来，不替换默认集）。阶段 1 的默认集只有 `exec`；其余六件随工具集 v1（U13）到站。
 */
export function createToolRuntime(options: ToolRuntimeOptions): ToolRuntime {
  /**
   * 追加集的那一份——**数组＝构造期定死，函数＝每次现取**（见 `ToolRuntimeOptions.tools`）。
   *
   * 注册表因此**按次现造**：件数是个位到几十，造一张 Map 的代价远低于「工具表悄悄停在
   * 装配那一刻」的代价。**注册即校验**照旧在（每一次造表都过那两道：无名即拒、重名即拒）。
   */
  const sourceOf = (): readonly ToolDefinition[] =>
    typeof options.tools === 'function' ? options.tools() : options.tools ?? []
  const registryOf = (): ToolRegistry => createRegistry([...defineToolsetV1(), ...sourceOf()])

  // 构造期先校一遍：**坏表不该活到调用期**（内置集与构造那一刻的
  // 追加集有问题，就在这里当场响，而不是等第一轮模型请求）
  registryOf()

  /**
   * 闸门要的根视图——**纯数据**，由本域给出（契约：不传端口进端口）。
   * 每次调用现取：多根（U18）之后 `roots()` 会变，缓存下来就会悄悄落后。
   *
   * **两张表都给**（U22 · 技术方案 · 权限「权限域的根表要与执行域同源」）——只给规范形
   * 那一张时，模型照用户手写的 `/tmp/proj/src` 给路径会被闸门判成根外 ⇒ **每次读都弹卡**，
   * 而沙箱那一侧**认**（它自己判两张）。同源＝这一处照执行域的两张表一起递。
   */
  const contextOf = (): {
    roots: readonly string[]
    declaredRoots: readonly string[]
    defaultRoot: string
  } => ({
    roots: options.workspace.roots(),
    declaredRoots: options.workspace.declaredRoots(),
    defaultRoot: options.workspace.defaultRoot(),
  })

  /** ③ 执行——交执行体；执行体抛了也归失败（不炸调用方）。 */
  const execute = async (
    call: ToolCall,
    definition: ToolDefinition,
    opts: ToolInvokeOptions,
    onOutput: (delta: OutputDelta) => void,
    target?: ResolvedPath,
    ownNote = false,
  ): Promise<ToolRunResult> => {

    let finish: (() => void) | undefined
    const binding = target === undefined ? undefined : ownNote
      ? options.notes!.bindTarget(target, call.name, opts.signal)
      : options.sandbox.bindTarget?.(target, call.name)
    try {
      if (opts.signal?.aborted) return refused(OUTPUT_CANCELED_BEFORE_RUN)
      finish = options.beginExecution?.(call)
      const outcome = await definition.run(call.args, {
        ...(opts.entry === undefined ? {} : { entry: opts.entry }),
        sandbox: binding?.sandbox ?? options.sandbox,
        signal: opts.signal,
        onOutput,
        // **后台那一形**（U70）——这一位不给就是不给（`exec` 照实回一句「没接」，见
        // `messages.ts`）；这一跳只转手，不认识会话说不上「跑完说给谁听」
        background: target === undefined || options.background === undefined ? options.background : {
          ...options.background,
          start: (cmd, startOptions) => options.background!.start(cmd, { ...startOptions, target }),
        },
        // **sudo 的那一份**（U129）——权限域产出，工具域只转手（它不解析命令）
        sudo: options.gate.sudoPlan?.(call, contextOf()),
        sudoAuth: options.sudoAuth,
      })
      if (options.crossTreeHint !== undefined && outcome.ok) {
        const hint = (call.name === 'write' || call.name === 'edit') && !ownNote && target !== undefined
          ? options.crossTreeHint({ tool: call.name, targetPath: target.absolute })
          : call.name === 'exec'
            ? options.crossTreeHint({ tool: 'exec', execCwd: options.sandbox.sessionCwd?.() })
            : undefined
        if (hint !== undefined && hint !== '') {
          return {
            ...outcome,
            output: outcome.output === '' ? hint : `${outcome.output}${outcome.output.endsWith('\n') ? '' : '\n'}${hint}`,
          }
        }
      }
      return outcome
    } catch (error) {
      return refused(crashedOutput(reasonOf(error)))
    } finally {
      try { await binding?.release() } finally { finish?.() }
    }
  }

  /** ② 闸门 ＋ ③ 执行——批准之前，执行这一步根本不存在。 */
  const settle = async (
    call: ToolCall,
    definition: ToolDefinition | undefined,
    callRef: RecordId,
    opts: ToolInvokeOptions,
    onOutput: (delta: OutputDelta) => void,
    resolvedTarget: (target: ResolvedPath) => void,
  ): Promise<ToolRunResult> => {
    if (opts.signal?.aborted === true) return refused(OUTPUT_CANCELED_BEFORE_RUN)
    if (definition === undefined) return refused(unknownToolOutput(call.name))
    if (call.invalid === true || typeof call.args !== 'object' || call.args === null || Array.isArray(call.args)) return refused(OUTPUT_INVALID_ARGS)
    try { call = { ...call, args: definition.prepare(call.args) } }
    catch (error) { return refused(reasonOf(error)) }
    if (opts.signal?.aborted) return refused(OUTPUT_CANCELED_BEFORE_RUN)
    let target: ResolvedPath | undefined
    let ownNote = false
    // 已准备的参数与固定目标同时用于审批和执行。
    if (definition.external === undefined) {
      const key = call.name === 'exec' ? 'cwd'
        : ['read', 'write', 'edit', 'ls', 'grep', 'glob'].includes(call.name) ? 'path' : undefined
      if (key !== undefined) {
        const given = call.args[key]
        // `exec` 的 cwd 在**沙箱有会话目录**时不在这里解析：相对基准是会话目录（不是默认根），
        // 解析与目标绑定都交给执行体（`Sandbox.sessionCwd`）。没有会话目录的旧实现/替身走老径：
        // 解析默认根并注入，行为不变。
        const sessionAware = key === 'cwd' && typeof options.sandbox.sessionCwd === 'function'
        if (!sessionAware) {
          const path = (given as string | undefined) ?? '.'
          const noteTarget = key === 'path' ? options.notes?.resolve(path) : undefined
          ownNote = noteTarget !== undefined
          target = noteTarget ?? options.sandbox.resolve?.(path) ?? options.workspace.resolve(path)
          call = { ...call, args: { ...call.args, [key]: target.absolute } }
          resolvedTarget(target)
        }
      }
    }

    // **问之前先附上注册表给的身份**（U38）——外部工具的真实来源只认这一处：
    // 定义里写着它属于哪条服务器，模型参数里的自报一概不作数（见契约 `ToolCall.external`）。
    // 查表在询问之前做，是这一步唯一挪动过的东西：查表**没有副作用**，而闸门要的正是它。
    const asked: ToolCall = {
      ...call,
      external: definition.external,
      ...(definition.via === undefined ? {} : { via: definition.via }),
    }

    const decision = ownNote ? 'approve' : await raceAbort(options.gate.decide(asked, contextOf(), callRef, opts.signal), opts.signal)
    if (decision === ABORTED) return refused(OUTPUT_CANCELED_BEFORE_RUN)

    // **被拒**分两种，说的不是同一句话（U77）：
    // - **用户拒的**（点了 `n`）⇒ 就那句泛泛的「已拒绝——未执行」——那是他的决定，
    //   模型该做的是停下来问，不是换写法（系统提示词里那条）；
    // - **内核直接拒的**（删除那一类——`rm` 杀不可逆）⇒ 回执里**要指路**
    //   （「改用 `trash`」），只拒不说模型只会换着花样再试。
    // 哪一种是**问闸门**（`refusalOf`，可选口）——**本域不解析命令**（域间不 import，
    // 判据只在权限域那一处产）。问不出口子（旧实现 / 替身）＝照旧那句泛泛的。
    if (decision === 'reject') {
      const refusedBy = options.gate.refusalOf?.(asked, contextOf())
      return refused(
        refusedBy === undefined
          ? OUTPUT_REJECTED
          : refusalOutput(refusedBy, options.trashAvailable, options.gate.refusalDetail?.(asked, contextOf())),
      )
    }

    return execute(asked, definition, opts, onOutput, target, ownNote)
  }

  return {
    // **现取**（见 `registryOf`）——工具表随连接实况走，不停在装配那一刻
    definitions: () => registryOf().definitions,

    validate(call: ToolCall): string | undefined {
      const definition = registryOf().get(call.name)
      if (definition === undefined) return unknownToolOutput(call.name)
      if (call.invalid === true || typeof call.args !== 'object' || call.args === null || Array.isArray(call.args)) {
        return OUTPUT_INVALID_ARGS
      }
      try {
        definition.prepare(structuredClone(call.args))
        return undefined
      } catch (error) {
        return reasonOf(error)
      }
    },

    async invoke(call: ToolCall, opts: ToolInvokeOptions): Promise<ToolResult> {
      // ① 请求——链引用的来处（信封归产出方铸：派生的 id 当场就要用）
      const callEvent = toolCallEvent(options.stamper, call)
      options.sink.emit(callEvent)
      const callRef = callEvent.id

      /** 流式转接——**先记事件、再转调用方**：调用方的回调抛了也不该丢记录。 */
      const onOutput = (delta: OutputDelta): void => {
        options.sink.emit(toolOutputDeltaEvent(options.stamper, callRef, delta))
        opts.onOutput?.(delta)
      }

      const registry = registryOf()
      const definition = registry.get(call.name)
      let outcome: ToolRunResult
      let target: ResolvedPath | undefined
      try {
        // 先固定本次参数和真实目标；审批期间调用方或符号链接变化不能换掉执行目标。
        call = { ...call, args: structuredClone(call.args) }
        outcome = await settle(call, definition, callRef, opts, onOutput, resolved => { target = resolved })
      } catch (error) {
        outcome = refused(crashedOutput(reasonOf(error)))
      }

      // ④ 回填——终值定形（大块转存经记录域），先落事件、再交调用方
      const content = await toContent(outcome.output, options.blobs)
      options.sink.emit(toolResultEvent(options.stamper, callRef, outcome.ok, content, outcome.cwd))

      // **读到哪儿了**（U63）——只读那三件**成了**才报（没成＝没读到，报它会把
      // 「读失败」说成「读过」）。落点归位在这一层做（见 `readPlaceOf`）：沙箱就在这儿。
      const read = outcome.ok ? readPlaceOf(call, target) : undefined

      return {
        ok: outcome.ok,
        output: outcome.output,
        callRef,
        content,
        ...(outcome.knowledge === undefined ? {} : { knowledge: outcome.knowledge }),
        ...(read === undefined ? {} : { read }),
        // **交付身份原样过手**（U33）——有就带、没有就不带（不补 `undefined` 占位）
        ...(outcome.skill === undefined ? {} : { skill: outcome.skill }),
        // **计划载荷同理**（U34）——⚠️ 判的是 `undefined`（不在场）而非真假：
        // `null` 是**清空**，带上它才算数（见契约 `ToolResult.plan`）
        ...(outcome.plan === undefined ? {} : { plan: outcome.plan }),
        // **这一轮停在这儿**（U72）——原样过手（本域不认识「哪一轮」，收束归对话域）
        ...(outcome.halt === true ? { halt: true as const } : {}),
        ...(outcome.background === undefined ? {} : { background: outcome.background }),
        // **这一笔之后在哪**（给外壳状态区）——有就带、没有就不带
        ...(outcome.cwd === undefined ? {} : { cwd: outcome.cwd }),
        // **对应哪条模型调用**（并发后按它配对上下文）
        ...(call.id === '' ? {} : { call: call.id }),
      }
    },
  }
}
