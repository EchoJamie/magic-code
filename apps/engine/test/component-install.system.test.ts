import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION } from '@magic/protocol'
import {
  componentDirectory,
  readComponents,
} from '@magic/engine'
import {
  installComponents,
  syncShippedSkills,
  uninstallComponent,
  type ComponentInspector,
  type CopyVerifier,
} from '../src/component-install.ts'

function ground() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-install-')))
  const home = join(root, 'home')
  const payload = join(root, 'payload')
  mkdirSync(home)
  mkdirSync(payload)
  for (const kind of ['engine', 'cli']) {
    writeFileSync(
      join(payload, `magic-${kind}`),
      kind === 'engine' ? '#!/bin/sh\nprintf \'{"state":"stopped"}\\n\'\n' : 'controlled-cli',
      { mode: 0o755 },
    )
  }
  const inspect: ComponentInspector = async (_path, component) => ({
    component,
    version: SOFTWARE_VERSION,
    protocol: NATIVE_PROTOCOL,
  })
  return { root, home, payload, inspect, close: () => rmSync(root, { recursive: true, force: true }) }
}

test('三个组合按需补齐，复用已有 Engine 与目标，删除 App 载荷后终端仍有独立归属', async () => {
  const g = ground()
  try {
    const engineOnly = await installComponents({ ...g, profile: 'engine' }, g.inspect)
    expect(engineOnly.installed).toEqual(['engine'])
    expect(engineOnly.components.cli).toBeUndefined()
    expect(existsSync(join(g.home, '.local/bin/magic'))).toBe(false)
    const before = statSync(engineOnly.components.engine)
    const selected = join(componentDirectory(g.home), 'engine.json')
    writeFileSync(selected, JSON.stringify({ parent: join(g.root, 'retained-target') }))

    const app = await installComponents({ ...g, profile: 'app' }, g.inspect)
    expect(app.reused).toEqual(['engine'])
    expect(app.installed).toEqual(['cli'])
    expect(statSync(app.components.engine).ino).toBe(before.ino)
    expect(JSON.parse(readFileSync(selected, 'utf8')).parent).toBe(join(g.root, 'retained-target'))

    const terminal = await installComponents({ ...g, profile: 'terminal' }, g.inspect)
    expect(terminal.reused).toEqual(['engine', 'cli'])
    expect(terminal.installed).toEqual([])
    expect(realpathSync(terminal.command!)).toBe(terminal.components.cli!)
    rmSync(g.payload, { recursive: true })
    expect(existsSync(app.components.engine)).toBe(true)
    expect(readFileSync(terminal.command!, 'utf8')).toBe('controlled-cli')
    expect(readComponents(g.home)).toEqual(terminal.components)
  } finally {
    g.close()
  }
})

test('未知文件与版本不符在变更前拒绝，客户端更新不替换 Engine', async () => {
  const g = ground()
  try {
    mkdirSync(join(g.home, '.local/bin'), { recursive: true })
    const command = join(g.home, '.local/bin/magic')
    writeFileSync(command, 'foreign')
    await expect(installComponents({ ...g, profile: 'terminal' }, g.inspect)).rejects.toThrow('其他文件占用')
    expect(readFileSync(command, 'utf8')).toBe('foreign')
    expect(readComponents(g.home)).toBeUndefined()
    rmSync(command)

    const installed = await installComponents({ ...g, profile: 'terminal' }, g.inspect)
    const engineBefore = statSync(installed.components.engine)
    const older: ComponentInspector = async (path, kind) => ({
      ...(await g.inspect(path, kind)),
      ...(path === installed.components.engine ? { version: '0.0.9' } : {}),
    })
    await expect(installComponents({ ...g, profile: 'app' }, older)).rejects.toThrow('请明确升级')
    expect(statSync(installed.components.engine).ino).toBe(engineBefore.ino)

    writeFileSync(join(g.payload, 'magic-cli'), 'updated-client')
    await installComponents({ ...g, profile: 'terminal', upgradeCLI: true }, g.inspect)
    expect(statSync(installed.components.engine).ino).toBe(engineBefore.ino)
    expect(readFileSync(installed.components.cli!, 'utf8')).toBe('updated-client')

    rmSync(command)
    symlinkSync(join(g.root, 'foreign-cli'), command)
    await expect(installComponents({ ...g, profile: 'app' }, g.inspect)).rejects.toThrow('其他文件占用')
  } finally {
    g.close()
  }
})

test('中断安装保留已登记 Engine 可续装；明确升级 Engine 必须先停止', async () => {
  const g1 = ground()
  try {
    const interrupted: CopyVerifier = async (_temp, kind) => {
      if (kind === 'cli') throw new Error('controlled-copy-failure')
    }
    await expect(installComponents({ ...g1, profile: 'terminal' }, g1.inspect, interrupted)).rejects.toThrow('已登记组件保留')
    const partial = readComponents(g1.home)!
    expect(existsSync(partial.engine)).toBe(true)
    expect(partial.cli).toBeUndefined()
    expect(existsSync(join(g1.home, '.local/bin/magic'))).toBe(false)
    const before = statSync(partial.engine)

    const repaired = await installComponents({ ...g1, profile: 'app' }, g1.inspect)
    expect(repaired.reused).toEqual(['engine'])
    expect(repaired.installed).toEqual(['cli'])
    expect(statSync(partial.engine).ino).toBe(before.ino)
    expect(realpathSync(repaired.command!)).toBe(repaired.components.cli!)
  } finally {
    g1.close()
  }

  const g2 = ground()
  try {
    const installed = await installComponents({ ...g2, profile: 'engine' }, g2.inspect)
    const original = installed.components.engine
    writeFileSync(original, '#!/bin/sh\nprintf \'{"state":"failed","error":"controlled-stop-failed"}\\n\'\n', { mode: 0o755 })
    const before = readFileSync(original, 'utf8')
    await expect(installComponents({ ...g2, profile: 'engine', upgradeEngine: true }, g2.inspect)).rejects.toThrow('controlled-stop-failed')
    expect(readFileSync(original, 'utf8')).toBe(before)

    writeFileSync(original, '#!/bin/sh\nprintf \'{"state":"stopped"}\\n\'\n')
    const discovery = join(componentDirectory(g2.home), 'runtime/host.json')
    writeFileSync(discovery, JSON.stringify({ state: 'starting' }))
    await expect(installComponents({ ...g2, profile: 'engine', upgradeEngine: true }, g2.inspect)).rejects.toThrow('重新启动')
    rmSync(discovery)
    expect((await installComponents({ ...g2, profile: 'engine', upgradeEngine: true }, g2.inspect)).installed).toEqual(['engine'])
  } finally {
    g2.close()
  }
})

test('卸载按组件归属处理，保留 Engine、用户数据和外来命令', async () => {
  const g = ground()
  try {
    const installed = await installComponents({ ...g, profile: 'terminal' }, g.inspect)
    const engineBefore = statSync(installed.components.engine)
    const selected = join(componentDirectory(g.home), 'engine.json')
    writeFileSync(selected, JSON.stringify({ parent: g.home }))
    const data = join(g.home, '.magic')
    mkdirSync(data)
    writeFileSync(join(data, 'config.json'), '{"retained":true}')

    rmSync(installed.command!)
    writeFileSync(installed.command!, 'foreign')
    await expect(uninstallComponent(g.home, 'cli', g.inspect)).rejects.toThrow('其他文件占用')
    expect(existsSync(installed.components.cli!)).toBe(true)
    expect(readFileSync(installed.command!, 'utf8')).toBe('foreign')

    rmSync(installed.command!)
    symlinkSync(installed.components.cli!, installed.command!)
    await uninstallComponent(g.home, 'cli', g.inspect)
    expect(existsSync(installed.command!)).toBe(false)
    expect(existsSync(installed.components.cli!)).toBe(false)
    expect(statSync(installed.components.engine).ino).toBe(engineBefore.ino)

    const restored = await installComponents({ ...g, profile: 'terminal' }, g.inspect)
    expect(restored.reused).toEqual(['engine'])
    expect(restored.installed).toEqual(['cli'])
    writeFileSync(installed.components.engine, `#!/bin/sh\nprintf '{"state":"failed","error":"not-stopped"}\\n'\n`)
    await expect(uninstallComponent(g.home, 'engine', g.inspect)).rejects.toThrow('not-stopped')
    expect(existsSync(installed.components.engine)).toBe(true)

    writeFileSync(installed.components.engine, `#!/bin/sh\nprintf '{"state":"stopped"}\\n'\n`)
    await uninstallComponent(g.home, 'engine', g.inspect)
    expect(existsSync(installed.components.engine)).toBe(false)
    expect(existsSync(restored.components.cli!)).toBe(true)
    expect(readFileSync(join(data, 'config.json'), 'utf8')).toBe('{"retained":true}')
    expect(JSON.parse(readFileSync(selected, 'utf8'))).toEqual({ parent: g.home })
  } finally {
    g.close()
  }
})

test('syncShippedSkills 与 installComponents 同步随装技能目录，保留用户技能并遵循 custom parent', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'magic-skills-sync-')))
  try {
    const source = join(root, 'shipped')
    const magicBase = join(root, 'home', '.magic')
    const targetSkills = join(magicBase, 'skills')
    mkdirSync(join(targetSkills, 'custom-user-skill'), { recursive: true })
    writeFileSync(join(targetSkills, 'custom-user-skill', 'SKILL.md'), '---\nname: custom-user-skill\ndescription: user\n---\nuser body\n')
    mkdirSync(join(targetSkills, 'shipped-a', 'references'), { recursive: true })
    writeFileSync(join(targetSkills, 'shipped-a', 'SKILL.md'), 'old-version')
    writeFileSync(join(targetSkills, 'shipped-a', 'references', 'stale.md'), 'should-be-removed')

    mkdirSync(join(source, 'shipped-a', 'references'), { recursive: true })
    writeFileSync(join(source, 'shipped-a', 'SKILL.md'), 'new-version')
    writeFileSync(join(source, 'shipped-a', 'references', 'guide.md'), 'fresh-guide')
    mkdirSync(join(source, 'shipped-b'), { recursive: true })
    writeFileSync(join(source, 'shipped-b', 'SKILL.md'), 'shipped-b')
    writeFileSync(join(source, '.gitkeep'), '')
    writeFileSync(join(source, 'README.txt'), 'not-a-dir')

    syncShippedSkills(source, magicBase)
    expect(readFileSync(join(targetSkills, 'shipped-a', 'SKILL.md'), 'utf8')).toBe('new-version')
    expect(readFileSync(join(targetSkills, 'shipped-a', 'references', 'guide.md'), 'utf8')).toBe('fresh-guide')
    expect(existsSync(join(targetSkills, 'shipped-a', 'references', 'stale.md'))).toBe(false)
    expect(readFileSync(join(targetSkills, 'shipped-b', 'SKILL.md'), 'utf8')).toBe('shipped-b')
    expect(existsSync(join(targetSkills, '.gitkeep'))).toBe(false)
    expect(existsSync(join(targetSkills, 'README.txt'))).toBe(false)

    syncShippedSkills(join(root, 'missing-source'), magicBase)
    expect(existsSync(join(targetSkills, 'custom-user-skill', 'SKILL.md'))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const g1 = ground()
  try {
    mkdirSync(join(g1.home, '.magic', 'skills', 'user-own'), { recursive: true })
    writeFileSync(join(g1.home, '.magic', 'skills', 'user-own', 'SKILL.md'), 'keep-me')
    mkdirSync(join(g1.payload, 'skills', 'official-one'), { recursive: true })
    writeFileSync(join(g1.payload, 'skills', 'official-one', 'SKILL.md'), 'official-v1')
    await installComponents({ ...g1, profile: 'terminal' }, g1.inspect)
    expect(readFileSync(join(g1.home, '.magic', 'skills', 'official-one', 'SKILL.md'), 'utf8')).toBe('official-v1')
    expect(readFileSync(join(g1.home, '.magic', 'skills', 'user-own', 'SKILL.md'), 'utf8')).toBe('keep-me')
  } finally {
    g1.close()
  }

  const root2 = realpathSync(mkdtempSync(join(tmpdir(), 'magic-app-install-')))
  try {
    const home = join(root2, 'home')
    const contents = join(root2, 'Magic Code.app', 'Contents')
    const payload = join(contents, 'Helpers')
    const resourcesSkills = join(contents, 'Resources', 'skills')
    mkdirSync(home, { recursive: true })
    mkdirSync(payload, { recursive: true })
    mkdirSync(join(resourcesSkills, 'app-shipped'), { recursive: true })
    writeFileSync(join(resourcesSkills, 'app-shipped', 'SKILL.md'), 'from-app-bundle')
    for (const kind of ['engine', 'cli']) {
      writeFileSync(join(payload, `magic-${kind}`), kind === 'engine' ? '#!/bin/sh\nprintf \'{"state":"stopped"}\\n\'\n' : 'controlled-cli', { mode: 0o755 })
    }
    const inspect: ComponentInspector = async (_path, component) => ({ component, version: SOFTWARE_VERSION, protocol: NATIVE_PROTOCOL })
    await installComponents({ home, payload, profile: 'app' }, inspect)
    expect(readFileSync(join(home, '.magic', 'skills', 'app-shipped', 'SKILL.md'), 'utf8')).toBe('from-app-bundle')
  } finally {
    rmSync(root2, { recursive: true, force: true })
  }

  const g3 = ground()
  try {
    const customParent = join(g3.root, 'custom-magic-parent')
    const engineMetaDir = componentDirectory(g3.home)
    mkdirSync(engineMetaDir, { recursive: true })
    writeFileSync(join(engineMetaDir, 'engine.json'), JSON.stringify({ parent: customParent }))
    mkdirSync(join(customParent, '.magic', 'skills', 'user-kept'), { recursive: true })
    writeFileSync(join(customParent, '.magic', 'skills', 'user-kept', 'SKILL.md'), 'user-custom')
    mkdirSync(join(g3.payload, 'skills', 'shipped-custom-parent'), { recursive: true })
    writeFileSync(join(g3.payload, 'skills', 'shipped-custom-parent', 'SKILL.md'), 'synced-to-parent')

    await installComponents({ ...g3, profile: 'terminal' }, g3.inspect)
    expect(readFileSync(join(customParent, '.magic', 'skills', 'shipped-custom-parent', 'SKILL.md'), 'utf8')).toBe('synced-to-parent')
    expect(readFileSync(join(customParent, '.magic', 'skills', 'user-kept', 'SKILL.md'), 'utf8')).toBe('user-custom')
    expect(existsSync(join(g3.home, '.magic', 'skills', 'shipped-custom-parent'))).toBe(false)
  } finally {
    g3.close()
  }
})

test('同主版本不同内部构建号在未指定升级时拒绝复用，显式升级后替换组件', async () => {
  const g = ground()
  try {
    await installComponents({ ...g, profile: 'terminal' }, g.inspect)
    const installedPaths = readComponents(g.home)!
    const staleEngine = installedPaths.engine
    const staleCli = installedPaths.cli!
    const inspectStaleBuild: ComponentInspector = async (path, component) => ({
      component,
      version: SOFTWARE_VERSION,
      protocol: NATIVE_PROTOCOL,
      ...(path === staleEngine || path === staleCli ? { build: '202612200001' } : {}),
    })

    await expect(installComponents({ ...g, profile: 'terminal' }, inspectStaleBuild)).rejects.toThrow(
      `engine 已安装 ${SOFTWARE_VERSION} (202612200001)（协议 ${NATIVE_PROTOCOL}），本次需要 ${SOFTWARE_VERSION}（协议 ${NATIVE_PROTOCOL}）；请明确升级该组件`,
    )

    const upgraded = await installComponents(
      { ...g, profile: 'terminal', upgradeEngine: true, upgradeCLI: true },
      inspectStaleBuild,
    )
    expect(upgraded.installed).toEqual(['engine', 'cli'])
    expect(upgraded.reused).toEqual([])
  } finally {
    g.close()
  }
})

test('host.json 校验使用 engineAlive：死 PID 允许卸载与升级，畸形/缺 startedAt/存活 PID 一律拒绝', async () => {
  const { startTimeOf } = await import('@magic/agent-core')
  const { SOFTWARE_FULL_VERSION } = await import('@magic/protocol')
  const g = ground()
  try {
    await installComponents({ ...g, profile: 'engine' }, g.inspect)
    const runtimeDir = join(componentDirectory(g.home), 'runtime')
    mkdirSync(runtimeDir, { recursive: true })
    const discovery = join(runtimeDir, 'host.json')
    const baseDiscovery = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_FULL_VERSION,
      source: join(componentDirectory(g.home), 'components/magic-engine'),
      serviceInstance: 'svc-install-check',
      base: join(g.home, '.magic'),
      socket: join(runtimeDir, 'missing.sock'),
      lifecycle: 'lc-install-check',
      state: 'stopped' as const,
    }

    // 1. 畸形 host.json（缺字段）必须 fail closed
    writeFileSync(discovery, JSON.stringify({ state: 'stopped' }))
    await expect(installComponents({ ...g, profile: 'engine', upgradeEngine: true }, g.inspect)).rejects.toThrow('尚未确认完全退出')
    await expect(uninstallComponent(g.home, 'engine', g.inspect)).rejects.toThrow('停止尚未确认')

    // 2. 有 pid 但缺 startedAt 无法核对身份，必须 fail closed
    writeFileSync(discovery, JSON.stringify({ ...baseDiscovery, pid: 999_999 }))
    await expect(installComponents({ ...g, profile: 'engine', upgradeEngine: true }, g.inspect)).rejects.toThrow('尚未确认完全退出')
    await expect(uninstallComponent(g.home, 'engine', g.inspect)).rejects.toThrow('停止尚未确认')

    // 3. 存活进程（pid + 真实 startedAt 匹配）必须 fail closed
    const selfStartedAt = await startTimeOf(process.pid)
    expect(selfStartedAt).toBeDefined()
    writeFileSync(discovery, JSON.stringify({ ...baseDiscovery, pid: process.pid, startedAt: selfStartedAt }))
    await expect(installComponents({ ...g, profile: 'engine', upgradeEngine: true }, g.inspect)).rejects.toThrow('尚未确认完全退出')
    await expect(uninstallComponent(g.home, 'engine', g.inspect)).rejects.toThrow('停止尚未确认')

    // 4. 合法 stopped + 已退出的陈旧 PID（ESRCH）允许升级与卸载
    writeFileSync(discovery, JSON.stringify({ ...baseDiscovery, pid: 999_999, startedAt: 1_000 }))
    expect((await installComponents({ ...g, profile: 'engine', upgradeEngine: true }, g.inspect)).installed).toEqual(['engine'])
    await uninstallComponent(g.home, 'engine', g.inspect)
    expect(existsSync(readComponents(g.home)!.engine)).toBe(false)
  } finally {
    g.close()
  }
})
