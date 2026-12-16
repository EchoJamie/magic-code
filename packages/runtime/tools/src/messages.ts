/**
 * 回填给模型的固定报文 —— 集中一处。
 *
 * 为什么单列一文件：这些字符串**是模型的输入**（`ModelMessage('tool').output`），
 * 不是给人看的日志。措辞一变，模型的下一步行为就变——故收在一处、由用例钉死，
 * 改口径时一眼看全（而不是散在分发与各工具的角落里靠 grep）。
 *
 * 口径三条：
 * - **说清「没做」还是「做了但失败」**——「未执行」与「跑了、非 0」是两件事，模型据此
 *   决定重试还是改法；
 *   ⚠️ **U69 补上第三件**：「**做了，但没跑完**」（超时 / 取消）——它**跑过了**、话也说了，
 *   故既不许说成「没做」（伪造零副作用），也不许把已产出的输出丢掉。三件各有各的说法。
 * - **不吞原因**——沙箱给的 `reason` / `message` 原样带出（本域不替执行域改口径）；
 * - **不夹带判定**——危险归类归权限域，这里的措辞不出现「危险 / 安全」一类结论。
 */

import type { RefusalKind } from '@magic/contracts'

/** 闸门拒绝了这次调用——不执行。 */
export const OUTPUT_REJECTED = '已拒绝——未执行'

/**
 * **禁止清单命中后的回执**（U129）——三支，措辞不同。
 *
 * - `irreversible`：`rm` / `shred` / `srm` 那类删除不可逆，**统一指路 `trash`**；
 * - `su`：切换用户身份并交互输入密码，内核不放这条路；
 * - `sudo-unsupported`：`sudo` 只接受单行短命令，`detail` 说出这一条命中了哪一种不成形的
 *   写法，并给出拆分方式。
 *
 * ## 版面：**第一行要能独立读**
 *
 * 被拒的工具在屏上折叠成**一行**，取的是输出的**首行**（`components/log.ts` 的
 * `verdictOf` —— `rejected` 那一支读 `firstLineOf`）。故「为什么 ＋ 用什么」压在第一行，
 * 补充说明放第二行。
 *
 * `trashAvailable` 由**装配**探一次递进来（本域不碰文件系统、也不读环境）。
 */
export const refusalOutput = (kind: RefusalKind, trashAvailable: boolean, detail?: string): string => {
  if (kind === 'su') {
    return [
      '已拒绝——`su` 要切换用户身份并交互输入密码，内核不放这条路；日常没有它的必要性。',
      '需要以别的用户做一件事，用单条 `sudo -u 用户 命令` 表达。',
    ].join('\n')
  }

  if (kind === 'sudo-unsupported') {
    return [
      `已拒绝——sudo 只接受单行短命令${detail === undefined ? '' : `（${detail}）`}。`,
      '请拆成多条短命令再试；不要用换行、sh -c / bash -c、here-doc、解释器或脚本包住要执行的命令。',
    ].join('\n')
  }

  if (!trashAvailable) {
    return [
      '已拒绝——`rm` / `shred` / `srm` 那类删除不可逆；而这台机器上没有 `trash`（macOS 15 起才有），没有可替代的命令。',
      '要删就交给用户，别换别的写法绕。',
    ].join('\n')
  }

  // ⚠️ **只承诺验到的那一件事**（进废纸篓、能捞回）：设计原本还写着「也能『放回原处』」，
  // 但那一份依据（`~/.Trash/.DS_Store` 里那条原始路径）**本机没能验证**（U77 实测：
  // 它由 Finder 决定何时刷盘，等了 40 秒没观察到）——**没证的半句不写进承诺里**。
  return [
    '已拒绝——`rm` / `shred` / `srm` 那类删除不可逆；改用 `trash`（它把东西挪进废纸篓，能捞回）。',
    '用法照 `rm` 写目标：`trash 文件 目录…`——它没有 `-f`，目标不在会报错。',
  ].join('\n')
}

/** 取消发生在执行之前（入口即中止，或闸门在途被中止）——不执行。 */
export const OUTPUT_CANCELED_BEFORE_RUN = '已取消——未执行'

/** 取消发生在执行之中——命令被信号中止（U05 口径：命令被终止＝命令失败一例）。 */
export const OUTPUT_CANCELED_RUNNING = '已取消——命令被中止'

/**
 * 超时——命令**跑过了、被掐断**（U69 修 [[缺陷/D39 exec 超时说成「未能执行」且丢掉已有输出]]）。
 *
 * 三处与旧报文的不同，各有各的由头：
 * - **不说「未能执行」**——它**跑了**（用户那次是 `swift package resolve`，正在下载依赖），
 *   副作用**可能已经发生**；说成「未能执行」＝**伪造零副作用**，而这是设计明文禁的
 *   （「命令跑过的结果与调用不成立分开」）。这一支与**取消**同一口径。
 * - **带上那条上界**——「到了哪条上界」是模型推不出来的那一件（其余正文里都有），
 *   故抬头只说这一件。数取自**真报了的**那条上界（`ExecResult.timeoutMs`），不是本域自己记的。
 * - **一个裸英文词都没有**——旧报文里那个 `（timeout）` 是漏给用户看的中英夹杂。
 *
 * ⚠️ **与取消那一支互斥**：这一句以「已超时」起头，取消那句以「已取消」起头，两句不会同框
 * （超时的判定在取消之前，见 `composeOutcome`）。两支各说全自己那一件：那是**谁叫停的**，
 * 这一句是**哪条上界到点了**。
 *
 * ## 三段式收尾（N19 · §7.2 审计表）
 *
 * 超时的失败回执补上「下一步归属」两段：**模型可做**（核对副作用——它跑过了，副作用可能
 * 已发生）与**需要用户**（无——重跑与否模型按副作用自己定，不用等用户）。分段跟在原因句
 * 之后、命令输出之前：模型先读到「为什么」紧跟着就是「该做什么」，中间不隔着一大段输出。
 * 首行仍是原因句本身（屏上失败那行取首行；测试按首行断言）。
 */
export const execTimedOutOutput = (boundMs: number): string =>
  `已超时——命令跑过了、被掐断（${boundMs}ms 到点）\n` +
  '模型可做：核对这条命令的副作用（可能已执行了一部分）\n' +
  '需要用户：无'

/**
 * **超时之后转成了后台**——命令没被收掉，它还在跑。
 *
 * 三件必须说全：它**还在跑**（不是失败、不是被杀）、怎么认它（编号）、输出在哪（文件）。
 * 另加一句「跑完会通知」——不说这句，模型会去轮着读那个文件等结束。
 */
export const execMovedToBackground = (id: string, outputPath: string, boundMs: number): string =>
  `命令超过 ${boundMs}ms 还没结束，已转后台继续跑：编号 ${id}，输出写到 ${outputPath}。` +
  '跑完会有一条消息带这个路径回来，不用轮着读它等结束。'

/** 参数解析不出（`ToolCall.invalid`）——模型侧没给成形的参数，不再往下走。补「模型可做」（§7.2）。 */
export const OUTPUT_INVALID_ARGS = '参数解析不出——未执行\n模型可做：对照工具的参数说明重新给成形参数'

/**
 * `exec` 的命令字段取不到（键名锚定单一键 `command`——写错的键名不该被猜中）。
 *
 * **说清「收到了什么」**：空的参数与「键写错了」是两件事，而这一句多半出现在模型
 * 真以为给了命令的时候。未声明的键在外层先被拦下（`registry.ts` 的未知键检查），
 * 走到这里的通常是**一个参数都没有**，或者 `command` 给了空串 / 非字符串——收到的键
 * 摆出来，模型才知道差在哪一步。
 */
export const execNoCommandOutput = (keys: readonly string[]): string =>
  keys.length === 0
    ? '参数错误：exec 要的是 command（命令写在 command 里）；本次没有收到任何参数；未执行'
    : `参数错误：command 须为非空字符串；本次收到的键：${keys.join('、')}；未执行`

// —— sudo 专用认证（U129）——

/**
 * 这次装配**没有接 sudo 认证通道**——不执行。
 *
 * 不静默退回普通执行：sudo 在无 stdin 的条件下只会当场 EOF，模型会把它读成「命令失败」，
 * 而真正的原因是这一条路根本没接。三段式补「需要用户」（§7.2）：接不接通道归用户，
 * 模型改不了——明说，别让它原地重试。
 */
export const OUTPUT_SUDO_NO_CHANNEL =
  '这条 sudo 命令没能取得认证通道——本次装配没有接入 sudo 密码组件；未执行\n' +
  '需要用户：接入 sudo 密码组件后由用户发起'

/** 用户在密码组件里取消——命令不启动。 */
export const OUTPUT_SUDO_CANCELED = '已取消 sudo 认证——命令未执行'

/** 认证没通过（密码错误 / sudo 不认这个用户 / 通道断了）——如实说，不自动重试。 */
export const sudoAuthFailedOutput = (detail?: string): string =>
  `sudo 认证没通过——命令未执行${detail === undefined || detail.trim() === '' ? '' : `（${detail.trim()}）`}；可以再发起一次重试`

// —— `exec` 的后台那一形（U70）——

/**
 * 这次装配**没有接后台能力**——`background` 用不了。
 *
 * 为什么不静默退回前台跑：那是**改了这一条调用的意思**（模型说「交出去」，
 * 而它占着这一轮跑完才回），模型据回执作判断时会以为事情在后台。
 * 宁可当场说「用不了」，把「要不要按前台再发一次」交回给它。
 */
export const OUTPUT_BACKGROUND_UNSUPPORTED =
  '这次装配没有接后台能力——background 用不了；去掉它按前台跑（那一轮会一直等到命令结束）'

/**
 * **没交出去**（进程起不来 / 输出文件开不了）——与「交出去了、后来失败了」是两件事。
 *
 * 分开说的由头同 `ExecResult` 那条口径：前者**什么都没在跑**，后者**有东西在跑**——
 * 模型／用户此后的处置完全不同（一个该改命令，一个该去看那个文件）。
 * 三段式补「模型可做」（§7.2）：起不来多半是命令本身或目录权限，核对归模型。
 */
export const backgroundStartFailed = (reason: string): string =>
  `没能交出去：${reason}\n模型可做：检查命令与目录权限后重试`

/**
 * **交出去了**——回执四件：认得出它的 id · 输出文件路径 · 怎么看进展 · 什么时候会有下一声。
 *
 * ## 两行的次序是**按屏上那一行**定的
 *
 * 工具成功那一行在屏上取的是**末行**（`components/log.ts` 的 `summaryOf`：`exec` 这类
 * 「取末行」，看的是「这一趟跑出了什么」）。故 id 与输出文件路径**写在末行**——
 * 写在首行就会被那一行省掉，而这两件恰好是用户唯一要的两件（它们是 `read` / `stop`
 * 的把手）。反过来说，首行留给「这一轮不等它」那句**因由**：展开时读得到，
 * 收起来也不损失屏幕上该有的信息。
 *
 * ## 措辞上的两处刻意
 *
 * - **「这一轮不等它」**——那是这一形存在的理由（模型由此知道可以接着干别的）；
 * - **末句钉住「安静 ≠ 结束」**——dev server 跑着就没结束（设计明写）。不钉的话，
 *   模型读到一段不再增长的文件很容易当成「它跑完了」。
 */
export const backgroundStarted = (id: string, outputPath: string): string =>
  [
    '已受理；按需用 read、tail、grep 或 sed 读取输出。启动受理不代表服务健康',
    `〔${id}〕输出文件：${outputPath} —— 跑完会有一条消息带它回来；在那之前别当它已经结束`,
  ].join('\n')
/**
 * `exec` 的超时字段取不到合法值（U69）。
 *
 * **为什么不把 `0` 收下当「不设」**：`0` 读起来像「立刻超时」，`null` 才读得成「一直等」——
 * 一个值不该有两种读法，何况读反了的那一种会**掐掉一条正当的长活**。
 * 故三档写死：**不填 / `null`** ＝ 不设上界；**正数** ＝ 等它这么多毫秒；**其余**全是这一句。
 * 报文里把合法写法直接教给模型——它读到的是一句能照着改的话，不是一个「参数错」。
 */
export const OUTPUT_EXEC_BAD_TIMEOUT =
  '参数错误：timeoutMs 须为正数（毫秒）；不填或给 null ＝ 不设上界（一直等）'

/**
 * `description` 没给（或给了空串）——**必填**（用户 2026-11-20 定）。
 *
 * 这一句是给人看的：工具行上显示、审批时读它、记录里留一行。模型省掉它，
 * 替它做判断的人就只能去读命令猜意图。上限 50 字，与模式里的 `maxLength` 同一口径。
 */
export const OUTPUT_EXEC_DESCRIPTION_REQUIRED =
  '参数错误：description 必填——一句话说清这条命令要做什么（最多 50 字，会显示给人看）'

/** `description` 超长——**不截断、不静默收下**，当场说清上限，让模型自己缩写。 */
export const OUTPUT_EXEC_DESCRIPTION_TOO_LONG =
  '参数错误：description 最多 50 字——缩成一句话再给'

/**
 * `background` 与 `timeoutMs` **一起给了**（U69 集成时加）。
 *
 * 为什么不静默用其中一个：后台那一形**根本不读** `timeoutMs`（它在 `run` 里早早转手就回了），
 * 静默收下＝**把模型给的那个上界丢了**，而它刚在 `timeoutMs` 的描述里读到「到点就按进程组掐断」。
 * 宁可当场说清「只能给一个」，把选择交回给它。
 */
export const OUTPUT_EXEC_BACKGROUND_WITH_TIMEOUT =
  '参数错误：background 与 timeoutMs 只能给一个——交出去的命令没有「等它多久」这一说；' +
  '要当场等结果的命令别给 background'

// —— 参数错误（工具集 v1 六件；键名见契约「参数键」）——

/**
 * 必填字段缺席（`args[field] === undefined`）——与「给了空串 / 非串」分开说。
 *
 * 由头（2026-11-29 实测）：保留「只校必填，不校多给」后，模型按别的工具习惯写错键名
 * （如 `edit` 传 `old_string` / `new_string`）时，若只回「old 须为非空字符串」，模型会误以为
 * 自己传的值被吞或工具损坏，原地重试同一错键并最终整会话弃用工具。
 * 把「缺哪个键 ＋ 本次收到的键 ＋ 需要字段」一次交清，保留放行多余键的好处，同时让错键单轮自纠。
 */
export const missingRequiredFieldOutput = (
  tool: string,
  field: string,
  receivedKeys: readonly string[],
  requiredKeys: readonly string[],
): string => {
  const received =
    receivedKeys.length === 0
      ? '本次没有收到任何参数'
      : `本次收到的键：${receivedKeys.join('、')}`
  return `参数错误（${tool}）：缺少必填字段 ${field}；${received}；需要字段：${requiredKeys.join('、')}`
}

/** `read` / `ls` / `grep` / `glob` 的路径取不到。 */
export const OUTPUT_PATH_REQUIRED = '参数错误：path 须为非空字符串'

/** `write` 的内容取不到——**空串合法**（写一个空文件），故判据是「是不是串」。 */
export const OUTPUT_CONTENT_REQUIRED = '参数错误：content 须为字符串'

/** `grep` / `glob` 的模式取不到。 */
export const OUTPUT_PATTERN_REQUIRED = '参数错误：pattern 须为非空字符串'

/** `edit` 的待替换文本取不到——空串会让「唯一出现」失去意义（出现在每一处）。 */
export const OUTPUT_OLD_REQUIRED = '参数错误：old 须为非空字符串'

/** `edit` 的替换文本取不到——**空串合法**（＝删除）。 */
export const OUTPUT_NEW_REQUIRED = '参数错误：new 须为字符串'

// —— 空结果与截断（空输出会被当成失败——明说）——

/** `read` 读到空文件。 */
export const OUTPUT_FILE_EMPTY = '[文件为空]'

/**
 * `read` 到了沙箱的读取上限**却没给行窗口**时的兜底话（契约 `ReadResult.window` 缺席）。
 *
 * 真实现总会给窗口，工具侧据它说「行 a–b；继续用 from=…」；这一句只兜
 * 「截断了但不知道截到哪」的那一格——说出来总比不说强，但它给不了续读点。
 */
export const OUTPUT_READ_TRUNCATED = '[已截断——文件超长，只读到前一段]'

/** `ls` 空目录。 */
export const OUTPUT_EMPTY_DIR = '[空目录]'

/** `grep` / `glob` 无命中。 */
export const OUTPUT_NO_MATCH = '[无命中]'

/** 命中取满上限——**可能**还有更多（至多这么多条，不是说「就这么多」）。 */
export const cappedOutput = (limit: number): string => `[命中达到上限 ${limit}——可能还有更多]`

/**
 * 命中文本超过**字节**上限——与条数上限分开说。
 *
 * 条数管「看几条」，字节管「一次能看多少」：一行 5.7MB 的 JSON 也能算「一条命中」，
 * 只卡条数等于没卡（2026-11-21 事故的来源）。给出口而不只是说「截断了」。
 */
export const outputBytesTruncated = (limit: number): string =>
  `[输出已截断：超过 ${limit} 字节——用更窄的 pattern 或指定 path 缩小范围]`

// —— `edit` 的四条「不改」——

/**
 * 待替换文本不在文件里——失配即报，**不猜**（猜＝改错地方还说自己改了）。
 * 三段式补「模型可做」（§7.2）：先 read 再改是这一支的标准出路。
 */
export const OUTPUT_EDIT_NOT_FOUND = '未找到待替换文本——文件未改\n模型可做：先 read 确认原文，再照原文给 old'

/**
 * 出现多处——「唯一」是 `edit` 的全部语义，定位不了就不动（要改多处＝先给足上下文再改）。
 * 三段式补「模型可做」（§7.2）：给足上下文是这一支的出路。出现次数并进原因段
 * （建议段保持在报文最末，后缀不得插进分段中间）。
 */
export const editAmbiguousOutput = (count: number): string =>
  `待替换文本出现多处——无法唯一定位，文件未改（出现 ${count} 处）\n` +
  '模型可做：给足上下文（含前后文）让 old 唯一，或逐处分次改'

/**
 * 文件超长（读到的只是前一段）——**拒绝编辑并指出出口**。
 *
 * 这一条是数据安全件：读回的是截断文本，改完写回去＝把文件尾巴整段抹掉。
 * 报文的落点不是「失败」，而是**换条路**——`exec` 的 `sed` / `python` 分段改，
 * 这是本工具的出口（第一阶段 `edit` 只做「整读 → 唯一替换 → 写回」这一种改法）。
 */
export const editTooLargeOutput = (limitBytes: number): string =>
  `文件超长（超过 ${Math.round(limitBytes / 1024 / 1024)} MiB）——不做编辑，以免写回截断内容；改用 exec（如 sed / python）分段改`

/** 新旧文本相同——没有要改的（照实说，别写一遍骗一次「已替换」）。 */
export const OUTPUT_EDIT_SAME = 'old 与 new 相同——无需修改'

export const editItemNotFoundOutput = (index: number): string =>
  `第 ${index + 1} 项修改（edits[${index}]）未找到待替换文本——文件未改\n模型可做：先 read 确认原文，再照原文修正 edits[${index}].old`

export const editItemAmbiguousOutput = (index: number, count: number): string =>
  `第 ${index + 1} 项修改（edits[${index}]）的待替换文本出现多处——无法唯一定位，文件未改（出现 ${count} 处）\n` +
  `模型可做：给足上下文（含前后文）让 edits[${index}].old 唯一`

export const editItemSameOutput = (index: number): string =>
  `第 ${index + 1} 项修改（edits[${index}]）的 old 与 new 相同——无需修改，文件未改`

// —— 成功回执 ——

export const writeDoneOutput = (path: string, bytes: number): string =>
  `已写入 ${path}（${bytes} 字节）`

export const editDoneOutput = (path: string, count = 1): string => `已替换 ${count} 处（${path}）`

// —— 失败回填 ——
//
// ⚠️ **文件类（读 / 写 / 列目录 / 编辑）这一路不加前缀**（U83 · 缺陷 D41）——沙箱抛的
// 报文本身就是**一整句**：名分 ＋ 路径 ＋ 原委（`execution/files.ts` 的 `namedFailure`，
// 那里也写着「只拼一次」）。本域再加一次名分，屏上就成了
// 「写入失败：写入失败（path）：上级目录不存在——先建目录」：**同一条事实说两遍，而
// 真正有用的那句指引被淹在里头**（D41 的实测后果：模型读成「此路不通」而改道）。
// ⇒ 这几支的捕处一律 `refused(reasonOf(error))`，**原样回填、一个字不改**。
//
// 例外原本是**搜索那一支**（`grep` / `glob`）：`glob` 的措辞仍原样留在这里——沙箱那句
// 「目录不存在 / 不是目录」已经带了名分，再缀「搜索失败：」就是同一份 D41 重复。
// `grep` 那一支由 D64 接管：改用下面 `grepFailedOutput`（不再重复名分，并补上调用形状），
// 故 `glob` 仍是这一行唯一的用户；留着它是「只改 grep」这条边界的落点。

/** glob 沙箱失败——沙箱原句只带名分（§7.2 确认：`namedFailure` 不含建议），建议动作在此补。 */
export const searchFailedOutput = (reason: string): string =>
  `搜索失败：${reason}\n模型可做：核对 path 是已存在的目录、pattern 的 glob 语法（* 不跨目录，** 递归）`

/**
 * `grep` 起步失败（D64）——**一次给全「错在哪 ＋ 正确的调用形状」**。
 *
 * 实测里模型把路径与模式传反：`path` 拿到的是模式串，沙箱回一句
 * 「搜索失败（…）：不是目录——模式 …」。那句话说了「错」，却没说 `pattern` 与 `path`
 * 各该放什么，模型只能再猜一轮。故在这一句后面补齐两件：
 * - **语义**：`pattern` 是正则（不是路径或 glob），`path` 是可选目录（须为目录；缺省＝工作区根）；
 * - **形状**：`grep(pattern, path?)`。
 *
 * 沙箱那句**自己已经带名分**（`搜索失败（<目录>）：…`）——故此处不再缀一遍
 * （`messages.ts` 上面那一段注里说的 D41 重复，碰搜索措辞的这一单顺手去掉）。
 * 收梢落在调用形状上：屏上失败那行「保头也保尾」（`log.ts` 的 `truncateMid`），
 * 折叠态读得到形状，展开或记录里拿到整句。
 */
export const grepFailedOutput = (reason: string): string =>
  `${reason.startsWith('搜索失败') ? reason : `搜索失败：${reason}`}；` +
  'pattern 是正则，path 是可选文件或目录（缺省＝工作区根）；正确调用：grep(pattern, path?)'

// —— 外部工具（MCP · U38）——
//
// 措辞的两条口径（交互约束 ·「MCP 查询、审批与失败恢复」）：
// - **不称远端撤销**——取消只报「已停止等待 / 已发取消请求」这个实际结果；
// - **不判效果**——超时与断连都**可能已经执行**，故一律写「未收到结果，远端可能已执行」，
//   把「要不要重试」交回用户（恢复也不自动重放效果不明的调用）。

/**
 * 超时 / 断连——**效果未知**是这两条共同的那件事。
 *
 * `reason` 是适配器给的原委（哪条服务器、什么错），本域只加这一句名分、不改它的措辞
 * （同沙箱报文那一条：`ExecResult` 的原委原样带出）。
 */
export const externalFailedOutput = (reason: string): string =>
  `未收到结果，远端可能已执行；核对后再决定是否重试（${reason}）`

/**
 * **这一次压根没发出去**（连接未建立 / 已释放 / 已断开）。
 *
 * 与上面那条分得很开：那条是**效果未知**（要人核对），这条**什么都没发生**——
 * 不许把「没发出去」也说成「远端可能已执行」（吓人，且教模型做无谓的核对）。
 */
export const externalNotSentOutput = (reason: string): string =>
  `未发出——本次调用没有送出去（${reason}）；远端不会执行`

/**
 * 取消（`Ctrl+C` 打断在途）——已停止等待 ＋ 已发取消请求，仅此两件事实。
 *
 * 不带适配器给的缘由：那一位在**在途取消**这一路上恒是「已发出取消请求」（前半句刚说过），
 * 缀上就是同一句话说两遍。**发出去之前**就被取消的那一路不走这儿（那是「没发出去」，
 * 见 `externalNotSentOutput`）——两者的事实不同，措辞也就该不同。
 */
export const externalCanceledOutput = (): string =>
  '已取消——已停止等待并发出取消请求（取消不等于远端撤销，未收到结果）'

/** 服务器自己说这次错了（MCP 的 `isError`）——**调用是成了的**，是「结果如此」。 */
export const externalRefusedOutput = (text: string): string =>
  text === '' ? '外部工具报错（服务器没给说明）' : `外部工具报错：${text}`

/** 回来了但没有内容——说清这一趟是成功的，免得空输出被读成失败。 */
export const externalEmptyOutput = (): string => '[服务器回了空结果——这次调用是成功的]'

/**
 * 非文本部件（图片 / 音频 / 资源）——**明确标示暂不支持**，不静默丢。
 *
 * 报类型与字节数两件：读的人据此知道「有这么个东西、多大」，而**内容本版不解析**
 * （终端显示与模型图像部件各有各的单元，不在这条链上顺手做）。
 */
export const externalPartNote = (
  type: string,
  mimeType: string | undefined,
  bytes: number | undefined,
): string =>
  `[${type} 部件${mimeType === undefined ? '' : `（${mimeType}）`}` +
  `${bytes === undefined ? '' : `：${bytes} 字节`}——本版不解析这类内容，未保留]`

/** 工具名不在注册表内——不抛，照实回填（炸掉循环不是工具域该干的事）。补「模型可做」（§7.2）。 */
export const unknownToolOutput = (name: string): string =>
  `未注册的工具：${name}\n模型可做：核对工具名（看系统提示词的工具清单）后重发`

/** 执行体自己抛了——同样以失败回填，报文带上原委。补「模型可做」（§7.2）；证据去向归用户（路径模型拿不到），报障时一并给。 */
export const crashedOutput = (message: string): string =>
  `工具执行异常：${message}\n模型可做：换一种做法或修正后重试\n需要用户：无（异常已自动留证在执行器日志，报障时一并给）`

/**
 * 协作请求失败（`agent_*` 五件）——reason 是协作层给的原委，本域不替它改口径；
 * 统一在末尾补「模型可做」（§7.2 审计表 agent_* 行：reason 带原因，补建议动作统一）。
 */
export const agentFailedOutput = (reason: string): string =>
  `${reason}\n模型可做：核对成员与委派状态（agent_list）、修正参数后重试`

/**
 * 知识四件（`knowledge_search` / `knowledge_read` / `knowledge_source`）的失败回填
 * （§7.2 审计表 knowledge×4 行）。access 层的失败 reason 多数已带动作指引
 * （「纠正前须先精读…」「请重新读取」——`conversation/src/knowledge.ts`），原样带出；
 * 缺建议的三支在此补「模型可做」。`knowledge_update` 的失败输出是 JSON 报文
 * （reason 字段已带指引），不在其后追加纯文本分段——追加会毁掉 JSON 可解析性。
 */
export const knowledgeSearchFailedOutput = (reason: string): string =>
  `${reason}\n模型可做：改写查找词（中文别称/英文）或按 topic 分页发现后重试`

export const knowledgeReadMissOutput = (reason: string): string =>
  `${reason}\n模型可做：用 knowledge_search 查到真实 id 后重试`

export const knowledgeSourceFailedOutput = (reason: string): string =>
  `${reason}\n模型可做：按 knowledge_read 返回的 sources 给来源定位（session/entry/part）`

/** `source_read` 失败（§7.2）：error.message 带原因，补「模型可做」。 */
export const sourceReadFailedOutput = (reason: string): string =>
  `${reason}\n模型可做：核对引用来源是否可达`

/** `skill` 读失败（§7.2）：端口 reason 带原因，补「模型可做」。 */
export const skillReadFailedOutput = (reason: string): string =>
  `${reason}\n模型可做：核对技能名与主文路径`

/** `history_read` 失败（§7.2）：报文带原因，补「模型可做」。 */
export const historyReadFailedOutput = (reason: string): string =>
  `历史读取失败：${reason}\n模型可做：核对定位参数（before 往前翻页 / entry+offset 看单条）`
