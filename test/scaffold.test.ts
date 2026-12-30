/**
 * 仓库级架构与测试红线守卫（6 包 + 2 TS App + test/faux · 两层测试体系）。
 *
 * 三条硬红线：
 * 1. 严格单向 DAG、公开 exports 与 SQLite / blobs 写权归属；
 * 2. `@magic/protocol` 零业务、零 I/O、零运行时依赖；
 * 3. 两层测试红线（禁 `*.integration.test.*` 与双后缀；层 1 禁真实子进程/网络/PTY/`Bun.sleep`；层 2 E2E <= 15 场景）。
 *
 * 保留实用守卫：`.bin/magic` 可执行绑定、Bun 版本五处一致。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

const ROOT = join(import.meta.dir, '..')
const WORKSPACE_PARENTS = ['packages', 'apps', 'test'] as const
const TEST_ROOTS = ['test', 'packages', 'apps'] as const

/** workspace 包表：值为该包生产面（`dependencies` / `peerDependencies` / `src/`）许可的 `@magic/*` 依赖。 */
const PACKAGE_TABLE: Record<string, readonly string[]> = {
  '@magic/protocol': [],
  '@magic/content': [],
  '@magic/agent-core': ['@magic/protocol'],
  '@magic/coding': ['@magic/protocol', '@magic/agent-core', '@magic/content'],
  '@magic/engine': ['@magic/protocol', '@magic/agent-core', '@magic/content'],
  '@magic/tui': ['@magic/protocol', '@magic/content'],
  '@magic/engine-app': ['@magic/protocol', '@magic/agent-core', '@magic/coding', '@magic/engine'],
  '@magic/cli': ['@magic/protocol', '@magic/tui'],
  '@magic/faux': ['@magic/protocol', '@magic/agent-core', '@magic/coding'],
}

/** 许可外部库：非 `@magic/*` 的运行时依赖与对等依赖白名单。 */
const ALLOWED_EXTERNAL: Record<string, readonly string[]> = {
  '@magic/engine': ['undici', 'mermaid-glyph', '@dagrejs/dagre'],
  '@magic/content': ['marked', 'lowlight', 'diff'],
  '@magic/agent-core': [
    'ai',
    '@ai-sdk/openai-compatible',
    '@ai-sdk/openai',
    '@ai-sdk/anthropic',
    '@modelcontextprotocol/sdk',
  ],
  '@magic/tui': ['ink', 'react', 'wrap-ansi', 'string-width', 'mermaid-glyph'],
}

const TEST_ONLY_DEP = '@magic/faux'
const TEST_ONLY_DEPS: Record<string, readonly string[]> = {
  '@magic/cli': ['@magic/agent-core', '@magic/coding', '@magic/engine'],
}

const PROTOCOL_SUBPATHS = [
  '@magic/protocol/shared',
  '@magic/protocol/conversation',
  '@magic/protocol/scheduling',
]

const ENGINE_DATA_PREFIX = join(ROOT, 'packages', 'engine', 'src', 'data') + sep
const BLOB_PATH = /(^|\/)blobs(\/|$)/
const UI_DIR_PREFIX = join(ROOT, 'apps', 'cli', 'test', 'ui') + sep

const SOURCE_GLOB = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts']
const INDEX_SUFFIXES = ['/index.ts', '/index.tsx', '/index.js', '/index.mjs', '/index.cjs']

const LAYER1_FORBIDDEN_MODULES = new Set([
  'node:child_process',
  'child_process',
  'node:net',
  'net',
  'node:http',
  'http',
  'node:https',
  'https',
])
const LAYER1_FORBIDDEN_UI_FILES = new Set([
  'driver.ts',
  'fixture.ts',
  'sandbox.ts',
  'control.ts',
  'scenarios.ts',
  'index.ts',
])
const LAYER1_UI_SPECIFIER =
  /(?:^|\/)apps\/cli\/test\/ui(?:\/(?:driver|fixture|sandbox|control|scenarios|index)(?:\.[cm]?[tj]sx?)?)?$/
const LAYER1_FORBIDDEN_BUN_APIS = new Set([
  'spawn',
  'spawnSync',
  'serve',
  'listen',
  'connect',
  'sleep',
  'sleepSync',
])

const TEST_NAME_SUFFIX = /\.test\.[cm]?[tj]sx?$/
const LAYER_TAGS = new Set(['system', 'e2e', 'harness', 'integration'])
const E2E_SCENARIO_LIMIT = 15
const TEST_FN_BASES = new Set(['test', 'it'])
const SUITE_FN_BASES = new Set(['describe', 'suite'])
const TEST_MODIFIERS = new Set(['only', 'skip', 'todo', 'concurrent'])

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

type Face = 'src' | 'test' | 'other'

let packageDirsCache: string[] | undefined

function toPosix(path: string): string {
  return sep === '/' ? path : path.replaceAll(sep, '/')
}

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

function faceOf(relativeToPackage: string): Face {
  const [head] = relativeToPackage.split(sep)
  if (head === 'src') return 'src'
  if (head === 'test' || head === 'scripts') return 'test'
  return 'other'
}

function allowedMagicDeps(name: string): readonly string[] {
  return PACKAGE_TABLE[name] ?? []
}

function allowedMagicDepsFor(name: string, face: Face): readonly string[] {
  const base = allowedMagicDeps(name)
  return face === 'test' ? [...base, TEST_ONLY_DEP, ...(TEST_ONLY_DEPS[name] ?? [])] : base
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

function parseSource(fileName: string, source: string): ts.SourceFile {
  const kind = SCRIPT_KINDS[fileName.slice(fileName.lastIndexOf('.'))] ?? ts.ScriptKind.TS
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
}

function importSpecifiersOf(fileName: string, source: string, sourceFile = parseSource(fileName, source)): string[] {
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

function stringLiteralsOf(fileName: string, source: string): string[] {
  const sourceFile = parseSource(fileName, source)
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

function bunMemberAccessesOf(sourceFile: ts.SourceFile): string[] {
  const hits: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Bun') {
      hits.push(node.name.text)
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Bun' &&
      ts.isStringLiteral(node.argumentExpression)
    ) {
      hits.push(node.argumentExpression.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return hits
}

async function sourceFilesOf(packageDir: string): Promise<string[]> {
  const files: string[] = []
  const glob = new Bun.Glob(SOURCE_GLOB)
  for await (const file of glob.scan({ cwd: join(ROOT, packageDir) })) {
    if (file.split(sep).includes('node_modules')) continue
    files.push(file)
  }
  return files.sort()
}

function allTestFilesOf(): string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const child = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(child)
      } else if (entry.isFile() && TEST_NAME_SUFFIX.test(entry.name)) {
        found.push(toPosix(relative(ROOT, child)))
      }
    }
  }
  for (const parent of TEST_ROOTS) walk(join(ROOT, parent))
  return found.sort()
}

function protocolViolationsOf(fileName: string, source: string): string[] {
  const sf = parseSource(fileName, source)
  const violations: string[] = []
  for (const spec of importSpecifiersOf(fileName, source, sf)) {
    if (!spec.startsWith('./') && !spec.startsWith('../')) {
      violations.push(`禁止非相对导入 ${spec}`)
    }
  }
  for (const member of bunMemberAccessesOf(sf)) {
    violations.push(`禁止 Bun.${member}`)
  }
  return violations
}

function testFileNameViolationOf(relPath: string): string | undefined {
  const name = basename(relPath)
  const stem = name.replace(TEST_NAME_SUFFIX, '')
  if (stem === name) return undefined
  const segments = stem.split('.')
  if (segments.includes('integration')) return `${relPath}（禁止 *.integration.test.*）`
  const tags = segments.filter((segment) => LAYER_TAGS.has(segment))
  if (tags.length > 1) return `${relPath}（禁止双后缀：${tags.join('.')}）`
  if (tags.length === 1 && segments[segments.length - 1] !== tags[0]) {
    return `${relPath}（分层后缀 ${tags[0]} 必须紧邻 .test.*）`
  }
  return undefined
}

function isLayer1TestFile(relPath: string): boolean {
  const posix = toPosix(relPath)
  if (!/\.test\.tsx?$/.test(posix)) return false
  if (/\.(system|e2e|harness)\.test\.tsx?$/.test(posix)) return false
  return posix !== 'test/faux' && !posix.startsWith('test/faux/')
}

function isForbiddenUiImport(specifier: string, filePath: string): boolean {
  const normalized = specifier.replaceAll('\\', '/')
  if (LAYER1_UI_SPECIFIER.test(normalized)) return true
  const landing = landingOf(specifier, filePath)
  if (landing !== undefined) {
    return landing.startsWith(UI_DIR_PREFIX) && LAYER1_FORBIDDEN_UI_FILES.has(basename(landing))
  }
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    const resolvedPosix = toPosix(resolve(dirname(filePath), specifier))
    const uiPrefixPosix = toPosix(UI_DIR_PREFIX)
    const uiDirPosix = uiPrefixPosix.slice(0, -1)
    if (resolvedPosix === uiDirPosix) return true
    if (resolvedPosix.startsWith(uiPrefixPosix)) {
      const targetName = basename(resolvedPosix)
      return (
        LAYER1_FORBIDDEN_UI_FILES.has(targetName) ||
        LAYER1_FORBIDDEN_UI_FILES.has(`${targetName}.ts`) ||
        LAYER1_FORBIDDEN_UI_FILES.has(`${targetName}.tsx`)
      )
    }
  }
  return false
}

function layer1ViolationsOf(filePath: string, source: string): string[] {
  const sf = parseSource(filePath, source)
  const violations: string[] = []
  for (const spec of importSpecifiersOf(filePath, source, sf)) {
    if (LAYER1_FORBIDDEN_MODULES.has(spec)) {
      violations.push(`禁止导入 ${spec}`)
    } else if (isForbiddenUiImport(spec, filePath)) {
      violations.push(`禁止引入 PTY/界面夹具 ${spec}`)
    }
  }
  for (const member of bunMemberAccessesOf(sf)) {
    if (LAYER1_FORBIDDEN_BUN_APIS.has(member)) {
      violations.push(`禁止调用 Bun.${member}`)
    }
  }
  return violations
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function findExportedInitializer(sf: ts.SourceFile, exportName: string): ts.Expression | undefined {
  let localName = exportName
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.name.text === exportName) {
          localName = (spec.propertyName ?? spec.name).text
        }
      }
    }
  }
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === localName && decl.initializer) {
        return decl.initializer
      }
    }
  }
  return undefined
}

function resolveImportedInitializer(
  sf: ts.SourceFile,
  filePath: string,
  identName: string,
): { readonly filePath: string; readonly sf: ts.SourceFile; readonly expr: ts.Expression } | undefined {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause?.namedBindings) continue
    if (!ts.isNamedImports(stmt.importClause.namedBindings)) continue
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue
    for (const spec of stmt.importClause.namedBindings.elements) {
      if (spec.name.text !== identName) continue
      const targetPath = landingOf(stmt.moduleSpecifier.text, filePath)
      if (targetPath === undefined || !existsSync(targetPath)) return undefined
      const targetSf = parseSource(targetPath, readFileSync(targetPath, 'utf8'))
      const exported = findExportedInitializer(targetSf, (spec.propertyName ?? spec.name).text)
      if (exported !== undefined) return { filePath: targetPath, sf: targetSf, expr: exported }
    }
  }
  return undefined
}

function resolveArrayLength(
  expr: ts.Expression,
  sf: ts.SourceFile,
  filePath: string,
  visited = new Set<string>(),
): number | undefined {
  const unwrapped = unwrapExpression(expr)
  if (ts.isArrayLiteralExpression(unwrapped)) {
    let total = 0
    for (const elem of unwrapped.elements) {
      if (ts.isSpreadElement(elem)) {
        const inner = resolveArrayLength(elem.expression, sf, filePath, visited)
        if (inner === undefined) return undefined
        total += inner
      } else {
        total += 1
      }
    }
    return total
  }
  if (ts.isIdentifier(unwrapped)) {
    const key = `${filePath}:${unwrapped.text}`
    if (visited.has(key)) return undefined
    visited.add(key)
    const local = findExportedInitializer(sf, unwrapped.text)
    if (local !== undefined) return resolveArrayLength(local, sf, filePath, visited)
    const imported = resolveImportedInitializer(sf, filePath, unwrapped.text)
    if (imported !== undefined) return resolveArrayLength(imported.expr, imported.sf, imported.filePath, visited)
  }
  return undefined
}

function isSimpleTestCall(callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee)) return TEST_FN_BASES.has(callee.text)
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    return TEST_FN_BASES.has(callee.expression.text) && TEST_MODIFIERS.has(callee.name.text)
  }
  return false
}

function eachIterableArg(node: ts.CallExpression, bases: ReadonlySet<string>): ts.Expression | undefined {
  if (!ts.isCallExpression(node.expression)) return undefined
  const inner = node.expression
  if (!ts.isPropertyAccessExpression(inner.expression) || inner.expression.name.text !== 'each') return undefined
  const target = inner.expression.expression
  const validTarget =
    (ts.isIdentifier(target) && bases.has(target.text)) ||
    (ts.isPropertyAccessExpression(target) &&
      ts.isIdentifier(target.expression) &&
      bases.has(target.expression.text) &&
      TEST_MODIFIERS.has(target.name.text))
  return validTarget ? inner.arguments[0] : undefined
}

function containsTestCall(node: ts.Node): boolean {
  let found = false
  const scan = (n: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(n) && (isSimpleTestCall(n.expression) || eachIterableArg(n, TEST_FN_BASES) !== undefined)) {
      found = true
      return
    }
    ts.forEachChild(n, scan)
  }
  scan(node)
  return found
}

function countE2eScenariosInFile(
  filePath: string,
  source: string,
): { readonly count: number; readonly unresolvedLoops: readonly string[] } {
  const sf = parseSource(filePath, source)
  let count = 0
  const unresolvedLoops: string[] = []

  const resolveOrRecord = (expr: ts.Expression): number | undefined => {
    const len = resolveArrayLength(expr, sf, filePath)
    if (len === undefined) unresolvedLoops.push(expr.getText(sf))
    return len
  }

  const walk = (node: ts.Node, multiplier: number): void => {
    if (ts.isForOfStatement(node) && containsTestCall(node.statement)) {
      const len = resolveOrRecord(node.expression)
      if (len !== undefined) walk(node.statement, multiplier * len)
      return
    }
    if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) &&
      containsTestCall(node.statement)
    ) {
      unresolvedLoops.push(node.getText(sf).slice(0, 60))
      return
    }
    if (ts.isCallExpression(node)) {
      if (isSimpleTestCall(node.expression)) {
        count += multiplier
        return
      }
      const eachTestArg = eachIterableArg(node, TEST_FN_BASES)
      if (eachTestArg !== undefined) {
        const len = resolveOrRecord(eachTestArg)
        if (len !== undefined) count += multiplier * len
        return
      }
      const eachSuiteArg = eachIterableArg(node, SUITE_FN_BASES)
      if (eachSuiteArg !== undefined && node.arguments[1] !== undefined && containsTestCall(node.arguments[1])) {
        const len = resolveOrRecord(eachSuiteArg)
        if (len !== undefined) walk(node.arguments[1], multiplier * len)
        return
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'forEach' &&
        node.arguments[0] !== undefined &&
        containsTestCall(node.arguments[0])
      ) {
        const len = resolveOrRecord(node.expression.expression)
        if (len !== undefined) walk(node.arguments[0], multiplier * len)
        return
      }
    }
    ts.forEachChild(node, (child) => walk(child, multiplier))
  }

  walk(sf, 1)
  return { count, unresolvedLoops }
}

// ══ 红线 ①：6 包 + 2 TS App + test/faux 严格单向 DAG ════════════════════

describe('红线 ①：6 包 + 2 TS App + test/faux 严格单向 DAG', () => {
  test('存在的 workspace 包皆在包表内且无多余占位', () => {
    const found = packagesOf()
    expect(found.length).toBe(Object.keys(PACKAGE_TABLE).length)
    const unregistered = found.filter(({ name }) => !(name in PACKAGE_TABLE)).map(({ name }) => name)
    expect(unregistered).toEqual([])
    const foundNames = new Set(found.map(({ name }) => name))
    const missing = Object.keys(PACKAGE_TABLE).filter((name) => !foundNames.has(name))
    expect(missing).toEqual([])
  })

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

  test('dependencies / peerDependencies 严格遵守 DAG 与外部白名单，faux 不进生产依赖', () => {
    for (const { dir, name } of packagesOf()) {
      const manifest = manifestOfDir(dir)
      const allowedMagic = allowedMagicDepsFor(name, 'src')
      const allowedExternal = ALLOWED_EXTERNAL[name] ?? []

      for (const field of ['dependencies', 'peerDependencies'] as const) {
        const deps = Object.keys(manifest[field] ?? {})
        expect(deps).not.toContain(TEST_ONLY_DEP)
        expect(
          deps.filter((dep) => dep.startsWith('@magic/') && !allowedMagic.includes(dep)),
          `${name} ${field} @magic/*`,
        ).toEqual([])
        expect(
          deps.filter((dep) => !dep.startsWith('@magic/') && !allowedExternal.includes(dep)),
          `${name} ${field} external`,
        ).toEqual([])
      }

      const devCrossed = Object.keys(manifest.devDependencies ?? {}).filter(
        (dep) => dep.startsWith('@magic/') && !allowedMagicDepsFor(name, 'test').includes(dep),
      )
      expect(devCrossed, `${name} devDependencies`).toEqual([])
    }
  })

  test('AST 双轨扫描：各包源码与测试引用不越出 DAG 与相对路径边界', async () => {
    expect(allowedMagicDeps('@magic/engine')).not.toContain('@magic/coding')
    expect(allowedMagicDeps('@magic/engine')).not.toContain('@magic/tui')
    expect(allowedMagicDeps('@magic/tui')).toEqual(['@magic/protocol', '@magic/content'])
    expect(allowedMagicDeps('@magic/cli')).toEqual(['@magic/protocol', '@magic/tui'])
    expect(allowedMagicDeps('@magic/engine-app')).not.toContain('@magic/tui')
    expect(allowedMagicDeps('@magic/engine-app')).not.toContain('@magic/cli')

    for (const { dir, name } of packagesOf()) {
      const files = await sourceFilesOf(dir)
      expect(files.length).toBeGreaterThan(0)
      const crossings: string[] = []
      for (const file of files) {
        const absolute = join(ROOT, dir, file)
        const allowed = allowedMagicDepsFor(name, faceOf(file))
        for (const specifier of importSpecifiersOf(absolute, readFileSync(absolute, 'utf8'))) {
          if (isCrossing(specifier, absolute, name, dir, allowed)) {
            crossings.push(`${file} → ${specifier}（${classifyCrossing(name, specifier)}）`)
          }
        }
      }
      expect(crossings, `${name} 越界引用`).toEqual([])
    }
  })

  test('公开面：@magic/protocol 四出口，@magic/cli 无 exports，其余库包仅出 `.`', () => {
    for (const { dir, name } of packagesOf()) {
      const { exports } = manifestOfDir(dir)
      if (name === '@magic/cli') {
        expect(exports, `${name} 不应声明 exports`).toBeUndefined()
        continue
      }
      const expected =
        name === '@magic/protocol' ? ['.', './shared', './conversation', './scheduling'] : ['.']
      expect(Object.keys(exports ?? {}), `${name} 的 exports`).toEqual(expected)
    }
  })

  test('写入归属：bun:sqlite 与 blobs/ 仅限 packages/engine/src/data/', async () => {
    const sqliteOffenders: string[] = []
    const blobOffenders: string[] = []
    const srcPrefix = `src${sep}`

    for (const { dir, name } of packagesOf()) {
      for (const file of await sourceFilesOf(dir)) {
        if (!file.startsWith(srcPrefix)) continue
        const absolute = join(ROOT, dir, file)
        if (absolute.startsWith(ENGINE_DATA_PREFIX)) continue
        const source = readFileSync(absolute, 'utf8')
        for (const spec of importSpecifiersOf(absolute, source)) {
          if (spec === 'bun:sqlite' || spec === 'node:sqlite') sqliteOffenders.push(`${name}/${file} → ${spec}`)
        }
        for (const literal of stringLiteralsOf(absolute, source)) {
          if (BLOB_PATH.test(literal)) blobOffenders.push(`${name}/${file} → ${JSON.stringify(literal)}`)
        }
      }
    }

    expect(sqliteOffenders).toEqual([])
    expect(blobOffenders).toEqual([])
  })

  test('DAG 与写入边界反向用例', () => {
    const probe = (specifier: string, name = '@magic/engine', dir = join('packages', 'engine'), face: Face = 'src') =>
      isCrossing(
        specifier,
        join(ROOT, dir, face === 'test' ? 'test' : 'src', 'index.ts'),
        name,
        dir,
        allowedMagicDepsFor(name, face),
      )

    expect(probe('../../coding/src/index.ts')).toBe(true)
    expect(probe('../../tui/src/index.ts')).toBe(true)
    expect(probe('@magic/coding')).toBe(true)
    expect(probe('@magic/tui')).toBe(true)
    expect(probe('@magic/protocol/src/shared/ids')).toBe(true)
    expect(probe('@magic/agent-core/src/ports')).toBe(true)
    expect(probe('@magic/faux')).toBe(true)
    expect(probe('@magic/faux', '@magic/engine', join('packages', 'engine'), 'test')).toBe(false)
    expect(probe('@magic/engine', '@magic/cli', join('apps', 'cli'), 'src')).toBe(true)
    expect(probe('../../engine/src/component-install.ts', '@magic/cli', join('apps', 'cli'), 'test')).toBe(true)
    expect(probe('@magic/tui', '@magic/cli', join('apps', 'cli'), 'src')).toBe(false)
    expect(probe('@magic/protocol/conversation')).toBe(false)
    expect(probe('./index.ts')).toBe(false)

    const clean = `// import { x } from '@magic/coding'\nconst doc = "import x from '@magic/cli'"`
    expect(importSpecifiersOf('probe.ts', clean)).toEqual([])
    const mixed = [
      `import { a } from './a.ts'`,
      `export * from './b.ts'`,
      `import legacy = require('./c.cjs')`,
      `const lazy = await import('./d.ts')`,
      `const also = require('@magic/coding')`,
    ].join('\n')
    expect(importSpecifiersOf('probe.ts', mixed)).toEqual(['./a.ts', './b.ts', './c.cjs', './d.ts', '@magic/coding'])

    expect(BLOB_PATH.test('/home/u/.magic/blobs/abc')).toBe(true)
    expect(BLOB_PATH.test('/home/u/.magic/blobstore')).toBe(false)
  })
})

// ══ 红线 ②：@magic/protocol 零业务、零 I/O、零运行时依赖 ═════════════════

describe('红线 ②：@magic/protocol 零业务、零 I/O、零运行时依赖', () => {
  test('package.json 无 dependencies / peerDependencies / optionalDependencies', () => {
    const { dependencies, peerDependencies, optionalDependencies } = manifestOfDir('packages/protocol')
    expect(dependencies).toBeUndefined()
    expect(peerDependencies).toBeUndefined()
    expect(optionalDependencies).toBeUndefined()
  })

  test('packages/protocol/src/ 无任何 node:* / bun:* / 三方导入及 Bun.* 调用', async () => {
    const files = (await sourceFilesOf('packages/protocol')).filter((file) => file.startsWith(`src${sep}`))
    expect(files.length).toBeGreaterThan(0)
    const offenders: string[] = []
    for (const file of files) {
      const absolute = join(ROOT, 'packages', 'protocol', file)
      for (const issue of protocolViolationsOf(absolute, readFileSync(absolute, 'utf8'))) {
        offenders.push(`${file}：${issue}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('protocol 纯净性反向用例', () => {
    const bad = [
      `import { readFileSync } from 'node:fs'`,
      `import { Database } from 'bun:sqlite'`,
      `import { request } from 'undici'`,
      `const x = Bun.file('/tmp/a')`,
      `const y = Bun.env['HOME']`,
    ].join('\n')
    expect(protocolViolationsOf('bad.ts', bad)).toEqual([
      '禁止非相对导入 node:fs',
      '禁止非相对导入 bun:sqlite',
      '禁止非相对导入 undici',
      '禁止 Bun.file',
      '禁止 Bun.env',
    ])

    const ok = [
      `// import 'node:fs'; Bun.spawn(['echo'])`,
      `import type { Brand } from './ids.ts'`,
      `export const MSG = "Bun.file('x') & node:fs"`,
    ].join('\n')
    expect(protocolViolationsOf('ok.ts', ok)).toEqual([])
  })
})

// ══ 红线 ③：两层测试体系与红线守卫 ══════════════════════════════════════

describe('红线 ③：两层测试体系与红线守卫', () => {
  test('全仓无 *.integration.test.* 或双后缀测试文件', () => {
    const offenders = allTestFilesOf()
      .map((relPath) => testFileNameViolationOf(relPath))
      .filter((issue): issue is string => issue !== undefined)
    expect(offenders).toEqual([])
  })

  test('层 1 用例无禁止进程/网络/PTY 导入及 Bun.spawn/serve/listen/connect/sleep 调用', () => {
    const offenders: string[] = []
    for (const relPath of allTestFilesOf()) {
      if (!isLayer1TestFile(relPath)) continue
      const absPath = join(ROOT, relPath)
      for (const issue of layer1ViolationsOf(absPath, readFileSync(absPath, 'utf8'))) {
        offenders.push(`${relPath}：${issue}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test(`层 2 *.e2e.test.* 总场景数不超过 ${E2E_SCENARIO_LIMIT}`, () => {
    let total = 0
    const unresolved: string[] = []
    for (const relPath of allTestFilesOf()) {
      if (!/\.e2e\.test\.tsx?$/.test(relPath)) continue
      const absPath = join(ROOT, relPath)
      const result = countE2eScenariosInFile(absPath, readFileSync(absPath, 'utf8'))
      total += result.count
      for (const expr of result.unresolvedLoops) unresolved.push(`${relPath}：无法静态统计循环 ${expr}`)
    }
    expect(unresolved).toEqual([])
    expect(total).toBeLessThanOrEqual(E2E_SCENARIO_LIMIT)
  })

  test('两层红线与 E2E 计数反向 AST 用例', () => {
    expect(testFileNameViolationOf('packages/engine/test/a.integration.test.ts')).toBeDefined()
    expect(testFileNameViolationOf('apps/cli/test/swarm-kernel.e2e.integration.test.ts')).toBeDefined()
    expect(testFileNameViolationOf('apps/cli/test/a.system.e2e.test.ts')).toBeDefined()
    expect(testFileNameViolationOf('apps/cli/test/a.e2e.extra.test.ts')).toBeDefined()
    expect(testFileNameViolationOf('packages/engine/test/cluster.system.test.ts')).toBeUndefined()
    expect(testFileNameViolationOf('apps/cli/test/cli.e2e.test.ts')).toBeUndefined()
    expect(testFileNameViolationOf('test/faux/test/gateway.harness.test.ts')).toBeUndefined()
    expect(testFileNameViolationOf('packages/agent-core/test/models.dev.test.ts')).toBeUndefined()

    expect(isLayer1TestFile('packages/tui/test/view.test.tsx')).toBe(true)
    expect(isLayer1TestFile('test/scaffold.test.ts')).toBe(true)
    expect(isLayer1TestFile('packages/engine/test/cluster.system.test.ts')).toBe(false)
    expect(isLayer1TestFile('apps/cli/test/cli.e2e.test.ts')).toBe(false)
    expect(isLayer1TestFile('apps/cli/test/ui-driver.harness.test.ts')).toBe(false)
    expect(isLayer1TestFile('test/faux/test/gateway.test.ts')).toBe(false)

    const badLayer1 = [
      `import { spawn } from 'node:child_process'`,
      `import net from 'net'`,
      `import { createServer } from 'node:http'`,
      `const https = require('https')`,
      `const drv = await import('./ui/driver.ts')`,
      `import { startFixture } from './ui/fixture.ts'`,
      `import { createSandbox } from './ui/sandbox.ts'`,
      `Bun.spawn(['echo'])`,
      `Bun.spawnSync(['echo'])`,
      `Bun.serve({ fetch: () => new Response() })`,
      `Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {} as never })`,
      `await Bun.connect({ hostname: '127.0.0.1', port: 1, socket: {} as never })`,
      `await Bun.sleep(10)`,
      `Bun.sleepSync(1)`,
    ].join('\n')
    expect(layer1ViolationsOf(join(ROOT, 'apps/cli/test/probe.test.ts'), badLayer1)).toEqual([
      '禁止导入 node:child_process',
      '禁止导入 net',
      '禁止导入 node:http',
      '禁止导入 https',
      '禁止引入 PTY/界面夹具 ./ui/driver.ts',
      '禁止引入 PTY/界面夹具 ./ui/fixture.ts',
      '禁止引入 PTY/界面夹具 ./ui/sandbox.ts',
      '禁止调用 Bun.spawn',
      '禁止调用 Bun.spawnSync',
      '禁止调用 Bun.serve',
      '禁止调用 Bun.listen',
      '禁止调用 Bun.connect',
      '禁止调用 Bun.sleep',
      '禁止调用 Bun.sleepSync',
    ])

    const okLayer1 = [
      `// Bun.spawn(['git']); import 'node:child_process'`,
      `import { expect, test } from 'bun:test'`,
      `import { mkdtempSync } from 'node:fs'`,
      `import '../src/ui'`,
      `import '../src/ui/index.ts'`,
      `const msg = "Bun.sleep(100) and node:http"`,
      `setTimeout(() => {}, 10)`,
    ].join('\n')
    expect(layer1ViolationsOf(join(ROOT, 'packages/tui/test/probe.test.ts'), okLayer1)).toEqual([])

    const e2eSample = [
      `// test('commented', () => {})`,
      `const helper = () => runTest('not a bun test')`,
      `test('direct 1', () => {})`,
      `describe('group', () => {`,
      `  it('direct 2', () => {})`,
      `  test.skip('direct 3', () => {})`,
      `})`,
      `const CASES = ['a', 'b', 'c']`,
      `for (const item of CASES) { test(item, () => {}) }`,
      `test.each([1, 2, 3, 4])('case %s', () => {})`,
      `describe.each(['x', 'y'])('suite %s', () => { test('nested', () => {}) })`,
    ].join('\n')
    expect(countE2eScenariosInFile(join(ROOT, 'apps/cli/test/sample.e2e.test.ts'), e2eSample)).toEqual({
      count: 12,
      unresolvedLoops: [],
    })
  })
})

// ══ 保留实用守卫：可执行名 & Bun 版本一致性 ═══════════════════════════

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

describe('版本一致性', () => {
  test('package.json、native.ts 与 project.pbxproj 主版本同版且源码态 SOFTWARE_BUILD 为空', () => {
    const root = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version?: string }
    expect(root.version).toMatch(/^\d+\.\d+\.\d+$/)

    const nativeSource = readFileSync(join(ROOT, 'packages/protocol/src/conversation/native.ts'), 'utf8')
    const swVersion = /export const SOFTWARE_VERSION = '([^']+)'/.exec(nativeSource)?.[1]
    const swBuild = /export const SOFTWARE_BUILD = '([^']*)'/.exec(nativeSource)?.[1]
    expect(swVersion).toBe(root.version)
    expect(swBuild).toBe('')

    for (const project of ['MagicCode', 'MagicMobile']) {
      const pbx = readFileSync(join(ROOT, 'apps/apple', project + '.xcodeproj/project.pbxproj'), 'utf8')
      const versions = [...pbx.matchAll(/MARKETING_VERSION = "?([^";]+)"?;/g)].map((m) => m[1])
      expect(new Set(versions)).toEqual(new Set([root.version]))
    }
  })
})
