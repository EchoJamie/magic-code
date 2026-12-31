/**
 * 连接态工作配置命令：在管理者（工作侧）统一查询／保存 `config.json`，
 * 不创建会话也不拉起执行者；个人偏好（`preferences.json`）由客户端本机直接读写。
 */
import {
  CONFIG_FILE_NAME,
  type Command,
  type EventDataOf,
  type EventKind,
  type KernelEvent,
  type ModelSelectionRef,
  type SettingsAction,
} from '@magic/protocol'
import { resolveConnection } from '@magic/agent-core'
import { configStamp, effectiveDefaultTier, loadConfig } from '../../state/index.ts'
import { createCachedLoginEnvironment } from '../login-environment.ts'
import { createSettings } from '../../state/settings.ts'
import { createWorkEnvironment } from '../../state/work-environment.ts'
import { modelCatalog, providerCatalog, tierForModel } from '../../state/observation.ts'
import type { ClientConn } from '../connections.ts'
import type {
  ManagerClusterSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type CommandsSettingsContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options' | 'now' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections'>>
  & Readonly<Pick<ManagerClusterSlice, 'gateway'>>
  & Pick<ManagerCommandsCapabilities, 'workerEnvironment'>

type SettingsWorkCommand = Extract<
  Command,
  {
    type:
      | 'web.list'
      | 'web.configure'
      | 'models.search'
      | 'provider.save'
      | 'provider.remove'
      | 'model.configure'
      | 'model.override'
      | 'model.refresh'
  }
>

const SETTINGS_WORK_COMMANDS = new Set<Command['type']>([
  'web.list',
  'web.configure',
  'models.search',
  'provider.save',
  'provider.remove',
  'model.configure',
  'model.override',
  'model.refresh',
])

export function installSettingsCommands(ctx: CommandsSettingsContext): {
  /** 处理工作侧配置命令；返回 `false` 表示不属工作配置路由。 */
  readonly handleSettingsCommand: (conn: ClientConn, command: Command) => boolean
} {
  const { options, now, store } = ctx
  const configPath = `${options.magic.base}/${CONFIG_FILE_NAME}`
  let queue = Promise.resolve()
  const workerEnv = (ctx.workerEnvironment ??= createCachedLoginEnvironment())

  const settingsEnvironmentOf = (conn: ClientConn): Readonly<Record<string, string>> => {
    if (conn.remotePeer !== undefined) return workerEnv()
    if (Object.keys(conn.environment).length > 0) return conn.environment
    if (Object.keys(conn.localEnvironment).length > 0) return conn.localEnvironment
    return workerEnv()
  }

  type EmitGuard = {
    readonly startedRemote: boolean
    readonly startTargetSwitchRev: number
  }

  const captureEmitGuard = (conn: ClientConn): EmitGuard => ({
    startedRemote: conn.remotePeer !== undefined || ctx.gateway?.isRemoteTargeted(conn.id) === true,
    startTargetSwitchRev: ctx.connections?.targetSwitchRevision?.(conn) ?? 0,
  })

  const emitTo = <K extends EventKind>(
    conn: ClientConn,
    session: string,
    kind: K,
    data: EventDataOf[K],
    guard: EmitGuard,
  ): void => {
    if (conn.link.closed) return
    if (!guard.startedRemote && ctx.gateway?.isRemoteTargeted(conn.id) === true) return
    if ((ctx.connections?.targetSwitchRevision?.(conn) ?? 0) !== guard.startTargetSwitchRev) return
    conn.link.send({
      t: 'ev',
      gen: null,
      event: { id: 0, turn: null, at: now(), session, kind, data } as KernelEvent,
    })
  }

  async function resolveSessionSelection(conn: ClientConn): Promise<ModelSelectionRef | undefined> {
    if (conn.selectedSession === null) return undefined
    const saved = (await store.listSessions({ ids: [conn.selectedSession] }))[0]
    if (saved?.model === undefined || saved.modelProvider === undefined) return undefined
    const loaded = loadConfig({ magic: options.magic })
    const providerConfig = loaded.config.providers[saved.modelProvider]
    if (providerConfig === undefined) return undefined
    const resolved = resolveConnection({ providerId: saved.modelProvider, config: providerConfig, env: settingsEnvironmentOf(conn) })
    return {
      choice: saved.modelChoice ?? tierForModel(loaded.config.models, saved.modelProvider, saved.model, loaded.config.defaultTier),
      provider: saved.modelProvider,
      model: saved.model,
      protocol: resolved.config.protocol ?? 'responses',
      endpoint: resolved.baseURL,
    }
  }

  async function execute(conn: ClientConn, command: SettingsWorkCommand, guard: EmitGuard): Promise<void> {
    const session = conn.selectedSession ?? ''
    if (command.type === 'web.list') {
      try {
        const config = loadConfig({ magic: options.magic }).config
        emitTo(conn, session, 'web.state', {
          ...(config.web === undefined ? {} : { provider: config.web.provider }),
          ...(config.models?.cantrip === undefined ? {} : { cantrip: config.models.cantrip }),
          note: '读的是已保存的配置；浏览不发起网页或模型调用',
        }, guard)
      } catch (error) {
        emitTo(conn, session, 'web.state', { note: error instanceof Error ? error.message : String(error) }, guard)
      }
      return
    }

    const network = createWorkEnvironment(settingsEnvironmentOf(conn))
    const settings = createSettings({
      magic: options.magic,
      environment: network.env,
      fetch: network.fetch,
      now,
      ...(options.coding === undefined ? {} : { coding: options.coding }),
    })
    try {
      if (command.type === 'models.search') {
        try {
          emitTo(conn, session, 'models.search', { query: command.query, ...(await settings.searchModelsDev(command.query)) }, guard)
        } catch (error) {
          emitTo(conn, session, 'models.search', {
            query: command.query,
            matches: [],
            note: error instanceof Error ? error.message : String(error),
          }, guard)
        }
        return
      }

      const selection = await resolveSessionSelection(conn).catch(() => undefined)
      let note: string | undefined
      let saved: boolean | undefined
      try {
        let action: SettingsAction
        switch (command.type) {
          case 'provider.save':
          case 'provider.remove':
          case 'model.configure':
          case 'model.override':
            action = command
            break
          case 'web.configure':
            action = {
              type: 'web.configure',
              provider: command.provider,
              ...(command.expectedStamp === undefined ? {} : { expectedStamp: command.expectedStamp }),
            }
            break
          case 'model.refresh': {
            const loaded = loadConfig({ magic: options.magic })
            const tier = conn.switch?.choice ?? effectiveDefaultTier(loaded.config.defaultTier, loaded.config.models)
            const fallbackProvider = loaded.config.models?.[tier]?.provider
            const provider = command.provider ?? selection?.provider ?? fallbackProvider
            if (!provider) throw new Error('尚未选择可刷新的供应商')
            action = { type: 'model.refresh', provider }
            break
          }
        }
        const expected =
          'expectedStamp' in command && command.expectedStamp !== undefined
            ? command.expectedStamp
            : configStamp(configPath)
        note = await settings.apply(action, expected)
        saved = true
      } catch (error) {
        saved = false
        note = error instanceof Error ? error.message : String(error)
      }

      try {
        if (command.type === 'web.configure') {
          const config = loadConfig({ magic: options.magic }).config
          emitTo(conn, session, 'web.state', {
            ...(config.web === undefined ? {} : { provider: config.web.provider }),
            ...(config.models?.cantrip === undefined ? {} : { cantrip: config.models.cantrip }),
            ...(saved === undefined ? {} : { saved }),
            ...(note === undefined ? {} : { note }),
          }, guard)
        } else {
          const afterSelection = await resolveSessionSelection(conn).catch(() => selection)
          const reader = await settings.catalog(afterSelection, afterSelection ? undefined : conn.switch)
          const result = { stamp: reader.stamp, ...(saved === undefined ? {} : { saved }) }
          if (command.type.startsWith('provider.')) {
            emitTo(conn, session, 'provider.catalog', { ...providerCatalog(reader, note), ...result }, guard)
          } else {
            emitTo(conn, session, 'model.catalog', {
              ...modelCatalog(reader, reader.configuredModels),
              ...result,
              ...(note === undefined ? {} : { note }),
            }, guard)
          }
        }
      } catch (error) {
        const failure = [note, error instanceof Error ? error.message : String(error)].filter(Boolean).join('；')
        if (command.type === 'web.configure') emitTo(conn, session, 'web.state', { saved: false, note: failure }, guard)
        else if (command.type.startsWith('provider.')) emitTo(conn, session, 'provider.catalog', { entries: [], vendors: [], note: failure, saved: false }, guard)
        else emitTo(conn, session, 'model.catalog', { entries: [], note: failure, saved: false }, guard)
      }
    } finally {
      await network.close()
    }
  }

  return {
    handleSettingsCommand(conn, command) {
      if (!SETTINGS_WORK_COMMANDS.has(command.type)) return false
      const workCommand = command as SettingsWorkCommand
      const guard = captureEmitGuard(conn)
      if (workCommand.type === 'web.list' || workCommand.type === 'models.search') {
        void execute(conn, workCommand, guard)
        return true
      }
      queue = queue
        .then(() => execute(conn, workCommand, guard))
        .catch((error) => {
          const failure = error instanceof Error ? error.message : String(error)
          const session = conn.selectedSession ?? ''
          if (workCommand.type === 'web.configure') emitTo(conn, session, 'web.state', { saved: false, note: failure }, guard)
          else if (workCommand.type.startsWith('provider.')) emitTo(conn, session, 'provider.catalog', { entries: [], vendors: [], note: failure, saved: false }, guard)
          else emitTo(conn, session, 'model.catalog', { entries: [], note: failure, saved: false }, guard)
        })
      return true
    },
  }
}
