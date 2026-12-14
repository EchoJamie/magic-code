import { terminalSettings } from '@magic/host'
/**
 * **终端这一端**（U48）——把一条到管理者的连接，接成外壳要的那几件。
 *
 * 设计明文：「**终端**：呈现与输入客户端，断流后自身应退出，不能空转充当后台执行者。
 * **空白启动页只有客户端，没有会话和执行者。**」这句话在这里是**结构上的**：
 *
 * | 装配那五步 | 窗口这一侧 |
 * | --- | --- |
 * | 记录域（开库 / 迁移 / blob） | **不造**——窗口一个字都不往库里写，也不开那条连接 |
 * | 外部工具服务器（拉进程） | **不造**——工具归执行者 |
 * | 权限闸门 · 工具域 · 对话域 | **不造**——它们在执行者那一头 |
 * | 控制域 | **不造**——命令与事件经管理者转，不经同进程通道 |
 * | **读配置 · 认工作区 · 认当下那个模型的窗** | 造——**呈现要它们**，且三件都不落盘、不起进程 |
 *
 * 最后一行那句话是这一层存在的全部理由：外壳要画出开屏那一屏（状态行 ④ 的分母、
 * `/resume` 的分组），而那几格**只有配置说得出来**。让窗口为了显示一个数去开库、
 * 去拉外部服务器，才是「空白启动页也有执行」——所以这里只造**既不落盘也不起进程**的
 * 那几件。
 *
 * 历史与会话目录查询直接交管理者读取；没有执行代次也可观察，不创建执行者。
 */

import {
  CLUSTER_DEFAULT_HOST,
  CLUSTER_DEFAULT_PORT,
  type ClusterProjection,
  type Command,
  type ControlTransport,
  type KernelEvent,
  type MagicHome,
  type ModelChoice,
  type ClusterNodeId,
  type ModelInfo,
  type ModelInfoSnapshot,
  type ModelSwitchRequest,
  type ResumeResolution,
  type UserPreferences,
  type WorkContextSnapshot,
  type WorkspaceService,
} from '@magic/contracts'
import { createProjectRules } from '@magic/resources'
import { join } from 'node:path'
import { prepareClipboardImage, saveImageFile, startVoice, startVoiceHotkey, writeClipboardText } from '@magic/client'
import { createModelRegistry, resolveConnection } from '@magic/model'
import type { ModelRegistry } from '@magic/model'
import type { ClusterActionResult, ClusterPort, RunTuiOptions, StartupNote, TargetPort } from '@magic/shell'
import type { ManagerClient, SwitchTargetInput, TargetStatusEvent } from '@magic/host'
import { unreadSummaryOf } from '@magic/shell'
import { ARCHIVED_NOTE, mcpNoticesOf, noModelAdvice, resumeLineText, workspaceOf } from '@magic/host'
import { cacheAccessFor } from '@magic/host'
import { createFileModelInfoCache } from '@magic/host'
import { resolveModelChoice } from '@magic/host'
import type { LoadedConfig } from '@magic/state'
import { loadPreferences } from '@magic/state'

/** 这一层要的那几件——**都是「从外面拿的值」**，判断一件都不在这儿。 */
export type TerminalInputs = {
  readonly client: ManagerClient
  /** 仅由失联屏的明确用户动作调用；保留同一个 Shell 与草稿。 */
  readonly reopen?: () => Promise<void>
  /** 已加载的配置——窗口按它认工作区与当下那个模型的窗（**不重新加载一遍**）。 */
  readonly loaded: LoadedConfig
  /** 已加载的个人偏好——缺省从 `<magic.base>/preferences.json` 读取。 */
  readonly preferences?: UserPreferences | undefined
  readonly magic: MagicHome
  /** 启动目录——配置没写 `workspaceRoots` 时它就是默认根。 */
  readonly cwd: string
  /**
   * 开局的换模型请求（`--model`）。
   *
   * 它在这一层的用途**只有一个**：开屏那一格的分母要按**开局就落地**的那个选中算
   * （`cli.ts` 在起外壳之前先跑一次切换）。真正的切换发生在**执行者**那一头。
   */
  readonly switch?: ModelSwitchRequest | undefined
  /**
   * **开局就接的那条会话**（`magic resume <id>`）——只给开屏那张摘要当**排除项**
   * （U49：摘要说的是**其他**活跃工作）。
   */
  readonly session?: string | undefined
  /**
   * **模型信息缓存的读数**（U49 收口的那一格）——状态行 ④ **开机的分母**。
   *
   * 由头（U48 如实记的限度）：窗口这一侧原来**不读**这份缓存，于是「还没跑过任何一次
   * 调用」时那一格没有分母（`12.4k` 而不是 `12.4k/200k`），要等第一次
   * `model.call.start` 才归位。而「认当下那个模型的窗」**本来就是窗口这一侧的活**
   * （见本文件头注那张表最后一行）——补上它，那一格开局就与跑起来之后同形。
   *
   * 由 `cli.ts` 读好递进来（**一处读、一处判**），本层不自己碰盘。
   */
  readonly modelInfo?: ModelInfoLookup | undefined
}

/** 「某连接某模型已知的资料」的一处来路——形状与模型域的 `modelInfoOf` 同源。 */
export type ModelInfoLookup = (provider: string, model: string) => ModelInfo | undefined

/**
 * 造外壳要的那份入参——**订阅先接上**（构造即接），发命令是其后的事。
 *
 * 顺序纪律（技术方案 · 控制域：无订阅方时命令丢弃）在这里与同进程时**一字不差**：
 * `createShell` 构造即订阅，而「放开输入」是它之后的事。
 */
/** 根据服务端权威 `welcome.resume` 收敛实际生效会话 ID（不存在/歧义/未解锁归档一律归零）。 */
export function effectiveResumeSession(
  resume: ResumeResolution | undefined,
  requested: string | undefined,
): string | undefined {
  if (resume === undefined) return requested
  return resume.status === 'matched' ? resume.session : undefined
}

function formatResumeCandidateTime(at: number): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 根据 `welcome.resume` 生成 TUI 首屏页头可见的显性反馈（高亮信息或回退警告）。 */
export function startupResumeNotes(resume: ResumeResolution | undefined): readonly StartupNote[] {
  if (resume === undefined) return []
  switch (resume.status) {
    case 'matched': {
      const nodeLabel = resume.origin?.isRemote ? ` [${resume.origin.nodeName}]` : ''
      if (resume.query === resume.session) {
        if (nodeLabel === '') return []
        return [{
          tone: 'info',
          text: `已接回远端会话 ${resume.session.slice(0, 8)}${nodeLabel}（${resume.title?.trim() || '未命名会话'}）`,
        }]
      }
      return [{
        tone: 'info',
        text: `已按前缀 ${resume.query} 匹配并接回会话 ${resume.session.slice(0, 8)}${nodeLabel}（${resume.title?.trim() || '未命名会话'}）`,
      }]
    }
    case 'missing':
      return [{
        tone: 'warn',
        text: `没有这条会话：${resume.query} —— 已为你开启全新会话（未复用该输入作为会话 ID），可直接开始对话或使用 /resume 选取历史会话。`,
      }]
    case 'ambiguous':
      return [
        {
          tone: 'warn',
          text: `前缀 ${resume.query} 匹配到多条会话，已回退开启全新会话；请补长前缀或使用 /resume 选取：`,
        },
        ...resume.candidates.map((c) => ({
          tone: 'info' as const,
          text: `  ${c.id.slice(0, 8)}${c.origin?.isRemote ? ` [${c.origin.nodeName}]` : ''} · ${c.title?.trim() || '未命名会话'}${c.archived ? ' · 已归档' : ''} · ${formatResumeCandidateTime(c.at)}`,
        })),
      ]
    case 'archived':
      return [{
        tone: 'warn',
        text: `${ARCHIVED_NOTE}；已为你开启全新会话（未接回 ${resume.session.slice(0, 8)}${resume.origin?.isRemote ? ` [${resume.origin.nodeName}]` : ''}${resume.title?.trim() ? `「${resume.title}」` : ''}），可通过 /resume 查看已归档列表。`,
      }]
  }
}

function remoteWorkspaceService(roots: readonly string[]): WorkspaceService {
  const defaultRoot = roots[0] ?? ''
  return {
    roots: () => roots,
    declaredRoots: () => roots,
    defaultRoot: () => defaultRoot,
    resolve: (path: string) => ({ absolute: path }),
  }
}

export async function terminalOptions(inputs: TerminalInputs): Promise<RunTuiOptions> {
  const { client, loaded, cwd } = inputs
  const prefs = inputs.preferences ?? loadPreferences({ magic: inputs.magic }).preferences
  const effectiveSession = effectiveResumeSession(client.resume, inputs.session)
  const startupNotes = startupResumeNotes(client.resume)
  let suppressedResumeLine = client.resume === undefined ? undefined : resumeLineText(client.resume)
  const remoteOrigin = client.workContext?.origin.isRemote === true ? client.workContext.origin : undefined
  /** 开局落地的那一份选中——状态行 ③（名字）与 ④（分母）**同一个来源**，故只取一次；远端会话由远端节点提供。 */
  const opened = remoteOrigin === undefined ? startupSelection(inputs) : undefined
  const localWorkspace = remoteOrigin === undefined ? workspaceOf(loaded, cwd) : undefined
  const workspaceRoots = remoteOrigin !== undefined
    ? (client.workContext?.workspace ?? [])
    : localWorkspace!.roots()
  const settingsWorkspace = localWorkspace ?? remoteWorkspaceService(workspaceRoots)

  return {
    copyText: writeClipboardText,
    pasteClipboardImage: prepareClipboardImage,
    saveExportedImage: saveImageFile,
    cluster: clientClusterPort(client),
    target: clientTargetPort(client),
    ...(client.workContext === undefined ? {} : { targetContext: client.workContext }),
    targetStatus: client.targetStatus ?? null,
    transport: terminalSettings(clientTransport(client), inputs.magic, settingsWorkspace, inputs.switch),
    statusLine: prefs.statusLine,
    themePreset: prefs.theme?.preset, themeMode: prefs.theme?.mode,
    // 动效读取口径：`motion.style` 说了算（缺省星芒）。
    spinnerStyle: prefs.motion?.style ?? 'starburst',
    turnDuration: prefs.turnDuration ?? 'elapsed', inputMode: prefs.inputMode ?? 'queue',
    // 实验性 · 语音输入（D75）——**缺省关**；`/config` 里那一按改的是配置文件，此后这一格随它走
    voiceEnabled: prefs.experimental?.voice === true,
    detached: (listener) => client.onDetached(listener),
    ...(inputs.reopen === undefined ? {} : { reopen: inputs.reopen }),
    // **没有 `boot`**：恢复是**执行者**那一头的事（它在装配之后、收第一条命令之前跑完）。
    // 窗口这一侧因此「一起来就放开输入」——而那不会让输入抢在恢复前面：管理者把命令
    // **攒到执行者报 `ready` 才放行**（见 `manager.ts` 的 `deliver`）。这道闸从
    // 「外壳那一跳」挪到了「执行者那一跳」，判据一字未松。
    contextWindow: opened?.window ?? null,
    // 状态行 ③ 开机那一格——**与上一行同一个来源**（见 `startupSelection`）
    modelChoice: opened?.choice ?? client.workContext?.model?.choice,
    workspaceRoots,
    // **数据目录与家目录**（U71 · `/config` 第 4 行那一格）——与工作区根同一条：**呈现要它们**，
    // 而它们是**启动那一刻定下的**（配置 ＋ `MAGIC_HOME`），没有任何命令问得到。
    // 这一层手上本来就有（`inputs.loaded` / `inputs.magic`，见本文件头注那张表最后一行），
    // 故是**转手**、不是新读一遍盘。家目录只用来把屏上的路径缩成 `~/…`——不参与任何解析。
    dataDir: inputs.magic.base,
    home: inputs.magic.home,
    // 选定的 .magic 路径——接回命令始终显式携带其父目录。
    // （非默认落点不带的话，用户复制到别的终端会接到另一个库）
    magicBase: inputs.magic.base,
    ...(startupNotes.length === 0 ? {} : { startupNotes }),
    receipts: (await startupReceipts(inputs)),
    // **运行事实**（U49）——管理者推来的那一份：`/resume` 每一行的状态据它，
    // 而开屏那张摘要也从它数（外壳自己在构造那一刻取一次初值，见 `ShellOptions.runs`）。
    runs: {
      current: () => client.runs(),
      subscribe: (listener) => client.onRuns(listener),
    },
    // **接回快照**（U49）——挂到某一代上之后管理者取来那一代的「此刻」
    resumed: {
      subscribe: (listener) => client.onResumed(listener),
    },
    // **停止那一族**（U50）——两个键（整体 / 局部）发出去，三拍回执收回来。
    //
    // ⚠️ **回执要带标题**：管理者只报「哪一条、哪一档、到了哪一拍」，话由外壳按它自己的
    // 目录拼——故这一跳**原样转手**，一个字都不加工（见 `wire.ts` 的 `stopped`）。
    stop: (session, scope) => client.stop(session, scope),
    stopped: (listener) => client.onStopped((report) => listener(report)),
    // **强制确认已停**（N11 · T3.3）——外壳的确认盒过了风险句才发；语义＝停止追踪。
    confirmStop: (session) => client.confirmStop(session),
    // **证据目录**（§六 · T3.3）——冷启远端节点时 welcome.evidencePaths 来自远端，
    // 需锚定本机 Entry 的日志目录，避免后续 `/target local` 误把远端日志路径当成本机路径展示。
    evidencePaths: remoteOrigin !== undefined ? [join(inputs.magic.base, 'logs')] : client.evidencePaths,
    // **管理者说的那句话**（U50 接上）——U48 起了这条线、U49 没用上，屏上一直没有它
    // （「这一代已经过去了」「起不了执行者」那些话全落在空气里）。
    lines: (listener) => client.onLine((text) => {
      if (suppressedResumeLine !== undefined && text === suppressedResumeLine) {
        suppressedResumeLine = undefined
        return
      }
      listener(text)
    }),
    // **刚刚发生了一件事**（U50）——完成 / 失败 / 需要你；三类之外管理者一个都不发
    markRead: (ids) => client.markRead(ids),
    notices: (listener) => client.onNotice((notice) => listener(notice)),
    question: {
      subscribe: (listener) => client.onQuestion(listener),
      answer: (answer) => client.answerQuestion(answer),
    },
    // **语音**（U135）——录一句、给一句文字；采音与转写在本机那条 Swift 助手里。
    // 助手落在**数据目录**里（`<magic.base>/voice/`），与配置、记录、组件同一处。
    voice: {
      start: (handlers) => startVoice(handlers, { directory: join(inputs.magic.base, 'voice') }),
      listen: (onTap) => startVoiceHotkey(onTap, { directory: join(inputs.magic.base, 'voice') }),
    },
    ...(effectiveSession === undefined ? {} : { openingSession: effectiveSession }),
    // **管理者不在了 ⇒ 交给外壳如实说**（见 `run.ts` 的 `onGone`）：留在界面、说清失联，
    // **不自动退场**（U100）。连接断的那一刻起，这一屏收不到实况、命令也发不出去——
    // 那是用户要知道的一件事，不是「替他关掉」。
    onGone: (listener: (why?: string) => void) => {
      client.onClose((error?: Error) => listener(error?.message))
    },
  }
}

/**
 * 连接 → `ControlTransport`（外壳认得的那一件）。
 *
 * 两件在这一跳上：
 * - **事件原样转手**（含瞬时增量——渲染要实时）；管理者的 `line` 是一句**给人看**的话，
 *   它不走事件面（不是内核事实），故这一跳不转。
 * - 查询不受执行代次约束；是否已有会话由管理者按真实身份判断。
 */
export function clientTransport(client: ManagerClient): ControlTransport {
  return {
    send(command: Command): void {
      client.send(command)
    },
    subscribe(listener: (event: KernelEvent) => void): () => void {
      let active = true
      client.onEvent((event) => { if (active) listener(event) })
      return () => { active = false }
    },
  }
}

export function clientTargetPort(client: ManagerClient): TargetPort {
  return {
    currentContext: () => client.workContext,
    currentStatus: () => client.targetStatus,
    subscribeContext: (listener: (context: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void) =>
      client.onWorkContext((context: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => listener(context, meta)),
    subscribeStatus: (listener: (status: TargetStatusEvent) => void) => client.onTargetStatus(listener),
    listWorkspaces: (nodeId?: ClusterNodeId) => client.listWorkspaces(nodeId),
    validateWorkspace: (path: string, nodeId?: ClusterNodeId) => client.validateWorkspace(path, nodeId),
    switchTarget: (input: SwitchTargetInput) => client.switchTarget(input),
  }
}

export function clientClusterPort(client: ManagerClient): ClusterPort {
  let latest: ClusterProjection | undefined
  const subscribers = new Set<(projection: ClusterProjection) => void>()
  const pendingRefreshes = new Set<(projection: ClusterProjection) => void>()
  const pendingActions = new Map<
    string,
    {
      readonly resolve: (res: ClusterActionResult) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()

  const fallbackProjection = (): ClusterProjection =>
    latest ?? {
      listen: { enabled: false, host: CLUSTER_DEFAULT_HOST, port: CLUSTER_DEFAULT_PORT },
      listening: false,
      peers: [],
    }

  client.onClusterState((projection) => {
    latest = projection
    for (const listener of [...subscribers]) listener(projection)
    for (const resolve of [...pendingRefreshes]) {
      pendingRefreshes.delete(resolve)
      resolve(projection)
    }
  })

  client.onClusterResult((res) => {
    latest = res.projection
    for (const listener of [...subscribers]) listener(res.projection)
    const pending = pendingActions.get(res.requestId)
    if (pending !== undefined) {
      clearTimeout(pending.timer)
      pendingActions.delete(res.requestId)
      pending.resolve({
        ok: res.ok,
        projection: res.projection,
        ...(res.encodedInvite === undefined ? {} : { encodedInvite: res.encodedInvite }),
        ...(res.nodeId === undefined ? {} : { nodeId: res.nodeId }),
        ...(res.error === undefined ? {} : { error: res.error }),
      })
    }
  })

  client.onClose(() => {
    for (const [reqId, pending] of pendingActions) {
      clearTimeout(pending.timer)
      pendingActions.delete(reqId)
      pending.resolve({ ok: false, projection: fallbackProjection(), error: 'Magic Engine 连接已断开' })
    }
    for (const resolve of [...pendingRefreshes]) {
      pendingRefreshes.delete(resolve)
      resolve(fallbackProjection())
    }
  })

  client.readCluster()

  return {
    current: () => latest,
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
    refresh() {
      if (client.closed) return Promise.resolve(fallbackProjection())
      return new Promise<ClusterProjection>((resolve) => {
        const timer = setTimeout(() => {
          pendingRefreshes.delete(onResolve)
          resolve(fallbackProjection())
        }, 2000)
        const onResolve = (projection: ClusterProjection) => {
          clearTimeout(timer)
          resolve(projection)
        }
        pendingRefreshes.add(onResolve)
        client.readCluster()
      })
    },
    applyAction(action) {
      if (client.closed) {
        return Promise.resolve({ ok: false, projection: fallbackProjection(), error: 'Magic Engine 未连接' })
      }
      return new Promise<ClusterActionResult>((resolve) => {
        const requestId = crypto.randomUUID()
        const timer = setTimeout(() => {
          pendingActions.delete(requestId)
          resolve({ ok: false, projection: fallbackProjection(), error: '集群操作超时' })
        }, 15_000)
        pendingActions.set(requestId, { resolve, timer })
        client.clusterAction(action, requestId)
      })
    },
    running: () => !client.closed,
  }
}

/**
 * 窗口这一侧的注册表——**只用来看，不用来跑**。
 *
 * 走的是**注册表那一条既有路**（`ModelRegistry.capacityOf` / `use`），与执行者算出来的
 * 是同一份判定：窗口这一侧不另写一套「窗长怎么算 / 条目认不认」。
 *
 * 它做两件事，都是**呈现与开门**上的：
 * 1. **验一验开局那个选中**（`--model`）——认不得的条目**当场退场**
 *    （与今天同一条路、同一句话：今天那一次验发生在装配的注册表上）。⚠️ 真正**落地**
 *    的是执行者那一头（选中是**按 Agent 独立装配**的），这里验过之后请求才递进去；
 * 2. **开屏那一格的分母**（状态行 ④）。
 *
 * ⚠️ **与今天的两处差**（都记在 `terminal.ts` 的头注里）：
 * - 今天这条路还看得见**模型信息缓存**里那份资料（装配的 `modelInfoOf`），窗口这一侧
 *   不读那份缓存——读它要碰盘、还可能触发一次后台刷新，那已经超出「呈现」了。
 *   **第一次模型调用落地时这个数就归位**（`model.call.start` 自带 `inputBudget`）。
 * - 缺 key 时**不抛**（返回 `undefined`）：今天装配期缺 key 会响亮地抛，而那一跳现在
 *   归执行者——窗口这一侧拦下来只会把「谁该报这句错」搞反。执行者那一边照旧会报。
 */
function startupRegistry(inputs: RegistryInputs): ModelRegistry | undefined {
  const { loaded, switch: request } = inputs
  let registry: ModelRegistry
  try {
    registry = createModelRegistry({
      providers: loaded.config.providers,
      // 造注册表要一个铸造器（`use()` 盖章用）——窗口这一侧**一次都不会调它**
      // （换模型走命令面，盖章的是执行者那一头）。给一个空的，不假装它能盖章。
      stamper: {
        stamp: () => {
          throw new Error('窗口这一侧不铸信封——换模型归执行者')
        },
        beginTurn: () => {},
      },
      configPath: loaded.path,
      // **模型信息缓存那一份资料**（U49 收口）——有它，配置与内置表都不认得那个模型时
      // 也拿得到窗长（状态行 ④ 开机的分母）。没有就是没有，判定照旧（`capacityOf`
      // 缺省那条路不会因为多给它一份而变松）。
      ...(inputs.modelInfo === undefined ? {} : { modelInfoOf: inputs.modelInfo }),
    })
  } catch {
    return undefined
  }

  // 开局那个选中**就在这一份上落地**（验不过＝这一次不跑，由调用方报错退场——
  // 而 `use` 失败时注册表**原样不动**，故它不会把分母带偏）
  const selected = resolveModelChoice({ providers: loaded.config.providers, configuredModels: loaded.config.models, config: request, modelInfoOf: inputs.modelInfo })
  if (selected.ok) registry.use(selected.selection)
  return registry
}

/** `startupRegistry` 要的那几件——`TerminalInputs` 的一个子集（开屏那一格只需要它们）。 */
type RegistryInputs = {
  readonly loaded: LoadedConfig
  readonly switch?: ModelSwitchRequest | undefined
  /** 模型信息缓存的读数（见 `TerminalInputs.modelInfo`）。 */
  readonly modelInfo?: ModelInfoLookup | undefined
}

/**
 * **读一份模型信息缓存**（U49）——开屏那一格的分母要用它，而它是**盘上的东西**。
 *
 * 由 `cli.ts` 在起外壳之前调一次（**一处读**）：窗口这一侧不自己碰盘，只照结果算分母。
 *
 * 三条：**读的是本范围的哪一份**（身份只判一处，见 `cache-access.ts` 的 `cacheAccessFor`）·
 * **读不到就是读不到**（没有那份文件 / 读不懂 ⇒ `undefined`，屏上照旧只报已用量——**不编**）·
 * **不触发刷新**（`read` 是纯读，见 `model-cache.ts`）。
 */
export async function readModelInfo(
  loaded: LoadedConfig,
  magic: MagicHome,
  request?: ModelSwitchRequest,
): Promise<ModelInfoLookup | undefined> {
  const provider =
    (request?.choice !== undefined ? loaded.config.models?.[request.choice]?.provider : undefined) ??
    loaded.providerId
  if (provider === undefined) return undefined

  const entry = loaded.config.providers[provider]
  if (entry === undefined) return undefined

  // 缓存身份按**连接的数据来源**（解析后的端点＋协议）锚定——与装配/设置同一把尺子
  const resolved = resolveConnection({ providerId: provider, config: entry, env: {} })
  const access = cacheAccessFor({ vendor: resolved.config.vendor, baseURL: resolved.baseURL, protocol: resolved.config.protocol })

  const cache = createFileModelInfoCache(magic.base)
  let snapshot: ModelInfoSnapshot | undefined
  try {
    snapshot = await cache.read(provider, access)
  } catch {
    // 读一份缓存读不动不该拦住开屏（它是**可重建**的东西）——照「拿不到」办
    return undefined
  }
  if (snapshot === undefined) return undefined

  return (_provider, model) => snapshot.models.find((one) => one.id === model)
}

/**
 * **开屏时状态行那两格**——③ 用哪个模型（`choice`）与 ④ 的分母（窗总量）。
 *
 * 两格取的是**同一份选中**（`startupRegistry().current()`）：
 * - 分母按它算，与装配建注册表时的那一条判据一字不差（拿不到 ⇒ `null`，**不编**）；
 * - 名字就是那一档（`modelLabel(choice)` 由外壳套，判据只有一处）。
 *
 * 为什么要它（2026-11-21 用户明示）：新开一条会话／开机那一刻，状态行得说清**用谁在干活**，
 * 且上下文占用从 `0/窗口` 起。这一位与 `contextWindow` **同一处算、同一处给**——两处各算
 * 一遍迟早分叉（显示与请求解析同一个来源）。
 *
 * 没有注册表 / 还没落地方向 ⇒ `undefined`（两格都省掉）。
 */
function startupSelection(inputs: TerminalInputs): { readonly window: number | null; readonly choice: ModelChoice } | undefined {
  const registry = startupRegistry(inputs)
  if (registry === undefined) return undefined

  const current = registry.current()
  if (current === undefined) return undefined

  return { window: registry.capacityOf(current.provider, current.model)?.inputBudget ?? null, choice: current.choice }
}

/**
 * 启动那几句——三样。
 *
 * | 话 | 来处 |
 * | --- | --- |
 * | 被拒的权限规则 | 配置（本函数现算） |
 * | 项目规约没加载上的 | 配置 ＋ 盘上那几份文件（本函数现算） |
 * | **外部工具服务器连不上 / 有件没收下** | **管理者的预检**（U48 第六段：`client.mcp`） |
 *
 * 第三样为什么在**管理者**那儿：那是一句「**此刻**通不通」——只有真连一遍才知道，
 * 而「连一遍」这件事按裁定归**本机服务**，不归窗口、也不为它单起后台。窗口这一侧
 * 只把读数**念出来**。
 *
 * 念的话**一字不改地**取自 `mcpNoticesOf`（与执行者的 `Assembly.notices` **同一处产出**）
 * ——同一条事实在两处说成两样，正是「底层换了就放过外观差别」那类毛病。
 *
 * ⚠️ **授权文件读不懂那一句不在**：它要碰授权文件，而那归执行者。
 */
async function startupReceipts(inputs: TerminalInputs): Promise<readonly string[]> {
  const { client, loaded, cwd } = inputs
  const said: string[] = [...mcpNoticesOf(client.mcp)]

  if (client.workContext?.origin.isRemote === true) {
    said.push(`已连接到远端节点 [${client.workContext.origin.nodeName}] · 工作区 ${client.workContext.workspace.join(' ＋ ')}`)
    if (client.workContext.noModelAdvice !== undefined) said.push(client.workContext.noModelAdvice)
    const unread = unreadSummaryOf(client.unread)
    if (unread !== undefined) said.push(unread)
    return said
  }

  /**
   * **还没接供应商 / 还没选好走哪个模型**（U60）——新用户的第一步。
   *
   * 由头：在一台干净机器上起 TUI（0 供应商、配置空），**那一屏什么也没说**——他
   * 看着一块字标加一行输入提示，不知道要干什么、更不知道要先接供应商。
   * 而这一形**装置原先造不出来**（沙地写死一条合成 `local`），于是没人验过它。
   *
   * 为什么落在**起手那一句**上而不是状态行：配置**不回显**（见 `AGENTS.md`
   * 「屏幕上常驻的每一格，问它影响用户的哪个动作」——「用哪个模型」是用户自己定的配置）。
   * 而这一句说的是**此刻干不了活**，它影响的是**下一步动作**，那就该说。
   *
   * 两句分开是因为**缺的东西不一样、下一步也不一样**（合成一句就得含糊）：
   * - 一条连接都没有（新机器 · 刚把最后一条删了）⇒ 先去接；
   * - 有连接但没有缺省（删掉了原来那条默认的 · 手写的配置没配置 Default）
   *   ⇒ 去挑一个。
   *
   * ⚠️ **「有连接」看的是配置**（`providers` 非空），**不是** `providerId`：后者说的是
   * 「缺省是谁」，两者答的是不同的问题。少了这半，删掉当前那条之后重新打开又会是一片静默。
   *
   * ⚠️ 话**一字不改地**取自 `noModelAdvice`（与提交那一道拦共用「缺什么 · 怎么接」那半句）
   * ——同一条事实在两处说成两样，正是「底层换了就放过外观差别」那类毛病。
   * 判据这一侧给的是**开局那一刻的配置**：还没启动过一轮，缺省在就是「有得走」。
   */
  const noModel = noModelAdvice({
    connections: Object.keys(loaded.config.providers).length,
    hasModel: loaded.providerId !== undefined,
  })
  if (noModel !== undefined) said.push(noModel)

  /**
   * **离开期间那几件事**（U50）——「下一次打开汇总未读事项」就落在这儿。
   *
   * 为什么与开屏那张运行摘要并列而不是合成一句：两张说的是**两件事**（一张「此刻有谁
   * 在跑」，一张「你不在的时候出了什么」），合成一句就分不清「它还在跑」与「它跑完了」。
   */
  const unread = unreadSummaryOf(client.unread)
  if (unread !== undefined) said.push(unread)
  // 项目规约**只数「坏了」那一类**（取舍那类是产品按设计做的选择，报它就成了噪音
  // ——口径与 `Assembly.notices` 逐字同）
  try {
    const broken = (await createProjectRules({
      workspace: workspaceOf(loaded, cwd),
      sources: loaded.config.rules?.sources ?? [],
      linkSources: loaded.config.rules?.linkSources ?? [],
    })
      .load([]))
      .problems.filter((problem) => problem.kind === 'error')

    if (broken.length > 0) said.push(`项目规约里有 ${broken.length} 条没能加载（\`--check\` 看缘由）`)
  } catch {
    // 规约读不动不拦住开屏——真正要它的是执行者，那一边照今天的样子报
  }

  return said
}

/** 稳定的终端连接出口。换连接只换底层 client，所有 UI 订阅保留，旧连接迟到消息被隔离。 */
export function terminalConnection(
  initial: ManagerClient,
  reconnect: (
    session: string | undefined,
    target?: { readonly nodeId?: ClusterNodeId; readonly workspace?: string },
  ) => Promise<ManagerClient>,
  openingSession?: string,
): { readonly client: ManagerClient; readonly reopen: () => Promise<void> } {
  let current = initial
  let selected = effectiveResumeSession(initial.resume, openingSession)
  let reopening: Promise<void> | undefined
  let closed = false
  const bindings: ((client: ManagerClient) => void)[] = []
  const bindTarget = (client: ManagerClient): void => {
    client.onTarget((session) => { if (client === current) selected = session ?? undefined })
  }
  bindTarget(initial)

  // 首次订阅才连接 feed，底层 client 的初始事件缓存不会在 Shell 构造之前被空消费。
  function feed<A extends unknown[]>(subscribe: (client: ManagerClient, listener: (...args: A) => void) => void, allowClosed = false) {
    return (listener: (...args: A) => void): void => {
      const bind = (client: ManagerClient): void => subscribe(client, (...args) => {
        if (current === client && (allowClosed || !client.closed)) listener(...args)
      })
      bindings.push(bind)
      bind(current)
    }
  }
  const client: ManagerClient = {
    get conn() { return current.conn },
    get base() { return current.base },
    get identity() { return current.identity },
    get mcp() { return current.mcp },
    get unread() { return current.unread },
    get closed() { return current.closed },
    gen: () => current.gen(),
    runs: () => current.runs(),
    onRuns: feed((client, listener) => client.onRuns(listener)),
    onResumed: feed((client, listener) => client.onResumed(listener)),
    onTarget: feed((client, listener) => client.onTarget(listener)),
    onDetached: feed((client, listener) => client.onDetached(listener)),
    onEvent: feed((client, listener) => client.onEvent(listener)),
    onStopped: feed((client, listener) => client.onStopped(listener)),
    onNotice: feed((client, listener) => client.onNotice(listener)),
    onLine: feed((client, listener) => client.onLine(listener)),
    onQuestion: feed((client, listener) => client.onQuestion(listener)),
    onClose: feed((client, listener) => client.onClose(listener), true),
    send: (command) => current.send(command),
    stop: (session, scope) => current.stop(session, scope),
    confirmStop: (session) => current.confirmStop(session),
    get evidencePaths() { return current.evidencePaths },
    get resume() { return current.resume },
    get workContext() { return current.workContext },
    get targetStatus() { return current.targetStatus },
    onWorkContext: (listener: (context: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void) => {
      let active = true
      let unsub = current.onWorkContext((ctx: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => {
        if (active) listener(ctx, meta)
      })
      bindings.push((nextClient) => {
        if (!active) return
        unsub()
        unsub = nextClient.onWorkContext((ctx: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => {
          if (active && current === nextClient) listener(ctx, meta)
        })
      })
      return () => { active = false; unsub() }
    },
    onTargetStatus: (listener) => {
      let active = true
      let unsub = current.onTargetStatus((status) => { if (active) listener(status) })
      bindings.push((nextClient) => {
        if (!active) return
        unsub()
        unsub = nextClient.onTargetStatus((status) => { if (active && current === nextClient) listener(status) })
      })
      return () => { active = false; unsub() }
    },
    switchTarget: (input) => current.switchTarget(input),
    listWorkspaces: (nodeId) => current.listWorkspaces(nodeId),
    validateWorkspace: (path, nodeId) => current.validateWorkspace(path, nodeId),
    markRead: (ids) => current.markRead(ids),
    answerQuestion: (answer) => current.answerQuestion(answer),
    readCluster: () => current.readCluster(),
    clusterAction: (action, requestId) => current.clusterAction(action, requestId),
    onClusterState: (listener) => {
      let active = true
      let unsub = current.onClusterState((cluster) => { if (active) listener(cluster) })
      bindings.push((nextClient) => {
        if (!active) return
        unsub()
        unsub = nextClient.onClusterState((cluster) => { if (active && current === nextClient) listener(cluster) })
        nextClient.readCluster()
      })
      return () => { active = false; unsub() }
    },
    onClusterResult: (listener) => {
      let active = true
      let unsub = current.onClusterResult((result) => { if (active) listener(result) })
      bindings.push((nextClient) => {
        if (!active) return
        unsub()
        unsub = nextClient.onClusterResult((result) => { if (active && current === nextClient) listener(result) })
      })
      return () => { active = false; unsub() }
    },
    close: () => { closed = true; current.close() },
  }
  return {
    client,
    reopen() {
      if (closed) return Promise.reject(new Error('终端已经关闭'))
      if (reopening !== undefined) return reopening
      if (!current.closed) {
        const remoteCtx = current.workContext?.origin.isRemote === true ? current.workContext : undefined
        const remoteStatus = current.targetStatus
        const remoteTargetOffline = remoteCtx !== undefined
          && remoteStatus !== undefined
          && (remoteCtx.origin.nodeId === undefined || remoteStatus.nodeId === remoteCtx.origin.nodeId)
          && (remoteStatus.state === 'offline' || remoteStatus.state === 'reconnecting')
        if (remoteTargetOffline) {
          if (remoteCtx.origin.nodeId !== undefined) {
            current.clusterAction({ type: 'reconnect', nodeId: remoteCtx.origin.nodeId }, crypto.randomUUID())
          }
          return Promise.resolve()
        }
        current.send({ type: 'session.list' })
        if (selected !== undefined) current.send({ type: 'history.read', session: selected })
        return Promise.resolve()
      }
      reopening = (async () => {
        const activeCtx = current.workContext
        const primaryWorkspace = activeCtx?.workspace[0]
        const next = await reconnect(selected, activeCtx === undefined ? undefined : {
          ...(activeCtx.origin.isRemote && activeCtx.origin.nodeId !== undefined ? { nodeId: activeCtx.origin.nodeId } : {}),
          ...(primaryWorkspace === undefined ? {} : { workspace: primaryWorkspace }),
        })
        if (closed || next.closed) { next.close(); throw new Error(closed ? '终端已经关闭' : 'Magic Code 在重新连接时已退出') }
        current = next
        bindTarget(next)
        for (const bind of bindings) bind(next)
      })().finally(() => { reopening = undefined })
      return reopening
    },
  }
}
