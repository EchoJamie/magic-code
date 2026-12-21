/**
 * 六行运行状态表的逐行判定校验，与停止/失联/中断/重启核对事实。
 */

import { describe, expect, test } from 'bun:test'
import type { KernelEvent } from '@magic/protocol'
import {
  actionOf,
  blocksNewRun,
  endKindOf,
  isProgress,
  newRunRecord,
  progressOf,
  reconcile,
  refresh,
  runRowOf,
  runStateOf,
  stopReasonOf,
  storedRunOf,
  tailOf,
  type RunRecord,
} from '../../src/index.ts'

function record(over: Partial<RunRecord> = {}): RunRecord {
  const base = newRunRecord({
    gen: 1,
    session: 's-1',
    startedAt: 1_000,
    explicit: true,
  })
  base.ready = true
  base.action = undefined
  base.state = runStateOf(base)
  base.since = 1_000
  return Object.assign(base, over)
}

describe('六行状态逐行对事实', () => {
  test('模型轮已结束但后台命令仍在：保持 running；后台归零才 idle', () => {
    const background = record({
      busy: false,
      turnActive: false,
      owned: [{ pgid: 4_242, startedAt: 1_000, kind: 'background', what: 'exec(bg):sleep 1' }],
    })
    expect(runStateOf(background)).toBe('running')
    expect(runRowOf(background)?.background).toBe(1)
    background.owned = []
    expect(runStateOf(background)).toBe('idle')
  })

  test('执行者退出仍需核销：进行中 stopping，核销失败 unknown，确认后才 stopped', () => {
    const ended = record({ ended: { at: 2_000, why: '异常退出', kind: 'crashed' }, reclaimPending: true })
    expect(runStateOf(ended)).toBe('stopping')
    refresh(ended, 2_001)
    expect(runRowOf(ended)?.holds).toBe(true)
    ended.reclaimPending = false
    ended.reclaimNote = '资源归属尚未确认'
    expect(runStateOf(ended)).toBe('unknown')
    refresh(ended, 2_001)
    expect(runRowOf(ended)?.holds).toBe(true)
    ended.reclaimNote = undefined
    expect(runStateOf(ended)).toBe('stopped')
    refresh(ended, 2_002)
    expect(runRowOf(ended)?.holds).toBe(false)
  })

  test('执行中 · 正在跑测试——有在途的模型/工具调用', () => {
    const busy = record({ busy: true, turnActive: true, action: '正在跑 bash' })
    expect(runStateOf(busy)).toBe('running')
    expect(runStateOf(record({ turnActive: true }))).toBe('running')
  })

  test('停止中 · 已受理停止，资源尚未全部退出', () => {
    const stopping = record({ stopping: true })
    expect(runStateOf(stopping)).toBe('stopping')
    stopping.ended = { at: 2_000, why: '自己收摊：没人看了', kind: 'normal' }
    expect(runStateOf(stopping)).toBe('idle')
  })

  test('已停止 · 手动中断 / 异常退出', () => {
    const aborted = record({ lastTurn: 'aborted', stopping: true })
    aborted.ended = { at: 2_000, why: '自己收摊：没人看了', kind: 'aborted' }
    expect(runStateOf(aborted)).toBe('stopped')
    expect(stopReasonOf(aborted)).toBe('手动中断')

    const killed = record()
    killed.ended = { at: 2_000, why: '进程退出（码 null）', kind: 'crashed' }
    expect(runStateOf(killed)).toBe('stopped')
    expect(stopReasonOf(killed)).toBe('异常退出：进程退出（码 null）')

    expect(runStateOf(record({ lastTurn: 'error' }))).toBe('idle')
    expect(runRowOf(record({ lastTurn: 'error' })).lastTurn).toBe('error')
  })

  test('运行还在的时候，上一轮被打断不叫已停止', () => {
    const interrupted = record({ lastTurn: 'aborted' })
    expect(runStateOf(interrupted)).toBe('idle')
    expect(stopReasonOf(interrupted)).toBeUndefined()
    expect(runRowOf(interrupted).lastTurn).toBe('aborted')
    expect(runRowOf(interrupted).reason).toBeUndefined()

    const gone = record({ lastTurn: 'aborted' })
    gone.ended = { at: 3_000, why: '自己收摊：没人看了', kind: 'aborted' }
    expect(runStateOf(gone)).toBe('stopped')
    expect(stopReasonOf(gone)).toBe('手动中断')
  })

  test('当前空闲 · 没有在途调用与待答项，上一轮正常结束', () => {
    expect(runStateOf(record({ lastTurn: 'settled' }))).toBe('idle')

    const done = record({ lastTurn: 'settled', stopping: true })
    done.ended = { at: 2_000, why: '自己收摊：没人看了', kind: 'normal' }
    expect(runStateOf(done)).toBe('idle')
    expect(stopReasonOf(done)).toBeUndefined()
  })

  test('状态待确认 · 控制连接失效，尚未证实执行结束', () => {
    const lost = record({ everConnected: true, connected: false })
    expect(runStateOf(lost)).toBe('unknown')

    const wasBusy = record({ everConnected: true, connected: false, busy: true, turnActive: true })
    expect(runStateOf(wasBusy)).toBe('unknown')

    expect(runStateOf(record({ everConnected: false, connected: false }))).toBe('idle')
  })

  test('发车到 ready 之间算执行中——它不是空闲', () => {
    const starting = newRunRecord({ gen: 2, session: 's-2', startedAt: 10, explicit: false })
    expect(runStateOf(starting)).toBe('running')
    expect(starting.action).toBe('正在起执行者')

    starting.ready = true
    starting.action = undefined
    expect(runStateOf(starting)).toBe('idle')
  })
})

describe('since 只在行真的换了那一刻动', () => {
  test('同一行里连着更新几次，起点不动；换了行才换起点', () => {
    const one = record()
    one.busy = true
    expect(refresh(one, 2_000)).toBe('running')
    expect(one.since).toBe(2_000)

    one.action = '正在跑 bash'
    expect(refresh(one, 3_000)).toBe('running')
    expect(one.since).toBe(2_000)

    one.busy = false
    expect(refresh(one, 4_000)).toBe('idle')
    expect(one.since).toBe(4_000)
  })
})

describe('谁占着那条会话', () => {
  test('四个占着状态：running / waiting / stopping / unknown', () => {
    expect(blocksNewRun('running')).toBe(true)
    expect(blocksNewRun('waiting')).toBe(true)
    expect(blocksNewRun('stopping')).toBe(true)
    expect(blocksNewRun('unknown')).toBe(true)
    expect(blocksNewRun('idle')).toBe(false)
    expect(blocksNewRun('stopped')).toBe(false)
  })

  test('行上 holds 字段与状态判定同源', () => {
    const unknown = record({ everConnected: true, connected: false })
    unknown.state = 'unknown'
    expect(runRowOf(unknown).holds).toBe(true)

    const idle = record()
    idle.state = 'idle'
    expect(runRowOf(idle).holds).toBe(false)
  })
})

describe('重启核对', () => {
  test('Engine 重启后旧 Agent 已中断，等待明确继续', () => {
    const back = reconcile(
      {
        session: 's-1',
        gen: 3,
        startedAt: 1_000,
        workspace: ['/w'],
        state: 'running',
        since: 1_500,
      },
      9_000,
    )

    expect(back.state).toBe('stopped')
    expect(back.ended?.kind).toBe('crashed')
    expect(blocksNewRun(back.state)).toBe(false)
  })

  test('进程没了导致已停止与异常退出，不伪报正常收束', () => {
    const gone = reconcile(
      {
        session: 's-1',
        gen: 3,
        startedAt: 1_000,
        workspace: ['/w'],
        state: 'running',
        since: 1_500,
      },
      9_000,
    )

    expect(gone.state).toBe('stopped')
    expect(stopReasonOf(gone)).toContain('Engine 中断')
  })

  test('盘上已经写着结束了的不回翻成待确认', () => {
    const done = reconcile(
      {
        session: 's-1',
        gen: 3,
        startedAt: 1_000,
        workspace: ['/w'],
        state: 'idle',
        since: 1_500,
        lastTurn: 'settled',
        why: '自己收摊：没人看了',
        kind: 'normal',
      },
      9_000,
    )

    expect(done.state).toBe('idle')
    expect(done.since).toBe(1_500)
  })

  test('storedRunOf 不落空会话空白预热件，保留持有自有进程的未开张记录', () => {
    const blank = newRunRecord({ gen: 4, executionId: 'prewarm-1', session: null, startedAt: 100, explicit: false })
    expect(storedRunOf(blank)).toBeUndefined()

    const orphan = newRunRecord({ gen: 5, executionId: 'orphan-1', session: null, startedAt: 100, explicit: false })
    orphan.owned = [{ pgid: 777, startedAt: 100, kind: 'exec', what: 'sleep 10' }]
    const stored = storedRunOf(orphan)
    expect(stored?.session).toBeNull()
    expect(stored?.owned).toEqual(orphan.owned)
  })

  test('reconcile 恢复已结束且 owned 为空的记录时重算陈旧状态，有 owned 时保留原状态', () => {
    const staleNormal = reconcile(
      {
        session: 's-normal',
        gen: 6,
        startedAt: 1_000,
        workspace: ['/w'],
        state: 'stopping',
        since: 1_500,
        lastTurn: 'settled',
        why: '正常退出',
        kind: 'normal',
      },
      9_000,
    )
    expect(staleNormal.state).toBe('idle')
    expect(staleNormal.since).toBe(9_000)

    const staleAborted = reconcile(
      {
        session: 's-aborted',
        gen: 7,
        startedAt: 1_000,
        workspace: ['/w'],
        state: 'stopping',
        since: 1_500,
        why: '手动中断',
        kind: 'aborted',
      },
      9_500,
    )
    expect(staleAborted.state).toBe('stopped')
    expect(staleAborted.since).toBe(9_500)

    const withOwned = reconcile(
      {
        session: 's-owned',
        gen: 8,
        startedAt: 1_000,
        workspace: ['/w'],
        state: 'stopping',
        since: 1_500,
        why: '退出待回收',
        kind: 'normal',
        owned: [{ pgid: 888, startedAt: 1_000, kind: 'exec', what: 'bg' }],
      },
      9_800,
    )
    expect(withOwned.state).toBe('stopping')
    expect(withOwned.since).toBe(1_500)
  })
})

describe('进展、动作与输出', () => {
  const event = (kind: KernelEvent['kind'], data: unknown, id: number): KernelEvent =>
    ({ id, session: 's-1', turn: null, at: id * 100, kind, data }) as KernelEvent

  test('心跳不算进展，流式增量也不算', () => {
    expect(isProgress(event('model.delta', { channel: 'text', text: '…' }, 1))).toBe(false)
    expect(isProgress(event('tool.output.delta', { call: 1, channel: 'stdout', text: '…' }, 2))).toBe(false)
    expect(isProgress(event('tool.call', { name: 'bash', args: {} }, 3))).toBe(true)
    expect(progressOf(event('tool.call', { name: 'bash', args: {} }, 3))).toBe('开始跑 bash')
  })

  test('进行时动作与里程碑状态分栏输出', () => {
    expect(actionOf(event('tool.call', { name: 'bash', args: {} }, 3))).toBe('正在跑 bash')
    expect(actionOf(event('tool.result', { call: 3, ok: true, output: { text: '' } }, 4))).toBeNull()
    expect(actionOf(event('message.user', { entry: 1 }, 5))).toBeUndefined()
  })

  test('输出样本取末尾且有界', () => {
    expect(tailOf('abc', 'def', 4)).toBe('cdef')
    expect(tailOf(undefined, 'xy')).toBe('xy')
  })

  test('一轮收束方式决定该代退出类型', () => {
    expect(endKindOf('aborted')).toBe('aborted')
    expect(endKindOf('settled')).toBe('normal')
    expect(endKindOf(undefined)).toBe('normal')

    expect(endKindOf(undefined, true)).toBe('aborted')
    expect(endKindOf('settled', true)).toBe('aborted')
    expect(endKindOf('settled', false)).toBe('normal')
  })

  test('手动中断不依赖 lastTurn 字段即可识别', () => {
    const cut = record({ stopping: true })
    cut.ended = { at: 2_000, why: '连接断了', kind: 'aborted' }
    expect(runStateOf(cut)).toBe('stopped')
    expect(stopReasonOf(cut)).toBe('手动中断')
  })
})
