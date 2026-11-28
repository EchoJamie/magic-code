/**
 * 文件类工具 —— `read` · `write` · `edit`（工具集 v1 之三）。
 *
 * 出处：技术方案 · 工具「工具集 v1（阶段 2 · 规格）」——
 * `read` 读文件（按行分段）· `write` 新建 / 整写文件 · `edit` 串替换增量编辑（唯一定位 · 失配即报）。
 *
 * 三件共同的形态（与 `exec-tool.ts` 同一姿势）：
 * - **规格的静态三件取自契约 `TOOLSET_V1` 的冻结行**（经 `rowOf`——本域不另抄一份），
 *   只有**参数模式**与**执行体**在本文件；
 * - **执行一律经沙箱**（内核不直碰文件系统），目标解析归执行域，权限由工具执行前唯一闸门裁决；
 * - **失败形态分两路**（技术方案 · 执行 · 原语形态；契约 `Sandbox` 头注）——正常结果的失败
 *   （读到上限＝`truncated`）是**判别式**；**调用不成立**（目标改变 / 不存在 / 是否目录 / 无权限 /
 *   参数无效）沙箱侧**抛**，捕在**这里**、收敛成 `ToolResult` 的判别式（`ok:false` ＋ 一句话）。
 *
 * 一处刻意的**不猜**：`edit` 的「唯一」是全部语义——找不到、找到多处，都**不动文件**并照实报。
 *
 * 失败那句的**形制只有一处说了算**（U83 · 缺陷 D41）：沙箱抛的报文**本身是一整句**
 * （名分 ＋ 路径 ＋ 原委，见 `execution/files.ts` 的 `namedFailure`），本域捕到它之后
 * **原样回填**——再缀一个名分，屏上就成了「写入失败：写入失败（path）：…」。
 */

import type { ReadResult } from '@magic/contracts'
import { isText, receivedKeysOf } from './args.ts'
import { byteLength } from './blobs.ts'
import {
  editAmbiguousOutput,
  editDoneOutput,
  editTooLargeOutput,
  missingRequiredFieldOutput,
  OUTPUT_CONTENT_REQUIRED,
  OUTPUT_EDIT_NOT_FOUND,
  OUTPUT_EDIT_SAME,
  OUTPUT_FILE_EMPTY,
  OUTPUT_NEW_REQUIRED,
  OUTPUT_OLD_REQUIRED,
  OUTPUT_PATH_REQUIRED,
  OUTPUT_READ_TRUNCATED,
  writeDoneOutput,
} from './messages.ts'
import { defineTool } from './registry.ts'
import type { ToolDefinition, ToolRunResult } from './registry.ts'
import { refused, reasonOf, rowOf } from './toolkit.ts'

// ══ read ══════════════════════════════════════════════════════════════

/**
 * 参数模式——**命令之外的键名也锚在契约里**（技术方案 · 工具 · 参数键：随 U13 定）。
 * 模式写一份朴素的 JSON Schema（`JsonSchema` 的承载形态＝自写、不取件）：送得出去、
 * 也读得懂，不赌任何库。`description` 是给模型读的——它就是「这个键怎么用」的说明书。
 *
 * **按行分段**：`from` / `lines` 取代原来的字符偏移 `offset` / `limit`。
 * 原来那两格只有工作笔记能用，普通文件一传就拒——于是读大文件只能绕去 `exec` 的
 * `sed` / `head`：同一个地址要两份换算（`grep` 报行号，`read` 却只认字符位置）。
 */
const READ_PARAMETERS = {
  type: 'object',
  description: '读取文件。按行分段：from 从第几行起（1 起），lines 最多读多少行；都不给就从头读到本次上限。普通文件与工作笔记同一套。回执末尾给出本次的行范围与下一段的 from（读到头就不给）。单行本身超出上限时另行说明。',
  properties: {
    from: { type: 'integer', minimum: 1, description: '从第几行开始读（1 起）' },
    lines: { type: 'integer', minimum: 1, description: '最多读多少行（不给＝读到本次上限）' },
    path: {
      type: 'string',
      /**
       * ⚠️ **末一句是 U70 加的**：后台命令的输出文件落在**工作区之外**（运行目录下），
       * 而设计明写它「用既有的 `read` 读」（`exec` 的后台那一形第三格）。
       * 不加这一句，说明书与实情不符——**照说明书办事的模型会以为那条路径读不得**，
       * 于是「取输出」那一格在真实使用里先断在这一句上。
       *
       * 只写「读得到什么」，**不写它为什么在那儿**：那是设计的事，模型要的只是
       * 「这条路径能不能读」这一件。
       */
      description:
        '文件路径——相对按工作区默认根；工作区外目标需明确授权' +
        '（后台命令的输出文件除外——那种路径直接给，读得到）',
    },
  },
  required: ['path'],
  additionalProperties: false,
} as const

/** `ReadResult.window` 摆成一句话：读到哪几行、还有没有、下一段从哪行起。 */
function windowNote(window: NonNullable<ReadResult['window']>): string | undefined {
  if (window.oversizedLine !== undefined) {
    // 越界的是**行**不是段：这一行按行续读没有下一段
    return `[第 ${window.oversizedLine} 行本身比本次读取上限还长，这一行没有读完]`
  }
  const range = window.totalLines !== undefined && window.totalLines > 0
    ? `行 ${window.from}–${window.through} / 共 ${window.totalLines} 行`
    : window.totalLines === 0 ? '共 0 行' : `行 ${window.from}–${window.through}（文件 ${window.totalBytes} 字节，总行数未统计）`
  if (window.next !== undefined) return `[${range}；下一段 from=${window.next}]`
  // 从头一次读完：不加注（正文照旧，免得每读一个小文件都多一行）
  return window.from === 1 ? undefined : `[${range}]`
}

/** 读到的内容摆成面向模型的文本（空文件、分段与截断都**明说**——空输出会被当成失败）。 */
function composeRead(result: ReadResult): string {
  if (result.note !== undefined) {
    const note = result.note
    const range = note.totalLines > 0 ? `行 ${note.from}–${note.through} / 共 ${note.totalLines} 行` : '共 0 行'
    const hint = note.complete ? '已读至末尾' : `下一段 from=${note.next}`
    return `笔记 ${note.absolute}（会话 ${note.session}；${range}；${hint}）\n${result.content}`
  }
  const body = result.content === '' ? OUTPUT_FILE_EMPTY : result.content
  const note = result.window === undefined
    ? (result.truncated === true ? OUTPUT_READ_TRUNCATED : undefined)
    : windowNote(result.window)
  if (note === undefined) return body

  // 说明自成一行——正文不以换行收尾时先补一个，免得注与末行黏成一句
  return (body.endsWith('\n') ? body : `${body}\n`) + note
}

/** 造 `read` 的工具定义。 */
export function defineReadTool(): ToolDefinition {
  const row = rowOf('read')

  return defineTool({
    spec: { name: row.name, summary: row.summary, parameters: READ_PARAMETERS, danger: row.danger },

    prepare(args) {
      const path = requireText('read', 'path', args, READ_PARAMETERS.required, OUTPUT_PATH_REQUIRED)

      const from = args['from'], lines = args['lines']
      if (from !== undefined && (!Number.isSafeInteger(from) || (from as number) < 1)) throw new Error('参数错误：from 须为从 1 起的正整数')
      if (lines !== undefined && (!Number.isSafeInteger(lines) || (lines as number) < 1)) throw new Error('参数错误：lines 须为正整数')
      return { path, ...(from === undefined ? {} : { from: from as number }), ...(lines === undefined ? {} : { lines: lines as number }) }
    },
    async run({ path, from, lines }, ctx): Promise<ToolRunResult> {
      try {
        const window = from === undefined && lines === undefined ? undefined : { ...(from === undefined ? {} : { from }), ...(lines === undefined ? {} : { lines }) }
        return { ok: true, output: composeRead(await ctx.sandbox.read(path, window)) }
      } catch (error) {
        // 原样回填：沙箱那句已是**一整句**（名分 ＋ 路径 ＋ 原委），本域不再加前缀
        // （U83 · D41——「写入失败：写入失败（path）：…」就是把一条事实说了两遍）
        return refused(reasonOf(error))
      }
    },
  })
}

// ══ write ═════════════════════════════════════════════════════════════

const WRITE_PARAMETERS = {
  type: 'object',
  description:
    '新建或整写一个文件（**覆盖**已有内容，不是追加）。覆盖是必闸操作。不会自动建上级目录。',
  properties: {
    path: {
      type: 'string',
      description: '文件路径——相对按工作区默认根；工作区外目标需明确授权',
    },
    content: {
      type: 'string',
      description: '文件内容——整写（不是追加）；空串＝写一个空文件',
    },
  },
  required: ['path', 'content'],
  additionalProperties: false,
} as const

/**
 * 造 `write` 的工具定义。
 *
 * **危险归类＝按调用判定**（契约冻结行：新建＝轻；覆盖＝必闸）——本域只声明，
 * 「这一次到底是新建还是覆盖」由**权限域**在调用时判（`by-call` 支）。
 * 本域不做那个判断：做了就等于把闸门的结论提前塞进执行体，而闸门在 `invoke` 路径内、
 * 不可绕过（技术方案 · 工具域规则）。
 */
export function defineWriteTool(): ToolDefinition {
  const row = rowOf('write')

  return defineTool({
    spec: { name: row.name, summary: row.summary, parameters: WRITE_PARAMETERS, danger: row.danger },

    prepare(args) {
      const path = requireText('write', 'path', args, WRITE_PARAMETERS.required, OUTPUT_PATH_REQUIRED)
      // 空串合法（写空文件）——故判据是「是不是字符串」，不是「非空」
      const content = requireString('write', 'content', args, WRITE_PARAMETERS.required, OUTPUT_CONTENT_REQUIRED)

      return { path, content }
    },
    async run({ path, content }, ctx): Promise<ToolRunResult> {
      try {
        await ctx.sandbox.write(path, { text: content })
        return { ok: true, output: writeDoneOutput(path, byteLength(content)) }
      } catch (error) {
        // 同 `read`：一句话由沙箱一次拼成（见 `messages.ts`「失败回填」那一段注）
        return refused(reasonOf(error))
      }
    },
  })
}

// ══ edit ══════════════════════════════════════════════════════════════

const EDIT_PARAMETERS = {
  type: 'object',
  description:
    '串替换编辑：old 必须在文件中**唯一**出现，否则整个调用不改动文件并报错（要改多处就先给足上下文、逐个改）。',
  properties: {
    path: {
      type: 'string',
      description: '文件路径——相对按工作区默认根；工作区外目标需明确授权',
    },
    old: {
      type: 'string',
      description: '待替换的原文——须在文件中唯一出现（含缩进与换行，逐字符比对）',
    },
    new: {
      type: 'string',
      description: '替换为——空串＝删除该段',
    },
  },
  required: ['path', 'old', 'new'],
  additionalProperties: false,
} as const

/**
 * `edit` 的读取上限——**1 MiB**（实现级常量）。
 *
 * 为什么比沙箱缺省的 64 KiB 大：`edit` 走「读 → 改 → 写回」，按缺省读到的若是**截断文本**，
 * 原样写回就抹掉尾巴——上限小，闸门就得对**大文件**一律关门。放大到 1 MiB 让源码 / 配置
 * 这类文件都够得着；**仍超限才拒**（并指出 `exec` 这条出口）。
 *
 * 代价如实说：一次编辑最多在内存里拿 1 MiB 文本 ＋ 读一遍磁盘。对单机自用可接受。
 */
export const EDIT_MAX_READ_BYTES = 1024 * 1024

/** 出现次数——逐字扫描（**不用正则**：`old` 里的元字符是字面量，不是模式）。 */
function countOccurrences(text: string, needle: string): number {
  let count = 0
  let index = text.indexOf(needle)

  while (index !== -1) {
    count += 1
    index = text.indexOf(needle, index + needle.length)
  }

  return count
}

/** 唯一命中处的替换——按位置拼（`String.replace` 会把替换串里的 `$&` / `$'` 当模式用）。 */
function replaceOnce(text: string, needle: string, replacement: string, index: number): string {
  return text.slice(0, index) + replacement + text.slice(index + needle.length)
}

/** 必填非空文本字段提取——区分「未提供键（回显收到的键）」与「给了空串/非串」。 */
function requireText(
  tool: string,
  field: string,
  args: Readonly<Record<string, unknown>>,
  required: readonly string[],
  valueMessage: string,
): string {
  const value = args[field]
  if (value === undefined) throw new Error(missingRequiredFieldOutput(tool, field, receivedKeysOf(args), required))
  if (!isText(value)) throw new Error(valueMessage)
  return value
}

/** 必填字符串字段提取（允许空串，如 `write.content` / `edit.new`）——区分「未提供键」与「非字符串」。 */
function requireString(
  tool: string,
  field: string,
  args: Readonly<Record<string, unknown>>,
  required: readonly string[],
  valueMessage: string,
): string {
  const value = args[field]
  if (value === undefined) throw new Error(missingRequiredFieldOutput(tool, field, receivedKeysOf(args), required))
  if (typeof value !== 'string') throw new Error(valueMessage)
  return value
}

/** 造 `edit` 的工具定义。 */
export function defineEditTool(): ToolDefinition {
  const row = rowOf('edit')

  return defineTool({
    spec: { name: row.name, summary: row.summary, parameters: EDIT_PARAMETERS, danger: row.danger },

    prepare(args) {
      const path = requireText('edit', 'path', args, EDIT_PARAMETERS.required, OUTPUT_PATH_REQUIRED)
      const old = requireText('edit', 'old', args, EDIT_PARAMETERS.required, OUTPUT_OLD_REQUIRED)
      const replacement = requireString('edit', 'new', args, EDIT_PARAMETERS.required, OUTPUT_NEW_REQUIRED)
      if (replacement === old) throw new Error(OUTPUT_EDIT_SAME)

      return { path, old, new: replacement }
    },
    async run({ path, old, new: replacement }, ctx): Promise<ToolRunResult> {
      try {
        if (ctx.sandbox.edit !== undefined) {
          await ctx.sandbox.edit(path, old, replacement)
          return { ok: true, output: editDoneOutput(path) }
        }
        // 显式放大读取上限（沙箱缺省 64 KiB 对源码文件偏小）——见 EDIT_MAX_READ_BYTES
        const current = await ctx.sandbox.read(path, { maxBytes: EDIT_MAX_READ_BYTES })

        // 放大之后**仍**截断 ⇒ 改完写回去会抹掉文件尾巴。**先拒**——这是唯一一处
        // 「宁可做不成也不能做错」的分支（截断是读取上限，不是文件的问题）。
        if (current.truncated === true) return refused(editTooLargeOutput(EDIT_MAX_READ_BYTES))

        const count = countOccurrences(current.content, old)
        if (count === 0) return refused(OUTPUT_EDIT_NOT_FOUND)
        if (count > 1) return refused(editAmbiguousOutput(count))

        const index = current.content.indexOf(old)
        if (ctx.signal?.aborted) return refused('已取消——文件未改')
        await ctx.sandbox.write(path, { text: replaceOnce(current.content, old, replacement, index) }, { expectedContent: current.content })

        return { ok: true, output: editDoneOutput(path) }
      } catch (error) {
        /**
         * 原文照回填（不再缀 `编辑失败：`）——**这一支原先形制不一样**：读 / 写 / 列目录
         * 三处是「名分 ＋ 沙箱的话」，编辑这一支却成了「名分 ＋ 名分 ＋ 沙箱的话」
         * （沙箱那句自己带名分），四条路里唯独它说两遍（U83 · D41）。
         *
         * 这一支的 `读取` / `写入` 名分**是实话**：编辑就是「读 → 改 → 写回」，报的是
         * 卡在哪一步。而「哪件工具失败了」上一行已经写着（`● edit {…}` 那份回执），
         * 失败那句里再补一个「编辑失败」就成了同一件事说第三遍。
         *
         * 其余那几条（未找到待替换文本 / 出现多处 / 文件超长 / 新旧相同）本来就不带名分
         * ——本单只去重、不改内容，它们一个字不动。
         */
        return refused(reasonOf(error))
      }
    },
  })
}
