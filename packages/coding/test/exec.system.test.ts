/**
 * 沙箱执行、命令目录追踪、sudo 凭证隔离与进程组回收系统测试。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { ExecResult, OutputDelta } from '@magic/protocol'
import type { Sandbox } from '@magic/coding'
import { createProcessLedger, createToolRuntime, reapOwned, startTimeOf } from '@magic/agent-core'
import { createCodingToolExtension, createPermissionGate, createSandbox, createWorkspaceService, defineToolsetV1, validateSudoPassword } from '@magic/coding'
import { runCommand } from '../src/resources/exec.ts'
import { makeFauxRecords, makeFauxSink, makeTestStamper } from './support/faux/index.ts'
import { makeGateHooks } from './tools/helpers.ts'

const roots: string[] = []
const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'magic-exec-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function sandboxOn(root: string): { box: Sandbox; root: string } {
  const workspace = createWorkspaceService({ roots: [root] })
  return { box: createSandbox({ workspace }), root: workspace.defaultRoot() }
}

function sandboxOnAll(raw: readonly string[]): { box: Sandbox; roots: readonly string[] } {
  const workspace = createWorkspaceService({ roots: raw })
  return { box: createSandbox({ workspace }), roots: workspace.roots() }
}

function nth(list: readonly string[], index: number): string {
  const value = list[index]
  if (value === undefined) throw new Error(`夹具未造出第 ${index + 1} 条根`)
  return value
}

function freshSandbox(): { box: Sandbox; root: string } {
  return sandboxOn(freshRoot())
}

function okOf(result: ExecResult): Extract<ExecResult, { ok: true }> {
  if (!result.ok) throw new Error(`期望命令跑过，实为沙箱失败：${result.reason}（${result.message}）`)
  return result
}

function streamsOf(result: ExecResult): { stdout: string; stderr: string; exit: number } {
  const ok = okOf(result)
  return { stdout: ok.stdout, stderr: ok.stderr, exit: ok.exit }
}

function failureOf(result: ExecResult): { reason: string; message: string } {
  if (result.ok) throw new Error(`期望沙箱级失败，实为命令跑过：exit=${result.exit}`)
  return { reason: result.reason, message: result.message }
}

function timedOutOf(result: ExecResult): Extract<ExecResult, { ok: false; reason: 'timeout' }> {
  if (result.ok || result.reason !== 'timeout') {
    const what = result.ok ? `命令跑过（exit=${result.exit}）` : `reason=${result.reason}`
    throw new Error(`期望超时，实为${what}`)
  }
  return result
}

const bodyOf = (stdout: string): string => {
  const at = stdout.indexOf('…（截断：')
  if (at === -1) return stdout
  const end = stdout.indexOf('\n', at)
  return `${stdout.slice(0, at).replace(/\n$/, '')}${end === -1 ? '' : stdout.slice(end + 1)}`
}

describe('shell 目录追踪与 activeRoot 回落', () => {
  function room(): { root: string; sub: string; file: string } {
    const root = realpathSync(freshRoot())
    const sub = join(root, 'sub')
    mkdirSync(sub)
    return { root, sub, file: join(root, 'reported-cwd') }
  }

  const command = (cwd: string, cwdFile: string) => ({
    cwd,
    cwdFile,
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
  })

  test('命令结束时报回真实 PWD（正常 / exit N / set -e），cd 失败与 exec 替换保持确定口径', async () => {
    const r = room()
    const normal = await runCommand('cd sub', command(r.root, r.file))
    expect(normal.ok && normal.cwd).toBe(r.sub)

    const exited = await runCommand('cd sub; exit 3', command(r.root, r.file))
    expect(exited.ok && exited.exit).toBe(3)
    expect(exited.ok && exited.cwd).toBe(r.sub)

    const failed = await runCommand('set -e; cd /no-such-magic-dir', command(r.root, r.file))
    expect(failed.ok && failed.exit).not.toBe(0)
    expect(failed.ok && failed.cwd).toBe(r.root)

    const kept = await runCommand('cd /no-such-magic-dir || true', command(r.root, r.file))
    expect(kept.ok && kept.cwd).toBe(r.root)

    const replaced = await runCommand('exec true', command(r.root, r.file))
    expect(replaced.ok && replaced.cwd).toBeUndefined()
  })

  test('沙箱记住 sessionCwd、一次性 cwd 覆盖、被删目录回落、cd - 与非 POSIX shell 兜底', async () => {
    const r = room()
    mkdirSync(join(r.sub, 'nested'))
    const sandbox = createSandbox({ workspace: createWorkspaceService({ roots: [r.root] }) })

    const moved = await sandbox.exec('cd sub', {})
    expect(moved.ok && moved.cwd).toBe(r.sub)
    expect(sandbox.sessionCwd?.()).toBe(r.sub)
    expect((await sandbox.exec('pwd', {})).ok && streamsOf(await sandbox.exec('pwd', {})).stdout.trim()).toBe(r.sub)

    const override = await sandbox.exec('pwd', { cwd: r.root })
    expect(override.ok && override.stdout.trim()).toBe(r.root)
    expect(sandbox.sessionCwd?.()).toBe(r.sub)

    const nested = await sandbox.exec('pwd', { cwd: 'nested' })
    expect(nested.ok && nested.stdout.trim()).toBe(join(r.sub, 'nested'))
    expect(streamsOf(await sandbox.exec('pwd', {})).stdout.trim()).toBe(r.sub)

    rmSync(r.sub, { recursive: true, force: true })
    expect(streamsOf(await sandbox.exec('pwd', {})).stdout.trim()).toBe(r.root)

    mkdirSync(join(r.root, 'back'))
    const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? r.root }
    const backBox = createSandbox({ workspace: createWorkspaceService({ roots: [r.root] }), env })
    await backBox.exec('cd back', {})
    const back = await backBox.exec('cd -', {})
    expect(back.ok && back.cwd).toBe(r.root)
    expect(streamsOf(await backBox.exec('pwd', {})).stdout.trim()).toBe(r.root)

    if (existsSync('/bin/csh')) {
      const csh = createSandbox({ workspace: createWorkspaceService({ roots: [r.root] }), shell: '/bin/csh' })
      const out = await csh.exec('echo ok', {})
      expect(out.ok && out.stdout.trim()).toBe('ok')
      expect(out.ok && out.cwd).toBeUndefined()
    }
    const broken = createSandbox({ workspace: createWorkspaceService({ roots: [r.root] }), shell: '/no-such-shell-magic' })
    expect(streamsOf(await broken.exec('echo ok', {})).stdout.trim()).toBe('ok')
  })

  test('activeRoot 与 exec 内 cd 互不干扰，普通 cd 目录被删后回落 activeRoot', async () => {
    const root = freshRoot()
    const primary = join(root, 'primary')
    const worktree = join(root, 'worktree')
    const subdir = join(worktree, 'sub')
    const ephemeral = join(worktree, 'temp-dir')
    mkdirSync(primary)
    mkdirSync(subdir, { recursive: true })
    mkdirSync(ephemeral, { recursive: true })

    const realWorktree = realpathSync(worktree)
    const realSubdir = realpathSync(subdir)
    const sandbox = createSandbox({ workspace: createWorkspaceService({ roots: [primary] }) })
    sandbox.setActiveRoot?.(worktree)

    const cdRes = await sandbox.exec('cd sub && pwd', {})
    expect(cdRes.ok).toBe(true)
    expect(sandbox.sessionCwd?.()).toBe(realSubdir)
    expect(sandbox.activeRoot?.()).toBe(realWorktree)

    await sandbox.exec('cd ../temp-dir', {})
    rmSync(ephemeral, { recursive: true, force: true })
    const res = await sandbox.exec('pwd', {})
    expect(res.ok && res.stdout.trim()).toBe(realWorktree)
    expect(sandbox.sessionCwd?.()).toBe(realWorktree)
  })

  test('经 defineExecTool() 连续执行 cd sub 与 pwd 持久化 sessionCwd，目录被删后回落 defaultRoot', async () => {
    const root = realpathSync(freshRoot())
    const sub = join(root, 'sub')
    mkdirSync(sub)
    const workspace = createWorkspaceService({ roots: [root] })
    const sandbox = createSandbox({ workspace })
    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session: 'exec-cd-tool' })
    const records = makeFauxRecords()
    const gate = createPermissionGate({ sink, stamper })
    const extension = createCodingToolExtension({ workspace, sandbox, gate, trashAvailable: false })
    const runtime = createToolRuntime({
      hooks: makeGateHooks(gate, extension),
      sink,
      stamper,
      blobs: records.blobs,
      tools: defineToolsetV1(),
      extension,
    })

    const moved = await runtime.invoke({ id: 'c1', name: 'exec', args: { command: 'cd sub', description: '进入子目录' } }, {})
    expect(moved.ok).toBe(true)
    expect(sandbox.sessionCwd?.()).toBe(sub)

    const printed = await runtime.invoke({ id: 'c2', name: 'exec', args: { command: 'pwd', description: '确认目录' } }, {})
    expect(printed.ok).toBe(true)
    expect(printed.output).toContain(sub)

    rmSync(sub, { recursive: true, force: true })
    const recovered = await runtime.invoke({ id: 'c3', name: 'exec', args: { command: 'pwd', description: '失效目录回落' } }, {})
    expect(recovered.ok).toBe(true)
    expect(recovered.output).toContain(root)
    expect(sandbox.sessionCwd?.()).toBe(root)
  })
})

describe('exec 基础回环与多根解析', () => {
  test('常规命令、stderr 分流、非 0 退出码、exit 127 与相对 cwd', async () => {
    const { box, root } = freshSandbox()
    expect(streamsOf(await box.exec('echo hello', {}))).toEqual({ stdout: 'hello\n', stderr: '', exit: 0 })
    expect(streamsOf(await box.exec('echo out; echo err >&2', {}))).toEqual({ stdout: 'out\n', stderr: 'err\n', exit: 0 })
    expect(streamsOf(await box.exec('exit 3', {})).exit).toBe(3)

    const missing = await box.exec('definitely-not-a-command-xyz', {})
    expect(missing.ok).toBe(true)
    expect(streamsOf(missing).exit).toBe(127)
    expect(streamsOf(missing).stderr).toContain('not found')

    expect(streamsOf(await box.exec('pwd', {})).stdout.trim()).toBe(root)
    writeFileSync(join(root, 'marker.txt'), 'x')
    expect(streamsOf(await box.exec('ls', { cwd: '.' })).stdout).toContain('marker.txt')
  })

  test('多根 cwd 解析、声明原形与根外 cwd 启动', async () => {
    const [first, second] = [freshRoot(), freshRoot()]
    const { box, roots: real } = sandboxOnAll([first, second])
    expect(streamsOf(await box.exec('pwd', {})).stdout.trim()).toBe(nth(real, 0))
    writeFileSync(join(nth(real, 0), 'in-first.txt'), 'x')
    expect(streamsOf(await box.exec('ls', { cwd: '.' })).stdout).toContain('in-first.txt')

    writeFileSync(join(nth(real, 1), 'in-second.txt'), 'x')
    expect(streamsOf(await box.exec('pwd', { cwd: nth(real, 1) })).stdout.trim()).toBe(nth(real, 1))
    expect(streamsOf(await box.exec('pwd', { cwd: `../${basename(nth(real, 1))}` })).stdout.trim()).toBe(nth(real, 1))

    const outside = realpathSync(freshRoot())
    expect(streamsOf(await box.exec('pwd', { cwd: outside })).stdout.trim()).toBe(outside)
    expect(streamsOf(await box.exec('pwd', { cwd: '..' })).stdout.trim()).toBe(join(nth(real, 0), '..'))

    const target = freshRoot()
    const alias = join(freshRoot(), 'proj')
    symlinkSync(target, alias)
    writeFileSync(join(target, 'in-alias.txt'), 'x')
    const aliasBox = sandboxOn(alias).box
    expect(streamsOf(await aliasBox.exec('ls', { cwd: alias })).stdout).toContain('in-alias.txt')
    expect(streamsOf(await aliasBox.exec('ls', {})).stdout).toContain('in-alias.txt')
  })
})

describe('exec 流式增量与输出超限截断', () => {
  test('增量实时到达且两道流各归各 channel、不产生 UTF-8 断字乱码', async () => {
    const { box } = freshSandbox()
    const deltas: OutputDelta[] = []
    let firstDeltaAt = 0
    const started = Date.now()
    const r1 = await box.exec('printf A; sleep 0.25; printf B', {
      onOutput: (delta) => {
        firstDeltaAt ||= Date.now() - started
        deltas.push(delta)
      },
    })
    expect(deltas.map((d) => d.text).join('')).toBe('AB')
    expect(streamsOf(r1).stdout).toBe('AB')
    expect(firstDeltaAt).toBeGreaterThan(0)
    expect(firstDeltaAt).toBeLessThan(200)

    const chDeltas: OutputDelta[] = []
    const r2 = await box.exec('printf o1; printf e1 >&2; sleep 0.1; printf o2; printf e2 >&2', {
      onOutput: (d) => chDeltas.push(d),
    })
    const { stdout, stderr } = streamsOf(r2)
    expect(chDeltas.filter((d) => d.channel === 'stdout').map((d) => d.text).join('')).toBe('o1o2')
    expect(chDeltas.filter((d) => d.channel === 'stderr').map((d) => d.text).join('')).toBe('e1e2')
    expect(stdout).toBe('o1o2')
    expect(stderr).toBe('e1e2')

    const utfDeltas: OutputDelta[] = []
    const r3 = await box.exec('printf "中%.0s" $(seq 1 500)', { onOutput: (d) => utfDeltas.push(d) })
    const joined = utfDeltas.map((d) => d.text).join('')
    expect(joined).toBe(streamsOf(r3).stdout)
    expect(joined).not.toContain('\uFFFD')
    expect(joined).toHaveLength(500)
  })

  test('超限保留头尾并指路 read、边界严格对齐、流各自独立且 5MB 大输出不卡死', async () => {
    const { box } = freshSandbox()
    const CAP = 64

    const deltas: OutputDelta[] = []
    const over = await box.exec('printf "A%.0s" $(seq 1 500)', {
      maxOutputBytes: CAP,
      onOutput: (d) => deltas.push(d),
    })
    if (!over.ok) throw new Error('期望命令跑过')
    expect(over.truncated).toBe(true)
    expect(bodyOf(over.stdout)).toBe('A'.repeat(CAP))
    expect(over.stdout.startsWith('A'.repeat(CAP / 2))).toBe(true)
    expect(over.stdout.endsWith('A'.repeat(CAP / 2))).toBe(true)
    expect(over.stdout).toContain('中间省略 436 字节')
    expect(over.stdout).toContain('read')
    expect(deltas.map((d) => d.text).join('')).toBe(over.stdout)

    const tailConclusion = await box.exec('seq 1 5000 | sed "s/^/noise-/"; echo 结论在这', { maxOutputBytes: 1024 })
    if (!tailConclusion.ok) throw new Error('期望命令跑过')
    expect(tailConclusion.stdout.startsWith('noise-1\n')).toBe(true)
    expect(tailConclusion.stdout.endsWith('结论在这\n')).toBe(true)

    const exact = await box.exec('printf "A%.0s" $(seq 1 64)', { maxOutputBytes: CAP })
    expect(okOf(exact).truncated).toBeUndefined()
    expect(okOf(exact).stdout).toHaveLength(CAP)

    const within = await box.exec('printf "A%.0s" $(seq 1 50)', { maxOutputBytes: CAP })
    expect(okOf(within).truncated).toBeUndefined()
    expect(okOf(within).stdout).toBe('A'.repeat(50))

    const separateStreams = await box.exec('printf "A%.0s" $(seq 1 500); printf "E%.0s" $(seq 1 3) >&2', { maxOutputBytes: CAP })
    expect(okOf(separateStreams).truncated).toBe(true)
    expect(okOf(separateStreams).stderr).toBe('EEE')

    const multiByte = await box.exec('printf "中%.0s" $(seq 1 20)', { maxOutputBytes: 10 })
    expect(okOf(multiByte).truncated).toBe(true)
    expect(okOf(multiByte).stdout).not.toContain('\uFFFD')
    expect(bodyOf(okOf(multiByte).stdout)).toBe('中中')

    const large = await box.exec('yes x | head -c 5000000; echo DONE >&2', { maxOutputBytes: 1024, timeoutMs: 20_000 })
    expect(streamsOf(large).exit).toBe(0)
    expect(okOf(large).truncated).toBe(true)
    expect(streamsOf(large).stderr).toBe('DONE\n')
  })
})

describe('exec 超时、取消、异常回调、无上界与进程组清理', () => {
  test('超时带出已产出输出、杀孙进程；spawn 报错点出缺失 cwd；自杀 137 不混作超时', async () => {
    const { box, root } = freshSandbox()
    const escaped = join(root, 'escaped.txt')
    const started = Date.now()
    const timed = await box.exec(`(sleep 1; touch ${escaped}) & printf 半截; printf 警告 >&2; sleep 5`, { timeoutMs: 250 })
    expect(Date.now() - started).toBeLessThan(3000)
    const hit = timedOutOf(timed)
    expect(hit.stdout).toBe('半截')
    expect(hit.stderr).toBe('警告')
    expect(hit.timeoutMs).toBe(250)
    await waitMs(1100)
    expect(existsSync(escaped)).toBe(false)

    expect(failureOf(await box.exec('pwd', { cwd: join(freshRoot(), 'missing') })).reason).toBe('spawn')
    const badCwd = await box.exec('echo hi', { cwd: 'no-such-dir' })
    expect(failureOf(badCwd).reason).toBe('spawn')
    expect(failureOf(badCwd).message).toContain(join(root, 'no-such-dir'))

    expect(streamsOf(await box.exec('kill -9 $$', { timeoutMs: 5000 })).exit).toBe(137)
  })

  test('AbortSignal 取消保留前置输出、连同孙进程回收；预中止不启动；事后中止不误伤', async () => {
    const { box, root } = freshSandbox()
    const preAborted = new AbortController()
    preAborted.abort()
    const neverMarker = join(root, 'never.txt')
    expect(await box.exec(`touch ${neverMarker}`, { signal: preAborted.signal })).toMatchObject({ ok: false, reason: 'spawn' })
    expect(existsSync(neverMarker)).toBe(false)

    const cancelMarker = join(root, 'cancel-escaped.txt')
    const c1 = new AbortController()
    const deltas: OutputDelta[] = []
    const p1 = box.exec(`(sleep 1; touch ${cancelMarker}) & printf hello; sleep 5`, {
      signal: c1.signal,
      onOutput: (d) => deltas.push(d),
    })
    setTimeout(() => c1.abort(), 150)
    const r1 = await p1
    expect(r1).toMatchObject({ ok: false, reason: 'canceled', stdout: 'hello', cleanup: { confirmed: true } })
    expect(deltas.map((d) => d.text).join('')).toBe('hello')
    await waitMs(1100)
    expect(existsSync(cancelMarker)).toBe(false)

    const c2 = new AbortController()
    const done = await box.exec('echo ok', { signal: c2.signal })
    c2.abort()
    expect(streamsOf(done).stdout).toBe('ok\n')
  })

  test('onOutput 抛错时异常上抛且按进程组收净；无上界与非法 timeoutMs 不提前截断', async () => {
    const { box, root } = freshSandbox()
    const leaked = join(root, 'leaked.txt')
    const thrown = await box.exec(`(sleep 0.6; touch ${leaked}) & printf tick; sleep 5`, {
      onOutput: () => { throw new Error('消费者炸了') },
    })
    expect(thrown).toMatchObject({ ok: false, reason: 'cleanup', stdout: 'tick', cleanup: { confirmed: true } })
    if (!thrown.ok) expect(thrown.message).toContain('消费者炸了')
    await waitMs(700)
    expect(existsSync(leaked)).toBe(false)

    expect(okOf(await box.exec('printf hello', { maxOutputBytes: Number.NaN })).truncated).toBeUndefined()
    expect(streamsOf(await box.exec('printf done', { timeoutMs: Number.NaN })).stdout).toBe('done')
    expect(streamsOf(await box.exec('printf a', { timeoutMs: 0 })).stdout).toBe('a')
    expect(streamsOf(await box.exec('printf b', { timeoutMs: null })).stdout).toBe('b')

    const BOUND = 250
    const LONG = 600
    expect(timedOutOf(await box.exec(`sleep ${LONG / 1_000}`, { timeoutMs: BOUND })).timeoutMs).toBe(BOUND)
    const survived = await box.exec(`sleep ${LONG / 1_000} && printf survived`, {})
    expect(streamsOf(survived)).toEqual({ stdout: 'survived', stderr: '', exit: 0 })
  }, 10_000)

  test('主 shell 提前退出时脱离进程仍受超时、取消、ledger 核查与强杀未确认约束', async () => {
    const options = { cwd: '/tmp', timeoutMs: null, maxOutputBytes: 1024 } as const
    const inherited = 'cd /tmp && /bin/sleep 30 >/dev/null 2>&1 & echo parent-done'

    const l1 = createProcessLedger()
    expect(await runCommand(inherited, { ...options, timeoutMs: 200, ledger: l1 })).toMatchObject({
      ok: false, reason: 'timeout', stdout: 'parent-done\n', cleanup: { confirmed: true },
    })
    expect(l1.list()).toEqual([])

    const l2 = createProcessLedger()
    const c = new AbortController()
    expect(await runCommand(inherited, {
      ...options,
      ledger: l2,
      signal: c.signal,
      onOutput: d => { if (d.text.includes('parent-done')) c.abort() },
    })).toMatchObject({ ok: false, reason: 'canceled', stdout: 'parent-done\n', cleanup: { confirmed: true } })
    expect(l2.list()).toEqual([])

    const l3 = createProcessLedger()
    try {
      const r3 = await runCommand('(cd /tmp && /bin/sleep 30) >/dev/null 2>&1 & echo parent-done', { ...options, ledger: l3 })
      expect(r3).toMatchObject({ ok: true, exit: 0, stdout: 'parent-done\n' })
      expect(l3.list()).toHaveLength(1)
      expect(await startTimeOf(l3.list()[0]!.pgid)).toBe(l3.list()[0]!.startedAt)
    } finally {
      await Promise.all(l3.list().map(owned => reapOwned(owned)))
    }
    expect(l3.list()).toEqual([])

    const l4 = createProcessLedger()
    let killed = false
    const r4 = await runCommand('echo ready; sleep 1.5', {
      ...options,
      ledger: l4,
      onOutput: delta => {
        if (!killed && delta.text.includes('ready')) {
          killed = true
          process.kill(l4.list()[0]!.pgid, 'SIGKILL')
        }
      },
    })
    expect(r4).toMatchObject({ ok: false, reason: 'cleanup', stdout: 'ready\n', cleanup: { confirmed: false }, outputIncomplete: true })
    const deadline = Date.now() + 3000
    while (l4.list().length && Date.now() < deadline) await waitMs(20)
    expect(l4.list()).toEqual([])
  })
})

describe('sudo -S -v 专用认证系统边界', () => {
  function fakeSudo(): { readonly dir: string; readonly env: Record<string, string> } {
    const dir = freshRoot()
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const script = join(bin, 'sudo')
    writeFileSync(script, [
      '#!/bin/sh',
      'printf "%s" "$*" > "$FAKE_SUDO_ARGS"',
      'env > "$FAKE_SUDO_ENV"',
      'IFS= read -r password',
      'printf "%s" "$password" > "$FAKE_SUDO_STDIN"',
      '[ "$password" = "correct-password" ] || { echo "Sorry, try again." >&2; exit 1; }',
      'exit 0',
      '',
    ].join('\n'))
    chmodSync(script, 0o755)
    return {
      dir,
      env: {
        ...process.env as Record<string, string>,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        FAKE_SUDO_ARGS: join(dir, 'args'),
        FAKE_SUDO_ENV: join(dir, 'env'),
        FAKE_SUDO_STDIN: join(dir, 'stdin'),
      },
    }
  }

  test('密码只走 stdin、密码错误不重试、取消与缺失 sudo 如实返回', async () => {
    const fake1 = fakeSudo()
    expect(await validateSudoPassword('correct-password', { cwd: fake1.dir, env: fake1.env })).toEqual({ ok: true })
    expect(readFileSync(join(fake1.dir, 'args'), 'utf8')).toBe('-S -v')
    expect(readFileSync(join(fake1.dir, 'stdin'), 'utf8')).toBe('correct-password')
    expect(readFileSync(join(fake1.dir, 'env'), 'utf8')).not.toContain('correct-password')

    const fake2 = fakeSudo()
    const wrong = await validateSudoPassword('wrong-password', { cwd: fake2.dir, env: fake2.env })
    expect(wrong.ok).toBe(false)
    expect(wrong).toMatchObject({ detail: expect.stringContaining('Sorry, try again.') })

    const fake3 = fakeSudo()
    const controller = new AbortController()
    controller.abort()
    expect(await validateSudoPassword('correct-password', { cwd: fake3.dir, env: fake3.env, signal: controller.signal })).toEqual({
      ok: false, detail: '已取消',
    })

    const emptyDir = freshRoot()
    const missing = await validateSudoPassword('x', { cwd: emptyDir, env: { PATH: emptyDir } })
    expect(missing.ok).toBe(false)
    expect(missing).toMatchObject({ detail: expect.stringContaining('无法启动 sudo') })
  })
})
