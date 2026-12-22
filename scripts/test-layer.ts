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

const SUITES: ReadonlySet<string> = new Set<Suite>(['fast', 'system', 'e2e', 'harness', 'all'])
const TEST_FILE = /\.test\.tsx?$/
const LAYER_SUFFIX = /\.(system|e2e|harness)\.test\.tsx?$/
const ENGINE_LABEL_PREFIX = 'com.magiccode.engine.'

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

function containsPathBoundary(text: string, basePath: string): boolean {
  if (!basePath) return false
  const normalized = basePath.endsWith(sep) ? basePath.slice(0, -1) : basePath
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[\\s="'(])${escaped}(?=/|\\s|["')]|$)`).test(text)
}

function matchesWorktreeScope(text: string): boolean {
  return containsPathBoundary(text, resolvedRoot) || containsPathBoundary(text, root)
}

function extractHomeFlag(cmd: string): string | undefined {
  const match = /(?:^|\s)--home\s+(.+?)(?=\s+--|$)/.exec(cmd)
  return match?.[1]?.trim()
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

function readScopedEngineProcesses(): Map<number, string> {
  const found = new Map<number, string>()
  try {
    const out = Bun.spawnSync(['/bin/ps', '-axo', 'pid=,command='], { stdout: 'pipe', stderr: 'ignore' })
    for (const raw of new TextDecoder().decode(out.stdout).split('\n')) {
      const line = raw.trim()
      if (line === '') continue
      const match = /^(\d+)\s+(.*)$/.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const cmd = match[2]!
      if (pid === process.pid) continue
      if (!matchesWorktreeScope(cmd)) continue
      if (!cmd.includes('engine.ts') && !cmd.includes('magic-engine') && !cmd.includes('manager-child.ts')) continue
      const homeArg = extractHomeFlag(cmd)
      if (homeArg !== undefined && protectedHomes.has(normalizeReal(homeArg))) continue
      if (
        cmd.includes(' serve ') ||
        cmd.endsWith(' serve') ||
        cmd.includes(' executor ') ||
        cmd.endsWith(' executor') ||
        cmd.includes('manager-child.ts engine ') ||
        cmd.includes('manager-child.ts race ')
      ) {
        found.set(pid, cmd)
      }
    }
  } catch {
    return found
  }
  return found
}

type LeakSnapshot = {
  readonly labels: ReadonlySet<string>
  readonly pids: ReadonlySet<number>
}

function takeLeakSnapshot(): LeakSnapshot {
  return {
    labels: readLaunchdEngineLabels(),
    pids: new Set(readScopedEngineProcesses().keys()),
  }
}

async function detectLeaks(before: LeakSnapshot): Promise<{
  readonly labels: readonly string[]
  readonly processes: readonly { readonly pid: number; readonly command: string }[]
}> {
  const scan = () => {
    const labels: string[] = []
    for (const label of readLaunchdEngineLabels()) {
      if (before.labels.has(label) || protectedHomeLabels.has(label)) continue
      const detail = launchdLabelDetail(label)
      if (detail !== '') {
        const parsed = parseLaunchctlPrint(detail)
        if (parsed.home !== undefined && protectedHomes.has(normalizeReal(parsed.home))) continue
        const candidates = [parsed.program, parsed.workingDir, ...parsed.args].filter(
          (v): v is string => typeof v === 'string' && v !== '',
        )
        const inScope = candidates.some(value => matchesWorktreeScope(value))
        if (!inScope) continue
      } else if (!readLaunchdEngineLabels().has(label)) {
        continue
      }
      labels.push(label)
    }
    const processes: { pid: number; command: string }[] = []
    for (const [pid, command] of readScopedEngineProcesses()) {
      if (!before.pids.has(pid)) processes.push({ pid, command })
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
const rawSuite = process.argv[2]
if (rawSuite === undefined || !SUITES.has(rawSuite)) {
  console.error('用法：bun scripts/test-layer.ts fast|system|e2e|harness|all')
  process.exit(2)
}
const suite = rawSuite as Suite

const roots = ['test', 'packages', 'apps']
const files: string[] = []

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

function walk(dir: string): void {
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

const checkLeaksAfter = suite !== 'fast'
const beforeSnapshot = checkLeaksAfter ? takeLeakSnapshot() : undefined

const child = Bun.spawn(['bash', join(root, 'scripts', 'test-record.sh'), ...args], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit'],
})
const exitCode = await child.exited

if (beforeSnapshot !== undefined) {
  const leaked = await detectLeaks(beforeSnapshot)
  if (leaked.labels.length > 0 || leaked.processes.length > 0) {
    console.error('── 检测到本次测试遗留隔离 Engine/launchd 资源（未触碰已有用户实例）：')
    if (leaked.labels.length > 0) console.error(`  launchd 任务：${leaked.labels.join(', ')}`)
    for (const proc of leaked.processes) console.error(`  进程 ${proc.pid}：${proc.command}`)
    process.exit(exitCode === 0 ? 1 : exitCode)
  }
}

process.exit(exitCode)
