import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  classifyProcessLeak,
  extractHomeFlag,
  parsePsLine,
  processGroupAlive,
  terminateProcessGroup,
  type ProcessLeakScope,
} from '../scripts/test-layer.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')
const FIXTURE = join(REPO_ROOT, 'apps/apple/MagicCodeTests/Fixtures/controlled-helper.py')

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    const stat = Bun.spawnSync(['/bin/ps', '-o', 'stat=', '-p', String(pid)], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const flag = new TextDecoder().decode(stat.stdout).trim()
    return flag !== '' && !flag.startsWith('Z')
  } catch {
    return false
  }
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await Bun.sleep(25)
  }
}

function makeFixtureHome(control: Record<string, unknown>): {
  readonly home: string
  readonly start: () => { readonly pid: number; readonly socket: string }
  readonly readState: () => { readonly state: string; readonly record?: { readonly pid: number; readonly socket: string } }
} {
  const home = realpathSync(mkdtempSync('/tmp/magic-system-test-leak-'))
  writeFileSync(join(home, 'control.json'), JSON.stringify(control))
  const track = { pid: 0, socket: '' }
  cleanups.push(async () => {
    if (track.pid > 1 && pidAlive(track.pid)) {
      try { process.kill(track.pid, 'SIGKILL') } catch { /* exited */ }
      await waitUntil(() => !pidAlive(track.pid), `fixture ${track.pid} reaped`, 2_000).catch(() => {})
    }
    if (track.socket !== '') rmSync(track.socket, { force: true })
    rmSync(home, { recursive: true, force: true })
  })
  return {
    home,
    readState: () => JSON.parse(readFileSync(join(home, 'engine.json'), 'utf8')),
    start() {
      const res = Bun.spawnSync(
        ['/usr/bin/python3', FIXTURE, 'service', 'start', '--home', home],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      if (res.exitCode !== 0) {
        throw new Error(`controlled-helper start failed: ${new TextDecoder().decode(res.stderr)}`)
      }
      const parsed = JSON.parse(new TextDecoder().decode(res.stdout)) as {
        readonly state: string
        readonly record: { readonly pid: number; readonly socket: string }
      }
      expect(parsed.state).toBe('ready')
      track.pid = parsed.record.pid
      track.socket = parsed.record.socket
      expect(pidAlive(track.pid)).toBe(true)
      expect(existsSync(track.socket)).toBe(true)
      return track
    },
  }
}

describe('controlled-helper.py 生命周期自收尾保护', () => {
  test('home 目录被删除后自动退出并删除 Unix socket', async () => {
    const fixture = makeFixtureHome({ protocol: 5, ownerPid: null })
    const { pid, socket } = fixture.start()

    rmSync(fixture.home, { recursive: true, force: true })
    await waitUntil(() => !pidAlive(pid), 'fixture exited after home deleted')
    expect(existsSync(socket)).toBe(false)
  }, 15_000)

  test('达到 maxLifetimeSeconds 上限后自动退出并发布 stopped', async () => {
    const fixture = makeFixtureHome({ protocol: 5, ownerPid: null, maxLifetimeSeconds: 0.4 })
    const { pid, socket } = fixture.start()

    await waitUntil(() => !pidAlive(pid), 'fixture exited after maxLifetimeSeconds')
    expect(existsSync(socket)).toBe(false)
    expect(fixture.readState().state).toBe('stopped')
  }, 15_000)

  test('ownerPid 退出后自动退出并清理 Unix socket', async () => {
    const owner = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    cleanups.push(async () => {
      if (owner.exitCode === null) {
        try { owner.kill('SIGKILL') } catch { /* exited */ }
      }
      await owner.exited.catch(() => {})
    })
    const fixture = makeFixtureHome({ protocol: 5, ownerPid: owner.pid })
    const { pid, socket } = fixture.start()

    owner.kill('SIGKILL')
    await owner.exited
    await waitUntil(() => !pidAlive(pid), 'fixture exited after owner died')
    expect(existsSync(socket)).toBe(false)
    expect(fixture.readState().state).toBe('stopped')
  }, 15_000)

  test('收到 SIGTERM 后干净退出并清理 Unix socket 与 engine.json', async () => {
    const fixture = makeFixtureHome({ protocol: 5, ownerPid: null })
    const { pid, socket } = fixture.start()

    process.kill(pid, 'SIGTERM')
    await waitUntil(() => !pidAlive(pid), 'fixture exited after SIGTERM')
    expect(existsSync(socket)).toBe(false)
    expect(fixture.readState().state).toBe('stopped')
  }, 15_000)
})

describe('test-layer.ts 进程组清理与泄漏识别', () => {
  test('terminateProcessGroup 对忽略 SIGTERM 的子进程组升级 SIGKILL 彻底清理', async () => {
    const child = Bun.spawn(
      [process.execPath, '-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', detached: true },
    )
    cleanups.push(async () => {
      if (child.exitCode === null) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* exited */ }
      }
      await child.exited.catch(() => {})
    })
    const reader = child.stdout.getReader()
    const first = await Promise.race([
      reader.read(),
      Bun.sleep(5_000).then(() => { throw new Error('子进程未输出 ready') }),
    ])
    reader.releaseLock()
    expect(new TextDecoder().decode(first.value)).toContain('ready')
    expect(processGroupAlive(child.pid)).toBe(true)

    await terminateProcessGroup(child.pid, 'SIGTERM', 200)
    await Promise.race([child.exited, Bun.sleep(2_000)])
    expect(processGroupAlive(child.pid)).toBe(false)
  }, 15_000)

  test('classifyProcessLeak 准确识别 worktree/temp 泄漏且绝不命中受保护 HOME 或无关进程', () => {
    const scope: ProcessLeakScope = {
      root: '/work/magic',
      resolvedRoot: '/work/magic',
      protectedHomes: new Set(['/Users/alice']),
      selfPid: 100,
      childGroupPid: 5000,
    }

    expect(extractHomeFlag('python3 fixture.py --serve --home "/Users/alice"')).toBe('/Users/alice')
    expect(
      classifyProcessLeak(
        parsePsLine('201 1 201 /usr/bin/python3 /tmp/magic-system-test-abc/components/magic-engine --serve --home /tmp/magic-system-test-abc')!,
        scope,
      ),
    ).toBe('fixture-serve')
    expect(
      classifyProcessLeak(
        parsePsLine('202 1 5000 bun test --test-worker')!,
        scope,
      ),
    ).toBe('test-worker')
    expect(
      classifyProcessLeak(
        parsePsLine('203 1 9999 /usr/local/bin/bun test /work/magic/packages/foo.test.ts --test-worker')!,
        scope,
      ),
    ).toBe('test-worker')
    expect(
      classifyProcessLeak(
        parsePsLine("204 1 5000 bun -e process.on('SIGTERM',()=>{});setInterval(()=>{},1000)")!,
        scope,
      ),
    ).toBe('test-group')
    expect(
      classifyProcessLeak(
        parsePsLine('205 1 205 /work/magic/apps/engine/src/engine.ts serve --home /tmp/magic-x')!,
        scope,
      ),
    ).toBe('engine')

    // 受保护用户 HOME 实例与无关进程必须放行
    expect(
      classifyProcessLeak(
        parsePsLine('301 1 301 /work/magic/apps/engine/src/engine.ts serve --home /Users/alice')!,
        scope,
      ),
    ).toBeUndefined()
    expect(
      classifyProcessLeak(
        parsePsLine('302 1 302 /usr/local/bin/bun test /other/repo/a.test.ts --test-worker')!,
        scope,
      ),
    ).toBeUndefined()
    expect(
      classifyProcessLeak(
        parsePsLine('303 1 303 /usr/bin/python3 -m http.server 8000')!,
        scope,
      ),
    ).toBeUndefined()
  })
})
