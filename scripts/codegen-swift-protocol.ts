/**
 * 运行 bun scripts/codegen-swift-protocol.ts 生成 MagicKit 协议，--check 只比对。
 * 由仓库已有的 TypeChecker 展开交叉、映射和工具类型，只沿客户端入口可达的字段生成。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { statusLinePreview } from '../packages/tui/src/components/status.ts'
import { STATUS_LINE_DEFAULT } from '../packages/tui/src/boards/settings/config.ts'
import { COMPANION_PATH, NATIVE_PROTOCOL, NEARBY_PAIR_PATH, WIRE_MESSAGE_BUDGET_BYTES } from '../packages/protocol/src/index.ts'

const entry = resolve(import.meta.dir, '../packages/protocol/src/index.ts')
const output = resolve(import.meta.dir, '../apps/apple/MagicKit/Sources/MagicKit/Generated/Protocol.generated.swift')
const program = ts.createProgram([entry], {
  target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true, strict: true, noEmit: true, types: [],
})
const checker = program.getTypeChecker()
const symbols = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(entry)!)!)
const declarations = new Map<string, string>()
const conformances = 'Codable, Hashable, Sendable'
const upper = (s: string) => s[0]!.toUpperCase() + s.slice(1)
const camel = (s: string) => s.replace(/[._-](\w)/g, (_, c: string) => c.toUpperCase())
const identifier = (s: string) => /^(protocol|default|continue|operator)$/.test(s) ? '`' + s + '`' : s
const lines = (values: string[]) => values.join('\n')

function declare(name: string, definition: string) {
  if (declarations.has(name) && declarations.get(name) !== definition) throw new Error('同名类型冲突 ' + name)
  declarations.set(name, definition)
  return name
}

function swift(type: ts.Type, hint: string): string {
  if (type.flags & ts.TypeFlags.String) return 'String'
  if (type.flags & ts.TypeFlags.NumberLike) return 'Double'
  if (type.flags & ts.TypeFlags.BooleanLike) return 'Bool'
  if (type.flags & ts.TypeFlags.Unknown) return 'JSONValue'
  if (checker.isArrayType(type)) return '[' + swift(type.getNumberIndexType()!, hint) + ']'
  const value = type.getStringIndexType()
  if (value) return '[String: ' + swift(value, hint + 'Value') + ']'

  const name = type.aliasSymbol && !type.aliasTypeArguments ? type.aliasSymbol.name : hint
  const variants = type.isUnion() ? type.types : [type]
  if (variants.every(t => t.isStringLiteral())) {
    const cases = variants.map(t => '    case ' + identifier(camel(t.value)) + ' = ' + JSON.stringify(t.value))
    return declare(name, lines(['public enum ' + name + ': String, CaseIterable, ' + conformances + ' {', ...cases, '}']))
  }
  if (type.isUnion()) {
    if (variants.some(t => t.flags & ts.TypeFlags.Null)) return swift(checker.getNonNullableType(type), hint) + '?'
    return union(name, variants)
  }
  if (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) return record(name, type, [])
  throw new Error(hint + ' 尚不支持 ' + checker.typeToString(type))
}

function record(name: string, type: ts.Type, tags: string[]) {
  const fields = type.getProperties().filter(p => !tags.includes(p.name)).map(p => {
    const raw = checker.getTypeOfSymbol(p)
    const nullable = raw.isUnion() && raw.types.some(t => t.flags & ts.TypeFlags.Null)
    const optional = !!(p.flags & ts.SymbolFlags.Optional)
    const base = checker.getNonNullableType(raw)
    const key = identifier(p.name)
    const field = swift(base, name + upper(p.name)) + (nullable ? '?' : '')
    const signature = key + ': ' + field + (optional ? '?' : '')
    const initial = optional ? ' = nil' : base.isStringLiteral() ? ' = .' + camel(base.value) : ''
    return { key, field, signature, initial, optional, nullable }
  })
  const code = [
    'public struct ' + name + ': ' + conformances + ' {',
    ...fields.map(f => '    public var ' + f.signature),
    '    public init(' + fields.map(f => f.signature + f.initial).join(', ') + ') {',
    ...fields.map(({ key }) => '        self.' + key + ' = ' + key),
    '    }',
  ]
  // Swift 合成的 encodeIfPresent 会省掉 nil；设置补丁要区分缺席与显式 null。
  if (fields.some(f => f.nullable)) {
    code.push(
      '    private enum CodingKeys: String, CodingKey { case ' + fields.map(f => f.key).join(', ') + ' }',
      '    public init(from decoder: Decoder) throws {',
      '        let c = try decoder.container(keyedBy: CodingKeys.self)',
      ...fields.map(({ key, optional, nullable, field }) => {
        const decode = 'try c.decode' + (optional && !nullable ? 'IfPresent' : '') + '(' + field + '.self, forKey: .' + key + ')'
        return '        self.' + key + ' = ' + (optional && nullable ? 'c.contains(.' + key + ') ? .some(' + decode + ') : nil' : decode)
      }),
      '    }',
      '    public func encode(to encoder: Encoder) throws {',
      '        var c = encoder.container(keyedBy: CodingKeys.self)',
      ...fields.map(({ key, optional }) => '        try c.encode' + (optional ? 'IfPresent' : '') +
        '(self.' + key + ', forKey: .' + key + ')'),
      '    }',
    )
  }
  return declare(name, lines([...code, '}']))
}

// 判别字段位于对象本身；Swift 的默认关联值编码会额外包一层 case 名。
function union(name: string, variants: readonly ts.Type[], tags: string[] = []): string {
  const key = ['t', 'type', 'kind', 'action', 'mode', 'status'].find(k =>
    !tags.includes(k) && variants.every(t => {
      const p = t.getProperty(k)
      return p && checker.getTypeOfSymbol(p).isStringLiteral()
    }))
  if (!key) return untagged(name, variants)
  const groups = Map.groupBy(variants, t => (checker.getTypeOfSymbol(t.getProperty(key)!) as ts.StringLiteralType).value)
  const cases = Array.from(groups, ([tag, types]) => {
    const t = types[0]!
    const path = [...tags, key]
    const child = name + upper(camel(tag))
    const payload = types.length > 1 ? union(child, types, path)
      : t.getProperties().some(p => !path.includes(p.name)) ? record(t.aliasSymbol?.name ?? child, t, path) : undefined
    return { tag: JSON.stringify(tag), label: identifier(camel(tag)), payload, request: !!t.getProperty('request') }
  })
  const code = [
    'public enum ' + name + ': ' + conformances + ' {',
    ...cases.map(c => '    case ' + c.label + (c.payload ? '(' + c.payload + ')' : '')),
    '    private enum Tag: String, CodingKey { case ' + key + ' }',
    '    public init(from decoder: Decoder) throws {',
    '        let c = try decoder.container(keyedBy: Tag.self)',
    '        switch try c.decode(String.self, forKey: .' + key + ') {',
    ...cases.map(c => '        case ' + c.tag + ': self = .' + c.label + (c.payload ? '(try ' + c.payload + '(from: decoder))' : '')),
    '        default: throw DecodingError.dataCorruptedError(forKey: .' + key + ', in: c, debugDescription: "' + name + '")',
    '        }',
    '    }',
    '    public func encode(to encoder: Encoder) throws {',
    '        var c = encoder.container(keyedBy: Tag.self)',
    '        switch self {',
    ...cases.flatMap(c => [
      '        case .' + c.label + (c.payload ? '(let payload)' : '') + ':',
      '            try c.encode(' + c.tag + ', forKey: .' + key + ')',
      ...(c.payload ? ['            try payload.encode(to: encoder)'] : []),
    ]),
    '        }',
    '    }',
  ]
  if (key === 't') {
    code.push(
      '    public var request: String? {',
      '        switch self {',
      ...cases.map(c => '        case .' + c.label + (c.request ? '(let payload): payload.request' : ': nil')),
      '        }',
      '    }',
    )
  }
  return declare(name, lines([...code, '}']))
}

// 无公共标签的联合（命令行/HTTP MCP、文本/结构化邀请）由自身必填字段区分。
function untagged(name: string, variants: readonly ts.Type[]) {
  const cases = variants.map(t => {
    const type = swift(t, name + 'Value')
    return { type, label: type[0]!.toLowerCase() + type.slice(1) }
  })
  return declare(name, lines([
    'public enum ' + name + ': ' + conformances + ' {',
    ...cases.map(c => '    case ' + c.label + '(' + c.type + ')'),
    '    public init(from decoder: Decoder) throws {',
    ...cases.slice(0, -1).map(c => '        if let value = try? ' + c.type + '(from: decoder) { self = .' + c.label + '(value); return }'),
    '        self = .' + cases.at(-1)!.label + '(try ' + cases.at(-1)!.type + '(from: decoder))',
    '    }',
    '    public func encode(to encoder: Encoder) throws {',
    '        switch self {',
    ...cases.map(c => '        case .' + c.label + '(let value): try value.encode(to: encoder)'),
    '        }',
    '    }',
    '}',
  ]))
}

for (const name of ['CompanionRequest', 'CompanionResponse', 'HostDiscovery', 'CompanionInvite']) {
  const symbol = symbols.find(s => s.name === name)!
  swift(checker.getDeclaredTypeOfSymbol(symbol), name)
}

const source = [
  '// 由 bun scripts/codegen-swift-protocol.ts 从 @magic/protocol 生成。',
  'let WIRE_MESSAGE_BUDGET_BYTES = ' + WIRE_MESSAGE_BUDGET_BYTES,
  'public let NATIVE_PROTOCOL: Double = ' + NATIVE_PROTOCOL +
    '\npublic let COMPANION_PATH = ' + JSON.stringify(COMPANION_PATH) +
    '\npublic let NEARBY_PAIR_PATH = ' + JSON.stringify(NEARBY_PAIR_PATH),
  ...declarations.values(),
].join('\n\n') + '\n'
const sample = statusLinePreview()
const preview = lines([
  '// 由 bun scripts/codegen-swift-protocol.ts 从 TUI 生成。',
  'import MagicKit',
  '',
  'enum TerminalStatusSample {',
  '    static let defaults: [StatusLineCell] = [' + STATUS_LINE_DEFAULT.map(c => '.' + c).join(', ') + ']',
  '    static let heading = ' + JSON.stringify(sample.heading),
  '    static let columns = ' + sample.columns,
  '    static let cells: [(kind: StatusLineCell, text: String, columns: Int)] = [',
  ...sample.cells.map(c => '        (.' + c.kind + ', ' + JSON.stringify(c.text) + ', ' + c.columns + '),'),
  '    ]',
  '}',
  '',
])
for (const [path, content] of [
  [output, source],
  [resolve(import.meta.dir, '../apps/apple/MagicCode/Settings/TerminalStatusSample.generated.swift'), preview],
] as const) {
  if (process.argv.includes('--check')) {
    if (readFileSync(path, 'utf8') !== content) throw new Error(path + ' 已漂移，请运行 bun scripts/codegen-swift-protocol.ts')
  } else {
    writeFileSync(path, content)
  }
}
