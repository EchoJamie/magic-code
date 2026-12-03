/**
 * 界面验收 · **被测对象那一侧的词汇表**（U51 第九条）。
 *
 * ## 为什么单有一份、为什么在这儿
 *
 * 驱动（`driver.ts`）是**通用**的：它认的是「往 PTY 写字节、从 VT 读屏」，**不该认识
 * Magic 的文案**。可它有几步必须知道**某个词**才能成立——最典型的是
 * 「**什么时候算放开输入了**」与「**按第一下 ctrl+c 之后哪句话该出现**」。
 *
 * 故那些词**由调用方传进来**（`UiSessionOptions.anchors`），本文件就是 Magic 这一侧的
 * 那份答案。判据一句话：**换个被测命令，机制那一层不用改**——换的正是本文件。
 *
 * ⚠️ **它属于「场景与夹具」那一侧，不属于机制**（`研发/界面验收工具`·分层与依赖界线）。
 * 机制那几个文件（`driver` · `vt` · `artifacts` · `viewer` · `control` · 入口脚本）里
 * **一个 `@magic/` 都没有**，跑一次 grep 就能证。
 *
 * ⚠️ **缺省走沙地**（`sandbox.ts` 把它挂在 `Sandbox.anchors` 上）：`scenarios.ts` 那条路
 * 不显式传锚（那个文件这一轮归别的单），靠这一条拿到 Magic 这份——于是**行为和以前一字不差**。
 */

import { EXIT_ARM_MS, HINT_EXIT_ARMED } from '@magic/shell'
import type { UiAnchors } from './driver.ts'

/**
 * 状态行左位视觉锚（`● Ready`）。
 */
const MAGIC_IDLE_MARK = '● Ready'
const READY_RIGHT_HINT = '^O log'

/**
 * **起手那道闸**在该宽度上等不等得到——**40 是量出来的**，不是拍的。
 *
 * 由头：`HINT_IDLE`（`/ 命令 · ctrl+c 退出`）是**右位**那句，窄了就被省掉；省掉之后
 * 「等它出现」永远等不到，起手当场超时（本单实测：**30 列等不到、40 列等得到**，之间未逐列测，
 * 故阈值取保守的 40）。判它放不放得下的规则在 `tui` 的 `status.ts`·`fitting`
 * （`显示宽 + 左位宽 + 8 ≤ 列数 − 2`）——**那条规则是产品那一侧的事，本层不复制它**，
 * 只记一个观测到的下界，宁可早一点承认「这一档没有这道闸」。
 *
 * 低于它的那一档**不是「闸开了」**：驱动会记一步 `ready-gate-absent`，明说这一趟没有闸
 * （见 `driver.ts`·`waitForFrame`）——**不假装等到**。
 */
const READY_MIN_COLUMNS = 40

/**
 * **状态行那一格**（左下最后一行，U54）——判据落到**那一格**上，不落到全屏。
 *
 * 取法：屏底那一条分隔线（**输入区与状态行之间**那一条，U45 加 · **U59 挪到这儿**）
 * **下面**那一条非空行。
 *
 * ⚠️ **U45 那版取的是「最后那条分隔线**上面**那一行」**——那时下沿那条在状态行之下、
 * 是这一帧的最后一行内容，故「上面那一行」正是状态行。U59 把线挪到状态行**之上**之后，
 * 同一条取法量到的是**输入行**（实测：真帧套件三条当场红，`statusLineOf` 交出
 * `› （等模型回来…）` 那一行）。**判据没变，改的是线在哪**——故取法随之翻到线**之下**。
 *
 * ⚠️ **不能拿「全屏找那几个字」代替**：
 *
 * - 输入行那句占位在「工作中」时写着 `（工作中——想插话可以打…）`——全屏找「工作中」
 *   在**还没跑完**时也是真的，量的就成了「这一屏上有没有这三个字」；
 * - 回执 / 列表那一行的详情里也可能出现同一个词（「这一轮没跑完就停了」那类）。
 *
 * 而这一格恰恰是本单要判的那一件（缺陷 D34：回执说「停了」而这一格还写着「工作中」）。
 */
export function statusLineOf(lines: readonly string[]): string {
  // 屏底那条分隔线（可见区最后一条 `─` 一串）——它之下就是状态行那一格
  const bottom = lines.findLastIndex((line) => /^─+$/u.test(line.trim()))
  if (bottom === -1) return ''

  for (let at = bottom + 1; at < lines.length; at += 1) {
    const line = lines[at] ?? ''
    if (line.trim() !== '') return line
  }

  return ''
}

/** Magic 这一侧的锚。 */
export const MAGIC_ANCHORS: UiAnchors = {
  ready: (columns) => (columns >= READY_MIN_COLUMNS ? { text: READY_RIGHT_HINT } : null),
  idle: MAGIC_IDLE_MARK,
  exitArmed: HINT_EXIT_ARMED,
  /**
   * 那一句话**作数多久**——取自产品那边那支钟（`EXIT_ARM_MS`；U68 起有它，
   * **U74 缩到 1 秒**）。
   *
   * ⚠️ **拿产品的数、不另写一个字面量**：收尾的第二下能不能作数全看这个窗口，
   * 两处各记一个数，产品改了这边不跟，套件就会**偶发地**红（而那种红最难查）。
   */
  exitArmedWindowMs: EXIT_ARM_MS,
}
