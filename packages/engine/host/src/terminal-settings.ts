import { CONFIG_FILE_NAME, PREFERENCES_FILE_NAME } from '@magic/contracts'
import type { Command, ControlTransport, EventDataOf, EventKind, KernelEvent, MagicHome, ModelSelectionRef, ModelSwitchRequest, SettingsAction, WorkspaceService } from '@magic/contracts'
import { createSettings } from './settings.ts'
import { createWorkEnvironment } from './work-environment.ts'
import { configStamp, loadConfig, loadPreferences } from '@magic/state'
import { modelCatalog, providerCatalog } from './observation.ts'

/** 文件动作在 TUI 执行；运行命令继续使用原连接。 */
export function terminalSettings(transport: ControlTransport, magic: MagicHome, _workspace: WorkspaceService, initial?: ModelSwitchRequest, settingsOnly = false): ControlTransport {
  const listeners = new Set<(event: KernelEvent) => void>()
  const environment = Object.freeze({ ...process.env })
  let selection: ModelSelectionRef | undefined
  let session = ''
  let queue = Promise.resolve()
  let unsubscribe: (() => void) | undefined
  const receive = (event: KernelEvent) => {
    session = event.session
    if (event.kind === 'model.catalog') selection = event.data.current
    if (event.kind === 'model.switched' && event.data.ok && event.data.provider && event.data.model && event.data.protocol && event.data.endpoint) selection = {
      choice: event.data.choice ?? selection?.choice ?? 'cantrip', provider: event.data.provider, model: event.data.model,
      protocol: event.data.protocol, endpoint: event.data.endpoint,
      ...(event.data.reasoning === undefined ? {} : { reasoning: event.data.reasoning }),
    }
    for (const listener of listeners) listener(event)
  }
  const emit = <K extends EventKind>(kind: K, data: EventDataOf[K]) => {
    const event = { id: 0, turn: null, at: Date.now(), session, kind, data } as KernelEvent
    for (const listener of listeners) listener(event)
  }
  const local = new Set<Command['type']>(
    settingsOnly
      ? ['model.list', 'provider.list', 'provider.save', 'provider.remove', 'model.configure', 'model.override', 'model.refresh', 'models.search', 'prefs.set', 'web.list', 'web.configure', 'mcp.list']
      : ['prefs.set'],
  )
  async function handle(command: Command) {
    // 读的是盘上配置——**不建网络环境**（浏览不发起网页或模型调用）。
    if (command.type === 'web.list') {
      const config = loadConfig({ magic }).config
      emit('web.state', {
        ...(config.web === undefined ? {} : { provider: config.web.provider }),
        ...(config.models?.cantrip === undefined ? {} : { cantrip: config.models.cantrip }),
        note: '读的是已保存的配置；浏览不发起网页或模型调用',
      })
      return
    }
    if (command.type === 'mcp.list') {
      const config = loadConfig({ magic }).config
      emit('mcp.catalog', { servers: Object.entries(config.mcp?.servers ?? {}).map(([server, config]) => ({ server,
        transport: 'url' in config ? 'http' : 'stdio', state: { status: 'idle' }, tools: [], rejected: [] })), note: '本地配置；未连接 Engine 或外部服务器' })
      return
    }
    if (command.type === 'models.search') {
      // 检索 Models.dev 的型号（手动对位）——**只读本地资料**；一份都没有时才按 TTL 取一次。
      // 不改配置：挑中的那条抄进用户覆盖，仍走 `model.override`。
      const network = createWorkEnvironment(environment)
      try {
        const settings = createSettings({ magic, environment: network.env, fetch: network.fetch })
        emit('models.search', { query: command.query, ...(await settings.searchModelsDev(command.query)) })
      } catch (error) {
        emit('models.search', { query: command.query, matches: [], note: error instanceof Error ? error.message : String(error) })
      } finally { await network.close() }
      return
    }
    const network = createWorkEnvironment(environment)
    const settings = createSettings({ magic, environment: network.env, fetch: network.fetch })
    let note: string | undefined
    let saved: boolean | undefined
    try {
      let action: SettingsAction | undefined
      switch (command.type) {
        case 'provider.save': case 'provider.remove': case 'model.configure': case 'model.override': case 'prefs.set': action = command; break
        case 'web.configure': action = { type: 'web.configure', provider: command.provider, ...(command.expectedStamp === undefined ? {} : { expectedStamp: command.expectedStamp }) }; break
        case 'model.refresh': {
          const provider = command.provider ?? selection?.provider ?? loadConfig({ magic }).config.models?.[loadConfig({ magic }).config.defaultTier ?? 'cantrip']?.provider
          if (!provider) throw new Error('尚未选择可刷新的供应商')
          action = { type: 'model.refresh', provider }; break
        }
      }
      if (action) {
        const target = action.type === 'prefs.set'
          ? `${magic.base}/${PREFERENCES_FILE_NAME}`
          : `${magic.base}/${CONFIG_FILE_NAME}`
        const expected = 'expectedStamp' in command && command.expectedStamp !== undefined
          ? command.expectedStamp : configStamp(target)
        note = await settings.apply(action, expected)
        saved = true
      }
    } catch (error) { saved = false; note = error instanceof Error ? error.message : String(error) }
    try {
      if (command.type === 'prefs.set') {
        const prefs = loadPreferences({ magic }).preferences
        emit('prefs.state', {
          ...(prefs.statusLine === undefined ? {} : { statusLine: prefs.statusLine }),
          turnDuration: prefs.turnDuration ?? 'elapsed',
          themePreset: prefs.theme?.preset ?? 'crisp-obsidian',
          themeMode: prefs.theme?.mode ?? 'auto',
          // 动效读取口径：`motion.style` 说了算（缺省星芒）。
          spinnerStyle: prefs.motion?.style ?? 'starburst',
          voice: prefs.experimental?.voice === true,
          inputMode: prefs.inputMode ?? 'queue',
          note,
        })
      } else if (command.type === 'web.configure') {
        const config = loadConfig({ magic }).config
        emit('web.state', {
          ...(config.web === undefined ? {} : { provider: config.web.provider }),
          ...(config.models?.cantrip === undefined ? {} : { cantrip: config.models.cantrip }),
          ...(saved === undefined ? {} : { saved }),
          ...(note === undefined ? {} : { note }),
        })
      } else {
        const reader = await settings.catalog(selection, selection ? undefined : initial)
        const result = { stamp: reader.stamp, ...(saved === undefined ? {} : { saved }) }
        if (command.type.startsWith('provider.')) emit('provider.catalog', { ...providerCatalog(reader, note), ...result })
        else emit('model.catalog', { ...modelCatalog(reader, reader.configuredModels), ...result, ...(note === undefined ? {} : { note }) })
      }
    } catch (error) {
      const failure = [note, error instanceof Error ? error.message : String(error)].filter(Boolean).join('；')
      if (command.type === 'prefs.set') emit('prefs.state', { note: failure })
      else if (command.type === 'web.configure') emit('web.state', { saved: false, note: failure })
      else if (command.type.startsWith('provider.')) emit('provider.catalog', { entries: [], vendors: [], note: failure, saved: false })
      else emit('model.catalog', { entries: [], note: failure, saved: false })
    } finally { await network.close() }
  }
  return {
    offlineCommands: [...local],
    send(command) {
      if (!local.has(command.type)) { transport.send(command); return }
      queue = queue.then(() => handle(command)).catch(error => {
        const failure = String(error)
        if (command.type === 'prefs.set') emit('prefs.state', { note: failure })
        else if (command.type === 'web.configure') emit('web.state', { saved: false, note: failure })
        else if (command.type.startsWith('provider.')) emit('provider.catalog', { entries: [], vendors: [], note: failure, saved: false })
        else emit('model.catalog', { entries: [], note: failure, saved: false })
      })
    },
    subscribe(listener) {
      listeners.add(listener)
      unsubscribe ??= transport.subscribe(receive)
      return () => { listeners.delete(listener); if (listeners.size === 0) { unsubscribe?.(); unsubscribe = undefined } }
    },
  }
}
