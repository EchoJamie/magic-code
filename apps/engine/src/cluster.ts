import { isClusterNodeId, isClusterPort, parseClusterEndpoint, type ClusterAction } from '@magic/protocol'
import {
  applyOfflineClusterAction,
  connectClusterObserver,
  readOfflineClusterProjection,
  resolveClusterMagicHome,
  type ClusterActionOutcomeView,
} from '@magic/engine'

const CLUSTER_USAGE =
  '用法：magic-engine cluster <status|enable|disable|port|export|add|edit|pause|resume|remove|reconnect|reset-pairing|issue-companion|revoke-companion> [选项]'

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY === true) {
    throw new Error('add --stdin 需要通过标准输入提供邀请码（请勿在命令行参数传递邀请码）')
  }
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

type ParsedClusterArgs = {
  readonly subcommand: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string>>
  readonly booleans: ReadonlySet<string>
}

function parseClusterArgs(argv: readonly string[]): ParsedClusterArgs {
  const subcommand = argv[0]
  if (!subcommand || subcommand.startsWith('-')) {
    throw new Error(CLUSTER_USAGE)
  }

  const valueFlags = new Set(['--home', '--parent', '--host', '--port', '--endpoint', '--label'])
  const boolFlags = new Set(['--stdin'])
  const positionals: string[] = []
  const flags: Record<string, string> = {}
  const booleans = new Set<string>()

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token === '--invite') {
      throw new Error('为避免凭据泄露在进程参数中，请改用 --stdin 从标准输入传入邀请码')
    }
    if (boolFlags.has(token)) {
      booleans.add(token)
      continue
    }
    if (valueFlags.has(token)) {
      const value = argv[i + 1]
      if (value === undefined || flags[token] !== undefined) {
        throw new Error(`参数无效或缺少值：${token}`)
      }
      flags[token] = value
      i += 1
      continue
    }
    if (token.startsWith('-')) {
      throw new Error(`未知集群参数：${token}`)
    }
    positionals.push(token)
  }

  return { subcommand, positionals, flags, booleans }
}

function parsePortValue(raw: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`端口号无效：${raw}`)
  const port = Number(raw)
  if (!isClusterPort(port)) throw new Error(`端口号必须在 1..65535 之间：${raw}`)
  return port
}

export async function runClusterCommand(
  argv: readonly string[],
  deps: {
    readonly readStdin?: () => Promise<string>
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly stdout?: (line: string) => void
  } = {},
): Promise<number> {
  const write = deps.stdout ?? ((line: string) => console.log(line))
  try {
  const parsed = parseClusterArgs(argv)
  const magic = resolveClusterMagicHome({
    ...(parsed.flags['--home'] === undefined ? {} : { home: parsed.flags['--home'] }),
    ...(parsed.flags['--parent'] === undefined ? {} : { parent: parsed.flags['--parent'] }),
    env: deps.env ?? process.env,
  })

  const observer = await connectClusterObserver(magic)
  const running = observer !== undefined

  try {
    if (parsed.subcommand === 'status') {
      if (parsed.positionals.length > 0) throw new Error('status 不接受额外位置参数')
      if (observer !== undefined) {
        const cluster = await observer.refresh()
        write(JSON.stringify({ ok: true, running: true, base: magic.base, cluster }))
        return 0
      }
      const offline = readOfflineClusterProjection(magic)
      if (!offline.ok) {
        write(JSON.stringify({ ok: false, running: false, base: magic.base, error: offline.error, cluster: offline.projection }))
        return 1
      }
      write(JSON.stringify({ ok: true, running: false, base: magic.base, cluster: offline.projection }))
      return 0
    }

    let action: ClusterAction
    switch (parsed.subcommand) {
      case 'issue-companion': {
        const endpoint = parsed.flags['--endpoint']
        const name = parsed.flags['--label']
        if (!endpoint || !name) throw new Error('用法：magic-engine cluster issue-companion --endpoint <host:port> --label <name>')
        action = { type: 'companion.issue', endpoint, name }
        break
      }
      case 'revoke-companion': {
        const id = parsed.positionals[0]
        if (!id) throw new Error('用法：magic-engine cluster revoke-companion <id>')
        action = { type: 'companion.revoke', id }
        break
      }
      case 'enable': {
        if (parsed.positionals.length > 0) throw new Error('enable 不接受位置参数')
        const host = parsed.flags['--host']
        const port = parsed.flags['--port'] !== undefined ? parsePortValue(parsed.flags['--port']) : undefined
        action = {
          type: 'listen.set',
          enabled: true,
          ...(host === undefined ? {} : { host }),
          ...(port === undefined ? {} : { port }),
        }
        break
      }
      case 'disable': {
        if (parsed.positionals.length > 0) throw new Error('disable 不接受位置参数')
        const host = parsed.flags['--host']
        const port = parsed.flags['--port'] !== undefined ? parsePortValue(parsed.flags['--port']) : undefined
        action = {
          type: 'listen.set',
          enabled: false,
          ...(host === undefined ? {} : { host }),
          ...(port === undefined ? {} : { port }),
        }
        break
      }
      case 'port': {
        if (parsed.positionals.length !== 1) throw new Error('用法：magic-engine cluster port <1..65535>')
        const port = parsePortValue(parsed.positionals[0]!)
        const currentListen =
          observer !== undefined
            ? observer.current().listen
            : readOfflineClusterProjection(magic).projection.listen
        action = {
          type: 'listen.set',
          enabled: currentListen.enabled,
          host: currentListen.host,
          port,
        }
        break
      }
      case 'export': {
        if (parsed.positionals.length > 0) throw new Error('export 不接受位置参数')
        const endpoint = parsed.flags['--endpoint']
        if (endpoint !== undefined && parseClusterEndpoint(endpoint) === undefined) {
          throw new Error(`建议接入地址格式无效：${endpoint}`)
        }
        action = {
          type: 'invite.export',
          ...(endpoint === undefined ? {} : { suggestedEndpoint: endpoint }),
        }
        break
      }
      case 'add': {
        if (parsed.positionals.length > 0) throw new Error('add 不接受位置参数，请使用 --endpoint / --label / --stdin')
        if (!parsed.booleans.has('--stdin')) {
          throw new Error('add 必须显式指定 --stdin 并通过标准输入传入邀请码')
        }
        const endpoint = parsed.flags['--endpoint']
        if (endpoint !== undefined && parseClusterEndpoint(endpoint) === undefined) {
          throw new Error(`对端地址格式无效：${endpoint}`)
        }
        const rawInvite = (await (deps.readStdin ?? readStdinText)()).trim()
        if (!rawInvite) {
          throw new Error('标准输入未提供有效的集群邀请码')
        }
        action = {
          type: 'invite.import',
          invite: rawInvite,
          ...(endpoint === undefined ? {} : { endpoint }),
          ...(parsed.flags['--label'] === undefined ? {} : { label: parsed.flags['--label'] }),
        }
        break
      }
      case 'edit': {
        if (parsed.positionals.length !== 1 || !isClusterNodeId(parsed.positionals[0])) {
          throw new Error('用法：magic-engine cluster edit <nodeId> --endpoint <host:port> [--label <name>]')
        }
        const endpoint = parsed.flags['--endpoint']
        if (endpoint === undefined || parseClusterEndpoint(endpoint) === undefined) {
          throw new Error('edit 必须指定有效的 --endpoint <host:port>')
        }
        action = {
          type: 'peer.endpoint',
          nodeId: parsed.positionals[0],
          endpoint,
          ...(parsed.flags['--label'] === undefined ? {} : { label: parsed.flags['--label'] }),
        }
        break
      }
      case 'pause': {
        if (parsed.positionals.length !== 1 || !isClusterNodeId(parsed.positionals[0])) {
          throw new Error('用法：magic-engine cluster pause <nodeId>')
        }
        action = { type: 'peer.enabled', nodeId: parsed.positionals[0], enabled: false }
        break
      }
      case 'resume': {
        if (parsed.positionals.length !== 1 || !isClusterNodeId(parsed.positionals[0])) {
          throw new Error('用法：magic-engine cluster resume <nodeId>')
        }
        action = { type: 'peer.enabled', nodeId: parsed.positionals[0], enabled: true }
        break
      }
      case 'remove': {
        if (parsed.positionals.length !== 1 || !isClusterNodeId(parsed.positionals[0])) {
          throw new Error('用法：magic-engine cluster remove <nodeId>')
        }
        action = { type: 'peer.remove', nodeId: parsed.positionals[0] }
        break
      }
      case 'reconnect': {
        if (parsed.positionals.length > 1) {
          throw new Error('用法：magic-engine cluster reconnect [<nodeId>]')
        }
        const nodeId = parsed.positionals[0]
        if (nodeId !== undefined && !isClusterNodeId(nodeId)) {
          throw new Error('节点标识无效')
        }
        action = {
          type: 'reconnect',
          ...(nodeId === undefined ? {} : { nodeId }),
        }
        break
      }
      case 'reset-pairing': {
        if (parsed.positionals.length > 0) throw new Error('reset-pairing 不接受位置参数')
        action = { type: 'pairing.reset' }
        break
      }
      default:
        throw new Error(CLUSTER_USAGE)
    }

    const result: ClusterActionOutcomeView =
      observer !== undefined
        ? await observer.applyAction(action)
        : await applyOfflineClusterAction(magic, action)

    const output: Record<string, unknown> = {
      ok: result.ok,
      running,
      base: magic.base,
      cluster: result.projection,
    }
    if (result.nodeId !== undefined) output['nodeId'] = result.nodeId
    if (result.encodedInvite !== undefined) output['invite'] = result.encodedInvite
    if (parsed.subcommand === 'export' && parsed.flags['--endpoint'] !== undefined) {
      output['suggestedEndpoint'] = parseClusterEndpoint(parsed.flags['--endpoint'])?.endpoint
    }
    if (result.error !== undefined) output['error'] = result.error

    write(JSON.stringify(output))
    return result.ok ? 0 : 1
  } finally {
    observer?.close()
  }
  } catch (error) {
    write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
    return 1
  }
}
