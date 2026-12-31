import { expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hook = join(import.meta.dir, '../.githooks/pre-commit')

/** 使用独立仓库；外层 hook 的 Git 环境不能把子仓库操作导向用户暂存区。 */
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
)

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'magic-commit-'))
  const write = (file: string, body: string) => writeFileSync(join(root, file), body)
  const run = async (...cmd: string[]) => {
    const child = Bun.spawn(cmd, {
      cwd: root,
      env: { ...environment, BUN_INSTALL_CACHE_DIR: join(root, '.bun-cache') },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, output: stdout + stderr }
  }
  const checked = async (...cmd: string[]) => {
    const result = await run(...cmd)
    if (result.code !== 0) throw new Error(result.output)
  }
  try {
    for (const dir of ['.githooks', 'packages/consumer', 'packages/value']) {
      mkdirSync(join(root, dir), { recursive: true })
    }
    copyFileSync(hook, join(root, '.githooks/pre-commit'))
    write('.gitignore', 'node_modules/\n.bun-cache/\n')
    write('package.json', JSON.stringify({
      name: 'commit-fixture', private: true, workspaces: ['packages/*'],
      dependencies: { '@probe/consumer': 'workspace:*' },
      scripts: {
        'check:commit': 'bun verify.ts',
        // hook 安装依赖不得执行生命周期脚本。
        prepare: 'bun -e "process.exit(41)"',
      },
    }))
    write('packages/consumer/package.json', JSON.stringify({
      name: '@probe/consumer', exports: './index.ts', dependencies: { '@probe/value': 'workspace:*' },
    }))
    write('packages/consumer/index.ts', 'export { value } from "@probe/value"\n')
    write('packages/value/package.json', JSON.stringify({ name: '@probe/value', exports: './index.ts' }))
    write('packages/value/index.ts', 'export const value = 2\n')
    write('verify.ts', [
      'import { value } from "@probe/consumer"',
      'import { existsSync, realpathSync } from "node:fs"',
      'if (value !== 2) throw new Error("STAGED_VALUE=" + value)',
      'if (existsSync("untracked.test.ts")) throw new Error("UNTRACKED_INCLUDED")',
      'console.log("CWD=" + realpathSync(process.cwd()))',
      'console.log("STAGED_OK")',
    ].join('\n'))
    await checked('git', 'init', '--quiet')
    await checked(process.execPath, 'install', '--offline', '--ignore-scripts')
    await checked('git', 'add', '.')
    return {
      directory: root, write, checked,
      check: () => run('sh', '.githooks/pre-commit'),
      commitInit: () => checked(
        'git', '-c', 'user.name=test', '-c', 'user.email=test@example.com',
        'commit', '--quiet', '-m', 'init',
      ),
      dispose: () => rmSync(root, { recursive: true, force: true }),
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

function reportedCwd(output: string): string {
  const match = output.match(/^CWD=(.+)$/m)
  if (!match) throw new Error(`missing CWD marker in output:\n${output}`)
  return match[1]!
}

test('workspace 依赖读取暂存版本，未暂存修改与未跟踪文件不参与提交门禁', async () => {
  const f = await fixture()
  try {
    f.write('packages/value/index.ts', 'export const value = 999\n')
    f.write('untracked.test.ts', 'throw new Error("本地草稿")\n')
    const result = await f.check()
    expect(result.code, result.output).toBe(0)
    expect(result.output).toContain('STAGED_OK')
    expect(reportedCwd(result.output)).not.toBe(realpathSync(f.directory))
  } finally { f.dispose() }
})

test('工作区与暂存树完全一致且无依赖变更时直接走快路径校验', async () => {
  const f = await fixture()
  try {
    f.write('.gitignore', 'node_modules/\n.bun-cache/\n*.log\n')
    await f.checked('git', 'add', '.gitignore')
    await f.commitInit()
    f.write('note.txt', 'clean staged change\n')
    f.write('local.log', 'ignored file must not force snapshot\n')
    await f.checked('git', 'add', 'note.txt')
    const result = await f.check()
    expect(result.code, result.output).toBe(0)
    expect(result.output).toContain('STAGED_OK')
    expect(reportedCwd(result.output)).toBe(realpathSync(f.directory))
  } finally { f.dispose() }
})

test('仅存在未跟踪文件时仍回退到暂存快照', async () => {
  const f = await fixture()
  try {
    await f.commitInit()
    f.write('note.txt', 'staged\n')
    await f.checked('git', 'add', 'note.txt')
    f.write('draft.txt', 'untracked\n')
    const result = await f.check()
    expect(result.code, result.output).toBe(0)
    expect(result.output).toContain('STAGED_OK')
    expect(reportedCwd(result.output)).not.toBe(realpathSync(f.directory))
  } finally { f.dispose() }
})

test('缺少 node_modules 或 node_modules 为软链时仍回退到暂存快照', async () => {
  const f = await fixture()
  const external = mkdtempSync(join(tmpdir(), 'magic-commit-nm-'))
  try {
    await f.commitInit()
    f.write('note.txt', 'staged\n')
    await f.checked('git', 'add', 'note.txt')
    rmSync(join(f.directory, 'node_modules'), { recursive: true })
    const missing = await f.check()
    expect(missing.code, missing.output).toBe(0)
    expect(missing.output).toContain('STAGED_OK')
    expect(reportedCwd(missing.output)).not.toBe(realpathSync(f.directory))
    expect(existsSync(join(f.directory, 'node_modules'))).toBe(false)

    symlinkSync(external, join(f.directory, 'node_modules'))
    const linked = await f.check()
    expect(linked.code, linked.output).toBe(0)
    expect(linked.output).toContain('STAGED_OK')
    expect(reportedCwd(linked.output)).not.toBe(realpathSync(f.directory))
  } finally {
    rmSync(external, { recursive: true, force: true })
    f.dispose()
  }
})

test('工作区已修好也不能掩盖暂存的错误依赖', async () => {
  const f = await fixture()
  try {
    f.write('packages/value/index.ts', 'export const value = 1\n')
    await f.checked('git', 'add', 'packages/value/index.ts')
    f.write('packages/value/index.ts', 'export const value = 2\n')
    const result = await f.check()
    expect(result.code, result.output).not.toBe(0)
    expect(result.output).toContain('STAGED_VALUE=1')
  } finally { f.dispose() }
})

test('暂存依赖与锁文件不一致时拒绝提交，不沿用工作区已装依赖', async () => {
  const f = await fixture()
  try {
    // 两个版本都能在夹具内离线解析，失败必须来自冻结的锁文件而非缓存缺失。
    const source = join(f.directory, 'fixtures/source/package')
    mkdirSync(source, { recursive: true })
    for (const version of ['1.0.0', '2.0.0']) {
      writeFileSync(join(source, 'package.json'), JSON.stringify({ name: '@probe/archive', version }))
      await f.checked('tar', '-czf', `fixtures/archive-${version}.tgz`, '-C', 'fixtures/source', 'package')
    }
    rmSync(join(f.directory, 'fixtures/source'), { recursive: true })
    const manifest = JSON.parse(readFileSync(join(f.directory, 'package.json'), 'utf8'))
    manifest.dependencies['@probe/archive'] = 'file:fixtures/archive-1.0.0.tgz'
    f.write('package.json', JSON.stringify(manifest))
    await f.checked(process.execPath, 'install', '--offline', '--ignore-scripts')
    await f.checked('git', 'add', '.')

    manifest.dependencies['@probe/archive'] = 'file:fixtures/archive-2.0.0.tgz'
    f.write('package.json', JSON.stringify(manifest))
    await f.checked('git', 'add', 'package.json')
    const result = await f.check()
    expect(result.code, result.output).not.toBe(0)
    expect(result.output).toContain('lockfile had changes, but lockfile is frozen')
  } finally { f.dispose() }
})
