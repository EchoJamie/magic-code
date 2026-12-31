/**
 * 按测试层收集并执行用例，不将包路径写死在 package.json。
 *
 * 用法：bun scripts/test-layer.ts fast|system|e2e|harness|all
 */
import { createHash } from 'node:crypto'
import { readdirSync, realpathSync, type Dirent } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'

type Suite = 'fast' | 'system' | 'e2e' | 'harness' | 'all'

export interface ProcessEntry {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly command: string
}

export interface ProcessLeakScope {
  readonly root: string
  readonly resolvedRoot: string
  readonly protectedHomes: ReadonlySet<string>
  readonly selfPid: number
  readonly childGroupPid?: number
}

export type ProcessLeakKind = 'engine' | 'fixture-serve' | 'test-worker' | 'test-group' | 'orphan-bun'

const SUITES: ReadonlySet<string> = new Set<Suite>(['fast', 'system', 'e2e', 'harness', 'all'])
const TEST_FILE = /\.test\.tsx?$/
const LAYER_SUFFIX = /\.(system|e2e|harness)\.test\.tsx?$/
const ENGINE_LABEL_PREFIX = 'com.magiccode.engine.'
const FIXTURE_TEMP_MARKERS = [
  '/private/tmp/magic-system-test-',
  '/tmp/magic-system-test-',
  '/private/tmp/magic-probe-',
  '/tmp/magic-probe-',
  '/private/tmp/native-test-',
  '/tmp/native-test-',
] as const

const root = join(import.meta.dir, '..')
const resolvedRoot = (() => {
  try { return realpathSync(root) }
  catch { return resolve(root) }
})()

function normalizeReal(path: string): string {
  try { return realpathSync(path) }
  catch { return resolve(path) }
}

function isIsolatedTempPath(path: string): boolean {
  return (
    path.startsWith('/tmp/') ||
    path.startsWith('/private/tmp/') ||
    path.startsWith('/var/folders/') ||
    path.startsWith('/private/var/folders/')
  )
}

const protectedHomes = (() => {
  const homes = new Set<string>()
  try {
    const pwHome = userInfo().homedir
    if (pwHome) homes.add(normalizeReal(pwHome))
  } catch { /* ignore */ }
  const envHome = normalizeReal(homedir())
  if (envHome && !isIsolatedTempPath(envHome)) homes.add(envHome)
  return homes
})()

const protectedHomeLabels = new Set(
  [...protectedHomes].map(
    home => `${ENGINE_LABEL_PREFIX}${createHash('sha256').update(home).digest('hex').slice(0, 10)}`,
  ),
)

export function containsPathBoundary(text: string, basePath: string): boolean {
  if (!basePath) return false
  const normalized = basePath.endsWith(sep) ? basePath.slice(0, -1) : basePath
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[\\s="'(])${escaped}(?=/|\\s|["')]|$)`).test(text)
}

function matchesWorktreeScope(text: string, scope: Pick<ProcessLeakScope, 'root' | 'resolvedRoot'>): boolean {
  return containsPathBoundary(text, scope.resolvedRoot) || containsPathBoundary(text, scope.root)
}

function matchesFixtureTempScope(text: string): boolean {
  return FIXTURE_TEMP_MARKERS.some(marker => text.includes(marker))
}

export function extractHomeFlag(cmd: string): string | undefined {
  const match = /(?:^|\s)--home\s+(?:"([^"]+)"|'([^']+)'|(.+?))(?=\s+--|$)/.exec(cmd)
  const raw = match?.[1] ?? match?.[2] ?? match?.[3]
  return raw?.trim() || undefined
}

export function parsePsLine(raw: string): ProcessEntry | undefined {
  const line = raw.trim()
  if (line === '') return undefined
  const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
  if (!match) return undefined
  return {
    pid: Number(match[1]),
    ppid: Number(match[2]),
    pgid: Number(match[3]),
    command: match[4]!,
  }
}

export function classifyProcessLeak(entry: ProcessEntry, scope: ProcessLeakScope): ProcessLeakKind | undefined {
  if (entry.pid === scope.selfPid) return undefined
  const cmd = entry.command
  const homeArg = extractHomeFlag(cmd)
  if (homeArg !== undefined && scope.protectedHomes.has(normalizeReal(homeArg))) return undefined

  // Any process still alive in this run's exclusive child process group after test-record.sh exited.
  if (scope.childGroupPid !== undefined && entry.pgid === scope.childGroupPid) {
    if (cmd.includes('--test-worker')) return 'test-worker'
    return 'test-group'
  }

  const inWorktree = matchesWorktreeScope(cmd, scope)
  const inFixtureTemp = matchesFixtureTempScope(cmd)

  const isFixtureServe =
    (cmd.includes('controlled-helper.py') || cmd.includes('magic-engine')) &&
    (cmd.includes(' --serve ') || cmd.endsWith(' --serve'))
  if (isFixtureServe && (inWorktree || inFixtureTemp)) return 'fixture-serve'

  const isEngineToken =
    cmd.includes('engine.ts') || cmd.includes('magic-engine') || cmd.includes('manager-child.ts')
  if (isEngineToken && inWorktree) {
    if (
      cmd.includes(' serve ') ||
      cmd.endsWith(' serve') ||
      cmd.includes(' executor ') ||
      cmd.endsWith(' executor') ||
      cmd.includes('manager-child.ts engine ') ||
      cmd.includes('manager-child.ts race ')
    ) {
      return 'engine'
    }
  }

  if (entry.ppid === 1 && inWorktree) {
    if (cmd.includes('--test-worker') && cmd.includes('bun')) return 'test-worker'
    if (/\bbun\s+-e\b/.test(cmd)) return 'orphan-bun'
  }

  return undefined
}

function readLaunchdEngineLabels(): Set<string> {
  const labels = new Set<string>()
  if (process.platform !== 'darwin') return labels
  try {
    const out = Bun.spawnSync(['/bin/launchctl', 'list'], { stdout: 'pipe', stderr: 'ignore' })
    for (const line of new TextDecoder().decode(out.stdout).split('\n')) {
      const cols = line.trim().split(/\s+/)
      const label = cols[2]
      if (label !== undefined && label.startsWith(ENGINE_LABEL_PREFIX)) labels.add(label)
    }
  } catch {
    return labels
  }
  return labels
}

function launchdLabelDetail(label: string): string {
  if (process.platform !== 'darwin' || process.getuid === undefined) return ''
  try {
    const out = Bun.spawnSync(['/bin/launchctl', 'print', `gui/${process.getuid()}/${label}`], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr)
  } catch {
    return ''
  }
}

function parseLaunchctlPrint(detail: string): {
  readonly args: readonly string[]
  readonly program?: string
  readonly workingDir?: string
  readonly home?: string
} {
  const args: string[] = []
  let program: string | undefined
  let workingDir: string | undefined
  let inArgs = false
  for (const raw of detail.split('\n')) {
    const line = raw.trim()
    if (!inArgs) {
      if (line === 'arguments = {') inArgs = true
      else if (line.startsWith('program = ')) program = line.slice('program = '.length).trim()
      else if (line.startsWith('working directory = ')) workingDir = line.slice('working directory = '.length).trim()
    } else {
      if (line === '}') { inArgs = false; continue }
      if (line === '') continue
      const indexed = /^\[\d+\]\s*=\s*(.*)$/.exec(line)
      args.push(indexed ? indexed[1]!.trim() : line)
    }
  }
  let home: string | undefined
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === '--home') { home = args[i + 1]; break }
  }
  return { args, program, workingDir, home }
}

function defaultScope(childGroupPid?: number): ProcessLeakScope {
  return {
    root,
    resolvedRoot,
    protectedHomes,
    selfPid: process.pid,
    ...(childGroupPid === undefined ? {} : { childGroupPid }),
  }
}

function readScopedProcesses(scope: ProcessLeakScope): Map<number, { readonly kind: ProcessLeakKind; readonly command: string }> {
  const found = new Map<number, { readonly kind: ProcessLeakKind; readonly command: string }>()
  try {
    const out = Bun.spawnSync(['/bin/ps', '-axo', 'pid=,ppid=,pgid=,command='], { stdout: 'pipe', stderr: 'ignore' })
    for (const raw of new TextDecoder().decode(out.stdout).split('\n')) {
      const entry = parsePsLine(raw)
      if (!entry) continue
      const kind = classifyProcessLeak(entry, scope)
      if (kind !== undefined) found.set(entry.pid, { kind, command: entry.command })
    }
  } catch {
    return found
  }
  return found
}

export function processGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export async function terminateProcessGroup(
  pgid: number,
  signal: NodeJS.Signals = 'SIGTERM',
  graceMs = 2_000,
): Promise<void> {
  if (!Number.isInteger(pgid) || pgid <= 1) return
  try {
    process.kill(-pgid, signal)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return
  }
  const deadline = Date.now() + graceMs
  while (processGroupAlive(pgid) && Date.now() < deadline) {
    await Bun.sleep(25)
  }
  if (processGroupAlive(pgid)) {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {
      /* already exited */
    }
    const killDeadline = Date.now() + 1_000
    while (processGroupAlive(pgid) && Date.now() < killDeadline) {
      await Bun.sleep(25)
    }
  }
}

export type LeakSnapshot = {
  readonly labels: ReadonlySet<string>
  readonly pids: ReadonlySet<number>
}

function takeLeakSnapshot(): LeakSnapshot {
  return {
    labels: readLaunchdEngineLabels(),
    pids: new Set(readScopedProcesses(defaultScope()).keys()),
  }
}

async function detectLeaks(
  before: LeakSnapshot,
  childGroupPid?: number,
): Promise<{
  readonly labels: readonly string[]
  readonly processes: readonly { readonly pid: number; readonly kind: ProcessLeakKind; readonly command: string }[]
}> {
  const scope = defaultScope(childGroupPid)
  const scan = () => {
    const labels: string[] = []
    const currentLabels = readLaunchdEngineLabels()
    for (const label of currentLabels) {
      if (before.labels.has(label) || protectedHomeLabels.has(label)) continue
      const detail = launchdLabelDetail(label)
      if (detail !== '') {
        const parsed = parseLaunchctlPrint(detail)
        if (parsed.home !== undefined && protectedHomes.has(normalizeReal(parsed.home))) continue
        const candidates = [parsed.program, parsed.workingDir, ...parsed.args].filter(
          (v): v is string => typeof v === 'string' && v !== '',
        )
        const inScope = candidates.some(value => matchesWorktreeScope(value, scope))
        if (!inScope) continue
      } else if (!readLaunchdEngineLabels().has(label)) {
        continue
      }
      labels.push(label)
    }
    const processes: { pid: number; kind: ProcessLeakKind; command: string }[] = []
    for (const [pid, info] of readScopedProcesses(scope)) {
      if (!before.pids.has(pid)) processes.push({ pid, kind: info.kind, command: info.command })
    }
    return { labels: labels.sort(), processes }
  }

  let result = scan()
  const deadline = Date.now() + 2_000
  while ((result.labels.length > 0 || result.processes.length > 0) && Date.now() < deadline) {
    await Bun.sleep(100)
    result = scan()
  }
  return result
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.replaceAll(sep, '/')
}

function matchesSuite(rel: string, name: string, target: Suite): boolean {
  if (!TEST_FILE.test(name)) return false
  const inFaux = rel === 'test/faux' || rel.startsWith('test/faux/')
  const isSystem = name.endsWith('.system.test.ts') || name.endsWith('.system.test.tsx')
  const isE2e = name.endsWith('.e2e.test.ts') || name.endsWith('.e2e.test.tsx')
  const isHarness = name.endsWith('.harness.test.ts') || name.endsWith('.harness.test.tsx')
  const isFast = !LAYER_SUFFIX.test(name) && !inFaux

  switch (target) {
    case 'fast':
      return isFast
    case 'system':
      return isSystem
    case 'e2e':
      return isE2e
    case 'harness':
      return isHarness
    case 'all':
      return isFast || isSystem || isE2e
  }
}

async function main(): Promise<void> {
  const rawSuite = process.argv[2]
  if (rawSuite === undefined || !SUITES.has(rawSuite)) {
    console.error('用法：bun scripts/test-layer.ts fast|system|e2e|harness|all')
    process.exit(2)
  }
  const suite = rawSuite as Suite

  const roots = ['test', 'packages', 'apps']
  const files: string[] = []

  const walk = (dir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const child = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(child)
      } else if (entry.isFile()) {
        const rel = toPosix(relative(root, child))
        if (matchesSuite(rel, entry.name, suite)) files.push(rel)
      }
    }
  }

  for (const dir of roots) walk(join(root, dir))
  files.sort()

  if (files.length === 0) {
    console.log(`没有 ${suite} 测试`)
    process.exit(0)
  }

  console.log(`运行 ${files.length} 个 ${suite} 测试`)
  const args =
    suite === 'fast'
      ? [suite, '--parallel', ...files]
      : [suite, '--parallel', '--timeout=60000', ...files]

  const beforeSnapshot = takeLeakSnapshot()

  const child = Bun.spawn(['bash', join(root, 'scripts', 'test-record.sh'), ...args], {
    cwd: root,
    stdio: ['inherit', 'inherit', 'inherit'],
    detached: true,
  })
  const childPgid = child.pid
  let childExited = false
  let terminating = false

  const onExit = (): void => {
    if (!childExited && childPgid > 1) {
      try { process.kill(-childPgid, 'SIGKILL') } catch { /* already exited */ }
    }
  }

  const handleSignal = (signal: NodeJS.Signals, code: number): void => {
    if (terminating) return
    terminating = true
    void (async () => {
      try {
        await terminateProcessGroup(childPgid, signal)
        await Promise.race([child.exited, Bun.sleep(500)])
      } finally {
        childExited = true
        process.exit(code)
      }
    })()
  }

  const onSigint = () => handleSignal('SIGINT', 130)
  const onSigterm = () => handleSignal('SIGTERM', 143)
  const onSighup = () => handleSignal('SIGHUP', 129)

  process.on('exit', onExit)
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  process.on('SIGHUP', onSighup)

  let exitCode: number
  try {
    exitCode = await child.exited
    childExited = true
  } finally {
    process.off('exit', onExit)
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    process.off('SIGHUP', onSighup)
  }

  const leaked = await detectLeaks(beforeSnapshot, childPgid)
  if (leaked.labels.length > 0 || leaked.processes.length > 0) {
    console.error('── 检测到本次测试遗留隔离 Engine/fixture/worker/launchd 资源（未触碰已有用户实例）：')
    if (leaked.labels.length > 0) console.error(`  launchd 任务：${leaked.labels.join(', ')}`)
    for (const proc of leaked.processes) console.error(`  进程 ${proc.pid} [${proc.kind}]：${proc.command}`)
    process.exit(exitCode === 0 ? 1 : exitCode)
  }

  process.exit(exitCode)
}

if (import.meta.main) {
  await main()
}
