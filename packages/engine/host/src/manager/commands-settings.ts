/**
 * 连接态工作配置命令（U141）：在管理者（工作侧）统一查询／保存 `config.json`，
 * 不创建会话也不拉起执行者，与客户端本机的 `prefs.set`（`preferences.json`）彻底拆分。
 */
import {
  CONFIG_FILE_NAME,
  type Command,
  type EventDataOf,
  type EventKind,
  type KernelEvent,
  type ModelSelectionRef,
  type SettingsAction,
} from '@magic/contracts'
import { resolveConnection } from '@magic/model'
import { configStamp, loadConfig } from '@magic/state'
import { createSettings, createWorkEnvironment, modelCatalog, providerCatalog, readLoginEnvironment } from '@magic/host'
import type { ClientConn } from '../connections.ts'
import type { ManagerContext } from './context.ts'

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

export function installSettingsCommands(ctx: ManagerContext): {
  /** 处理工作侧配置命令；返回 `false` 表示不属工作配置路由。 */
  readonly handleSettingsCommand: (conn: ClientConn, command: Command) => boolean
} {
  const { options, now, store } = ctx
  const configPath = `${options.magic.base}/${CONFIG_FILE_NAME}`
  let queue = Promise.resolve()
  let cachedWorkerLoginEnv: Readonly<Record<string, string>> | undefined

  const settingsEnvironmentOf = (conn: ClientConn): Readonly<Record<string, string>> => {
    if (conn.remotePeer === undefined) return conn.environment
    const own = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    )
    if (own['MAGIC_SHELL_ENV'] === 'inherited') return own
    cachedWorkerLoginEnv ??= readLoginEnvironment(own).env
    return { ...cachedWorkerLoginEnv, ...own }
  }

  const emitTo = <K extends EventKind>(conn: ClientConn, session: string, kind: K, data: EventDataOf[K]): void => {
    if (conn.link.closed) return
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
      choice: loaded.config.defaultTier ?? 'spell',
      provider: saved.modelProvider,
      model: saved.model,
      protocol: resolved.config.protocol ?? 'responses',
      endpoint: resolved.baseURL,
    }
  }

  async function execute(conn: ClientConn, command: SettingsWorkCommand): Promise<void> {
    const session = conn.selectedSession ?? ''
    if (command.type === 'web.list') {
      try {
        const config = loadConfig({ magic: options.magic }).config
        emitTo(conn, session, 'web.state', {
          ...(config.web === undefined ? {} : { provider: config.web.provider }),
          ...(config.models?.cantrip === undefined ? {} : { cantrip: config.models.cantrip }),
          note: '读的是已保存的配置；浏览不发起网页或模型调用',
        })
      } catch (error) {
        emitTo(conn, session, 'web.state', { note: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    const network = createWorkEnvironment(settingsEnvironmentOf(conn))
    const settings = createSettings({ magic: options.magic, environment: network.env, fetch: network.fetch, now })
    try {
      if (command.type === 'models.search') {
        try {
          emitTo(conn, session, 'models.search', { query: command.query, ...(await settings.searchModelsDev(command.query)) })
        } catch (error) {
          emitTo(conn, session, 'models.search', {
            query: command.query,
            matches: [],
            note: error instanceof Error ? error.message : String(error),
          })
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
            const tier = conn.switch?.choice ?? loaded.config.defaultTier ?? 'cantrip'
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
          })
        } else {
          const afterSelection = await resolveSessionSelection(conn).catch(() => selection)
          const reader = await settings.catalog(afterSelection, afterSelection ? undefined : conn.switch)
          const result = { stamp: reader.stamp, ...(saved === undefined ? {} : { saved }) }
          if (command.type.startsWith('provider.')) {
            emitTo(conn, session, 'provider.catalog', { ...providerCatalog(reader, note), ...result })
          } else {
            emitTo(conn, session, 'model.catalog', {
              ...modelCatalog(reader, reader.configuredModels),
              ...result,
              ...(note === undefined ? {} : { note }),
            })
          }
        }
      } catch (error) {
        const failure = [note, error instanceof Error ? error.message : String(error)].filter(Boolean).join('；')
        if (command.type === 'web.configure') emitTo(conn, session, 'web.state', { saved: false, note: failure })
        else if (command.type.startsWith('provider.')) emitTo(conn, session, 'provider.catalog', { entries: [], vendors: [], note: failure, saved: false })
        else emitTo(conn, session, 'model.catalog', { entries: [], note: failure, saved: false })
      }
    } finally {
      await network.close()
    }
  }

  return {
    handleSettingsCommand(conn, command) {
      if (!SETTINGS_WORK_COMMANDS.has(command.type)) return false
      const workCommand = command as SettingsWorkCommand
      if (workCommand.type === 'web.list' || workCommand.type === 'models.search') {
        void execute(conn, workCommand)
        return true
      }
      queue = queue
        .then(() => execute(conn, workCommand))
        .catch((error) => {
          const failure = error instanceof Error ? error.message : String(error)
          const session = conn.selectedSession ?? ''
          if (workCommand.type === 'web.configure') emitTo(conn, session, 'web.state', { saved: false, note: failure })
          else if (workCommand.type.startsWith('provider.')) emitTo(conn, session, 'provider.catalog', { entries: [], vendors: [], note: failure, saved: false })
          else emitTo(conn, session, 'model.catalog', { entries: [], note: failure, saved: false })
        })
      return true
    },
  }
}
