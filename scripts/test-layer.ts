/**
 * 按测试层收集并执行用例，不将包路径写死在 package.json。
 *
 * 用法：bun scripts/test-layer.ts fast|system|e2e|harness|all
 */
import { readdirSync, type Dirent } from 'node:fs'
import { join, relative, sep } from 'node:path'

type Suite = 'fast' | 'system' | 'e2e' | 'harness' | 'all'

const SUITES: ReadonlySet<string> = new Set<Suite>(['fast', 'system', 'e2e', 'harness', 'all'])
const TEST_FILE = /\.test\.tsx?$/
const LAYER_SUFFIX = /\.(system|e2e|harness)\.test\.tsx?$/

const root = join(import.meta.dir, '..')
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

const child = Bun.spawn(['bash', join(root, 'scripts', 'test-record.sh'), ...args], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit'],
})
process.exit(await child.exited)
