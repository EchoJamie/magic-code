/**
 * 仓库级守护（M05 重定 · 一域一包的机制保障）。
 *
 * 七组守护（技术方案 · 代码治理 · 边界纪律 ＋ 工程结构）：
 * 1. **包表完备** —— 存在的包必在包表内（防漏登记）；
 * 2. **分包可用** —— 各包经 Bun workspaces 链接、可被消费者解析加载；
 * 3. **域 → 契约** —— 非装配包只 import `@magic/contracts`（＋许可外部库白名单）；
 * 4. **域不认知外壳与装配** —— 域包不得 import `@magic/shell` / `@magic/cli`；
 * 5. **内核 fs 边界** —— fs 触达只许 `@magic/data` · `@magic/resources`（扫描面＝**域包** `src/`）；
 * 6. **契约包零运行时依赖**；
 * 7. **公开面** —— 各包 `exports` 只出 `.`（不出子路径、不暴露内部目录）。
 *
 * 判定法沿用旧结构已验证的一套：裸名字面 ＋ `Bun.resolveSync` **解析落点双轨**判越界 ·
 * TS AST 遍历取 import（注释与字符串天然排除）· glob 全后缀 · 范围到**包目录**（含包级 `test/`）·
 * `devDependencies` 一并查 · 附「扫描面非空」自检。
 * 两条旧教训不丢：**只认裸名会漏相对路径跨包**；**只查工作树不查暂存区会漏坏版本**（闸门侧）。
 *
 * 机制不靠记性（设计准则 3）：越界在这里失败，而不是等人想起。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import ts from 'typescript'

const ROOT = join(import.meta.dir, '..')
const PACKAGES_DIR = join(ROOT, 'packages')

/**
 * 包表（技术方案 · 工程结构）——**含尚未开工的包**：声明即在此，落地即受守护。
 * 值＝该包许可的 `@magic/*` 依赖（依赖单向：域 / 外壳 → contracts；app → 全部）。
 */
const PACKAGE_TABLE: Record<string, readonly string[]> = {
  '@magic/contracts': [],
  '@magic/state': ['@magic/contracts'],
  // **应用层**（U25）——「域之上」那一层：编排跨域的几步。与各域同一条纪律：
  // **只依赖契约**（它拿到的是一组端口，由装配根注入）。
  '@magic/conversation': ['@magic/contracts'],
  '@magic/data': ['@magic/contracts'],
  '@magic/model': ['@magic/contracts'],
  '@magic/tools': ['@magic/contracts'],
  // MCP stdio 与 Shell 共用 execution 的登记后放行边界，协议仍由 MCP 独立实现。
  '@magic/mcp': ['@magic/contracts', '@magic/resources'],
  '@magic/resources': ['@magic/contracts'],
  '@magic/client': ['@magic/contracts'],
  '@magic/assembly': [
    '@magic/client', '@magic/contracts', '@magic/conversation', '@magic/data',
    '@magic/host', '@magic/mcp', '@magic/model', '@magic/resources', '@magic/state',
    '@magic/tools', '@magic/transport',
  ],
  '@magic/host': ['@magic/contracts', '@magic/conversation', '@magic/resources', '@magic/data', '@magic/model', '@magic/state', '@magic/assembly'],
  '@magic/transport': ['@magic/contracts'],
  '@magic/shell': ['@magic/contracts'],
  '@magic/faux': ['@magic/contracts'],
  '@magic/cli': [
    '@magic/state',
    '@magic/contracts',
    '@magic/conversation',
    '@magic/data',
    '@magic/model',
    '@magic/tools',
    // MCP 适配器（U38）——装配据配置造连接、把工具交给工具域（客户端封在它后面）
    '@magic/mcp',
    '@magic/resources',
    '@magic/client',
    '@magic/host',
    '@magic/transport',
    '@magic/shell',
    '@magic/faux',
  ],
}

/** 域包——受「域 → 契约」与「域不认知外壳与装配」两条纪律。 */
const DOMAIN_PACKAGES = [
  '@magic/conversation',
  '@magic/data',
  '@magic/model',
  '@magic/tools',
  '@magic/resources',
  '@magic/transport',
]

/** 外壳与装配——域包不得 import。 */
const SHELL_PACKAGES = ['@magic/shell', '@magic/cli']

/** 装配根——**唯一可跨多域**者（技术方案 · 边界纪律：装配根唯一）。 */
const ASSEMBLY_PACKAGE = '@magic/cli'

/** 许可外部库（技术方案 · 工程结构 · 包表的「依赖」列）——非 `@magic` 的运行时依赖。 */
const ALLOWED_EXTERNAL: Record<string, readonly string[]> = {
  '@magic/cli': ['undici'],
  '@magic/host': ['undici'],
  '@magic/assembly': ['undici'],
  '@magic/model': ['ai', '@ai-sdk/openai-compatible', '@ai-sdk/openai', '@ai-sdk/anthropic'],
  // `@magic/mcp`——**官方 MCP SDK**（不手写协议栈：设计把「按规范核对官方实现」写成明文）。
  // 选它、以及它与设计所引规范修订版的版本关系，见 `packages/mcp/src/index.ts` 头注。
  '@magic/mcp': ['@modelcontextprotocol/sdk'],
  // `@magic/shell`——Ink 上游本身把 react 声明为 peer：外壳自持显示组件，react 是**正当依赖**。
  //
  // `wrap-ansi`（U31）——**Ink 自己折行用的就是它**：输入行的插入点要算出「折到第几行、
  // 第几列」才摆得准真终端光标，而**自己按宽度硬切会错**（Ink 是词界折行——实测反例：
  // `z`×30 ＋ ` abcdefghij` 在 40 列下的断点两套算法不一样）。故取**同一支**折行器、
  // 同一组参数（`trim:false` / `hard:true`），像素与几何才对得上。见 `composer.ts` 头注。
  //
  // `string-width`（U31 返工轮）——**折行器量宽用的就是它**：折出来的行有多宽、
  // 插入点落在行里第几列，必须是同一把尺（返工①：按码点量组合字符 / emoji，两个数对不上
  // ⇒ 插入点找不到那一行 ⇒ 真光标掉到状态行下）。与 `wrap-ansi` 同一版本支（`^8`）。
  //
  // `mermaid-glyph`（Mermaid Glyph 0.1.0）——把已闭合的 ```mermaid 块按真实列宽画成字符图
  // （见 `packages/tui/src/components/log.ts` 的 Mermaid 那一节）。它**零运行时依赖**、
  // 不知道 Ink / 终端 / 产品配色，产品侧只在记录区把语义 token 映射到既有 `PALETTE`。
  // `marked` / `lowlight` / `diff`（D2 专项内容渲染窄适配层）——仅允许在
  // `packages/client/shell/src/ui/content/adapters/` 内导入，不向外部或业务层泄漏。
  '@magic/shell': ['ink', 'react', 'wrap-ansi', 'string-width', 'mermaid-glyph', 'marked', 'lowlight', 'diff'],
}

/**
 * 测试面**额外**许可的包（技术方案 · 代码治理 · 边界纪律「**测试面分面**」）——
 * 测试替身包（`@magic/faux` · Faux Provider）：它只依赖契约，**各包测试皆可安全取用**，
 * 取用它不构成域间依赖。**不加进生产面**——那会连生产代码一起放行。
 */
const TEST_ONLY_DEP = '@magic/faux'

/** 契约的正式子路径入口（0.2.0 两面／共享值）。 */
const CONTRACT_SUBPATHS = [
  '@magic/contracts/shared',
  '@magic/contracts/conversation',
  '@magic/contracts/scheduling',
]

/** 各包测试面额外许可的**特定**依赖（仍不进生产面）。 */
const TEST_ONLY_DEPS: Record<string, readonly string[]> = {
  // 剪贴板测试复用执行域的认图判据（`imageBytesOf`）——只是测试取材，不是客户端依赖。
  '@magic/client': ['@magic/resources'],
}

/** blobs 落点的唯一主人（U02 判据 2 · 仓库级不变量）——其余包不得出现 `blobs/` 字面量。 */
const BLOB_OWNER_PACKAGE = '@magic/data'
const BLOB_PATH = /(^|\/)blobs(\/|$)/

/** 文件相对包根的**面**——依赖纪律按面分（与 fs 纪律只扫 `src/` 同一条分面原则）。 */
function faceOf(relativeToPackage: string): 'src' | 'test' | 'other' {
  const [head] = relativeToPackage.split(sep)
  if (head === 'src') return 'src'
  if (head === 'test') return 'test'
  return 'other'
}

/** 某包某面许可的 `@magic/*` 依赖——测试面额外许可测试替身包。 */
function allowedMagicDepsFor(name: string, face: 'src' | 'test' | 'other'): readonly string[] {
  const base = allowedMagicDeps(name)
  return face === 'test' ? [...base, TEST_ONLY_DEP, ...(TEST_ONLY_DEPS[name] ?? [])] : base
}

/**
 * fs 直触许可（技术方案 · 边界纪律）——内核仅 `records` · `execution` 两域
 * （记录库 / blob 与沙箱工作区）。
 */
const FS_ALLOWED_PACKAGES = ['@magic/data', '@magic/resources']

/**
 * **非内核包**——外壳 · 装配根 · 测试层。fs 纪律**不约束它们**。
 *
 * 出处：技术方案 · 代码治理 · 边界纪律——「内核仅 `records` · `execution` 两域；**其余域**
 * 不得出现 `node:fs` …」。约束面是**域包**（内核诸域）；而按领域划分，外壳与装配根是**层**、
 * 测试层（`@magic/faux`）非域。装配根读取配置与密钥是装配视图第 1 步的明文
 * （`~/.magic/config.json`——key 解析只此一处），外壳自持显示组件。
 *
 * ⚠️ 本清单由 U11 补（2026-09-18）——此前扫描面铺到**全部包**，是守护**扫宽了**：
 * 它把装配根挡在「读配置」之外，而那是设计明写要它做的事。规划侧已把这条澄清写进
 * `技术方案.md`·代码治理·边界纪律（扫描面＝域包）。**白名单断言不动**——它钉的是
 * 「域包里谁可以碰 fs」，与扫描面是两件事。
 */
const NON_KERNEL_PACKAGES = [...SHELL_PACKAGES, '@magic/state', '@magic/faux', '@magic/client', '@magic/host', '@magic/assembly']

/** fs 模块族——import 即触达文件系统。 */
const FS_MODULES = [
  'node:fs',
  'fs',
  'node:fs/promises',
  'fs/promises',
  'bun:sqlite',
  'node:sqlite',
]

/** 不经 import 的 fs 全局调用——`Bun.write` 写侧静默（不报错、落错地方），尤需拦。 */
const FS_GLOBAL_METHODS = ['file', 'write']

/** 扫描面——包目录下的全部源码（含包级 `test/`）；扩展名不设限：`.tsx` 是外壳的将来形态。 */
const SOURCE_GLOB = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'

/** 相对说明符的补全候选（按序试探）。 */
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

// —— 包发现与清单 ——

/** 包目录名缓存——同步惰性填（`owningPackage` 在同步判定里反复取用）。 */
let packageDirsCache: string[] | undefined

/**
 * 实际存在的包目录名（相对 `packages/`，含 `runtime/conversation` 这类二级包）。
 *
 * 递归发现，但**遇到 package.json 即停止下行**：包内的 `src/` 不会被当成新包。
 * 用 `readdirSync` 而非 `Bun.Glob('*')`——Glob 的 `*` 不匹配目录，曾静默扫出零个包。
 */
function packageDirsOf(): string[] {
  packageDirsCache ??= (() => {
    const found: string[] = []
    const walk = (relative: string): void => {
      const absolute = relative === '' ? PACKAGES_DIR : join(PACKAGES_DIR, relative)
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
        const child = relative === '' ? entry.name : join(relative, entry.name)
        if (existsSync(join(PACKAGES_DIR, child, 'package.json'))) found.push(child)
        else walk(child)
      }
    }
    walk('')
    return found.sort()
  })()

  return packageDirsCache
}

function manifestOfDir(dir: string): Manifest {
  return JSON.parse(readFileSync(join(PACKAGES_DIR, dir, 'package.json'), 'utf8')) as Manifest
}

/** 存在的包（目录名 → 包名）。 */
function packagesOf(): { dir: string; name: string }[] {
  const found: { dir: string; name: string }[] = []

  for (const dir of packageDirsOf()) {
    const { name } = manifestOfDir(dir)
    if (name !== undefined) found.push({ dir, name })
  }

  return found
}

/** 某包许可的 `@magic/*` 依赖。 */
function allowedMagicDeps(name: string): readonly string[] {
  return PACKAGE_TABLE[name] ?? []
}

// —— 0.2.0 目标分层（目录前缀即层；搬迁期旧平铺包记为 legacy） ——

type Layer = 'contracts' | 'runtime' | 'engine' | 'client' | 'transport' | 'assembly' | 'apps' | 'legacy'

function layerOf(dir: string): Layer {
  const head = dir.split(sep)[0]
  if (head === 'contracts') return 'contracts'
  if (head === 'runtime') return 'runtime'
  if (head === 'engine') return 'engine'
  if (head === 'client') return 'client'
  if (head === 'transport') return 'transport'
  if (head === 'assembly') return 'assembly'
  if (head === 'apps') return 'apps'
  return 'legacy'
}

/** 层可依赖的层——严格按方向，不含同层之外的旁路。 */
const LAYER_RULES: Record<Exclude<Layer, 'legacy'>, readonly Layer[]> = {
  contracts: [],
  runtime: ['contracts', 'runtime'],
  engine: ['contracts', 'runtime', 'engine', 'assembly'],
  client: ['contracts', 'client'],
  transport: ['contracts', 'transport'],
  assembly: ['contracts', 'runtime', 'engine', 'client', 'transport', 'assembly'],
  apps: ['contracts', 'runtime', 'engine', 'client', 'transport', 'assembly', 'apps'],
}

function layerOfPackage(name: string): Layer | undefined {
  const found = packagesOf().find((entry) => entry.name === name)
  return found === undefined ? undefined : layerOf(found.dir)
}

// —— 越界判定（双轨）——

function candidatesOf(base: string): string[] {
  return [
    ...RESOLVE_SUFFIXES.map((suffix) => base + suffix),
    ...INDEX_SUFFIXES.map((suffix) => base + suffix),
  ]
}

/** 说明符的落点（绝对路径）；解析不了（内建 / 未安装的依赖）返回 undefined。 */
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

/** 落点所属的包目录名；落在任何包之外（依赖 / 系统）返回 undefined。 */
function owningPackage(landing: string): string | undefined {
  for (const dir of packageDirsOf()) {
    const root = join(PACKAGES_DIR, dir)
    if (landing === root || landing.startsWith(root + sep)) return dir
  }
  return undefined
}

/**
 * 一条引用是否越界。**双轨**——
 * 一轨看说明符字面：`@magic/<别的包>` 不在许可清单即越界（解析不到也算：未声明依赖同样是越界）；
 * 二轨看解析落点：落在别的包目录内即越界——**相对路径与深链由此覆盖**（旧守护的教训一）。
 */
function isCrossing(
  specifier: string,
  fromFile: string,
  packageName: string,
  packageDir: string,
  allowed: readonly string[],
): boolean {
  if (specifier.startsWith('@magic/')) {
    const target = specifier.split('/', 2).join('/')
    if (target === packageName) return false // 自引用——不经包边界
    if (!allowed.includes(target)) return true
    // 契约三个公开子路径是正式入口；其余深链（含契约的 src/*）仍算越界。
    if (CONTRACT_SUBPATHS.includes(specifier) && allowed.includes('@magic/contracts')) return false
    return specifier.length > target.length // 已允许的包：深链他人内部同样越界
  }

  const landing = landingOf(specifier, fromFile)
  if (landing === undefined) return false
  const owner = owningPackage(landing)
  return owner !== undefined && owner !== packageDir
}

/** 越界的分类（诊断用）——域认知外壳 / 装配越权 / 域间越界 / 其他。 */
function classifyCrossing(packageName: string, specifier: string): string {
  const target = specifier.startsWith('@magic/') ? specifier.split('/', 2).join('/') : undefined

  if (target !== undefined && SHELL_PACKAGES.includes(target) && DOMAIN_PACKAGES.includes(packageName)) {
    return '域认知外壳/装配'
  }
  if (packageName !== ASSEMBLY_PACKAGE && target !== undefined) return '非装配包跨域'
  return '包边界越界'
}

// —— 说明符提取（AST：注释与字符串里的示例文本天然排除）——

function scriptKindOf(fileName: string): ts.ScriptKind {
  return SCRIPT_KINDS[fileName.slice(fileName.lastIndexOf('.'))] ?? ts.ScriptKind.TS
}

function importSpecifiersOf(fileName: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindOf(fileName),
  )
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

// —— 扫描 ——

async function sourceFilesOf(packageDir: string): Promise<string[]> {
  const files: string[] = []
  const glob = new Bun.Glob(SOURCE_GLOB)

  for await (const file of glob.scan({ cwd: join(PACKAGES_DIR, packageDir) })) {
    if (file.split(sep).includes('node_modules')) continue
    files.push(file)
  }

  return files
}

/** 某包源码里的越界引用（`文件 → 说明符 [分类]`，便于定位）——**按面**取许可。 */
async function crossingsOf(packageDir: string, packageName: string): Promise<string[]> {
  const crossings: string[] = []

  for (const file of await sourceFilesOf(packageDir)) {
    const absolute = join(PACKAGES_DIR, packageDir, file)
    const source = readFileSync(absolute, 'utf8')
    const allowed = allowedMagicDepsFor(packageName, faceOf(file))

    for (const specifier of importSpecifiersOf(absolute, source)) {
      if (isCrossing(specifier, absolute, packageName, packageDir, allowed)) {
        crossings.push(`${file} → ${specifier}（${classifyCrossing(packageName, specifier)}）`)
      }
    }
  }

  return crossings
}

// —— blobs 落点（仓库级不变量 · U02 判据 2 并入）——

/** 源码里的**字符串字面量**（注释与标识符天然排除）。 */
function stringLiteralsOf(fileName: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindOf(fileName),
  )
  const literals: string[] = []

  const visit = (node: ts.Node): void => {
    // 类型中的字段名不构造文件路径；运行时字符串仍完整扫描。
    if (ts.isLiteralTypeNode(node)) return
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.push(node.text)
    } else if (ts.isTemplateExpression(node)) {
      // 模板插值——头与各段分别取（`` `${dir}/blobs/y` `` → `''` ＋ `'/blobs/y'`）
      literals.push(node.head.text)
      for (const span of node.templateSpans) literals.push(span.literal.text)
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return literals
}

/**
 * blobs 落点的越界者——**写权唯一归记录域**（技术方案 · 记录 · 标量口径 v0）。
 * 扫描面＝各包 `src/`（测试不属内核产物）；判定＝字符串字面量里出现 `blobs/` 写法。
 */
async function blobPathOffendersOf(): Promise<string[]> {
  const offenders: string[] = []
  const srcPrefix = `src${sep}`

  for (const { dir, name } of packagesOf()) {
    if (name === BLOB_OWNER_PACKAGE) continue

    for (const file of await sourceFilesOf(dir)) {
      if (!file.startsWith(srcPrefix)) continue

      const absolute = join(PACKAGES_DIR, dir, file)
      for (const literal of stringLiteralsOf(absolute, readFileSync(absolute, 'utf8'))) {
        if (BLOB_PATH.test(literal)) {
          offenders.push(`${name}/${file} → ${JSON.stringify(literal)}`)
        }
      }
    }
  }

  return offenders
}

// —— 内核 fs 边界 ——

/** 不经 import 的 fs 全局调用（`Bun.file` / `Bun.write`）——单查说明符会漏。 */
function fsGlobalCallsOf(fileName: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindOf(fileName),
  )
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

/** 文件里的 fs 触达点——模块说明符（含 `require` / 动态 `import`）与 `Bun` 全局调用。 */
function fsTouchesOf(fileName: string, source: string): string[] {
  const modules = importSpecifiersOf(fileName, source).filter((specifier) =>
    FS_MODULES.includes(specifier),
  )
  return [...modules, ...fsGlobalCallsOf(fileName, source)]
}

/**
 * fs 纪律的扫描面——**只查域包的 `src/`**（内核产物）。
 *
 * 两重收窄，各按同一条分面原则：
 * - **只查 `src/`**——测试用 fs 是测试的正常需求（`mkdtemp` 建临时目录、直读库表断言
 *   blob 落盘），不属「内核不直碰文件系统」：**测试不是内核产物**，其 fs 使用不产生
 *   该纪律要防的风险；
 * - **只查域包**——纪律的原文约束「其余**域**」；外壳 / 装配根 / 测试层不是域
 *   （`NON_KERNEL_PACKAGES` 头注）。
 */
async function fsCrossingsOf(): Promise<string[]> {
  const crossings: string[] = []
  const srcPrefix = `src${sep}`

  for (const { dir, name } of packagesOf()) {
    if (FS_ALLOWED_PACKAGES.includes(name)) continue
    if (NON_KERNEL_PACKAGES.includes(name)) continue

    for (const file of await sourceFilesOf(dir)) {
      if (!file.startsWith(srcPrefix)) continue

      const absolute = join(PACKAGES_DIR, dir, file)
      for (const touch of fsTouchesOf(absolute, readFileSync(absolute, 'utf8'))) {
        crossings.push(`${name}/${file} → ${touch}`)
      }
    }
  }

  return crossings
}

// ══ 用例 ══════════════════════════════════════════════════════════════

describe('包表完备', () => {
  test('存在的包皆在包表内（新包落地须登记）', () => {
    const found = packagesOf()

    // 扫描面不得为空——目录改名 / 清空时宁可失败，也不要静默空转
    expect(found.length).toBeGreaterThan(0)

    const unregistered = found.filter(({ name }) => !(name in PACKAGE_TABLE)).map(({ name }) => name)
    expect(unregistered).toEqual([])
  })
})

describe('分包可用', () => {
  test('各包能解析并加载其声明的 workspace 依赖', async () => {

    for (const { dir, name } of packagesOf()) {
      const { dependencies } = manifestOfDir(dir)
      const from = join(PACKAGES_DIR, dir)

      for (const dep of Object.keys(dependencies ?? {})) {
        if (!dep.startsWith('@magic/')) continue // 外部依赖由 tsc / 运行时各自保证
        expect(allowedMagicDeps(name)).toContain(dep)
        const resolved = Bun.resolveSync(dep, from)
        await expect(import(resolved)).resolves.toBeDefined()
      }
    }
  })
})

describe('依赖单向（声明）', () => {
  test('生产依赖（dependencies）——`@magic/*` 不越界（分面：生产面只许契约）', () => {
    for (const { dir, name } of packagesOf()) {
      const { dependencies } = manifestOfDir(dir)
      const allowed = allowedMagicDepsFor(name, 'src')
      const crossed = Object.keys(dependencies ?? {}).filter(
        (dep) => dep.startsWith('@magic/') && !allowed.includes(dep),
      )

      expect(crossed).toEqual([])
    }
  })

  test('开发依赖（devDependencies）——额外许可测试替身包（`@magic/faux`）', () => {
    for (const { dir, name } of packagesOf()) {
      const { devDependencies } = manifestOfDir(dir)
      const allowed = allowedMagicDepsFor(name, 'test')
      const crossed = Object.keys(devDependencies ?? {}).filter(
        (dep) => dep.startsWith('@magic/') && !allowed.includes(dep),
      )

      expect(crossed).toEqual([])

      // 生产面不得因测试面而放宽——faux 不进 `dependencies`
      expect(Object.keys(manifestOfDir(dir).dependencies ?? {})).not.toContain(TEST_ONLY_DEP)
    }
  })

  test('包声明的外部依赖在许可白名单内', async () => {

    for (const { dir, name } of packagesOf()) {
      const { dependencies } = manifestOfDir(dir)
      const allowed = ALLOWED_EXTERNAL[name] ?? []
      const external = Object.keys(dependencies ?? {}).filter((dep) => !dep.startsWith('@magic/'))
      const stray = external.filter((dep) => !allowed.includes(dep))

      expect(stray).toEqual([])
    }
  })

  /**
   * **对等依赖同受两条纪律**——此前守护**漏扫 `peerDependencies`**：任何包都能把未许可的
   * 依赖藏进 peerDeps 绕过白名单。U09 的 `@magic/shell` 用 `react` 时暴露了这个洞
   * ——`react` 是**正当依赖**（Ink 上游即声明为 peer），但守护**当时没拦**本身就是洞。
   */
  test('对等依赖（peerDependencies）——`@magic/*` 按生产面 · 外部须在白名单', () => {
    for (const { dir, name } of packagesOf()) {
      const { peerDependencies } = manifestOfDir(dir)
      const peers = Object.keys(peerDependencies ?? {})

      const allowedMagic = allowedMagicDepsFor(name, 'src')
      const crossedMagic = peers.filter(
        (dep) => dep.startsWith('@magic/') && !allowedMagic.includes(dep),
      )
      expect(crossedMagic).toEqual([])

      const allowedExternal = ALLOWED_EXTERNAL[name] ?? []
      const strayExternal = peers.filter(
        (dep) => !dep.startsWith('@magic/') && !allowedExternal.includes(dep),
      )
      expect(strayExternal).toEqual([])
    }
  })
})

describe('依赖单向（源码落点）', () => {
  test('各包源码的引用不越出包边界（域→契约 · 域不认知外壳与装配 · 装配根唯一）', async () => {

    for (const { dir, name } of packagesOf()) {
      // 守护面不得为空——目录改名 / 清空时宁可失败，也不要静默空转
      expect((await sourceFilesOf(dir)).length).toBeGreaterThan(0)
      expect(await crossingsOf(dir, name)).toEqual([])
    }
  })
})

describe('内核 fs 边界', () => {
  test('fs 触达只许 records / execution 两域（扫描面＝域包 src/）', async () => {
    expect(await fsCrossingsOf()).toEqual([])
  })
})

describe('blobs 写入边界', () => {
  test('写权唯一——全仓只许记录域出现 `blobs/` 字面量', async () => {
    expect(await blobPathOffendersOf()).toEqual([])
  })

  test('字面量提取——注释天然排除 · 模板插值也被取到各段', () => {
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

describe('契约包零运行时依赖', () => {
  test('`@magic/contracts` 无任何运行时依赖', async () => {
    const { dependencies, peerDependencies, optionalDependencies } = manifestOfDir('contracts')

    expect(dependencies).toBeUndefined()
    expect(peerDependencies).toBeUndefined()
    expect(optionalDependencies).toBeUndefined()
  })
})

describe('公开面', () => {
  test('各包 exports 只出公开面（契约三面；其余只出 `.`）', async () => {

    for (const { dir, name } of packagesOf()) {
      const { exports } = manifestOfDir(dir)
      const expected = name === '@magic/contracts'
        ? ['.', './shared', './conversation', './scheduling']
        : ['.']
      expect(Object.keys(exports ?? {}), `${name} 的 exports`).toEqual(expected)
    }
  })
})

describe('越界判定（反向用例）', () => {
  const probe = (
    specifier: string,
    name = '@magic/conversation',
    dir = join('runtime', 'conversation'),
  ): boolean =>
    isCrossing(
      specifier,
      join(PACKAGES_DIR, dir, 'src', 'index.ts'),
      name,
      dir,
      allowedMagicDepsFor(name, 'src'),
    )

  test('测试面分面——src 拦 faux · test 放行 faux · 生产面不放宽', () => {
    const srcAllowed = allowedMagicDepsFor('@magic/model', 'src')
    const testAllowed = allowedMagicDepsFor('@magic/model', 'test')

    expect(srcAllowed).not.toContain(TEST_ONLY_DEP)
    expect(testAllowed).toContain(TEST_ONLY_DEP)

    // src 面：faux 越界
    expect(
      isCrossing(
        TEST_ONLY_DEP,
        join(PACKAGES_DIR, 'model', 'src', 'gateway.ts'),
        '@magic/model',
        'model',
        srcAllowed,
      ),
    ).toBe(true)

    // test 面：faux 放行
    expect(
      isCrossing(
        TEST_ONLY_DEP,
        join(PACKAGES_DIR, 'model', 'test', 'model.test.ts'),
        '@magic/model',
        'model',
        testAllowed,
      ),
    ).toBe(false)

    // test 面：只是多放 faux——域间仍越界
    expect(
      isCrossing(
        '@magic/data',
        join(PACKAGES_DIR, 'model', 'test', 'model.test.ts'),
        '@magic/model',
        'model',
        testAllowed,
      ),
    ).toBe(true)

    // 面判定本身
    expect(faceOf(join('src', 'index.ts'))).toBe('src')
    expect(faceOf(join('test', 'a.test.ts'))).toBe('test')
  })

  test('相对路径跨包＝越界（旧教训一：只认裸名会漏）', () => {
    expect(probe('../../../runtime/model/src/index.ts')).toBe(true)
    expect(probe('../../../engine/data/src/index.ts')).toBe(true)
  })

  test('裸包名跨包＝越界——解析不到也算（未声明依赖同样是越界）', () => {
    expect(probe('@magic/model')).toBe(true)
    expect(probe('@magic/shell')).toBe(true)
    expect(probe('@magic/cli')).toBe(true)
  })

  test('深链他人内部＝越界', () => {
    expect(probe('@magic/contracts/src/ports')).toBe(true)
  })

  test('本包内引用 · 契约＝不越界', () => {
    expect(probe('./index.ts')).toBe(false)
    expect(probe('@magic/contracts')).toBe(false)
    expect(probe('@magic/conversation')).toBe(false)
  })

  test('装配根可跨域——app 引域不越界，域引 app 越界', () => {
    expect(probe('@magic/model', '@magic/cli', 'app')).toBe(false)
    expect(probe('@magic/shell', '@magic/cli', 'app')).toBe(false)
    expect(probe('@magic/cli', '@magic/model', 'model')).toBe(true)
  })

  test('外部依赖与内建＝不越界', () => {
    expect(probe('typescript')).toBe(false)
    expect(probe('node:fs')).toBe(false)
    expect(probe('bun:test')).toBe(false)
    expect(probe('ai')).toBe(false)
  })

  test('装配根唯一——「非装配包跨域」分类正确', () => {
    expect(classifyCrossing('@magic/conversation', '@magic/model')).toBe('非装配包跨域')
    expect(classifyCrossing('@magic/model', '@magic/shell')).toBe('域认知外壳/装配')
    expect(classifyCrossing('@magic/cli', '@magic/model')).toBe('包边界越界')
  })

  test('注释与字符串里的示例文本不误判', () => {
    const source = [
      `// 用法示例：import { run } from '@magic/model'`,
      `/* export * from '../../app/src/index.ts' */`,
      `const doc = "import x from '@magic/shell'"`,
    ].join('\n')

    expect(importSpecifiersOf(join(PACKAGES_DIR, 'model', 'src', 'index.ts'), source)).toEqual([])
  })

  test('require / 动态 import / export-from / import-equals 都被提取', () => {
    const source = [
      `import { a } from './a.ts'`,
      `export * from './b.ts'`,
      `import legacy = require('./c.cjs')`,
      `const lazy = await import('./d.ts')`,
      `const also = require('@magic/model')`,
    ].join('\n')

    expect(importSpecifiersOf(join(PACKAGES_DIR, 'model', 'src', 'index.ts'), source)).toEqual([
      './a.ts',
      './b.ts',
      './c.cjs',
      './d.ts',
      '@magic/model',
    ])
  })
})

describe('fs 触达提取（反向用例）', () => {
  test('模块 import / require 与 Bun 全局调用都被抓', () => {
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

  test('fs 许可清单——只放 records / execution', () => {
    expect(FS_ALLOWED_PACKAGES).toEqual(['@magic/data', '@magic/resources'])
  })

  test('非内核包清单——外壳 · 装配根 · 测试层（扫描面收窄的锚）', () => {
    expect(NON_KERNEL_PACKAGES).toEqual(['@magic/shell', '@magic/cli', '@magic/state', '@magic/faux', '@magic/client', '@magic/host', '@magic/assembly'])
  })
})

describe('0.2.0 目标分层', () => {
  test('包依赖只走允许的层方向（contracts ← runtime ← engine；client 只依赖 contracts 与自身）', () => {
    const violations: string[] = []

    for (const { dir, name } of packagesOf()) {
      const layer = layerOf(dir)
      if (layer === 'legacy' || layer === 'apps') continue
      const allowed = LAYER_RULES[layer]

      for (const dep of Object.keys(manifestOfDir(dir).dependencies ?? {})) {
        if (!dep.startsWith('@magic/')) continue
        const target = layerOfPackage(dep)
        if (target === undefined || !allowed.includes(target)) {
          violations.push(`${name}（${layer}）→ ${dep}（${target ?? '未知'}）`)
        }
      }
    }

    expect(violations).toEqual([])
  })

  test('bun:sqlite 只出现在 data-service（engine/data 或迁移期 @magic/data）', async () => {
    const offenders: string[] = []
    const srcPrefix = `src${sep}`

    for (const { dir, name } of packagesOf()) {
      for (const file of await sourceFilesOf(dir)) {
        if (!file.startsWith(srcPrefix)) continue
        const absolute = join(PACKAGES_DIR, dir, file)
        if (fsTouchesOf(absolute, readFileSync(absolute, 'utf8')).includes('bun:sqlite')) {
          const isData = dir.startsWith(`engine${sep}data`) || name === '@magic/data'
          if (!isData) offenders.push(`${name}/${file}`)
        }
      }
    }

    expect(offenders).toEqual([])
  })
})

describe('可执行名', () => {
  test('`magic` 已装配到根 .bin（根声明了 @magic/cli）', async () => {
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
