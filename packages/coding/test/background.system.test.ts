/**
 * 后台执行注册表与超时转后台系统边界测试。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackgroundFinish, BackgroundStart, OutputDelta } from '@magic/protocol'
import type { BackgroundRuns } from '@magic/coding'
import { createProcessLedger } from '@magic/agent-core'
import { createBackgroundRuns, createCodingExtension, createSandbox, createWorkspaceService } from '@magic/coding'
import { runCommand } from '../src/resources/exec.ts'
import { makeFauxSink, makeTestStamper } from './support/faux/index.ts'

const lands: string[] = []
const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type Land = {
  readonly root: string
  readonly workspace: string
  readonly outputDir: string
}

function freshLand(): Land {
  const root = mkdtempSync(join(tmpdir(), 'magic-bg-'))
  lands.push(root)
  const workspace = join(root, 'ws')
  mkdirSync(workspace, { recursive: true })
  return { root, workspace, outputDir: join(root, 'run', 'bg') }
}

function runsOn(land: Land): { runs: BackgroundRuns; ledger: ReturnType<typeof createProcessLedger> } {
  const workspace = createWorkspaceService({ roots: [land.workspace] })
  const ledger = createProcessLedger()
  return { runs: createBackgroundRuns({ dir: land.outputDir, workspace, ledger }), ledger }
}

function startedOf(result: BackgroundStart): Extract<BackgroundStart, { ok: true }> {
  if (!result.ok) throw new Error(`期望交出去了，实为：${result.reason}`)
  return result
}

async function until(ready: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !ready()) await waitMs(15)
}

function groupPids(pgid: number): readonly string[] {
  const done = Bun.spawnSync(['pgrep', '-g', String(pgid)], { stdout: 'pipe', stderr: 'ignore' })
  return new TextDecoder()
    .decode(done.stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

function pgidOf(ledger: ReturnType<typeof createProcessLedger>): number {
  const first = ledger.list()[0]
  if (first === undefined) throw new Error('账上没有这一组')
  return first.pgid
}

process.on('exit', () => {
  for (const root of lands) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // 清理失败不影响判定
    }
  }
})

describe('超时转后台（沙箱交给后台登记）', () => {
  test('到点未结束 → 交给后台接着跑；输出接得上、停得掉、结束时响一声', async () => {
    const land = freshLand()
    const workspace = createWorkspaceService({ roots: [land.workspace] })
    const runs = createBackgroundRuns({ dir: land.outputDir, workspace })
    const finishes: BackgroundFinish[] = []
    const sandbox = createSandbox({ workspace })

    const result = await sandbox.exec('printf 前半段; sleep 0.35; printf 后半段', {
      cwd: '.',
      timeoutMs: 150,
      onTimeout: 'background',
      adopt: run => runs.adopt({ ...run, onFinish: finish => finishes.push(finish) }),
    })

    if (result.ok || result.reason !== 'timeout' || !('background' in result) || result.background === undefined) {
      throw new Error('应当是超时转后台')
    }
    expect(result.stdout).toContain('前半段')
    expect('cleanup' in result).toBe(false)
    expect(runs.running().map(run => run.id)).toContain(result.background.id)

    await until(() => finishes.length === 1, 4000)
    expect(finishes[0]?.id).toBe(result.background.id)
    expect(finishes[0]?.exit).toBe(0)
    expect(runs.running().map(run => run.id)).not.toContain(result.background.id)

    const text = readFileSync(result.background.outputPath, 'utf8')
    expect(text).toContain('前半段')
    expect(text).toContain('后半段')
  })

  test('移交后可按进程组停止；100KB 与非 ASCII、>512KiB 环回缓冲、退出前流排干全覆盖', async () => {
    const land1 = freshLand()
    const ws1 = createWorkspaceService({ roots: [land1.workspace] })
    const runs1 = createBackgroundRuns({ dir: land1.outputDir, workspace: ws1 })
    const box1 = createSandbox({ workspace: ws1 })
    const stopRes = await box1.exec('sleep 30', { cwd: '.', timeoutMs: 120, onTimeout: 'background', adopt: run => runs1.adopt(run) })
    if (stopRes.ok || stopRes.reason !== 'timeout' || !('background' in stopRes) || !stopRes.background) throw new Error('应当超时转后台')
    expect((await runs1.stop(stopRes.background.id)).ok).toBe(true)
    await until(() => runs1.running().length === 0, 4000)

    const land2 = freshLand()
    const ws2 = createWorkspaceService({ roots: [land2.workspace] })
    const runs2 = createBackgroundRuns({ dir: land2.outputDir, workspace: ws2 })
    const box2 = createSandbox({ workspace: ws2 })
    const r100 = await box2.exec('head -c 100000 /dev/zero | tr "\\0" a; sleep 0.35; printf TAIL', {
      cwd: '.', timeoutMs: 250, onTimeout: 'background', adopt: run => runs2.adopt({ ...run, onFinish: () => {} }),
    })
    if (r100.ok || r100.reason !== 'timeout' || !('background' in r100) || !r100.background) throw new Error('应当超时转后台')
    expect(r100.stdout.startsWith('a'.repeat(32768))).toBe(true)
    expect(r100.stdout).toContain('只带回这一段')
    expect(r100.truncated).toBe(true)
    await until(() => readFileSync(r100.background!.outputPath, 'utf8').endsWith('TAIL'), 4000)
    const t100 = readFileSync(r100.background.outputPath, 'utf8')
    expect(t100.match(/a/g)?.length).toBe(100000)
    expect(t100.endsWith('TAIL')).toBe(true)

    const rUtf8 = await box2.exec("printf '中文一两句'; sleep 0.4; printf 尾巴", {
      cwd: '.', timeoutMs: 150, onTimeout: 'background', adopt: run => runs2.adopt({ ...run, onFinish: () => {} }),
    })
    if (rUtf8.ok || rUtf8.reason !== 'timeout' || !('background' in rUtf8) || !rUtf8.background) throw new Error('应当超时转后台')
    expect(rUtf8.stdout).toBe('中文一两句')
    expect(rUtf8.truncated).toBeUndefined()
    await until(() => readFileSync(rUtf8.background!.outputPath, 'utf8').endsWith('尾巴'), 4000)
    expect(readFileSync(rUtf8.background.outputPath, 'utf8')).toBe('中文一两句尾巴')

    const r600 = await box2.exec('head -c 600000 /dev/zero | tr "\\0" z; sleep 0.35; printf TAIL', {
      cwd: '.', timeoutMs: 250, onTimeout: 'background', adopt: run => runs2.adopt({ ...run, onFinish: () => {} }),
    })
    if (r600.ok || r600.reason !== 'timeout' || !('background' in r600) || !r600.background) throw new Error('应当超时转后台')
    await until(() => readFileSync(r600.background!.outputPath, 'utf8').endsWith('TAIL'), 4000)
    const t600 = readFileSync(r600.background.outputPath, 'utf8')
    const note = t600.match(/^…（交到后台之前已产出 (\d+) 字节，开头 (\d+) 字节已省略，这里接着 (\d+) 字节之后）\n/)
    expect(note).not.toBeNull()
    const [total, dropped, kept] = [Number(note![1]), Number(note![2]), Number(note![3])]
    expect(total).toBe(600000)
    expect(dropped + kept).toBe(600000)
    expect(kept).toBeLessThanOrEqual(512 * 1024)
    expect(t600.match(/z/g)?.length).toBe(kept)

    const finishes: BackgroundFinish[] = []
    const rFlush = await box2.exec('printf 开头; sleep 0.15; printf 末尾; exit 0', {
      cwd: '.', timeoutMs: 80, onTimeout: 'background',
      adopt: run => runs2.adopt({ ...run, onFinish: f => finishes.push(f) }),
    })
    if (rFlush.ok || rFlush.reason !== 'timeout' || !('background' in rFlush) || !rFlush.background) throw new Error('应当超时转后台')
    await until(() => finishes.length === 1, 4000)
    expect(readFileSync(rFlush.background.outputPath, 'utf8')).toBe('开头末尾')
  })

  test('孤儿孙进程攥管道按 1s 宽限收尾且只响一次；adopt 抛错或缺失回落按组强杀', async () => {
    const land = freshLand()
    const workspace = createWorkspaceService({ roots: [land.workspace] })
    const runs = createBackgroundRuns({ dir: land.outputDir, workspace })
    const finishes: BackgroundFinish[] = []
    const sandbox = createSandbox({ workspace })

    const began = Date.now()
    const result = await sandbox.exec(
      'python3 -c "import subprocess;subprocess.Popen([\'sleep\',\'2\'],start_new_session=True)"; printf 走了; sleep 0.25',
      {
        cwd: '.', timeoutMs: 100, onTimeout: 'background',
        adopt: run => runs.adopt({ ...run, onFinish: finish => finishes.push(finish) }),
      },
    )
    if (result.ok || result.reason !== 'timeout' || !('background' in result) || !result.background) throw new Error('应当超时转后台')
    await until(() => finishes.length === 1, 4000)
    expect(finishes[0]?.exit).toBe(0)
    expect(Date.now() - began).toBeLessThan(3500)
    await waitMs(1100)
    expect(finishes).toHaveLength(1)
    expect(readFileSync(result.background.outputPath, 'utf8')).toContain('走了')
    await runs.stop(result.background.id)

    const rErr = await sandbox.exec('sleep 30', { cwd: '.', timeoutMs: 120, onTimeout: 'background', adopt: () => { throw new Error('接不了') } })
    expect(rErr.ok).toBe(false)
    if (rErr.ok || rErr.reason !== 'timeout') throw new Error('应当超时')
    expect('background' in rErr ? rErr.background : undefined).toBeUndefined()
    expect(rErr.cleanup?.confirmed).toBe(true)

    const rNoAdopt = await sandbox.exec('sleep 5', { cwd: '.', timeoutMs: 120, onTimeout: 'background' })
    expect(rNoAdopt.ok).toBe(false)
    if (rNoAdopt.ok || rNoAdopt.reason !== 'timeout') throw new Error('应当超时')
    expect('background' in rNoAdopt ? rNoAdopt.background : undefined).toBeUndefined()
    expect(rNoAdopt.cleanup?.confirmed).toBe(true)
  })

  test('超时转后台 adopt 保留传入的独立工作目录 cwd（如 worktree），不回退到 defaultRoot', async () => {
    const land = freshLand()
    const wtRoot = join(land.root, 'wt')
    mkdirSync(wtRoot, { recursive: true })
    const realWt = realpathSync(wtRoot)
    const { runs } = runsOn(land)
    const workspace = createWorkspaceService({ roots: [land.workspace] })
    const sandbox = createSandbox({ workspace })
    sandbox.setActiveRoot?.(realWt)

    const result = await sandbox.exec('sleep 30', {
      cwd: '.',
      timeoutMs: 80,
      onTimeout: 'background',
      adopt: (run) => runs.adopt!(run),
    })
    if (result.ok || result.reason !== 'timeout' || !('background' in result) || !result.background) {
      throw new Error('应当超时转后台')
    }

    try {
      const active = runs.running()
      expect(active).toHaveLength(1)
      expect(active[0]?.id).toBe(result.background.id)
      expect(active[0]?.cwd).toBe(realWt)
      expect(active[0]?.cwd).not.toBe(workspace.defaultRoot())
    } finally {
      await runs.stop(result.background.id)
    }
  })
})

describe('BackgroundRegistry 发起、结束、停止、读面与组存活', () => {
  test('start 立即返回工作区外输出路径、递增 id、记录归属账与缺失 cwd 失败', async () => {
    const land = freshLand()
    const done: BackgroundFinish[] = []
    const { runs, ledger } = runsOn(land)

    const s1 = startedOf(await runs.start('echo 第一行; echo 到 stderr >&2; echo 第三行', { onFinish: f => done.push(f) }))
    expect(s1.id).toBe('bg-1')
    expect(s1.outputPath.startsWith(`${land.workspace}/`)).toBe(false)
    expect(s1.outputPath.startsWith(`${land.outputDir}/`)).toBe(true)
    await until(() => done.length === 1)
    expect(readFileSync(s1.outputPath, 'utf8')).toBe('第一行\n到 stderr\n第三行\n')

    const s2 = startedOf(await runs.start('true', {}))
    expect(s2.id).toBe('bg-2')
    await until(() => ledger.list().length === 0)

    const missingCwd = await runs.start('pwd', { cwd: '/definitely-outside' })
    expect(missingCwd.ok).toBe(false)
    if (!missingCwd.ok) expect(missingCwd.reason).toContain('启动失败')

    const bg = startedOf(await runs.start('sleep 5', {}))
    expect(ledger.list()).toHaveLength(1)
    expect(ledger.list()[0]?.what.startsWith('exec(bg):')).toBe(true)
    await runs.stop(bg.id)
    await until(() => ledger.list().length === 0)
  })

  test('自然退出/非0退出只响一次并立即移出 running，安静常驻进程不误判结束，stop 清理进程组', async () => {
    const land = freshLand()
    const done: BackgroundFinish[] = []
    const { runs, ledger } = runsOn(land)

    const s1 = startedOf(await runs.start('echo 好了', { onFinish: f => done.push(f) }))
    await until(() => done.length === 1)
    expect(done[0]).toEqual({ id: s1.id, command: 'echo 好了', outputPath: s1.outputPath, ok: true, exit: 0 })
    await waitMs(80)
    expect(done).toHaveLength(1)
    expect(runs.running()).toEqual([])

    const alreadyStopped = await runs.stop(s1.id)
    expect(alreadyStopped.ok && alreadyStopped.already).toBe(true)
    expect((await runs.stop('bg-99')).ok).toBe(false)

    const failDone: BackgroundFinish[] = []
    await runs.start('exit 3', { onFinish: f => failDone.push(f) })
    await until(() => failDone.length === 1)
    expect(failDone[0]?.ok).toBe(false)
    expect(failDone[0]?.exit).toBe(3)

    const devDone: BackgroundFinish[] = []
    const dev = startedOf(await runs.start('echo 起来了; sleep 30', { onFinish: f => devDone.push(f) }))
    await waitMs(250)
    expect(devDone).toHaveLength(0)
    expect(runs.running().map(r => r.id)).toEqual([dev.id])
    expect(readFileSync(dev.outputPath, 'utf8')).toContain('起来了')
    await runs.stop(dev.id)
    await until(() => devDone.length === 1)
    expect(devDone[0]?.stopped).toBe(true)
    expect(devDone[0]?.ok).toBe(false)
    expect(runs.running()).toEqual([])

    const tree = startedOf(await runs.start('sleep 30 & sleep 30', {}))
    const pgid = pgidOf(ledger)
    await until(() => groupPids(pgid).length >= 2)
    expect((await runs.stop(tree.id)).ok).toBe(true)
    await until(() => groupPids(pgid).length === 0, 3_000)
    expect(groupPids(pgid)).toEqual([])
  })

  test('主命令先退出时仍按组维持 running 与停止，read 可读输出文件', async () => {
    const land = freshLand()
    const workspace = createWorkspaceService({ roots: [land.workspace] })
    const box = createSandbox({ workspace })
    const { runs, ledger } = runsOn(land)
    const finishes: BackgroundFinish[] = []

    const started = startedOf(await runs.start('sleep 30 & echo parent-done; exit 7', { onFinish: finish => finishes.push(finish) }))
    try {
      await until(() => readFileSync(started.outputPath, 'utf8').includes('parent-done'))
      expect(runs.running().map(one => one.id)).toEqual([started.id])
      expect(finishes).toEqual([])
      expect((await runs.stop(started.id)).ok).toBe(true)
      await until(() => finishes.length > 0)
      expect(finishes).toHaveLength(1)
      expect(finishes[0]).toMatchObject({ exit: 7, ok: false, stopped: true })
      expect(ledger.list()).toEqual([])
      expect((await box.read(started.outputPath)).content).toContain('parent-done')
    } finally {
      await runs.stop(started.id)
    }
  })

  test('shell 不存在时回落 sh，匹配 exec.ts；stop 失败时复位 stopping，后续自然 exit 0 不误报 stopped', async () => {
    const land = freshLand()
    const workspace = createWorkspaceService({ roots: [land.workspace] })
    const runs = createBackgroundRuns({ dir: land.outputDir, workspace, shell: '/no-such-shell-magic' })
    const finishes: BackgroundFinish[] = []

    const started = startedOf(await runs.start('echo fallback-ok', { onFinish: (f) => finishes.push(f) }))
    await until(() => finishes.length === 1)
    expect(readFileSync(started.outputPath, 'utf8').trim()).toBe('fallback-ok')
    expect(finishes[0]).toMatchObject({ ok: true, exit: 0 })

    // 模拟 stop() 无法确认退出（2s 超时返回 ok: false），之后进程自然 exit 0。
    const deferred = Promise.withResolvers<number>()
    const adoptedFinishes: BackgroundFinish[] = []
    const adopted = await runs.adopt({
      command: 'natural-after-failed-stop',
      cwd: land.workspace,
      proc: { pid: 999999, exited: deferred.promise },
      startedAt: 1,
      prefix: '',
      onFinish: (f) => adoptedFinishes.push(f),
    })
    if (!adopted.ok) throw new Error('期望接管成功')

    const stopped = await runs.stop(adopted.id)
    expect(stopped.ok).toBe(false)
    deferred.resolve(0)
    await until(() => adoptedFinishes.length === 1)
    expect(adoptedFinishes[0]?.ok).toBe(true)
    expect(adoptedFinishes[0]?.exit).toBe(0)
    expect(adoptedFinishes[0]?.stopped).toBeUndefined()
  })

  test('移交后停发前台 onOutput delta、adopt 期间不丢块、宽限超时中止读者并清理 cwdFile', async () => {
    const land = freshLand()
    const workspace = createWorkspaceService({ roots: [land.workspace] })
    const runs = createBackgroundRuns({ dir: land.outputDir, workspace })
    const cwdFile = join(land.root, 'handover-cwd')
    writeFileSync(cwdFile, land.workspace)
    let readerAborted = false
    const deltas: OutputDelta[] = []
    let handedOverAtCount: number | undefined
    const finishes: BackgroundFinish[] = []

    const result = await runCommand(
      'printf BEFORE; sleep 0.12; printf DURING; sleep 0.2; printf AFTER',
      {
        cwd: land.workspace,
        cwdFile,
        timeoutMs: 80,
        maxOutputBytes: 64 * 1024,
        onTimeout: 'background',
        onOutput: (delta) => deltas.push(delta),
        adopt: async (run) => {
          // 刻意延迟 adopt，验证 DURING 输出不因跨 await 而丢失。
          await waitMs(120)
          expect(existsSync(cwdFile)).toBe(true)
          const res = await runs.adopt({
            ...run,
            abortReaders: () => {
              readerAborted = true
              run.abortReaders?.()
            },
            onFinish: (f) => finishes.push(f),
          })
          return res
        },
      },
    )
    handedOverAtCount = deltas.length
    if (result.ok || result.reason !== 'timeout' || !('background' in result) || !result.background) {
      throw new Error('应当超时转后台')
    }
    await until(() => finishes.length === 1, 4000)
    expect(deltas.length).toBe(handedOverAtCount)
    expect(existsSync(cwdFile)).toBe(false)
    const log = readFileSync(result.background.outputPath, 'utf8')
    expect(log).toBe('BEFOREDURINGAFTER')

    // 孤儿孙进程攥管道超过 SETTLE_DRAIN_GRACE_MS 时应触发 abortReaders 并删除 cwdFile。
    const cwdFile2 = join(land.root, 'handover-cwd-orphan')
    writeFileSync(cwdFile2, land.workspace)
    const orphanFinishes: BackgroundFinish[] = []
    const r2 = await runCommand(
      'python3 -c "import subprocess;subprocess.Popen([\'sleep\',\'2\'],start_new_session=True)"; printf ORPHAN; sleep 0.2',
      {
        cwd: land.workspace,
        cwdFile: cwdFile2,
        timeoutMs: 80,
        maxOutputBytes: 64 * 1024,
        onTimeout: 'background',
        adopt: (run) => runs.adopt({
          ...run,
          abortReaders: () => {
            readerAborted = true
            run.abortReaders?.()
          },
          onFinish: (f) => orphanFinishes.push(f),
        }),
      },
    )
    if (r2.ok || r2.reason !== 'timeout' || !('background' in r2) || !r2.background) {
      throw new Error('应当超时转后台')
    }
    await until(() => orphanFinishes.length === 1, 4000)
    expect(readerAborted).toBe(true)
    expect(existsSync(cwdFile2)).toBe(false)
    await runs.stop(r2.background.id)
  })

  test('createCodingExtension 为不同会话（含清洗后同名 a/b 与 a_b）隔离 backgroundDir', async () => {
    const land = freshLand()
    const workspace = createWorkspaceService({ roots: [land.workspace] })
    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session: 'bg-iso' })
    const ext = createCodingExtension({ backgroundDir: land.outputDir })
    const a = ext.createSession({ session: 'a/b', workspace, sink, stamper, enableBackground: true })
    const b = ext.createSession({ session: 'a_b', workspace, sink, stamper, enableBackground: true })
    const bgTool = a.tools.find((t) => t.spec.name === 'background')!
    const aCtx = (await a.toolExtension.prepare?.({ call: { id: 'a1', name: 'background', args: { action: 'list' } }, definition: bgTool, callRef: 1, opts: {} }))?.context
    const bCtx = (await b.toolExtension.prepare?.({ call: { id: 'b1', name: 'background', args: { action: 'list' } }, definition: bgTool, callRef: 2, opts: {} }))?.context
    const aRuns = aCtx?.['coding.background'] as BackgroundRuns
    const bRuns = bCtx?.['coding.background'] as BackgroundRuns
    const doneA: BackgroundFinish[] = []
    const doneB: BackgroundFinish[] = []
    const sa = startedOf(await aRuns.start('printf session-a', { cwd: land.workspace, onFinish: (f) => doneA.push(f) }))
    const sb = startedOf(await bRuns.start('printf session-b', { cwd: land.workspace, onFinish: (f) => doneB.push(f) }))
    await until(() => doneA.length === 1 && doneB.length === 1)
    expect(sa.outputPath).not.toBe(sb.outputPath)
    expect(sa.outputPath.startsWith(`${land.outputDir}/`)).toBe(true)
    expect(sb.outputPath.startsWith(`${land.outputDir}/`)).toBe(true)
    expect(readFileSync(sa.outputPath, 'utf8')).toBe('session-a')
    expect(readFileSync(sb.outputPath, 'utf8')).toBe('session-b')
    await a.close?.()
    await b.close?.()
  })
})
