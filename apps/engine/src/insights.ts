/**
 * `magic-engine insights` 只读历史会话分析命令入口。
 *
 * 复用 `resolveClusterMagicHome`（`MAGIC_HOME -> selectedParent(home) -> home`），
 * 自行捕获异常写入 `stderr` 并返回退出码 `1`，避免落入顶层 JSON stdout 兜底。
 */
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { expandHome } from '@magic/protocol'
import {
  resolveClusterMagicHome,
  runInsightsEntry,
  runInsightsOverview,
  runInsightsTrace,
} from '@magic/engine'

const INSIGHTS_ENGINE_USAGE = [
  '用法：',
  '  magic-engine insights overview [--home <path>] [--parent <path>] [--cwd <path>] [--days <N>] [--workspace <path>] [--limit <N>] [--offset <N>]',
  '  magic-engine insights trace --session <id> [--home <path>] [--parent <path>] [--cwd <path>] [--after-turn <seq>]',
  '  magic-engine insights entry --session <id> --entry <entryId> [--home <path>] [--parent <path>] [--cwd <path>] [--offset <N>]',
].join('\n')

export type InsightsCommandDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly now?: () => number
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    throw new Error(`${flag} 必须为非负整数（收到：${raw}）`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error(`${flag} 超出安全整数范围：${raw}`)
  return value
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${flag} 必须为正整数（收到：${raw}）`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error(`${flag} 超出安全整数范围：${raw}`)
  return value
}

function parseFlags(
  argv: readonly string[],
  allowed: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (!allowed.has(token)) {
      throw new Error(`不支持的参数「${token}」\n${INSIGHTS_ENGINE_USAGE}`)
    }
    if (values.has(token)) {
      throw new Error(`参数 ${token} 不能重复指定`)
    }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--') || next.trim() === '') {
      throw new Error(`参数 ${token} 缺少有效值`)
    }
    values.set(token, next)
    i += 1
  }
  return values
}

export async function runInsightsCommand(
  argv: readonly string[],
  deps: InsightsCommandDeps = {},
): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => console.log(text))
  const writeErr = deps.stderr ?? ((text: string) => console.error(text))
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now

  try {
    if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
      writeOut(INSIGHTS_ENGINE_USAGE)
      return 0
    }

    const subcommand = argv[0]!
    const rest = argv.slice(1)
    const commonFlags = ['--home', '--parent', '--cwd']

    if (subcommand === 'overview') {
      const flags = parseFlags(rest, new Set([...commonFlags, '--days', '--workspace', '--limit', '--offset']))
      const baseCwd = process.cwd()
      const home = flags.get('--home') ?? env['HOME']?.trim() ?? homedir()
      const cwd = flags.get('--cwd') ? resolve(baseCwd, flags.get('--cwd')!) : baseCwd
      const magic = resolveClusterMagicHome({
        home,
        ...(flags.get('--parent') === undefined ? {} : { parent: flags.get('--parent')! }),
        env,
      })
      const rawWs = flags.get('--workspace')
      const workspace = rawWs === undefined ? undefined : resolve(cwd, expandHome(rawWs.trim(), magic.home))
      const days = flags.get('--days') === undefined ? undefined : parseNonNegativeInt(flags.get('--days')!, '--days')
      const limit = flags.get('--limit') === undefined ? undefined : parsePositiveInt(flags.get('--limit')!, '--limit')
      const offset = flags.get('--offset') === undefined ? undefined : parseNonNegativeInt(flags.get('--offset')!, '--offset')
      writeOut(runInsightsOverview({
        dataDir: magic.base,
        now: now(),
        ...(days === undefined ? {} : { days }),
        ...(workspace === undefined ? {} : { workspace }),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      }))
      return 0
    }

    if (subcommand === 'trace') {
      const flags = parseFlags(rest, new Set([...commonFlags, '--session', '--after-turn']))
      const session = flags.get('--session')?.trim()
      if (session === undefined || session === '') {
        throw new Error('trace 必须指定 --session <id>')
      }
      if (session.includes(',')) {
        throw new Error('trace 仅支持单个 --session <id>，不支持逗号分隔多会话')
      }
      const afterTurn = flags.get('--after-turn') === undefined
        ? undefined
        : parseNonNegativeInt(flags.get('--after-turn')!, '--after-turn')
      const home = flags.get('--home') ?? env['HOME']?.trim() ?? homedir()
      const magic = resolveClusterMagicHome({
        home,
        ...(flags.get('--parent') === undefined ? {} : { parent: flags.get('--parent')! }),
        env,
      })
      writeOut(runInsightsTrace({
        dataDir: magic.base,
        session,
        ...(afterTurn === undefined ? {} : { afterTurn }),
      }))
      return 0
    }

    if (subcommand === 'entry') {
      const flags = parseFlags(rest, new Set([...commonFlags, '--session', '--entry', '--offset']))
      const session = flags.get('--session')?.trim()
      if (session === undefined || session === '') {
        throw new Error('entry 必须指定 --session <id>')
      }
      if (session.includes(',')) {
        throw new Error('entry 仅支持单个 --session <id>')
      }
      const rawEntry = flags.get('--entry')
      if (rawEntry === undefined) {
        throw new Error('entry 必须指定 --entry <entryId>')
      }
      const entryId = parsePositiveInt(rawEntry, '--entry')
      const offset = flags.get('--offset') === undefined
        ? undefined
        : parseNonNegativeInt(flags.get('--offset')!, '--offset')
      const home = flags.get('--home') ?? env['HOME']?.trim() ?? homedir()
      const magic = resolveClusterMagicHome({
        home,
        ...(flags.get('--parent') === undefined ? {} : { parent: flags.get('--parent')! }),
        env,
      })
      writeOut(runInsightsEntry({
        dataDir: magic.base,
        session,
        entryId,
        ...(offset === undefined ? {} : { offset }),
      }))
      return 0
    }

    throw new Error(`未知 insights 子命令「${subcommand}」（可用：overview / trace / entry）\n${INSIGHTS_ENGINE_USAGE}`)
  } catch (error) {
    writeErr(error instanceof Error ? error.message : String(error))
    return 1
  }
}
