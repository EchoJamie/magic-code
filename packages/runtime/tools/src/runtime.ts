/**
 * 工具域的装配期形态。
 *
 * **端口本身在契约里**（`@magic/contracts` 的 `ToolRuntime`）——本域**不再自持一份结构超集**。
 * 第 1 轮曾以超集给出 `callRef` ＋ `content`（当时契约 `ToolResult` 只有 `{ok, output}`）；
 * 第 2 轮契约补锚把三件**收进了契约本身**（`output` 面向模型的文本 / `content` 记录侧形态 /
 * `callRef` 链引用），于是「本域多知道的那点东西」**就是契约**——再留一份同名补充，
 * 只会长出两个说法来对不上。
 *
 * 故 `createToolRuntime` 的返回类型＝契约端口：消费者按端口取用，无第二套形态要记。
 */

import type {
  BackgroundRuns,
  CrossTreeHint,
  ToolCall,
  BlobStore,
  EventSink,
  EventStamper,
  OutputDelta,
  PermissionGate,
  Sandbox,
  SudoAuth,
  WorkspaceService,
} from '@magic/contracts'
import type { ToolDefinition } from './registry.ts'

/**
 * `invoke` 的第二参——契约端口形参的同形别名。
 *
 * 契约里它是**内联类型**（没有名字），本别名只为本域内部标注用，**不上公开面**：
 * 消费者写 `invoke(call, { signal })` 即可，不必为此多引一个名字。
 */
export type ToolInvokeOptions = {
  readonly entry?: import('@magic/contracts').EntryReference
  readonly signal?: AbortSignal
  /** 执行输出的增量——实时回调（本域另会转 `tool.output.delta` 事件）。 */
  readonly onOutput?: (delta: OutputDelta) => void
}

/**
 * 装配期构造入参（技术方案 · 领域划分 · 装配视图 3：工具域 ← 沙箱 · 权限 ＋ 事件面）。
 *
 * 六个件各有来处，**没有一件是多余的**：
 * - `sandbox` —— 执行体的场所（本域不直碰文件系统：那是执行域的两处特权之一）；
 * - `workspace` —— 根视图的来处（`PermissionContext` 是**纯数据**，由调用方给出）；
 * - `gate` —— 闸门（在 `invoke` 路径内、不可绕过）；
 * - `sink` / `stamper` —— 事件面（产出方铸信封：链引用要当场拿到）；
 * - `blobs` —— 大块转存的唯一出口（**写权唯一归记录域**，此处只取它的公开面）。
 *
 * `tools` ＝ 追加注册的工具定义（机制在内、工具集在外，可插拔）——阶段 1 默认集**只有
 * `exec`**；`read` / `write` / … 归工具集 v1（U13）。
 *
 * **两种给法**（U38 返工 A）：
 * - **数组**——构造期定死的那一份（静态工具集照旧这么给）；
 * - **函数**——**每次现取**（`definitions()` 与查定义各取一次）。由头：**进程级**的工具来源
 *   （外部连接）与**按条建**的会话链不同寿命——快照会让「链先建、连接后连上」的那些
 *   工具永远进不了模型请求（接续会话首轮漏外部工具，正是这么栽的）。工具表因此
 *   **随连接实况走**：连上就有、断开就没有——这是如实，不是抖动。
 */
export type ToolRuntimeOptions = {
  readonly notes?: import('@magic/contracts').WorkingNotes
  /** 权限裁决之后、真实执行之前登记宿主准入；返回本次执行的收尾。 */
  readonly beginExecution?: ((call: ToolCall) => () => void) | undefined
  readonly sandbox: Sandbox
  readonly workspace: WorkspaceService
  readonly gate: PermissionGate
  readonly sink: EventSink
  readonly stamper: EventStamper
  readonly blobs: BlobStore
  readonly tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]) | undefined
  /**
   * **后台运行登记**（U70）——`exec` 的后台那一形要的第七件（起 · 按 id 停）。
   *
   * 不给 ＝ 这一形用不了（`exec` 的 `background` 当场回一句「这次装配没接」）——
   * 旧装配与只验前台的用例一字不动。
   *
   * 它由**装配**给（执行域那一件在它手上），且装配通常会给一个**按会话绑好**的门面：
   * 「跑完 ⇒ 回一条给模型」那一声要落回**发起它的那条会话**，而那条线只有装配知道
   * （工具域不认识会话——它只把命令交出去）。
   */
  readonly background?: BackgroundRuns | undefined
  /**
   * **这台机器上有没有 `trash`**（U77）——删除那一类被内核拒时，回执据此指路
   * （`messages.ts` 的 `refusalOutput`）。
   *
   * ## 为什么是注入的、为什么必填
   *
   * `trash` 是 **macOS 15 起**才自带的命令行（`/usr/bin/trash`）：**老系统上没有它**。
   * 而工单把这一条钉死了——**不许假装它一定在**（「指一个跑不了的命令，比不指更坏」）。
   * ⇒ 得有人**探一次**；**本域不碰文件系统、也不读环境**（那两件归执行域与装配），
   * 故由装配探好递进来。
   *
   * **必填**（不是可选位）：漏接＝回执上那句话**说错了机器**，而它**不报错**
   * （缺参静默退化成"没有"或"有"，两种都说错一半）——缺参应当在编译期就报
   * （同 `callRef` · `grants` 之例）。
   */
  readonly trashAvailable: boolean
  /**
   * **sudo 专用认证端口**（U129）——`exec` 认出形状合格的短 sudo 时经它取密码。
   *
   * 不给 ＝ 这一形用不了（`exec` 照实回一句「这次装配没有认证通道」，不执行）。
   * 它由装配给：密码的 UI 通道与 `sudo -S -v` 的执行都在那一层。
   */
  readonly sudoAuth?: SudoAuth | undefined
  /** 跨工作树写入错位轻提示（零拦截；返回非空串时附在工具输出尾部）。 */
  readonly crossTreeHint?: ((info: CrossTreeHint) => string | undefined) | undefined
}
