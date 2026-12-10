import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Command, ControlTransport, KernelEvent } from '@magic/contracts'
import { createRecordsStore } from '@magic/data'
import { createWorkspaceService } from '@magic/resources'
import { connectManager, runPathsOf, startManager, terminalSettings } from '@magic/host'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

function makeMagic(prefix: string) {
  const home = mkdtempSync(join('/tmp', prefix))
  const base = join(home, '.magic')
  mkdirSync(base, { recursive: true })
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  return { home, base }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await Bun.sleep(15)
  }
}

describe('terminalSettings 与连接态工作配置路由 (U141)', () => {
  test('连接态只拦截 prefs.set 写本地 preferences.json，全部工作配置经 transport 发往工作侧', async () => {
    const clientMagic = makeMagic('magic-u141-client-')
    const workspace = createWorkspaceService({ roots: [clientMagic.home] })
    const forwarded: Command[] = []
    const events: KernelEvent[] = []

    const wrapped = terminalSettings(
      {
        send(cmd) {
          forwarded.push(cmd)
        },
        subscribe() {
          return () => {}
        },
      },
      clientMagic,
      workspace,
      undefined,
      false,
    )
    wrapped.subscribe((event) => events.push(event))

    expect(wrapped.offlineCommands).toEqual(['prefs.set'])

    const workCommands: Command[] = [
      { type: 'model.list' },
      { type: 'provider.list' },
      { type: 'provider.save', provider: 'ds', vendor: 'deepseek', apiKey: 'FAKE_KEY' },
      { type: 'provider.remove', provider: 'ds' },
      { type: 'model.configure', choice: 'cantrip', provider: 'ds', model: 'deepseek-chat' },
      { type: 'model.override', provider: 'ds', model: 'deepseek-chat', override: { capabilities: { tools: true } } },
      { type: 'model.refresh', provider: 'ds' },
      { type: 'models.search', query: 'deepseek' },
      { type: 'web.list' },
      { type: 'web.configure', provider: null },
      { type: 'mcp.list' },
    ]
    for (const cmd of workCommands) {
      wrapped.send(cmd)
    }

    expect(forwarded).toEqual(workCommands)
    expect(existsSync(join(clientMagic.base, 'config.json'))).toBe(false)

    wrapped.send({ type: 'prefs.set', motionStyle: 'dots' })
    await waitFor(() => events.some((e) => e.kind === 'prefs.state'))
    expect(forwarded).toEqual(workCommands)
    expect(JSON.parse(readFileSync(join(clientMagic.base, 'preferences.json'), 'utf8'))).toMatchObject({
      motion: { style: 'dots' },
    })
  })

  test('离线设置态（settingsOnly=true）保留全部本地设置能力', async () => {
    const magic = makeMagic('magic-u141-offline-')
    const workspace = createWorkspaceService({ roots: [magic.home] })
    const forwarded: Command[] = []
    const events: KernelEvent[] = []

    const wrapped = terminalSettings(
      {
        send(cmd) {
          forwarded.push(cmd)
        },
        subscribe() {
          return () => {}
        },
      },
      magic,
      workspace,
      undefined,
      true,
    )
    wrapped.subscribe((event) => events.push(event))

    expect(wrapped.offlineCommands).toContain('prefs.set')
    expect(wrapped.offlineCommands).toContain('provider.save')
    expect(wrapped.offlineCommands).toContain('web.list')

    wrapped.send({ type: 'provider.save', provider: 'ds', vendor: 'deepseek', apiKey: 'OFFLINE_KEY' })
    await waitFor(() => events.some((e) => e.kind === 'provider.catalog'))
    expect(forwarded).toEqual([])
    expect(JSON.parse(readFileSync(join(magic.base, 'config.json'), 'utf8')).providers.ds.vendor).toBe('deepseek')
  })

  test('真实 Manager 受理连接态工作配置读写并落盘工作侧 config.json，不建空会话也不动客户端盘面', async () => {
    const serverMagic = makeMagic('magic-u141-server-')
    const clientMagic = makeMagic('magic-u141-local-')
    const workspaceDir = join(serverMagic.home, 'work')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(join(serverMagic.base, 'cache'), { recursive: true })
    writeFileSync(
      join(serverMagic.base, 'cache', 'models.dev.json'),
      JSON.stringify({
        fetchedAt: 1_700_000_000_000,
        data: {
          deepseek: {
            models: {
              'deepseek-chat': { id: 'deepseek-chat', name: 'DeepSeek Chat' },
            },
          },
        },
      }),
    )

    const started = await startManager({
      paths: runPathsOf(serverMagic, workspaceDir),
      magic: serverMagic,
      launch: {
        spawn() {
          // 返回不建会话的空壳仅用于跳过真实子进程；本测试验证工作配置不触发 session 创建
          throw new Error('不应为配置读写启动执行者')
        },
      },
    })
    if (started.role !== 'manager') throw new Error('管理者未启动')
    const { manager } = started
    cleanups.push(async () => {
      manager.stop('test-done')
      await manager.waitUntilExit()
    })

    const client = await connectManager(manager.socketPath, { cwd: workspaceDir })
    if (client === undefined) throw new Error('连接管理者失败')
    cleanups.push(() => client.close())

    const rawTransport: ControlTransport = {
      send: (cmd) => client.send(cmd),
      subscribe(listener) {
        client.onEvent((event) => listener(event))
        return () => {}
      },
    }
    const terminal = terminalSettings(
      rawTransport,
      clientMagic,
      createWorkspaceService({ roots: [clientMagic.home] }),
      undefined,
      false,
    )
    const events: KernelEvent[] = []
    terminal.subscribe((event) => events.push(event))

    // 1) 工作侧写入供应商与模型映射 -> 写入 serverMagic/config.json，不动 clientMagic
    terminal.send({ type: 'provider.save', provider: 'ds', vendor: 'deepseek', region: 'official', apiKey: 'REMOTE_KEY' })
    await waitFor(() => events.some((e) => e.kind === 'provider.catalog' && e.data.saved === true))
    const providerEvent = events.find((e) => e.kind === 'provider.catalog' && e.data.saved === true)!
    expect(providerEvent.kind === 'provider.catalog' && typeof providerEvent.data.stamp).toBe('string')

    terminal.send({ type: 'model.configure', choice: 'cantrip', provider: 'ds', model: 'deepseek-chat' })
    await waitFor(() => events.some((e) => e.kind === 'model.catalog' && e.data.saved === true))

    terminal.send({ type: 'web.list' })
    await waitFor(() => events.some((e) => e.kind === 'web.state'))
    terminal.send({ type: 'web.configure', provider: 'ds' })
    await waitFor(() => events.filter((e) => e.kind === 'web.state').length === 2)
    const webSaved = events.filter((e) => e.kind === 'web.state').at(-1)!
    expect(webSaved.kind === 'web.state' && webSaved.data.saved).toBe(true)
    expect(webSaved.kind === 'web.state' && webSaved.data.provider).toBe('ds')

    terminal.send({ type: 'models.search', query: 'DeepSeek' })
    await waitFor(() => events.some((e) => e.kind === 'models.search'))
    const searched = events.find((e) => e.kind === 'models.search')!
    expect(searched.kind === 'models.search' && searched.data.matches.some((m) => m.model === 'deepseek-chat')).toBe(true)

    // 2) 个人偏好写入 clientMagic/preferences.json，不动 serverMagic/preferences.json
    terminal.send({ type: 'prefs.set', motionStyle: 'dots' })
    await waitFor(() => events.some((e) => e.kind === 'prefs.state'))

    const serverConfig = JSON.parse(readFileSync(join(serverMagic.base, 'config.json'), 'utf8'))
    expect(serverConfig.providers.ds.vendor).toBe('deepseek')
    expect(serverConfig.models.cantrip).toEqual({ provider: 'ds', model: 'deepseek-chat' })
    expect(serverConfig.web).toEqual({ provider: 'ds' })

    expect(existsSync(join(clientMagic.base, 'config.json'))).toBe(false)
    expect(existsSync(join(serverMagic.base, 'preferences.json'))).toBe(false)
    expect(JSON.parse(readFileSync(join(clientMagic.base, 'preferences.json'), 'utf8'))).toMatchObject({
      motion: { style: 'dots' },
    })

    // 3) 不得在工作侧创建任何空会话
    const checkStore = createRecordsStore({ dataDir: serverMagic.base, workspace: [] })
    try {
      expect(await checkStore.listSessions()).toEqual([])
    } finally {
      checkStore.close()
    }
  })

  test('损坏的 preferences.json 保存失败时发射 prefs.state 错误提示而非 provider.catalog，且不覆盖损坏文件', async () => {
    const magic = makeMagic('magic-u141-corrupt-prefs-')
    const brokenRaw = '{ "theme": '
    writeFileSync(join(magic.base, 'preferences.json'), brokenRaw)
    const workspace = createWorkspaceService({ roots: [magic.home] })
    const events: KernelEvent[] = []
    const wrapped = terminalSettings(
      {
        send() {},
        subscribe() {
          return () => {}
        },
      },
      magic,
      workspace,
      undefined,
      false,
    )
    wrapped.subscribe((event) => events.push(event))

    wrapped.send({ type: 'prefs.set', motionStyle: 'dots' })
    await waitFor(() => events.some((e) => e.kind === 'prefs.state'))

    expect(events.some((e) => e.kind === 'provider.catalog')).toBe(false)
    const prefsEvent = events.find((e) => e.kind === 'prefs.state')!
    expect(prefsEvent.kind === 'prefs.state' && typeof prefsEvent.data.note).toBe('string')
    expect(readFileSync(join(magic.base, 'preferences.json'), 'utf8')).toBe(brokenRaw)
  })
})
