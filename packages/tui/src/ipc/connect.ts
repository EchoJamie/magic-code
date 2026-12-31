import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  CLUSTER_DEFAULT_HOST,
  CLUSTER_DEFAULT_PORT,
  NATIVE_PROTOCOL,
  SOFTWARE_BUILD,
  SOFTWARE_FULL_VERSION,
  SOFTWARE_VERSION,
  encodeClusterInvite,
  formatSoftwareVersion,
  isClusterProjection,
  resolveMagicHome,
  type ClusterAction,
  type ClusterProjection,
  type DiagnosticsChange,
  type EngineResult,
  type HostDiscovery,
  type MagicHome,
  type NativeResponse,
  type ServiceIdentity,
} from '@magic/protocol'
import { connectManager, executionEnvironment, type ConnectOptions, type ManagerClient } from './client.ts'
import {
  assertHostIdentity,
  bundledSiblingEngine,
  componentDirectory,
  locateHost,
  normalizeDataDir,
  readEngineDiscoveryRecord,
  readHostDiscovery,
  runPathsOf,
  selectedHostMagic,
  selectedParent,
  softwareSource,
  type HostLocation,
  type HostLocationOptions,
} from './discovery.ts'
import { linkOf, socketHandlers, type Link } from './link.ts'

export type AppConnectionOptions = Omit<HostLocationOptions, 'home'> & {
  readonly home?: string
  readonly diagnostics?: DiagnosticsChange
  readonly intent?: 'observe' | 'open'
  readonly expectedInstance?: Pick<HostDiscovery, 'base'>
  readonly connect?: ConnectOptions
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly control?: (action: 'status' | 'start' | 'stop') => Promise<EngineResult>
}

export type AppConnection = {
  readonly client: ManagerClient
  readonly discovery: HostDiscovery
  readonly magic: MagicHome
}

export type EngineDoctorOptions = Omit<HostLocationOptions, 'home'> & {
  readonly home?: string
  readonly cwd?: string
  readonly workspace?: string
  readonly json?: boolean
  readonly env?: Readonly<Record<string, string | undefined>>
}

export type EngineInsightsOptions = Omit<HostLocationOptions, 'home'> & {
  readonly home?: string
  readonly cwd?: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
}

export type ClusterActionOutcomeView = {
  readonly ok: boolean
  readonly projection: ClusterProjection
  readonly encodedInvite?: string
  readonly nodeId?: string
  readonly error?: string
}

export type ClusterObserverHandle = {
  readonly identity: ServiceIdentity
  current(): ClusterProjection
  refresh(): Promise<ClusterProjection>
  subscribe(listener: (projection: ClusterProjection) => void): () => void
  applyAction(action: ClusterAction): Promise<ClusterActionOutcomeView>
  onClose(listener: () => void): () => void
  close(): void
}

export type ClusterClientPort = {
  current(): ClusterProjection | undefined
  subscribe(listener: (projection: ClusterProjection) => void): () => void
  refresh(): Promise<ClusterProjection>
  applyAction(action: ClusterAction): Promise<ClusterActionOutcomeView>
  running(): boolean
  close(): void
}

export type StandaloneClusterOptions = {
  readonly timeoutMs?: number
  readonly enginePath?: string
  readonly standalone?: boolean
  readonly env?: Readonly<Record<string, string | undefined>>
}

const DEFAULT_CLUSTER_PROJECTION: ClusterProjection = {
  listen: {
    enabled: false,
    host: CLUSTER_DEFAULT_HOST,
    port: CLUSTER_DEFAULT_PORT,
  },
  listening: false,
  peers: [],
}

function engineCommandArgs(location: Pick<HostLocation, 'source'>): string[] {
  return location.source.endsWith('.ts') && !Bun.isStandaloneExecutable
    ? [process.execPath, location.source]
    : [location.source]
}

/** 调用独立 Engine 的服务控制入口（status/start/stop）。 */
export async function controlEngine(
  action: 'status' | 'start' | 'stop',
  options: HostLocationOptions & { readonly env?: Readonly<Record<string, string | undefined>>; readonly cwd?: string },
): Promise<EngineResult> {
  const location = locateHost(options)
  const env = options.env ?? process.env
  const rawMagicHome = env.MAGIC_HOME?.trim()
  const requestedBase = rawMagicHome
    ? resolve(options.cwd ?? process.cwd(), resolveMagicHome({ ...env, MAGIC_HOME: rawMagicHome }, location.home).base)
    : undefined
  const args = engineCommandArgs(location)
  args.push('service', action, '--home', location.home, '--request', crypto.randomUUID())
  if (requestedBase) args.push('--base', requestedBase)
  const child = Bun.spawn(args, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', detached: true })
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  let result: EngineResult
  try {
    result = JSON.parse(output) as EngineResult
  } catch {
    throw new Error(errors.trim() || 'Engine 控制入口未返回有效结果')
  }
  if (code !== 0 && !result.base) throw new Error(result.error ?? (errors.trim() || 'Engine 控制失败'))
  return result
}

/** 主动或重连接入本地 Engine；诊断变更经 hello 帧递交，拒绝时抛出 Error。 */
export async function connectApp(options: AppConnectionOptions = {}): Promise<AppConnection> {
  const location = locateHost({ ...options, home: options.home ?? homedir() })
  const control = options.control ?? ((action) => controlEngine(action, { ...options, home: location.home }))
  const env = options.env ?? process.env
  const cwd = options.connect?.cwd ?? process.cwd()

  const attach = async (discovery: HostDiscovery): Promise<AppConnection | undefined> => {
    if (options.expectedInstance && normalizeDataDir(options.expectedInstance.base) !== normalizeDataDir(discovery.base)) {
      throw new Error('数据实例已改变，请明确切回原实例后重连')
    }
    const magic = selectedHostMagic(discovery, { home: location.home, cwd, env })
    const attachEnv = options.intent === 'open' ? executionEnvironment(env) : undefined
    const isRemoteOrResume = options.connect?.nodeId !== undefined || options.connect?.session !== undefined
    const timeoutMs = options.timeoutMs ?? options.connect?.timeoutMs ?? (isRemoteOrResume ? 15_000 : 1500)
    const diagnostics = options.diagnostics ?? options.connect?.diagnostics
    const client = await connectManager(discovery.socket, {
      ...options.connect,
      expectedIdentity: discovery,
      environment: attachEnv,
      ...(diagnostics === undefined ? {} : { diagnostics }),
      timeoutMs,
    })
    if (!client) return undefined
    return { client, discovery, magic }
  }

  const found = readHostDiscovery(location)
  if (found) {
    const existing = await attach(found)
    if (existing) return existing
  }

  const selected = await control('status')
  const rawMagicHome = env.MAGIC_HOME?.trim()
  const explicit = rawMagicHome
    ? resolve(cwd, resolveMagicHome({ ...env, MAGIC_HOME: rawMagicHome }, location.home).base)
    : undefined
  if (explicit !== undefined && normalizeDataDir(explicit) !== normalizeDataDir(selected.base)) {
    throw new Error(`数据实例不匹配：终端=${explicit}；当前选择=${selected.base}`)
  }
  if (options.expectedInstance && normalizeDataDir(options.expectedInstance.base) !== normalizeDataDir(selected.base)) {
    throw new Error('数据实例已改变，请明确切回原实例后重连')
  }
  const current = selected.state === 'ready' || options.intent !== 'open' ? selected : await control('start')
  const discovery = current.record
  if (current.state !== 'ready' || !discovery) {
    throw new Error(current.error ?? `Magic Engine ${current.state}；刷新与重连不会启动它`)
  }
  if (discovery.protocol !== NATIVE_PROTOCOL) throw new Error('Engine 协议不兼容')
  const connected = await attach(discovery)
  if (!connected) throw new Error('Magic Engine 控制连接不可达')
  return connected
}

export function reopenApp(options: Omit<AppConnectionOptions, 'intent'> = {}): Promise<AppConnection> {
  return connectApp({ ...options, intent: 'open' })
}

async function resolveVerifiedEngine(
  options: Omit<HostLocationOptions, 'home'> & {
    readonly home?: string
    readonly env?: Readonly<Record<string, string | undefined>>
  },
): Promise<{ readonly home: string; readonly baseCmd: readonly string[]; readonly env: Readonly<Record<string, string | undefined>> }> {
  const home = options.home ?? homedir()
  const fallbackEngine = options.enginePath === undefined ? bundledSiblingEngine(home) : undefined
  const location = locateHost({
    ...options,
    home,
    ...(fallbackEngine === undefined ? {} : { enginePath: fallbackEngine }),
  })
  const baseCmd = engineCommandArgs(location)
  const env = options.env ?? process.env

  const versionProc = Bun.spawn([...baseCmd, '--version', '--json'], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  })
  const [versionOut, versionErr, versionCode] = await Promise.all([
    new Response(versionProc.stdout).text(),
    new Response(versionProc.stderr).text(),
    versionProc.exited,
  ])
  if (versionCode !== 0) {
    throw new Error(`无法检查 Magic Engine 版本：${versionErr.trim() || `退出码 ${versionCode}`}`)
  }

  let versionInfo: { readonly component?: unknown; readonly version?: unknown; readonly build?: unknown; readonly protocol?: unknown }
  try {
    versionInfo = JSON.parse(versionOut) as typeof versionInfo
  } catch {
    throw new Error(`Magic Engine 版本输出无效：${versionOut.trim() || '空输出'}`)
  }
  if (versionInfo.component !== 'engine') {
    throw new Error(`选定可执行组件不是 Magic Engine（component=${String(versionInfo.component)}）`)
  }
  const engineBuild = typeof versionInfo.build === 'string' ? versionInfo.build.trim() : ''
  if (
    versionInfo.protocol !== NATIVE_PROTOCOL ||
    versionInfo.version !== SOFTWARE_VERSION ||
    engineBuild !== SOFTWARE_BUILD
  ) {
    const cliLabel = formatSoftwareVersion({ version: SOFTWARE_VERSION, build: SOFTWARE_BUILD }, 'standard', { devFallback: true })
    const engineLabel = formatSoftwareVersion({ version: String(versionInfo.version), build: engineBuild }, 'standard')
    throw new Error(
      `Magic Engine 版本或协议不匹配：CLI=${cliLabel} (protocol ${NATIVE_PROTOCOL})，` +
        `Engine=${engineLabel} (protocol ${String(versionInfo.protocol)})；请重新安装或升级组件`,
    )
  }

  return { home, baseCmd, env }
}

/** 核验 Engine 版本协议后，透传参数调用 `magic-engine doctor` 并返回退出码。 */
export async function runEngineDoctor(options: EngineDoctorOptions = {}): Promise<number> {
  const { home, baseCmd, env } = await resolveVerifiedEngine(options)

  const doctorArgs = [
    'doctor',
    '--home',
    home,
    '--cwd',
    options.cwd ?? process.cwd(),
    ...(options.workspace === undefined ? [] : ['--workspace', options.workspace]),
    ...(options.json === true ? ['--json'] : []),
  ]
  const doctorProc = Bun.spawn([...baseCmd, ...doctorArgs], {
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    env,
  })
  return doctorProc.exited
}

/** 核验 Engine 版本协议后，透传参数调用 `magic-engine insights` 并返回退出码。 */
export async function runEngineInsights(options: EngineInsightsOptions): Promise<number> {
  const { home, baseCmd, env } = await resolveVerifiedEngine(options)
  const [subcommand, ...rest] = options.args
  if (subcommand === undefined || subcommand === '') {
    throw new Error('insights 缺少子命令（overview / trace / entry）')
  }
  const insightsArgs = [
    'insights',
    subcommand,
    '--home',
    home,
    '--cwd',
    options.cwd ?? process.cwd(),
    ...rest,
  ]
  const insightsProc = Bun.spawn([...baseCmd, ...insightsArgs], {
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    env,
  })
  return insightsProc.exited
}

/** 解析集群操作的目标 `MagicHome`。 */
export function resolveClusterMagicHome(
  options: {
    readonly home?: string
    readonly parent?: string
    readonly env?: Readonly<Record<string, string | undefined>>
  } = {},
): MagicHome {
  const rawHome = options.home ?? homedir()
  if (!isAbsolute(rawHome)) throw new Error('Engine --home 必须是绝对路径')
  const home = normalizeDataDir(rawHome)
  let parent: string
  if (options.parent !== undefined) {
    if (!isAbsolute(options.parent)) throw new Error('Engine --parent 必须是绝对路径')
    parent = normalizeDataDir(options.parent)
  } else {
    const envParent = options.env?.MAGIC_HOME?.trim()
    parent = envParent ? envParent : selectedParent(home)
  }
  const resolved = resolveMagicHome({ MAGIC_HOME: parent }, home)
  return { home: resolved.home, base: normalizeDataDir(resolved.base) }
}

function observerTargetOf(
  magic: MagicHome,
  options: StandaloneClusterOptions = {},
): { readonly socket: string; readonly source: string } {
  const discovery = join(componentDirectory(magic.home), 'runtime', 'host.json')
  try {
    const found = readEngineDiscoveryRecord(discovery)
    if (found && normalizeDataDir(found.base) === normalizeDataDir(magic.base)) {
      return { socket: found.socket, source: found.source }
    }
  } catch {}
  let source: string
  try {
    source = locateHost({
      home: magic.home,
      ...(options.enginePath === undefined ? {} : { enginePath: options.enginePath }),
      ...(options.standalone === undefined ? {} : { standalone: options.standalone }),
    }).source
  } catch {
    source = softwareSource()
  }
  return {
    socket: runPathsOf(magic, tmpdir()).socket,
    source,
  }
}

/** 仅连接到已运行的本地 Engine 观察通道；不启动 Engine，也不创建会话。 */
export async function connectClusterObserver(
  magic: MagicHome,
  options: StandaloneClusterOptions = {},
): Promise<ClusterObserverHandle | undefined> {
  const timeoutMs = options.timeoutMs ?? 1500
  const target = observerTargetOf(magic, options)
  let socket: Awaited<ReturnType<typeof Bun.connect>>
  try {
    socket = await Bun.connect({ unix: target.socket, socket: socketHandlers() })
  } catch {
    return undefined
  }
  const link: Link = linkOf(socket)
  const subscribers = new Set<(projection: ClusterProjection) => void>()
  const closeListeners = new Set<() => void>()
  const pendingActions = new Map<
    string,
    {
      readonly resolve: (value: ClusterActionOutcomeView) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()
  const pendingRefreshes = new Set<(projection: ClusterProjection) => void>()

  let latestProjection: ClusterProjection = DEFAULT_CLUSTER_PROJECTION
  let welcomeTimer: ReturnType<typeof setTimeout> | undefined

  const welcomed = await new Promise<{ readonly identity: ServiceIdentity } | undefined>((resolvePromise) => {
    let settled = false
    const finish = (value: { readonly identity: ServiceIdentity } | undefined) => {
      if (settled) return
      settled = true
      if (welcomeTimer !== undefined) {
        clearTimeout(welcomeTimer)
        welcomeTimer = undefined
      }
      resolvePromise(value)
    }

    welcomeTimer = setTimeout(() => {
      link.close()
      finish(undefined)
    }, timeoutMs)

    link.onClose(() => {
      finish(undefined)
      for (const [reqId, pending] of pendingActions) {
        clearTimeout(pending.timer)
        pendingActions.delete(reqId)
        pending.resolve({
          ok: false,
          projection: latestProjection,
          error: 'Magic Engine 连接已断开',
        })
      }
      for (const resolveRefresh of pendingRefreshes) {
        resolveRefresh(latestProjection)
      }
      pendingRefreshes.clear()
      for (const listener of [...closeListeners]) listener()
    })

    link.onMessage((raw) => {
      const msg = raw as NativeResponse
      if (msg.t === 'native.welcome') {
        try {
          assertHostIdentity(msg.identity, { source: target.source, base: magic.base })
        } catch {
          link.close()
          finish(undefined)
          return
        }
        latestProjection = msg.projection.cluster ?? DEFAULT_CLUSTER_PROJECTION
        finish({ identity: msg.identity })
        return
      }
      if (msg.t === 'native.error') {
        if (!settled) {
          link.close()
          finish(undefined)
        }
        return
      }
      if (msg.t === 'native.projection') {
        if (msg.projection.cluster !== undefined) {
          latestProjection = msg.projection.cluster
          for (const listener of [...subscribers]) listener(latestProjection)
          for (const resolveRefresh of [...pendingRefreshes]) {
            pendingRefreshes.delete(resolveRefresh)
            resolveRefresh(latestProjection)
          }
        }
        return
      }
      if (msg.t === 'native.cluster.result') {
        latestProjection = msg.projection
        const pending = pendingActions.get(msg.request)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          pendingActions.delete(msg.request)
          pending.resolve({
            ok: msg.ok,
            projection: msg.projection,
            ...(msg.encodedInvite === undefined ? {} : { encodedInvite: msg.encodedInvite }),
            ...(msg.nodeId === undefined ? {} : { nodeId: msg.nodeId }),
            ...(msg.error === undefined ? {} : { error: msg.error }),
          })
        }
        for (const listener of [...subscribers]) listener(latestProjection)
      }
    })

    link.send({
      t: 'hello',
      role: 'observer',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_FULL_VERSION,
      source: target.source,
      base: magic.base,
    })
  })

  if (welcomed === undefined) {
    return undefined
  }

  return {
    identity: welcomed.identity,
    current: () => latestProjection,
    refresh: () => {
      if (link.closed) return Promise.resolve(latestProjection)
      return new Promise<ClusterProjection>((resolvePromise) => {
        const timer = setTimeout(() => {
          pendingRefreshes.delete(onResolve)
          resolvePromise(latestProjection)
        }, 1500)
        const onResolve = (projection: ClusterProjection) => {
          clearTimeout(timer)
          resolvePromise(projection)
        }
        pendingRefreshes.add(onResolve)
        link.send({ t: 'native.refresh' })
      })
    },
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
    applyAction(action) {
      if (link.closed) {
        return Promise.resolve({
          ok: false,
          projection: latestProjection,
          error: 'Magic Engine 连接已断开',
        })
      }
      const request = crypto.randomUUID()
      return new Promise<ClusterActionOutcomeView>((resolvePromise) => {
        const timer = setTimeout(() => {
          pendingActions.delete(request)
          resolvePromise({
            ok: false,
            projection: latestProjection,
            error: '集群操作超时',
          })
        }, 15_000)
        pendingActions.set(request, { resolve: resolvePromise, timer })
        link.send({
          t: 'native.cluster.action',
          request,
          serviceInstance: welcomed.identity.serviceInstance,
          action,
        })
      })
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    close() {
      link.close()
    },
  }
}

function parentOfMagic(magic: MagicHome): string {
  return basename(magic.base) === '.magic' ? dirname(magic.base) : magic.base
}

function offlineClusterArgs(action: ClusterAction): { readonly args: readonly string[]; readonly stdin?: string } | undefined {
  switch (action.type) {
    case 'companion.issue':
      return { args: ['issue-companion', '--endpoint', action.endpoint, '--label', action.name] }
    case 'companion.revoke':
      return { args: ['revoke-companion', action.id] }
    case 'listen.set':
      return {
        args: [
          action.enabled ? 'enable' : 'disable',
          ...(action.host === undefined ? [] : ['--host', action.host]),
          ...(action.port === undefined ? [] : ['--port', String(action.port)]),
        ],
      }
    case 'invite.export':
      return {
        args: ['export', ...(action.suggestedEndpoint === undefined ? [] : ['--endpoint', action.suggestedEndpoint])],
      }
    case 'invite.import':
      return {
        args: [
          'add',
          '--stdin',
          ...(action.endpoint === undefined ? [] : ['--endpoint', action.endpoint]),
          ...(action.label === undefined ? [] : ['--label', action.label]),
        ],
        stdin: typeof action.invite === 'string' ? action.invite : encodeClusterInvite(action.invite),
      }
    case 'peer.endpoint':
      return {
        args: [
          'edit',
          action.nodeId,
          '--endpoint',
          action.endpoint,
          ...(action.label === undefined ? [] : ['--label', action.label]),
        ],
      }
    case 'peer.enabled':
      return {
        args: [action.enabled ? 'resume' : 'pause', action.nodeId],
      }
    case 'peer.remove':
      return {
        args: ['remove', action.nodeId],
      }
    case 'pairing.reset':
      return {
        args: ['reset-pairing'],
      }
    case 'reconnect':
      return {
        args: ['reconnect', ...(action.nodeId === undefined ? [] : [action.nodeId])],
      }
    case 'nearby.configure':
    case 'nearby.approve':
    case 'nearby.reject':
      return undefined
  }
}

async function runOfflineClusterCli(
  magic: MagicHome,
  subArgs: readonly string[],
  fallback: () => ClusterProjection,
  options: StandaloneClusterOptions = {},
  stdinText?: string,
): Promise<ClusterActionOutcomeView> {
  try {
    const location = locateHost({
      home: magic.home,
      ...(options.enginePath === undefined ? {} : { enginePath: options.enginePath }),
      ...(options.standalone === undefined ? {} : { standalone: options.standalone }),
    })
    const parent = parentOfMagic(magic)
    const cmd = [...engineCommandArgs(location), 'cluster', ...subArgs, '--home', magic.home, '--parent', parent]
    const proc = Bun.spawn(cmd, {
      stdin: stdinText === undefined ? 'ignore' : new TextEncoder().encode(stdinText),
      stdout: 'pipe',
      stderr: 'pipe',
      env: options.env ?? process.env,
    })
    const [stdoutText, stderrText] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const parsed = JSON.parse(stdoutText) as {
      readonly ok?: unknown
      readonly cluster?: unknown
      readonly invite?: unknown
      readonly nodeId?: unknown
      readonly error?: unknown
    }
    const ok = parsed.ok === true
    const projection = isClusterProjection(parsed.cluster) ? parsed.cluster : fallback()
    return {
      ok,
      projection,
      ...(typeof parsed.invite === 'string' ? { encodedInvite: parsed.invite } : {}),
      ...(typeof parsed.nodeId === 'string' ? { nodeId: parsed.nodeId } : {}),
      ...(typeof parsed.error === 'string'
        ? { error: parsed.error }
        : ok
          ? {}
          : { error: stderrText.trim() || '集群命令执行失败' }),
    }
  } catch (error) {
    return {
      ok: false,
      projection: fallback(),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 构造独立集群端口：在线经 Unix Socket observer，离线调用 `magic-engine cluster`。 */
export async function createStandaloneClusterPort(
  magic: MagicHome,
  options: StandaloneClusterOptions = {},
): Promise<ClusterClientPort> {
  const subscribers = new Set<(projection: ClusterProjection) => void>()
  let closed = false
  let observer = await connectClusterObserver(magic, options)
  let latest: ClusterProjection = DEFAULT_CLUSTER_PROJECTION

  const fallback = (): ClusterProjection => latest

  if (observer !== undefined) {
    latest = observer.current()
  } else {
    const initial = await runOfflineClusterCli(magic, ['status'], fallback, options)
    latest = initial.projection
  }

  const emit = (projection: ClusterProjection) => {
    latest = projection
    for (const listener of [...subscribers]) listener(projection)
  }

  let unsubscribeObserver: (() => void) | undefined
  let unsubscribeClose: (() => void) | undefined

  if (observer !== undefined) {
    unsubscribeObserver = observer.subscribe(emit)
    unsubscribeClose = observer.onClose(() => {
      observer = undefined
      unsubscribeObserver?.()
      unsubscribeClose?.()
      if (closed) return
      void runOfflineClusterCli(magic, ['status'], fallback, options).then((res) => {
        if (!closed && observer === undefined) emit(res.projection)
      })
    })
  }

  return {
    current: () => latest,
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
    async refresh() {
      if (observer !== undefined) {
        const next = await observer.refresh()
        emit(next)
        return next
      }
      const res = await runOfflineClusterCli(magic, ['status'], fallback, options)
      emit(res.projection)
      return res.projection
    },
    async applyAction(action) {
      if (observer !== undefined) {
        const res = await observer.applyAction(action)
        emit(res.projection)
        return res
      }
      const mapped = offlineClusterArgs(action)
      if (mapped === undefined) {
        return {
          ok: false,
          projection: fallback(),
          error: 'Magic Engine 未运行，无法管理近场配对',
        }
      }
      const res = await runOfflineClusterCli(magic, mapped.args, fallback, options, mapped.stdin)
      emit(res.projection)
      return res
    },
    running: () => observer !== undefined,
    close() {
      closed = true
      unsubscribeObserver?.()
      unsubscribeClose?.()
      observer?.close()
      observer = undefined
      subscribers.clear()
    },
  }
}
