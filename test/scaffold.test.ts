/**
 * 仓库级守护（Phase 1 · 5 包 + 2 TS App + 测试替身 DAG）。
 *
 * 守护范围（`packages/*` · `apps/*` · `test/*` 中的 workspace 包）：
 * 1. **包表完备** —— 存在的 workspace 包必在包表内（防漏登记）；
 * 2. **分包可用** —— 各包经 Bun workspaces 链接、可被消费者解析加载；
 * 3. **DAG 单向与依赖隔离** ——
 *    - `@magic/protocol` 零运行时依赖；
 *    - `@magic/agent-core` -> `@magic/protocol`；
 *    - `@magic/coding` -> `@magic/protocol`, `@magic/agent-core`；
 *    - `@magic/engine` -> `@magic/protocol`, `@magic/agent-core`（零 `@magic/coding` / `@magic/tui`）；
 *    - `@magic/tui` -> `@magic/protocol`（零 `@magic/engine` / `@magic/agent-core` / `@magic/coding`）；
 *    - `@magic/engine-app` -> `@magic/protocol`, `@magic/agent-core`, `@magic/coding`, `@magic/engine`（零 `@magic/tui` / `@magic/cli`）；
 *    - `@magic/cli` 运行时仅 `@magic/protocol`, `@magic/tui`（`src/` 零内核直连；Phase 1 允许 `test/` 与 `scripts/` 过渡期使用开发依赖）；
 *    - `@magic/faux` -> `@magic/protocol`, `@magic/agent-core`, `@magic/coding`（不进任何包的生产 `dependencies`）；
 * 4. **fs / SQLite / blobs 边界** ——
 *    - `@magic/protocol` `src/` 零 fs / sqlite 触达；
 *    - `@magic/agent-core` `src/` 仅 `path-safety.ts` 与 `resources/` 可触达 `node:fs`；
 *    - `bun:sqlite` 仅允许出现在 `packages/engine/src/data/`；
 *    - `blobs/` 字面量写入仅归属 `packages/engine/src/data/`；
 * 5. **公开面与工具链** —— `@magic/protocol` 四出口，`@magic/cli` 无 `exports`，其余单点 `.` 出口；Bun 版本一致。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import ts from 'typescript'

const ROOT = join(import.meta.dir, '..')
const WORKSPACE_PARENTS = ['packages', 'apps', 'test'] as const

/**
 * workspace 包表（相对包目录见 `packageDirsOf()`）。
 * 值＝该包生产面（`dependencies` / `peerDependencies` / `src/`）许可的 `@magic/*` 依赖。
 */
const PACKAGE_TABLE: Record<string, readonly string[]> = {
  '@magic/protocol': [],
  '@magic/agent-core': ['@magic/protocol'],
  '@magic/coding': ['@magic/protocol', '@magic/agent-core'],
  '@magic/engine': ['@magic/protocol', '@magic/agent-core'],
  '@magic/tui': ['@magic/protocol'],
  '@magic/engine-app': ['@magic/protocol', '@magic/agent-core', '@magic/coding', '@magic/engine'],
  '@magic/cli': ['@magic/protocol', '@magic/tui'],
  '@magic/faux': ['@magic/protocol', '@magic/agent-core', '@magic/coding'],
}

/** 许可外部库——非 `@magic` 的运行时依赖与对等依赖白名单。 */
const ALLOWED_EXTERNAL: Record<string, readonly string[]> = {
  '@magic/engine': ['undici'],
  '@magic/agent-core': [
    'ai',
    '@ai-sdk/openai-compatible',
    '@ai-sdk/openai',
    '@ai-sdk/anthropic',
    '@modelcontextprotocol/sdk',
  ],
  '@magic/tui': ['ink', 'react', 'wrap-ansi', 'string-width', 'mermaid-glyph', 'marked', 'lowlight', 'diff'],
}

/** 测试面额外许可的替身包（绝不进任何包的生产 dependencies）。 */
const TEST_ONLY_DEP = '@magic/faux'

/** `@magic/protocol` 的正式子路径入口。 */
const PROTOCOL_SUBPATHS = [
  '@magic/protocol/shared',
  '@magic/protocol/conversation',
  '@magic/protocol/scheduling',
]

/**
 * Phase 1 过渡：现有跨层集成测试仍在 `apps/cli/{test,scripts}`；
 * 待 Phase 2 迁出前允许它们在 `devDependencies` / 测试面与验证脚本中使用这些依赖，严禁进入 `src/`。
 */
const TEST_ONLY_DEPS: Record<string, readonly string[]> = {
  '@magic/cli': ['@magic/agent-core', '@magic/coding', '@magic/engine'],
}

/** Phase 1 过渡：`apps/cli/test/` 中 3 份组件安装测试相对引用 `apps/engine/src/component-install.ts`。 */
const PHASE1_CLI_TEST_RELATIVE_ALLOWANCES = new Set([
  join(ROOT, 'apps', 'engine', 'src', 'component-install.ts'),
])

const BLOB_OWNER_PREFIX = join(ROOT, 'packages', 'engine', 'src', 'data') + sep
const BLOB_PATH = /(^|\/)blobs(\/|$)/

const PROTOCOL_NO_FS_PREFIX = join(ROOT, 'packages', 'protocol', 'src') + sep
const AGENT_CORE_SRC_PREFIX = join(ROOT, 'packages', 'agent-core', 'src') + sep
const ENGINE_DATA_PREFIX = join(ROOT, 'packages', 'engine', 'src', 'data') + sep

function faceOf(relativeToPackage: string): 'src' | 'test' | 'other' {
  const [head] = relativeToPackage.split(sep)
  if (head === 'src') return 'src'
  if (head === 'test' || head === 'scripts') return 'test'
  return 'other'
}

function allowedMagicDeps(name: string): readonly string[] {
  return PACKAGE_TABLE[name] ?? []
}

function allowedMagicDepsFor(name: string, face: 'src' | 'test' | 'other'): readonly string[] {
  const base = allowedMagicDeps(name)
  return face === 'test' ? [...base, TEST_ONLY_DEP, ...(TEST_ONLY_DEPS[name] ?? [])] : base
}

const FS_MODULES = [
  'node:fs',
  'fs',
  'node:fs/promises',
  'fs/promises',
  'bun:sqlite',
  'node:sqlite',
]

const FS_GLOBAL_METHODS = ['file', 'write']
const SOURCE_GLOB = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts']
const INDEX_SUFFIXES = ['/index.ts', '/index.tsx', '/index.js', '/index.mjs', '/index.cjs']

const SCRIPT_KINDS: Record<string, ts.ScriptKind> = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
}

interface Manifest {
  name?: string
  packageManager?: string
  engines?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  exports?: Record<string, unknown>
  bin?: Record<string, string>
}

let packageDirsCache: string[] | undefined

/** 发现 workspaces 下的包目录（相对仓库根：`packages/*`、`apps/*`、`test/*` 含 `package.json` 者）。 */
function packageDirsOf(): string[] {
  packageDirsCache ??= (() => {
    const found: string[] = []
    for (const parent of WORKSPACE_PARENTS) {
      const parentAbs = join(ROOT, parent)
      if (!existsSync(parentAbs)) continue
      for (const entry of readdirSync(parentAbs, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
        const rel = join(parent, entry.name)
        if (existsSync(join(ROOT, rel, 'package.json'))) found.push(rel)
      }
    }
    return found.sort()
  })()
  return packageDirsCache
}

function manifestOfDir(dir: string): Manifest {
  return JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8')) as Manifest
}

function packagesOf(): { dir: string; name: string }[] {
  const found: { dir: string; name: string }[] = []
  for (const dir of packageDirsOf()) {
    const { name } = manifestOfDir(dir)
    if (name !== undefined) found.push({ dir, name })
  }
  return found
}

function candidatesOf(base: string): string[] {
  return [
    ...RESOLVE_SUFFIXES.map((suffix) => base + suffix),
    ...INDEX_SUFFIXES.map((suffix) => base + suffix),
  ]
}

function landingOf(specifier: string, fromFile: string): string | undefined {
  const from = dirname(fromFile)
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    return candidatesOf(resolve(from, specifier)).find((candidate) => existsSync(candidate))
  }
  if (specifier.startsWith('node:') || specifier.startsWith('bun:')) return undefined
  try {
    return Bun.resolveSync(specifier, from)
  } catch {
    return undefined
  }
}

function owningPackage(landing: string): string | undefined {
  for (const dir of packageDirsOf()) {
    const root = join(ROOT, dir)
    if (landing === root || landing.startsWith(root + sep)) return dir
  }
  return undefined
}

function barePackageNameOf(specifier: string): string {
  const parts = specifier.split('/')
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier
}

function isCrossing(
  specifier: string,
  fromFile: string,
  packageName: string,
  packageDir: string,
  allowed: readonly string[],
  face: 'src' | 'test' | 'other' = 'src',
): boolean {
  if (specifier.startsWith('@magic/')) {
    const target = barePackageNameOf(specifier)
    if (target === packageName) return false
    if (!allowed.includes(target)) return true
    if (PROTOCOL_SUBPATHS.includes(specifier) && allowed.includes('@magic/protocol')) return false
    return specifier.length > target.length
  }

  const landing = landingOf(specifier, fromFile)
  if (landing === undefined) return false
  if (
    face === 'test' &&
    packageName === '@magic/cli' &&
    PHASE1_CLI_TEST_RELATIVE_ALLOWANCES.has(landing)
  ) {
    return false
  }
  const owner = owningPackage(landing)
  return owner !== undefined && owner !== packageDir
}

function classifyCrossing(packageName: string, specifier: string): string {
  const target = specifier.startsWith('@magic/') ? barePackageNameOf(specifier) : undefined
  if (target === '@magic/tui' || target === '@magic/cli') return '越界依赖界面层'
  if (packageName === '@magic/engine' && target === '@magic/coding') return 'engine 不得依赖 coding'
  if (target !== undefined) return '跨包越界'
  return '相对路径跨包越界'
}

function scriptKindOf(fileName: string): ts.ScriptKind {
  return SCRIPT_KINDS[fileName.slice(fileName.lastIndexOf('.'))] ?? ts.ScriptKind.TS
}

function importSpecifiersOf(fileName: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKindOf(fileName))
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const { moduleSpecifier } = node
      if (moduleSpecifier !== undefined && ts.isStringLiteral(moduleSpecifier)) {
        specifiers.push(moduleSpecifier.text)
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const { expression } = node.moduleReference
      if (ts.isStringLiteral(expression)) specifiers.push(expression.text)
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      const lazy =
        (ts.isIdentifier(callee) && callee.text === 'require') ||
        callee.kind === ts.SyntaxKind.ImportKeyword
      const [first] = node.arguments
      if (lazy && first !== undefined && ts.isStringLiteral(first)) specifiers.push(first.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return specifiers
}

async function sourceFilesOf(packageDir: string): Promise<string[]> {
  const files: string[] = []
  const glob = new Bun.Glob(SOURCE_GLOB)
  for await (const file of glob.scan({ cwd: join(ROOT, packageDir) })) {
    if (file.split(sep).includes('node_modules')) continue
    files.push(file)
  }
  return files
}

async function crossingsOf(packageDir: string, packageName: string): Promise<string[]> {
  const crossings: string[] = []
  for (const file of await sourceFilesOf(packageDir)) {
    const absolute = join(ROOT, packageDir, file)
    const source = readFileSync(absolute, 'utf8')
    const face = faceOf(file)
    const allowed = allowedMagicDepsFor(packageName, face)
    for (const specifier of importSpecifiersOf(absolute, source)) {
      if (isCrossing(specifier, absolute, packageName, packageDir, allowed, face)) {
        crossings.push(`${file} → ${specifier}（${classifyCrossing(packageName, specifier)}）`)
      }
    }
  }
  return crossings
}

function stringLiteralsOf(fileName: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKindOf(fileName))
  const literals: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isLiteralTypeNode(node)) return
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.push(node.text)
    } else if (ts.isTemplateExpression(node)) {
      literals.push(node.head.text)
      for (const span of node.templateSpans) literals.push(span.literal.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return literals
}

async function blobPathOffendersOf(): Promise<string[]> {
  const offenders: string[] = []
  const srcPrefix = `src${sep}`
  for (const { dir, name } of packagesOf()) {
    for (const file of await sourceFilesOf(dir)) {
      if (!file.startsWith(srcPrefix)) continue
      const absolute = join(ROOT, dir, file)
      if (absolute.startsWith(BLOB_OWNER_PREFIX)) continue
      for (const literal of stringLiteralsOf(absolute, readFileSync(absolute, 'utf8'))) {
        if (BLOB_PATH.test(literal)) {
          offenders.push(`${name}/${file} → ${JSON.stringify(literal)}`)
        }
      }
    }
  }
  return offenders
}

function fsGlobalCallsOf(fileName: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKindOf(fileName))
  const calls: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        const { expression, name } = callee
        if (expression.text === 'Bun' && FS_GLOBAL_METHODS.includes(name.text)) {
          calls.push(`Bun.${name.text}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return calls
}

function fsTouchesOf(fileName: string, source: string): string[] {
  const modules = importSpecifiersOf(fileName, source).filter((specifier) => FS_MODULES.includes(specifier))
  return [...modules, ...fsGlobalCallsOf(fileName, source)]
}

function isAllowedAgentCoreFsFile(absolute: string): boolean {
  return (
    absolute === join(ROOT, 'packages', 'agent-core', 'src', 'path-safety.ts') ||
    absolute.startsWith(join(ROOT, 'packages', 'agent-core', 'src', 'resources') + sep)
  )
}

async function fsBoundaryOffendersOf(): Promise<string[]> {
  const offenders: string[] = []
  const srcPrefix = `src${sep}`
  for (const { dir, name } of packagesOf()) {
    for (const file of await sourceFilesOf(dir)) {
      if (!file.startsWith(srcPrefix)) continue
      const absolute = join(ROOT, dir, file)
      const touches = fsTouchesOf(absolute, readFileSync(absolute, 'utf8'))
      if (touches.length === 0) continue

      if (absolute.startsWith(PROTOCOL_NO_FS_PREFIX)) {
        for (const t of touches) offenders.push(`${name}/${file} → ${t}（protocol 禁止触达 fs）`)
      } else if (absolute.startsWith(AGENT_CORE_SRC_PREFIX) && !isAllowedAgentCoreFsFile(absolute)) {
        for (const t of touches) offenders.push(`${name}/${file} → ${t}（agent-core 仅 path-safety/resources 可触达 fs）`)
      }
    }
  }
  return offenders
}

// ══ 用例 ══════════════════════════════════════════════════════════════

describe('包表完备', () => {
  test('存在的 workspace 包皆在包表内且无多余占位', () => {
    const found = packagesOf()
    expect(found.length).toBeGreaterThanOrEqual(8)
    const unregistered = found.filter(({ name }) => !(name in PACKAGE_TABLE)).map(({ name }) => name)
    expect(unregistered).toEqual([])
    const foundNames = new Set(found.map(({ name }) => name))
    const missing = Object.keys(PACKAGE_TABLE).filter((name) => !foundNames.has(name))
    expect(missing).toEqual([])
  })
})

describe('分包可用', () => {
  test('各包能解析并加载其声明的 workspace 依赖', async () => {
    for (const { dir, name } of packagesOf()) {
      const { dependencies } = manifestOfDir(dir)
      const from = join(ROOT, dir)
      for (const dep of Object.keys(dependencies ?? {})) {
        if (!dep.startsWith('@magic/')) continue
        expect(allowedMagicDeps(name)).toContain(dep)
        const resolved = Bun.resolveSync(dep, from)
        await expect(import(resolved)).resolves.toBeDefined()
      }
    }
  })
})

describe('依赖单向与 DAG（声明）', () => {
  test('生产依赖（dependencies）严格遵守 5 包 + 2 TS App + faux DAG', () => {
    for (const { dir, name } of packagesOf()) {
      const { dependencies } = manifestOfDir(dir)
      const allowed = allowedMagicDepsFor(name, 'src')
      const crossed = Object.keys(dependencies ?? {}).filter(
        (dep) => dep.startsWith('@magic/') && !allowed.includes(dep),
      )
      expect(crossed, `${name} dependencies`).toEqual([])
    }
  })

  test('开发依赖（devDependencies）仅允许额外测试依赖且 faux 不得进 dependencies', () => {
    for (const { dir, name } of packagesOf()) {
      const manifest = manifestOfDir(dir)
      const allowed = allowedMagicDepsFor(name, 'test')
      const crossed = Object.keys(manifest.devDependencies ?? {}).filter(
        (dep) => dep.startsWith('@magic/') && !allowed.includes(dep),
      )
      expect(crossed, `${name} devDependencies`).toEqual([])
      expect(Object.keys(manifest.dependencies ?? {})).not.toContain(TEST_ONLY_DEP)
    }
  })

  test('包声明的外部运行时依赖在许可白名单内', () => {
    for (const { dir, name } of packagesOf()) {
      const { dependencies } = manifestOfDir(dir)
      const allowed = ALLOWED_EXTERNAL[name] ?? []
      const stray = Object.keys(dependencies ?? {}).filter(
        (dep) => !dep.startsWith('@magic/') && !allowed.includes(dep),
      )
      expect(stray, `${name} 外部 dependencies`).toEqual([])
    }
  })

  test('对等依赖（peerDependencies）受与生产面同等的 DAG 与外部白名单约束', () => {
    for (const { dir, name } of packagesOf()) {
      const { peerDependencies } = manifestOfDir(dir)
      const peers = Object.keys(peerDependencies ?? {})
      const allowedMagic = allowedMagicDepsFor(name, 'src')
      expect(peers.filter((d) => d.startsWith('@magic/') && !allowedMagic.includes(d))).toEqual([])
      const allowedExternal = ALLOWED_EXTERNAL[name] ?? []
      expect(peers.filter((d) => !d.startsWith('@magic/') && !allowedExternal.includes(d))).toEqual([])
    }
  })
})

describe('依赖单向与 DAG（源码落点）', () => {
  test('各包源码与测试引用不越出 DAG 边界', async () => {
    for (const { dir, name } of packagesOf()) {
      expect((await sourceFilesOf(dir)).length).toBeGreaterThan(0)
      expect(await crossingsOf(dir, name), `${name} 越界引用`).toEqual([])
    }
  })

  test('关键架构硬约束：`@magic/engine` 无 coding/tui，`@magic/tui` 无内核，`@magic/cli` 运行时窄依赖', () => {
    expect(allowedMagicDeps('@magic/engine')).not.toContain('@magic/coding')
    expect(allowedMagicDeps('@magic/engine')).not.toContain('@magic/tui')
    expect(allowedMagicDeps('@magic/tui')).toEqual(['@magic/protocol'])
    expect(allowedMagicDeps('@magic/cli')).toEqual(['@magic/protocol', '@magic/tui'])
    expect(allowedMagicDeps('@magic/engine-app')).not.toContain('@magic/tui')
    expect(allowedMagicDeps('@magic/engine-app')).not.toContain('@magic/cli')
  })
})

describe('fs / SQLite / blobs 写入边界', () => {
  test('`bun:sqlite` 仅允许出现在 `packages/engine/src/data/`', async () => {
    const offenders: string[] = []
    const srcPrefix = `src${sep}`
    for (const { dir, name } of packagesOf()) {
      for (const file of await sourceFilesOf(dir)) {
        if (!file.startsWith(srcPrefix)) continue
        const absolute = join(ROOT, dir, file)
        const touches = fsTouchesOf(absolute, readFileSync(absolute, 'utf8'))
        if ((touches.includes('bun:sqlite') || touches.includes('node:sqlite')) && !absolute.startsWith(ENGINE_DATA_PREFIX)) {
          offenders.push(`${name}/${file}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  test('`@magic/protocol` 禁止触达 fs，`@magic/agent-core` 仅限 `path-safety` 与 `resources/`', async () => {
    expect(await fsBoundaryOffendersOf()).toEqual([])
  })

  test('blobs 写权唯一——全仓 `src/` 仅 `packages/engine/src/data/` 允许出现 `blobs/` 字面量', async () => {
    expect(await blobPathOffendersOf()).toEqual([])
  })

  test('字面量提取——注释与类型名排除，模板插值也被取到各段', () => {
    const source = [
      `// 注释里的 blobs/ 不算`,
      `const a = 'blobs/x'`,
      'const b = `${dir}/blobs/y`',
    ].join('\n')
    expect(stringLiteralsOf('probe.ts', source + "\ntype Source = Pick<Port, 'blobs'>")).toEqual(['blobs/x', '', '/blobs/y'])
  })

  test('越界判定——认 `blobs/` 与 `~/.magic/blobs`，不误伤近形名', () => {
    expect(BLOB_PATH.test('blobs/x')).toBe(true)
    expect(BLOB_PATH.test('/home/u/.magic/blobs')).toBe(true)
    expect(BLOB_PATH.test('/home/u/.magic/blobs/abc')).toBe(true)
    expect(BLOB_PATH.test('/home/u/.magic/blobstore')).toBe(false)
    expect(BLOB_PATH.test('/home/u/blobx')).toBe(false)
  })
})

describe('契约包与公开面', () => {
  test('`@magic/protocol` 零运行时依赖', () => {
    const { dependencies, peerDependencies, optionalDependencies } = manifestOfDir('packages/protocol')
    expect(dependencies).toBeUndefined()
    expect(peerDependencies).toBeUndefined()
    expect(optionalDependencies).toBeUndefined()
  })

  test('公开面：`@magic/cli` 无 exports，`@magic/protocol` 四出口，其余只出 `.`', () => {
    for (const { dir, name } of packagesOf()) {
      const { exports } = manifestOfDir(dir)
      if (name === '@magic/cli') {
        expect(exports, `${name} 不应导出子路径或 exports`).toBeUndefined()
        continue
      }
      const expected = name === '@magic/protocol'
        ? ['.', './shared', './conversation', './scheduling']
        : ['.']
      expect(Object.keys(exports ?? {}), `${name} 的 exports`).toEqual(expected)
    }
  })
})

describe('越界与 fs 提取判定（反向用例）', () => {
  const probe = (
    specifier: string,
    name = '@magic/engine',
    dir = join('packages', 'engine'),
  ): boolean =>
    isCrossing(
      specifier,
      join(ROOT, dir, 'src', 'index.ts'),
      name,
      dir,
      allowedMagicDepsFor(name, 'src'),
      'src',
    )

  test('测试面分面——src 拦 faux · test 放行 faux · 生产面不放宽', () => {
    const srcAllowed = allowedMagicDepsFor('@magic/engine', 'src')
    const testAllowed = allowedMagicDepsFor('@magic/engine', 'test')
    expect(srcAllowed).not.toContain(TEST_ONLY_DEP)
    expect(testAllowed).toContain(TEST_ONLY_DEP)

    expect(
      isCrossing(
        TEST_ONLY_DEP,
        join(ROOT, 'packages', 'engine', 'src', 'assembly', 'index.ts'),
        '@magic/engine',
        join('packages', 'engine'),
        srcAllowed,
        'src',
      ),
    ).toBe(true)

    expect(
      isCrossing(
        TEST_ONLY_DEP,
        join(ROOT, 'packages', 'engine', 'test', 'engine.test.ts'),
        '@magic/engine',
        join('packages', 'engine'),
        testAllowed,
        'test',
      ),
    ).toBe(false)

    expect(faceOf(join('src', 'index.ts'))).toBe('src')
    expect(faceOf(join('test', 'a.test.ts'))).toBe('test')
    expect(faceOf(join('scripts', 'bench.ts'))).toBe('test')
  })

  test('相对路径跨包与禁止的裸包名均判越界', () => {
    expect(probe('../../coding/src/index.ts')).toBe(true)
    expect(probe('../../tui/src/index.ts')).toBe(true)
    expect(probe('@magic/coding')).toBe(true)
    expect(probe('@magic/tui')).toBe(true)
    expect(probe('@magic/cli')).toBe(true)
    expect(probe('@magic/protocol/src/shared/ids')).toBe(true)
    expect(probe('@magic/agent-core/src/ports')).toBe(true)
  })

  test('合法自引与许可契约放行，cli.src 不得直连 engine', () => {
    expect(probe('./index.ts')).toBe(false)
    expect(probe('@magic/protocol')).toBe(false)
    expect(probe('@magic/protocol/conversation')).toBe(false)
    expect(probe('@magic/engine', '@magic/cli', join('apps', 'cli'))).toBe(true)
    expect(probe('@magic/tui', '@magic/cli', join('apps', 'cli'))).toBe(false)
  })

  test('注释排除与动态/CommonJS/export-from 导入提取', () => {
    const cleanSource = [
      `// import { x } from '@magic/coding'`,
      `/* export * from '@magic/tui' */`,
      `const doc = "import x from '@magic/cli'"`,
    ].join('\n')
    expect(importSpecifiersOf(join(ROOT, 'packages', 'engine', 'src', 'index.ts'), cleanSource)).toEqual([])

    const mixedSource = [
      `import { a } from './a.ts'`,
      `export * from './b.ts'`,
      `import legacy = require('./c.cjs')`,
      `const lazy = await import('./d.ts')`,
      `const also = require('@magic/coding')`,
    ].join('\n')
    expect(importSpecifiersOf(join(ROOT, 'packages', 'engine', 'src', 'index.ts'), mixedSource)).toEqual([
      './a.ts',
      './b.ts',
      './c.cjs',
      './d.ts',
      '@magic/coding',
    ])
  })

  test('fs 与 Bun 全局调用提取被准确识别', () => {
    const source = [
      `import { Database } from 'bun:sqlite'`,
      `import { mkdir } from 'node:fs/promises'`,
      `import { join } from 'node:path'`,
      `const legacy = require('node:fs')`,
      `await Bun.write(path, data)`,
      `const f = Bun.file(path)`,
    ].join('\n')
    expect(fsTouchesOf('probe.ts', source)).toEqual([
      'bun:sqlite',
      'node:fs/promises',
      'node:fs',
      'Bun.write',
      'Bun.file',
    ])
  })
})

describe('可执行名', () => {
  test('`magic` 已装配到根 .bin（根声明了 @magic/cli）', () => {
    const root = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Manifest
    const { bin } = JSON.parse(readFileSync(join(ROOT, 'apps/cli/package.json'), 'utf8')) as Manifest
    expect(root.dependencies?.['@magic/cli']).toBeDefined()
    expect(bin?.magic).toBeDefined()
    expect(existsSync(join(ROOT, 'node_modules/.bin/magic'))).toBe(true)
  })
})

describe('工具链确定性', () => {
  test('Bun 版本在 .bun-version、.tool-versions、package.json、CI 与当前运行时完全一致', () => {
    const versionFile = join(ROOT, '.bun-version')
    const toolVersionsFile = join(ROOT, '.tool-versions')
    const workflowFile = join(ROOT, '.github/workflows/macos.yml')

    expect(existsSync(versionFile)).toBe(true)
    expect(existsSync(toolVersionsFile)).toBe(true)
    expect(existsSync(workflowFile)).toBe(true)

    const expected = readFileSync(versionFile, 'utf8').trim()
    expect(expected).toMatch(/^\d+\.\d+\.\d+$/)

    const toolVersionsLines = readFileSync(toolVersionsFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
    expect(toolVersionsLines).toContain(`bun ${expected}`)

    const root = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Manifest
    expect(root.packageManager).toBe(`bun@${expected}`)
    expect(root.engines?.['bun']).toBe(expected)

    const workflow = readFileSync(workflowFile, 'utf8')
    expect(workflow).toContain("bun-version-file: '.bun-version'")
    expect(workflow).not.toMatch(/^\s*bun-version:/m)

    expect(Bun.version).toBe(expected)
  })
})
