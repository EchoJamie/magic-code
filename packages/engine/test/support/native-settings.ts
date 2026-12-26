import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { SettingsAction, SettingsPreview, SettingsSnapshot } from '@magic/protocol'

type Request = {
  request: string
  home: string
  base: string
  configPath: string
  stamp?: string | null
  action?: SettingsAction
  preview?: SettingsPreview
  modelsDevSearch?: { query: string; limit?: number }
}

type Result = {
  request: string
  base: string
  configPath: string
  saved: boolean
  note?: string
  snapshot?: SettingsSnapshot
  error?: string
  modelsDev?: { matches: readonly Record<string, unknown>[]; note?: string }
}

export const nativeModelsDevCatalog = {
  deepseek: {
    api: 'https://api.deepseek.com',
    models: {
      'deepseek-flash': {
        id: 'deepseek-flash',
        reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }],
      },
    },
  },
  'minimax-cn': {
    api: 'https://api.minimax.cn/anthropic/v1',
    models: {
      'MiniMax-M3.1-Flash': {
        id: 'MiniMax-M3.1-Flash',
        limit: { context: 1_000_000, output: 512_000 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        tool_call: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
      },
    },
  },
}

const COMPILE_INPUTS = [
  'SettingsWire',
  'SettingsFile',
  'SettingsValidation',
  'SettingsModels',
  'NativeSettings',
  'NativeWire',
  'Diagnostics',
  'PrivateFiles',
  'ObserverConnection',
].map((name) => `apps/macos/MagicCode/Runtime/${name}.swift`)

function sourceFingerprint(): string {
  const hash = createHash('sha256')
  const repoRoot = resolve(import.meta.dir, '../../../..')
  for (const file of [...COMPILE_INPUTS, 'apps/macos/MagicCodeTests/SettingsHarness.swift']) {
    hash.update(readFileSync(join(repoRoot, file)))
  }
  return hash.digest('hex').slice(0, 16)
}

let compiled: Promise<{ binary: string; metadata: string }> | undefined
function nativeSettings() {
  return (compiled ??= (async () => {
    const root = resolve(import.meta.dir, '../../../..')
    const temp = mkdtempSync(join(tmpdir(), 'magic-native-settings-'))
    process.on('exit', () => rmSync(temp, { recursive: true, force: true }))
    const binary = join(tmpdir(), `magic-settings-test-${sourceFingerprint()}`)
    const metadata = join(temp, 'settings-data.json')
    if (!existsSync(binary)) {
      const files = COMPILE_INPUTS.map((name) => join(root, name))
      const incoming = `${binary}.tmp-${process.pid}-${randomUUID()}`
      const build = Bun.spawn(
        [
          '/usr/bin/xcrun',
          'swiftc',
          '-parse-as-library',
          ...files,
          join(root, 'apps/macos/MagicCodeTests/SettingsHarness.swift'),
          '-o',
          incoming,
        ],
        {
          cwd: root,
          env: { ...process.env, DEVELOPER_DIR: process.env['DEVELOPER_DIR'] ?? '/Applications/Xcode.app/Contents/Developer' },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [code, error] = await Promise.all([build.exited, new Response(build.stderr).text()])
      if (code !== 0) {
        try { rmSync(incoming, { force: true }) } catch {}
        throw new Error(`原生设置测试编译失败：${error}`)
      }
      renameSync(incoming, binary)
    }
    const data = Bun.spawn([process.execPath, 'scripts/macos/build-settings-data.ts', metadata], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [dataCode, dataError] = await Promise.all([data.exited, new Response(data.stderr).text()])
    if (dataCode !== 0) throw new Error(`设置资料生成失败：${dataError}`)
    const catalog = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json(nativeModelsDevCatalog) })
    catalog.unref()
    process.on('exit', () => {
      catalog.stop(true)
    })
    const built = JSON.parse(readFileSync(metadata, 'utf8'))
    built.modelsDev.url = String(catalog.url)
    writeFileSync(metadata, JSON.stringify(built))
    return { binary, metadata }
  })())
}

export async function runNativeSettings(
  request: Request,
  environment: Readonly<Record<string, string | undefined>> = {},
): Promise<Result> {
  const { binary, metadata } = await nativeSettings()
  const child = Bun.spawn([binary, metadata], {
    stdin: new Blob([JSON.stringify(request)]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: environment,
  })
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(error)
  return JSON.parse(output) as Result
}

export async function holdNativeSettingsLock(request: Request) {
  const { binary, metadata } = await nativeSettings()
  const ready = join(request.home, 'native-lock-ready')
  const release = join(request.home, 'native-lock-release')
  const child = Bun.spawn([binary, metadata, 'hold-lock', ready, release], {
    stdin: new Blob([JSON.stringify(request)]),
    stdout: 'ignore',
    stderr: 'pipe',
    env: {},
  })
  const deadline = Date.now() + 3000
  while (!existsSync(ready)) {
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill()
      await child.exited
      throw new Error('原生锁未就绪')
    }
    await Bun.sleep(5)
  }
  return async () => {
    writeFileSync(release, 'release')
    await child.exited
    rmSync(ready)
    rmSync(release)
  }
}
