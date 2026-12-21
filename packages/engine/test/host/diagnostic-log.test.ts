import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DiagnosticLog } from '../../src/host/diagnostic-log.ts'

async function readLines(log: DiagnosticLog, dataDir: string): Promise<Record<string, unknown>[]> {
  await log.flush()
  await log.close()
  const name = (await readdir(join(dataDir, 'logs'))).find(file => file.endsWith('.jsonl'))
  if (name === undefined) throw new Error('没有写出日志文件')
  const text = await readFile(join(dataDir, 'logs', name), 'utf8')
  return text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
}

test('连接诊断字段真的落盘——不只是类型里有', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'magic-diag-'))
  try {
    const log = new DiagnosticLog('manager', dir, 'info')
    log.write('error', 'link.terminated', { conn: 7, bytes: 13_175_290, by: 'peer', reason: 'send-backlog', dropped: 3, backlog: 8_388_608 })
    log.write('warn', 'link.closed.silent', { by: 'local' })
    const [terminated, silent] = await readLines(log, dir)

    expect(terminated).toMatchObject({
      event: 'link.terminated', level: 'error', conn: 7, bytes: 13_175_290, by: 'peer', reason: 'send-backlog',
      dropped: 3, backlog: 8_388_608,
    })
    expect(silent).toMatchObject({ event: 'link.closed.silent', by: 'local' })
    expect('reason' in silent!).toBe(false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reason 只收代码内短句——超长与控制字符不落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'magic-diag-'))
  try {
    const log = new DiagnosticLog('manager', dir, 'info')
    log.write('warn', 'long.reason', { reason: 'x'.repeat(121) })
    log.write('warn', 'control.reason', { reason: 'line\nbreak' })
    log.write('warn', 'short.reason', { reason: '发送积压' })
    const [long, control, short] = await readLines(log, dir)

    expect('reason' in long!).toBe(false)
    expect('reason' in control!).toBe(false)
    expect(short).toMatchObject({ event: 'short.reason', reason: '发送积压' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('prune 豁免 manager-startup.jsonl，仅按 ESRCH 清理超限/超期/超量的死亡 executor-stderr 日志', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'magic-diag-prune-'))
  const logsDir = join(dir, 'logs')
  await mkdir(logsDir, { recursive: true })
  const originalKill = process.kill.bind(process)
  const killSpy = spyOn(process, 'kill').mockImplementation((pid: number, signal?: number | NodeJS.Signals) => {
    if (pid === 900_001) {
      const error = Object.assign(new Error('EPERM'), { code: 'EPERM' })
      throw error
    }
    if (pid >= 910_000 && pid <= 910_100) {
      const error = Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      throw error
    }
    if (pid === 920_001) return true
    return originalKill(pid, signal)
  })
  try {
    const startupPath = join(logsDir, 'manager-startup.jsonl')
    const livePath = join(logsDir, 'executor-stderr-920001.log')
    const epermPath = join(logsDir, 'executor-stderr-900001.log')
    const zeroPidPath = join(logsDir, 'executor-stderr-0.log')
    const naPath = join(logsDir, 'executor-stderr-na.log')
    const expiredDeadPath = join(logsDir, 'executor-stderr-910000.log')
    await writeFile(startupPath, 'x'.repeat(2_000))
    await writeFile(livePath, 'y'.repeat(1_000))
    await writeFile(epermPath, 'z'.repeat(1_000))
    await writeFile(zeroPidPath, 'w'.repeat(100))
    await writeFile(naPath, 'n'.repeat(100))
    await writeFile(expiredDeadPath, 'old')
    const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await utimes(expiredDeadPath, oldTime, oldTime)

    // 再造 35 个新鲜死亡 stderr 日志（上限 32），应删掉最旧 3 个并保留最新 32 个；
    // 随后因总容量超过 2000 - 500 = 1500，其余死亡 stderr 也被按时间由旧到新清掉。
    for (let i = 1; i <= 35; i++) {
      const p = join(logsDir, `executor-stderr-${910_000 + i}.log`)
      await writeFile(p, 'd'.repeat(100))
      const t = new Date(Date.now() - (40 - i) * 1000)
      await utimes(p, t, t)
    }

    const log = new DiagnosticLog('manager', dir, 'info', { file: 500, total: 2_000, queue: 50 })
    log.write('info', 'manager.started')
    await log.flush()
    await log.close()

    const names = await readdir(logsDir)
    expect(names).toContain('manager-startup.jsonl')
    expect(names).toContain('executor-stderr-920001.log')
    expect(names).toContain('executor-stderr-900001.log')
    expect(names).toContain('executor-stderr-0.log')
    expect(names).toContain('executor-stderr-na.log')
    expect(names).not.toContain('executor-stderr-910000.log')
    // 总容量被 live(1000)+eperm(1000) 占满时，所有可裁的死亡 stderr 都应被清掉
    expect(names.filter(n => /^executor-stderr-910\d+\.log$/.test(n))).toEqual([])
  } finally {
    killSpy.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('prune 对超量死亡 executor-stderr 保留最新 32 份（总容量充足时）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'magic-diag-cap-'))
  const logsDir = join(dir, 'logs')
  await mkdir(logsDir, { recursive: true })
  const originalKill = process.kill.bind(process)
  const killSpy = spyOn(process, 'kill').mockImplementation((pid: number, signal?: number | NodeJS.Signals) => {
    if (pid >= 930_001 && pid <= 930_040) {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
    }
    return originalKill(pid, signal)
  })
  try {
    for (let i = 1; i <= 35; i++) {
      const p = join(logsDir, `executor-stderr-${930_000 + i}.log`)
      await writeFile(p, 'ok')
      const t = new Date(Date.now() - (40 - i) * 1000)
      await utimes(p, t, t)
    }
    const log = new DiagnosticLog('manager', dir, 'info', { file: 10_000, total: 100_000, queue: 50 })
    log.write('info', 'manager.started')
    await log.flush()
    await log.close()

    const deadLeft = (await readdir(logsDir)).filter(n => /^executor-stderr-930\d+\.log$/.test(n)).sort()
    expect(deadLeft).toHaveLength(32)
    expect(deadLeft).not.toContain('executor-stderr-930001.log')
    expect(deadLeft).not.toContain('executor-stderr-930002.log')
    expect(deadLeft).not.toContain('executor-stderr-930003.log')
    expect(deadLeft).toContain('executor-stderr-930004.log')
    expect(deadLeft).toContain('executor-stderr-930035.log')
  } finally {
    killSpy.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})
