/**
 * 命令分解 —— `exec` 的机械分析（默认放行与禁止清单）。
 *
 * **默认放行**：未被禁止清单命中的命令不拦、不问。这一层只回答两件事：
 *
 * ```
 *   禁止   rm / rmdir / unlink / shred / srm（不可逆；回执指路 trash）· su（切换身份）
 * 专用   sudo —— 只接受单行短命令；形状合规的走专用交互认证
 * ```
 *
 * 其余（改权限 / 属主 / ACL、覆盖、移动、破坏性 git、越界、外发、判不出来的）**一律放行**
 * ——真实边界交给操作系统与提示词那道软防线。
 *
 * ## 为什么 sudo 要在这里看形状
 *
 * 认证必须由代码完成（`sudo -A` 经一次性 askpass 脚本输入密码）。模型给一条被 shell
 * 二次解释、或交给解释器/脚本执行的命令时，代码无法保证「认证的就是要执行的那一条」——
 * 故多行、`sh -c` / `bash -c`、here-doc、解释器或脚本一律**直接拒**，要求拆成多条短命令。
 *
 * 本域不碰文件系统：只看命令字面，不问文件是否存在、不解符号链接。
 */

import type { RefusalKind, SudoPlan } from '@magic/protocol'

// —— 词表 ——

/** 删除那一族——**直接拒**，回执统一指路 `trash`。 */
const DELETE = ['rm', 'rmdir', 'unlink', 'shred', 'srm']

/** 切换用户——直接拒。 */
const SU = ['su']

type WrapperSpec = {
  /** 带一个值的选项（跳过其参数值再继续找目标程序）。 */
  readonly valued?: ReadonlySet<string>
  /** 仅查询而不执行目标程序的旗标（如 `command -v` / `-V`）。 */
  readonly noExecFlags?: ReadonlySet<string>
}

/**
 * 包装词及其选项规格——跳过它们继续找真正的程序词。
 *
 * `sudo` **不在这里**：它是独立权限条目，要单独看形状与目标程序。
 * 遇到未知选项时保守跳过继续看后续词，不因未知选项误拦。
 */
const WRAPPER_FLAGS: Readonly<Record<string, WrapperSpec>> = {
  command: { noExecFlags: new Set(['-v', '-V']) },
  env: { valued: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '-a', '--argv0']) },
  nice: { valued: new Set(['-n', '--adjustment']) },
  nohup: {},
  time: { valued: new Set(['-f', '--format', '-o', '--output']) },
  stdbuf: { valued: new Set(['-i', '--input', '-o', '--output', '-e', '--error']) },
  setsid: {},
  ionice: { valued: new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid']) },
  exec: { valued: new Set(['-a']) },
  doas: { valued: new Set(['-u', '-C']) },
}

/** shell——`sudo sh -c ...` 这一类不接受（内层命令代码看不见）。 */
const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']

/** 解释器 / 跑任意代码 / 包装命令——`sudo` 包住它们等于把要执行的东西藏起来。 */
const RUNNERS = [
  'node', 'deno', 'bun', 'python', 'python3', 'ruby', 'perl', 'php', 'java',
  'awk', 'xargs', 'make', 'eval', 'source', 'env', 'nice', 'nohup', 'time',
  'stdbuf', 'setsid', 'ionice', 'exec', 'doas', 'open', 'osascript',
]

/** 看起来是脚本的扩展名（绝对路径也要认）。 */
const SCRIPT_EXT = /\.(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh|py|rb|pl|php|js|mjs|cjs|ts|command)$/i

/** `sudo` 自己的旗标（`-S` / `-A` / `-v` / `-k` 等由代码固定使用或改变会话形态，模型不许自己写）。 */
const SUDO_RESERVED = new Set([
  '-S', '--stdin',
  '-A', '--askpass',
  '-n', '--non-interactive',
  '-v', '--validate',
  '-k', '--reset-timestamp',
  '-K', '--remove-timestamp',
  '-i', '--login',
  '-s', '--shell',
  '-e', '--edit',
  '-l', '--list',
  '-b', '--background',
])

const SUDO_RESERVED_SHORT = new Set(['S', 'n', 'v', 'k', 'K', 'i', 's', 'e', 'l', 'b', 'A'])

/** 带一个值的 `sudo` 旗标——解析目标程序时要连带跳过它的值。 */
const SUDO_VALUED = new Set([
  '-u', '--user',
  '-g', '--group',
  '-C', '--close-from',
  '-D', '--chdir',
  '-h', '--host',
  '-p', '--prompt',
  '-r', '--role',
  '-t', '--type',
  '-T', '--command-timeout',
  '-U', '--other-user',
  '-R', '--chroot',
])

const SUDO_VALUED_SHORT = new Set(['u', 'g', 'C', 'D', 'h', 'p', 'r', 't', 'T', 'U', 'R'])

/** `find` 中紧跟一个值的测试/输出项（值不能当成 `-delete` 或 `-exec`）。 */
const FIND_VALUED_PRIMARIES = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-lname', '-ilname',
  '-regex', '-iregex', '-type', '-xtype', '-maxdepth', '-mindepth', '-perm', '-size',
  '-user', '-group', '-uid', '-gid', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin',
  '-Btime', '-Bmin', '-newer', '-anewer', '-cnewer', '-newerXY', '-printf', '-fprintf',
  '-fprint', '-fprint0', '-fls', '-fstype', '-inum', '-links', '-samefile', '-context', '-flags',
])

const FIND_EXEC_PRIMARIES = new Set(['-exec', '-execdir', '-ok', '-okdir'])

// —— 记号与切段 ——

type WordToken = { readonly kind: 'word'; readonly text: string; readonly quoted: boolean }
type Token =
  | WordToken
  | { readonly kind: 'redirect'; readonly target: string }
  | { readonly kind: 'dup' }

/** 一段命令（`&&` 等切开的单元）。 */
type Segment = {
  /** 原样文本（材料显示用）。 */
  readonly raw: string
  readonly tokens: readonly Token[]
  /** 本段含真实 here-doc（`<<` / `<<-`），不包括 `<<<` 与单引号字面量。 */
  readonly hasHeredoc: boolean
  /** 本段在引号外或双引号内含未转义的 `` ` `` / `$(` / `${`。 */
  readonly hasUnquotedExpandable: boolean
}

type PendingHeredoc = {
  readonly delimiter: string
  readonly stripTabs: boolean
}

/** 切段 ＋ 分词——一遍扫完（识别引号、ANSI-C 引号、注释、here-doc、`[[ ... ]]` 与 `case` 模式）。 */
function scan(command: string): readonly Segment[] {
  const segments: Segment[] = []
  let tokens: Token[] = []
  let word = ''
  let wordQuoted = false
  let quote: '"' | "'" | "$'" | undefined
  let raw = ''
  let hasHeredoc = false
  let hasUnquotedExpandable = false
  let inDoubleBracket = false
  const caseStack: ('wait-in' | 'pattern' | 'body')[] = []
  const pendingHeredocs: PendingHeredoc[] = []
  let index = 0

  const markExpandable = (at: number): void => {
    const ch = command[at]
    if (ch === '`') hasUnquotedExpandable = true
    else if (ch === '$' && (command[at + 1] === '(' || command[at + 1] === '{')) {
      hasUnquotedExpandable = true
    }
  }

  const flushWord = (): void => {
    if (word.length === 0 && !wordQuoted) return
    if (!wordQuoted) {
      if (word === '[[') inDoubleBracket = true
      else if (word === ']]') inDoubleBracket = false
      else if (word === 'case' && tokens.length === 0) caseStack.push('wait-in')
      else if (caseStack.at(-1) === 'wait-in' && word === 'in') caseStack[caseStack.length - 1] = 'pattern'
      else if (word === 'esac' && tokens.length === 0 && caseStack.length > 0) caseStack.pop()
    }
    tokens.push({ kind: 'word', text: word, quoted: wordQuoted })
    word = ''
    wordQuoted = false
  }

  const flushSegment = (): void => {
    flushWord()
    if (tokens.length > 0) {
      segments.push({ raw: raw.trim(), tokens, hasHeredoc, hasUnquotedExpandable })
    }
    tokens = []
    raw = ''
    hasHeredoc = false
    hasUnquotedExpandable = false
  }

  const consumeHeredocBodies = (): void => {
    while (pendingHeredocs.length > 0 && index < command.length) {
      const { delimiter, stripTabs } = pendingHeredocs.shift()!
      while (index < command.length) {
        const nl = command.indexOf('\n', index)
        const lineEnd = nl === -1 ? command.length : nl
        let line = command.slice(index, lineEnd)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (stripTabs) line = line.replace(/^\t+/, '')
        index = nl === -1 ? command.length : nl + 1
        if (line === delimiter) break
      }
    }
  }

  const readRedirectTarget = (): string => {
    while (command[index] === ' ' || command[index] === '\t') {
      raw += command[index] ?? ''
      index += 1
    }

    const targetAt = index
    let target = ''
    let targetQuote: '"' | "'" | "$'" | undefined
    while (index < command.length) {
      const ch = command[index] ?? ''
      if (targetQuote === "$'") {
        if (ch === '\\' && index + 1 < command.length) {
          target += command[index + 1] ?? ''
          index += 2
          continue
        }
        if (ch === "'") targetQuote = undefined
        else target += ch
        index += 1
        continue
      }
      if (targetQuote !== undefined) {
        if (ch === '\\' && targetQuote === '"' && index + 1 < command.length) {
          target += command[index + 1] ?? ''
          index += 2
          continue
        }
        if (targetQuote === '"') markExpandable(index)
        if (ch === targetQuote) targetQuote = undefined
        else target += ch
        index += 1
        continue
      }
      if (/[\s;|&<>()]/.test(ch)) break
      if (ch === '\\' && index + 1 < command.length) {
        target += command[index + 1] ?? ''
        index += 2
        continue
      }
      if (ch === '$' && command[index + 1] === "'") {
        targetQuote = "$'"
        index += 2
        continue
      }
      if (ch === "'" || ch === '"') {
        targetQuote = ch
        index += 1
        continue
      }
      markExpandable(index)
      target += ch
      index += 1
    }
    raw += command.slice(targetAt, index)
    return target
  }

  const consumeRedirectWordBoundary = (): void => {
    if (/^\d+$/.test(word) && !wordQuoted) {
      // 纯数字 fd（如 `2>&1`、`2>/dev/null`）从属于重定向，不能残留为命令词。
      word = ''
      wordQuoted = false
      return
    }
    flushWord()
  }

  while (index < command.length) {
    const char = command[index] ?? ''

    if (quote === "$'") {
      if (char === '\\' && index + 1 < command.length) {
        word += command[index + 1] ?? ''
        raw += char + (command[index + 1] ?? '')
        index += 2
        continue
      }
      if (char === "'") quote = undefined
      else word += char
      raw += char
      index += 1
      continue
    }

    if (quote !== undefined) {
      if (char === '\\' && quote === '"' && index + 1 < command.length) {
        const next = command[index + 1] ?? ''
        if (next === '\n') {
          raw += '\\\n'
          index += 2
          continue
        }
        if (next === '\r' && command[index + 2] === '\n') {
          raw += '\\\r\n'
          index += 3
          continue
        }
        word += next
        raw += char + next
        index += 2
        continue
      }
      if (quote === '"') markExpandable(index)
      if (char === quote) quote = undefined
      else word += char
      raw += char
      index += 1
      continue
    }

    if (char === '\\' && index + 1 < command.length) {
      const next = command[index + 1] ?? ''
      if (next === '\n') {
        raw += '\\\n'
        index += 2
        continue
      }
      if (next === '\r' && command[index + 2] === '\n') {
        raw += '\\\r\n'
        index += 3
        continue
      }
      word += next
      raw += char + next
      index += 2
      continue
    }

    if (char === '#' && word.length === 0 && !wordQuoted) {
      // 词首注释跳到行尾，保留 `\n` 交给主循环 flush 并消费 pending here-doc。
      while (index < command.length && command[index] !== '\n') index += 1
      continue
    }

    if (char === '$' && command[index + 1] === "'") {
      quote = "$'"
      wordQuoted = true
      raw += "$'"
      index += 2
      continue
    }

    if (char === "'" || char === '"') {
      quote = char
      wordQuoted = true
      raw += char
      index += 1
      continue
    }

    if (char === ' ' || char === '\t' || char === '\r') {
      flushWord()
      raw += char
      index += 1
      continue
    }

    if (char === '\n') {
      flushSegment()
      inDoubleBracket = false
      index += 1
      consumeHeredocBodies()
      continue
    }

    if (char === ';') {
      flushSegment()
      inDoubleBracket = false
      let advance = 1
      let isCaseTerminator = false
      if (command[index + 1] === ';') {
        advance = command[index + 2] === '&' ? 3 : 2
        isCaseTerminator = true
      } else if (command[index + 1] === '&') {
        advance = 2
        isCaseTerminator = true
      }
      if (isCaseTerminator && caseStack.at(-1) === 'body') {
        caseStack[caseStack.length - 1] = 'pattern'
      }
      index += advance
      continue
    }

    if (caseStack.at(-1) === 'pattern') {
      if (char === '|') {
        flushWord()
        raw += char
        index += 1
        continue
      }
      if (char === ')') {
        // case 模式分支本身不是待执行命令，丢弃模式词后进入分支体。
        word = ''
        wordQuoted = false
        tokens = []
        raw = ''
        caseStack[caseStack.length - 1] = 'body'
        index += 1
        continue
      }
    }

    if (!inDoubleBracket) {
      if (char === '&' && command[index + 1] === '>') {
        flushWord()
        const operatorAt = index
        index += command[index + 2] === '>' ? 3 : 2
        raw += command.slice(operatorAt, index)
        const target = readRedirectTarget()
        tokens.push({ kind: 'redirect', target })
        continue
      }

      if (char === '|' || char === '&') {
        if (command[index + 1] === char) index += 1
        flushSegment()
        index += 1
        continue
      }

      if (char === '<') {
        consumeRedirectWordBoundary()
        const operatorAt = index
        if (command[index + 1] === '<' && command[index + 2] === '<') {
          // here-string（`<<<`）是单行字符串重定向，不是 here-doc。
          index += 3
          raw += command.slice(operatorAt, index)
          const target = readRedirectTarget()
          tokens.push({ kind: 'redirect', target })
          continue
        }
        if (command[index + 1] === '<') {
          hasHeredoc = true
          index += 2
          const stripTabs = command[index] === '-'
          if (stripTabs) index += 1
          raw += command.slice(operatorAt, index)
          const delimiter = readRedirectTarget()
          tokens.push({ kind: 'redirect', target: delimiter })
          if (delimiter.length > 0) pendingHeredocs.push({ delimiter, stripTabs })
          continue
        }
        if (command[index + 1] === '&') {
          index += 2
          raw += command.slice(operatorAt, index)
          const targetAt = index
          while (index < command.length && /[\w-]/.test(command[index] ?? '')) index += 1
          raw += command.slice(targetAt, index)
          tokens.push({ kind: 'dup' })
          continue
        }
        index += command[index + 1] === '>' ? 2 : 1
        raw += command.slice(operatorAt, index)
        const target = readRedirectTarget()
        tokens.push({ kind: 'redirect', target })
        continue
      }

      if (char === '>') {
        consumeRedirectWordBoundary()
        const operatorAt = index
        if (command[index + 1] === '>' || command[index + 1] === '|') index += 1

        if (command[index + 1] === '&') {
          index += 2
          raw += command.slice(operatorAt, index)
          const targetAt = index
          while (index < command.length && /[\w-]/.test(command[index] ?? '')) index += 1
          raw += command.slice(targetAt, index)
          tokens.push({ kind: 'dup' })
          continue
        }

        index += 1
        raw += command.slice(operatorAt, index)
        const target = readRedirectTarget()
        tokens.push({ kind: 'redirect', target })
        continue
      }
    }

    markExpandable(index)
    word += char
    raw += char
    index += 1
  }

  flushSegment()
  return segments
}

// —— 逐段分析 ——

/** 一段的分析结论。 */
export type SegmentAnalysis = {
  readonly raw: string
  /** 去掉包装词之后真正的程序词（材料与判定共用的那一格）。 */
  readonly program: string | undefined
  /** 这一段要直接拒吗、理由是哪一条。 */
  readonly refusal: RefusalKind | undefined
  /** 拒的具体缘由（`sudo-unsupported` 时给出命中的那种写法）。 */
  readonly detail: string | undefined
  /** 形状合规的 sudo 短命令——认证与执行只认这一份。 */
  readonly sudo: SudoPlan | undefined
}

/** 取词数组（重定向目标不算参数）。 */
function words(tokens: readonly Token[]): readonly WordToken[] {
  return tokens.filter((token): token is WordToken => token.kind === 'word')
}

/** 程序名的基名——`/bin/rm` 与 `rm` 同一族。 */
function basename(program: string): string {
  const cut = program.lastIndexOf('/')
  return cut === -1 ? program : program.slice(cut + 1)
}

function matchesNoExecFlag(wrapper: WrapperSpec, arg: string): boolean {
  if (wrapper.noExecFlags === undefined) return false
  if (wrapper.noExecFlags.has(arg)) return true
  if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
    return [...arg.slice(1)].some((ch) => wrapper.noExecFlags!.has(`-${ch}`))
  }
  return false
}

/** 找程序词——跳过 `FOO=bar` 赋值与包装词（含其已知选项）；`sudo` 不跳（专用条目）。 */
function findProgram(list: readonly WordToken[]): { program: string | undefined; from: number; sudo: boolean } {
  let index = 0

  while (index < list.length) {
    const token = list[index]!
    const text = token.text

    if (!token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
      index += 1
      continue
    }
    if (text === 'sudo') return { program: text, from: index, sudo: true }

    const wrapper = WRAPPER_FLAGS[basename(text)]
    if (wrapper !== undefined && index + 1 < list.length) {
      const wrapperIndex = index
      index += 1
      while (index < list.length) {
        const arg = list[index]!.text
        if (arg === '--') {
          index += 1
          break
        }
        if (!arg.startsWith('-') || arg === '-') break
        if (matchesNoExecFlag(wrapper, arg)) {
          return { program: basename(text), from: wrapperIndex, sudo: false }
        }
        const eqAt = arg.indexOf('=')
        const [flag, attached] = eqAt === -1 ? [arg, undefined] : [arg.slice(0, eqAt), arg.slice(eqAt + 1)]
        if (wrapper.valued?.has(flag)) {
          index += attached !== undefined ? 1 : 2
          continue
        }
        if (!arg.startsWith('--') && arg.length > 2 && wrapper.valued?.has(arg.slice(0, 2))) {
          index += 1
          continue
        }
        index += 1
      }
      continue
    }
    return { program: text, from: index, sudo: false }
  }

  return { program: undefined, from: index, sudo: false }
}

/**
 * 分析 `find` 的参数——跳过测试项的值，`-delete` 直接拒；
 * `-exec` / `-execdir` / `-ok` / `-okdir` 仅检查其子命令本身是否命中禁止清单。
 */
function analyzeFind(args: readonly WordToken[], raw: string): SegmentAnalysis | undefined {
  let i = 0
  while (i < args.length) {
    const text = args[i]!.text
    if (FIND_VALUED_PRIMARIES.has(text)) {
      i += 2
      continue
    }
    if (text === '-delete') {
      return { raw, program: 'find', refusal: 'irreversible', detail: undefined, sudo: undefined }
    }
    if (FIND_EXEC_PRIMARIES.has(text)) {
      let j = i + 1
      while (j < args.length && args[j]!.text !== ';' && args[j]!.text !== '+') j += 1
      const inner = args.slice(i + 1, j)
      const { program: innerProg, from: innerFrom } = findProgram(inner)
      const innerBase = innerProg === undefined ? undefined : basename(innerProg)
      if (innerBase !== undefined && DELETE.includes(innerBase)) {
        return { raw, program: 'find', refusal: 'irreversible', detail: undefined, sudo: undefined }
      }
      if (innerBase !== undefined && SU.includes(innerBase)) {
        return { raw, program: innerBase, refusal: 'su', detail: undefined, sudo: undefined }
      }
      if (innerBase === 'sudo') {
        return {
          raw,
          program: 'sudo',
          refusal: 'sudo-unsupported',
          detail: 'sudo 只接受单行短命令（不能嵌在 find -exec 中）',
          sudo: undefined,
        }
      }
      if (innerBase === 'find') {
        const nested = analyzeFind(inner.slice(innerFrom + 1), raw)
        if (nested !== undefined) return nested
      }
      i = j + 1
      continue
    }
    i += 1
  }
  return undefined
}

/**
 * **sudo 形状检查**——合格给 `SudoPlan`，不合格给具体缘由。
 *
 * 只接受：整条命令就是一个 `sudo` 词开头的简单命令，目标不是 shell / 解释器 / 脚本。
 * **shell 重定向（`>` / `>>` / `<` / `2>` / `2>&1` / `&>` / `>|` / `<<<` 等）允许**——
 * 它由 shell 以当前用户执行，不改变 sudo 的目标，也不接触密码通道；授权行里原样看得到。
 */
function checkSudo(segment: Segment, command: string): SegmentAnalysis {
  const text = command.trim()
  const refusal = (detail: string): SegmentAnalysis => ({
    raw: segment.raw,
    program: 'sudo',
    refusal: 'sudo-unsupported',
    detail,
    sudo: undefined,
  })

  if (segment.hasHeredoc) return refusal('命令含 here-doc')
  if (text.includes('\n')) return refusal('命令含换行（多行）')
  if (segment.hasUnquotedExpandable) return refusal('命令含命令替换或变量展开')

  const list = words(segment.tokens)
  const first = list[0]
  if (first === undefined || first.text !== 'sudo' || first.quoted) {
    return refusal('sudo 必须是命令的第一个词')
  }

  // 轮一遍 sudo 自己的旗标与前导赋值，找目标程序
  let index = 1
  let program: string | undefined
  while (index < list.length) {
    const token = list[index]!
    const item = token.text

    if (item === '--') {
      index += 1
      program = list[index]?.text
      break
    }
    if (!token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(item)) {
      index += 1
      continue
    }
    if (item.startsWith('--')) {
      const eqAt = item.indexOf('=')
      const [flag, attached] = eqAt === -1 ? [item, undefined] : [item.slice(0, eqAt), item.slice(eqAt + 1)]
      if (SUDO_RESERVED.has(flag) || SUDO_RESERVED.has(item)) {
        return refusal(`命令自己写了 sudo 旗标 ${item}（该旗标由代码固定使用）`)
      }
      if (SUDO_VALUED.has(flag)) {
        index += attached !== undefined ? 1 : 2
        continue
      }
      index += 1
      continue
    }
    if (item.startsWith('-') && item !== '-') {
      let step = 1
      for (let k = 1; k < item.length; k += 1) {
        const ch = item[k]!
        if (SUDO_RESERVED_SHORT.has(ch)) {
          return refusal(`命令自己写了 sudo 旗标 ${item}（该旗标由代码固定使用）`)
        }
        if (SUDO_VALUED_SHORT.has(ch)) {
          // 带值短旗标后紧跟的字符属于参数值本身（如 `-uadmin`），不能再按选项字母拆解。
          step = k + 1 < item.length ? 1 : 2
          break
        }
      }
      index += step
      continue
    }
    program = item
    break
  }

  if (program === undefined) return refusal('sudo 后没有要执行的命令')

  const base = basename(program)
  if (SU.includes(base)) {
    return { raw: segment.raw, program: base, refusal: 'su', detail: undefined, sudo: undefined }
  }
  if (DELETE.includes(base)) {
    return { raw: segment.raw, program: base, refusal: 'irreversible', detail: undefined, sudo: undefined }
  }
  if (base === 'find') {
    const refused = analyzeFind(list.slice(index + 1), segment.raw)
    if (refused !== undefined) return refused
  }
  if (SHELLS.includes(base)) return refusal(`sudo 包裹了 shell（${program}）`)
  if (RUNNERS.includes(base)) return refusal(`sudo 包裹了解释器或包装命令（${program}）`)
  if (base === 'sudo') return refusal('sudo 又包了一层 sudo')
  if (program.startsWith('./') || program.startsWith('../') || (program.includes('/') && !program.startsWith('/'))) {
    return refusal(`sudo 指向脚本或相对路径（${program}）`)
  }
  if (SCRIPT_EXT.test(program)) return refusal(`sudo 指向脚本（${program}）`)

  // 原样保留 sudo 之后的字符，只插入 `-n`——引号 / 通配 / 转义都不由这里重写。
  const run = text.replace(/^sudo(?=\s|$)/, 'sudo -n')
  return {
    raw: segment.raw,
    program: base,
    refusal: undefined,
    detail: undefined,
    sudo: { command: text, run, program: base },
  }
}

/** 一段命令 → 判定 ＋ 程序词 ＋ （如果是 sudo）认证与执行要的那一份。 */
function analyzeSegment(segment: Segment, command: string, sole: boolean): SegmentAnalysis {
  const list = words(segment.tokens)
  const { program, from } = findProgram(list)
  const base = program === undefined ? undefined : basename(program)

  // `su` / 删除族隔着包装词也认得出（`sudo` 那一路在下面单独看形状，但它包住的
  // 目标也要先按禁止清单判——`sudo rm` / `sudo su` 不该弹密码组件）。
  if (base !== undefined && SU.includes(base)) {
    return { raw: segment.raw, program: base, refusal: 'su', detail: undefined, sudo: undefined }
  }
  if (base !== undefined && DELETE.includes(base)) {
    return { raw: segment.raw, program: base, refusal: 'irreversible', detail: undefined, sudo: undefined }
  }
  if (base === 'find') {
    const refused = analyzeFind(list.slice(from + 1), segment.raw)
    if (refused !== undefined) return refused
  }

  // `sudo` 是专用条目：只有「整条命令就是这一段」时才可能合格。
  if (base === 'sudo') {
    if (!sole) {
      return {
        raw: segment.raw, program: 'sudo', refusal: 'sudo-unsupported',
        detail: 'sudo 只接受单行短命令（命令里还有别的段）', sudo: undefined,
      }
    }
    return checkSudo(segment, command)
  }

  return { raw: segment.raw, program: base, refusal: undefined, detail: undefined, sudo: undefined }
}

/**
 * 命令 → 逐段分析。
 *
 * 空命令什么都不做，也不拦。
 */
export function decompose(command: string): readonly SegmentAnalysis[] {
  const segments = scan(command)
  if (segments.length === 0) {
    return [{ raw: command, program: undefined, refusal: undefined, detail: undefined, sudo: undefined }]
  }
  return segments.map((segment) => analyzeSegment(segment, command, segments.length === 1))
}
