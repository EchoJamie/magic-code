import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  INSIGHTS_MAX_BYTES,
  createRecordsStore,
  runInsightsEntry,
  runInsightsOverview,
  runInsightsTrace,
} from '../../src/data/index.ts'
import { databasePathOf, removeDataDir, tempDataDir } from './tmp.ts'

const DAY = 86_400_000
const NOW = 1_766_500_000_000

const TEST_MODEL = {
  protocol: 'chat-completions' as const,
  endpoint: 'http://test/v1',
  choice: 'spell' as const,
  provider: 'acme',
  model: 'coder-1',
}

describe('magic insights 只读数据提取层', () => {
  test('无库时 overview 返回空态且不建库，trace/entry 明确报错', () => {
    const dir = tempDataDir()
    try {
      const missingDir = join(dir, 'nonexistent')
      const overview = runInsightsOverview({ dataDir: missingDir, now: NOW })
      expect(overview).toContain('暂无历史会话记录')
      expect(existsSync(missingDir)).toBe(false)
      expect(() => runInsightsTrace({ dataDir: missingDir, session: 's1' })).toThrow('未找到记录库')
      expect(() => runInsightsEntry({ dataDir: missingDir, session: 's1', entryId: 1 })).toThrow('未找到记录库')
    } finally {
      removeDataDir(dir)
    }
  })

  test('默认全工作区中立扫描、含已归档、严格 / 边界 --workspace 过滤与只读无副产物', () => {
    const dir = tempDataDir()
    const wsApp = join(dir, 'ws', 'app')
    const wsApp2 = join(dir, 'ws', 'app2')
    const wsAppSub = join(wsApp, 'packages', 'core')
    mkdirSync(wsAppSub, { recursive: true })
    mkdirSync(wsApp2, { recursive: true })

    const storeA = createRecordsStore({ dataDir: dir, workspace: [wsApp] })
    const sApp = storeA.serviceFor('s-app')
    const t1 = sApp.allocateTurn(NOW - 3 * DAY)
    sApp.appendEntry({
      kind: 'user',
      turn: t1,
      at: NOW - 3 * DAY,
      content: { text: '修复 app 核心逻辑' },
    })
    sApp.appendEntry({
      kind: 'assistant',
      turn: t1,
      at: NOW - 3 * DAY + 5000,
      content: { text: '已修复。' },
    })
    sApp.endTurn(t1, 'completed', NOW - 3 * DAY + 5000)
    storeA.setSessionTitle('s-app', 'App 修复', NOW - 3 * DAY)
    storeA.setSessionArchived('s-app', true)
    storeA.close()

    const storeB = createRecordsStore({ dataDir: dir, workspace: [wsApp2] })
    const sApp2 = storeB.serviceFor('s-app2')
    const t2 = sApp2.allocateTurn(NOW - 2 * DAY)
    sApp2.appendEntry({
      kind: 'user',
      turn: t2,
      at: NOW - 2 * DAY,
      content: { text: '调整 app2 配置' },
    })
    sApp2.endTurn(t2, 'completed', NOW - 2 * DAY + 4000)
    storeB.setSessionTitle('s-app2', 'App2 配置', NOW - 2 * DAY)
    storeB.close()

    try {
      const dbPath = databasePathOf(dir)
      const beforeStat = statSync(dbPath)
      const beforeBytes = readFileSync(dbPath)

      // 默认全工作区扫描 + 纳入已归档会话
      const all = runInsightsOverview({ dataDir: dir, now: NOW })
      expect(all).toContain('s-app')
      expect(all).toContain('[已归档]')
      expect(all).toContain('s-app2')
      expect(all).toContain('匹配会话：2 条')

      // 严格 / 边界匹配：/ws/app 不得误中 /ws/app2；子目录与父目录均可命中
      const onlyApp = runInsightsOverview({ dataDir: dir, now: NOW, workspace: wsApp })
      expect(onlyApp).toContain('s-app')
      expect(onlyApp).not.toContain('s-app2')

      const viaSubdir = runInsightsOverview({ dataDir: dir, now: NOW, workspace: wsAppSub })
      expect(viaSubdir).toContain('s-app')
      expect(viaSubdir).not.toContain('s-app2')

      const viaParent = runInsightsOverview({ dataDir: dir, now: NOW, workspace: join(dir, 'ws') })
      expect(viaParent).toContain('s-app')
      expect(viaParent).toContain('s-app2')

      // 只读检查：无锁文件副产物、库内容未变
      expect(existsSync(join(dir, '.records.lock'))).toBe(false)
      expect(statSync(dbPath).size).toBe(beforeStat.size)
      expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true)
    } finally {
      removeDataDir(dir)
    }
  })

  test('时间窗按 lastAt 过滤且 --days 0 查全量；排除空会话、自指 insights 元会话及其 Worker，并统一过滤中途在途 /insights 末轮', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: ['/repo'] })
    try {
      // 1. 跨天续跑会话：建于 30 天前，最近活跃于 1 天前 → 近 14 天应命中
      const sOldActive = store.serviceFor('s-resumed')
      const rt1 = sOldActive.allocateTurn(NOW - 30 * DAY)
      sOldActive.appendEntry({ kind: 'user', turn: rt1, at: NOW - 30 * DAY, content: { text: '初始需求' } })
      sOldActive.endTurn(rt1, 'completed', NOW - 30 * DAY + 10_000)
      const rt2 = sOldActive.allocateTurn(NOW - 1 * DAY)
      sOldActive.appendEntry({ kind: 'user', turn: rt2, at: NOW - 1 * DAY, content: { text: '续跑补充' } })
      sOldActive.endTurn(rt2, 'completed', NOW - 1 * DAY + 5_000)

      // 2. 纯老会话：建于 30 天前，仅 --days 0 命中；同时中途发起了在途 /insights 轮次 → overview/trace 均忽略该末轮
      const sStale = store.serviceFor('s-stale-mid-insights')
      const st1 = sStale.allocateTurn(NOW - 30 * DAY)
      sStale.appendEntry({ kind: 'user', turn: st1, at: NOW - 30 * DAY, content: { text: '旧会话真实需求' } })
      sStale.appendEntry({ kind: 'assistant', turn: st1, at: NOW - 30 * DAY + 2000, content: { text: '已完成。' } })
      sStale.endTurn(st1, 'completed', NOW - 30 * DAY + 2000)
      const st2 = sStale.allocateTurn(NOW - 1000)
      sStale.appendEntry({
        kind: 'user',
        turn: st2,
        at: NOW - 1000,
        content: { text: '/insights 看看这个会话' },
        payload: {
          refs: [{ kind: 'skill', at: 0, marker: '/insights', name: 'insights', source: '/s/insights', label: '内置', text: 'SHOULD_NOT_LEAK_SKILL_TEXT' }],
        },
      })
      // st2 保持 running，不调用 endTurn

      // 3. 空会话（仅系统通知）
      const sEmpty = store.serviceFor('s-empty')
      sEmpty.appendEntry({
        kind: 'user',
        at: NOW - 500,
        content: { text: '后台命令完成' },
        payload: { notice: true },
      })

      // 4. 自指 /insights 元会话及其衍生 Worker
      store.collaboration.ensureCoordinator({ collabId: 's-meta', sessionId: 's-meta', model: TEST_MODEL, at: NOW - 2000 })
      const sMeta = store.serviceFor('s-meta')
      const mt1 = sMeta.allocateTurn(NOW - 2000)
      sMeta.appendEntry({
        kind: 'user',
        turn: mt1,
        at: NOW - 2000,
        content: { text: '/insights' },
        payload: {
          refs: [{ kind: 'skill', at: 0, marker: '/insights', name: 'insights', source: '/s/insights', label: '内置' }],
        },
      })
      sMeta.endTurn(mt1, 'completed', NOW - 1500)
      store.collaboration.registerWorker({
        collabId: 's-meta',
        name: 'meta-worker',
        sessionId: 's-meta-worker',
        workspaceMode: 'inherit',
        readonly: true,
        at: NOW - 1900,
      })
      const sMetaWorker = store.serviceFor('s-meta-worker')
      const mwt1 = sMetaWorker.allocateTurn(NOW - 1900)
      sMetaWorker.appendEntry({ kind: 'user', turn: mwt1, at: NOW - 1900, content: { text: '衍生工作' } })
      sMetaWorker.endTurn(mwt1, 'completed', NOW - 1800)

      store.close()

      const recent = runInsightsOverview({ dataDir: dir, now: NOW, days: 14 })
      expect(recent).toContain('s-resumed')
      expect(recent).toContain('运行：15s')
      expect(recent).not.toContain('s-stale-mid-insights')
      expect(recent).not.toContain('s-empty')
      expect(recent).not.toContain('s-meta')
      expect(recent).not.toContain('s-meta-worker')

      const all = runInsightsOverview({ dataDir: dir, now: NOW, days: 0 })
      expect(all).toContain('s-resumed')
      expect(all).toContain('s-stale-mid-insights')
      expect(all).toContain('轮次：1（打断 0 / 失败 0）')
      expect(all).not.toContain('s-empty')
      expect(all).not.toContain('s-meta')
      expect(all).not.toContain('s-meta-worker')

      const staleTrace = runInsightsTrace({ dataDir: dir, session: 's-stale-mid-insights' })
      expect(staleTrace).toContain('旧会话真实需求')
      expect(staleTrace).toContain('已完成。')
      expect(staleTrace).not.toContain('/insights 看看这个会话')
      expect(staleTrace).not.toContain('SHOULD_NOT_LEAK_SKILL_TEXT')
      expect(staleTrace).toContain('轮次：1')
    } finally {
      removeDataDir(dir)
    }
  })

  test('Swarm 协调者不被误藏并附带 Worker 列表；trace 支持下钻 Worker、去重 board_messages、穿插 summary 并精确统计 failed/aborted/usage', async () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: ['/repo'] })
    try {
      store.collaboration.ensureCoordinator({ collabId: 's-coord', sessionId: 's-coord', model: TEST_MODEL, at: NOW - 10_000 })
      store.collaboration.registerWorker({
        collabId: 's-coord',
        name: 'verifier',
        sessionId: 's-worker',
        role: 'qa',
        workspaceMode: 'inherit',
        readonly: true,
        at: NOW - 9000,
      })
      store.collaboration.updateMemberState('s-worker', { state: 'waiting', lastError: 'quota hit', at: NOW - 8000 })
      const posted = store.collaboration.postMessage({
        collabId: 's-coord',
        sender: 'verifier',
        content: '@coordinator 独立核验已完成',
        at: NOW - 7000,
      })

      const coord = store.serviceFor('s-coord')
      const t1 = coord.allocateTurn(NOW - 10_000)
      coord.appendEntry({
        kind: 'user',
        turn: t1,
        at: NOW - 10_000,
        content: { text: '排查测试失败' },
        payload: {
          refs: [
            { kind: 'file', at: 0, marker: '@a.txt', source: '/repo/a.txt', label: 'a.txt', text: 'HIDDEN_REF_TEXT_MUST_NOT_EXPAND' },
          ],
        },
      })
      const callId = coord.nextId()
      coord.appendEvent({ id: callId, session: 's-coord', turn: t1, at: NOW - 9900, kind: 'tool.call', data: { name: 'exec', args: { command: 'rm -rf bad' } } })
      coord.appendEvent({ id: coord.nextId(), session: 's-coord', turn: t1, at: NOW - 9890, kind: 'tool.decision', data: { call: callId, decision: 'reject', decider: 'kernel', elapsedMs: 1 } })
      coord.appendEvent({ id: coord.nextId(), session: 's-coord', turn: t1, at: NOW - 9850, kind: 'model.call.start', data: { provider: 'acme', model: 'coder-1' } })
      // cacheRead/cacheWrite 已含在 inputTokens 内；未上报 reasoningTokens 时不得补 0
      coord.appendEvent({ id: coord.nextId(), session: 's-coord', turn: t1, at: NOW - 9800, kind: 'model.usage', data: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800 } })
      coord.appendEvent({ id: coord.nextId(), session: 's-coord', turn: t1, at: NOW - 9750, kind: 'model.error', data: { tier: 'transient', provider: 'acme', model: 'coder-1', message: 'rate limit' } })
      coord.appendEntry({ kind: 'tool-call', turn: t1, at: NOW - 9900, content: { text: '' }, payload: { id: 'c1', name: 'read', args: { path: 'src/big.txt' } } })
      coord.appendEntry({ kind: 'tool-result', turn: t1, at: NOW - 9880, content: { text: 'OK_BIG_OUTPUT_'.repeat(300) }, payload: { call: 'c1', ok: true, output: { text: 'ok' } } })
      coord.appendEntry({ kind: 'tool-call', turn: t1, at: NOW - 9870, content: { text: '' }, payload: { id: 'c2', name: 'exec', args: { command: 'bun test' } } })
      const failResultId = coord.appendEntry({ kind: 'tool-result', turn: t1, at: NOW - 9860, content: { text: 'AssertionError: expected 1 to be 2' }, payload: { call: 'c2', ok: false, output: { text: 'AssertionError: expected 1 to be 2' } } })
      coord.appendEntry({ kind: 'assistant', turn: t1, at: NOW - 9700, content: { text: '发现断言失败。' } })
      coord.endTurn(t1, 'failed', NOW - 9700)

      // 轮外压缩 summary（turn_id IS NULL），应按 entries.id 穿插在 Turn 1 与 Turn 2 之间
      coord.appendEntry({
        kind: 'summary',
        at: NOW - 7500,
        content: { text: '压缩摘要：已定位断言失败' },
        payload: { format: 'compaction-v2', from: 1, coveredThrough: failResultId, previousSummary: null, sources: [] },
      })

      // 协作板消费引用
      store.collaboration.consumeBoard('s-coord', { at: NOW - 6900 })

      const t2 = coord.allocateTurn(NOW - 6000)
      coord.appendEntry({ kind: 'user', turn: t2, at: NOW - 6000, content: { text: '继续收尾' } })
      coord.endTurn(t2, 'aborted', NOW - 5500)

      const worker = store.serviceFor('s-worker')
      const wt1 = worker.allocateTurn(NOW - 8500)
      worker.appendEntry({ kind: 'user', turn: wt1, at: NOW - 8500, content: { text: '核验变更' } })
      worker.endTurn(wt1, 'completed', NOW - 8200)

      store.close()

      const overview = runInsightsOverview({ dataDir: dir, now: NOW })
      expect(overview).toContain('s-coord')
      expect(overview).toContain('Swarm Worker：@verifier(role=qa, waiting, s-worker, err=quota hit)')
      expect(overview).toContain('轮次：2（打断 1 / 失败 1）')
      expect(overview).toContain('压缩：1')
      expect(overview).toContain('模型报错：1')
      expect(overview).toContain('in=1000 out=200 cacheRead=800')
      expect(overview).not.toContain('reasoning=')

      const trace = runInsightsTrace({ dataDir: dir, session: 's-coord' })
      expect(trace).toContain('[文件:@a.txt]')
      expect(trace).not.toContain('HIDDEN_REF_TEXT_MUST_NOT_EXPAND')
      expect(trace).not.toContain('OK_BIG_OUTPUT_')
      expect(trace).toContain('read src/big.txt ✓')
      expect(trace).toContain(`exec bun test ✗ [#${failResultId}] AssertionError: expected 1 to be 2`)
      expect(trace).toContain('[turn-failed]')
      expect(trace).toContain('[aborted]')
      expect(trace).toContain('[kernel-reject call=#')
      expect(trace).toContain('[model.error:transient acme/coder-1] rate limit')
      // board 消息应只出现一次（不重复）
      const boardHits = trace.split(`[board #${posted.seq} @verifier]`).length - 1
      expect(boardHits).toBe(1)
      // summary 位于 Turn 1 与 Turn 2 之间
      const idxT1 = trace.indexOf('--- Turn 1')
      const idxCompact = trace.indexOf('[compact #')
      const idxT2 = trace.indexOf('--- Turn 2')
      expect(idxT1).toBeGreaterThan(-1)
      expect(idxCompact).toBeGreaterThan(idxT1)
      expect(idxT2).toBeGreaterThan(idxCompact)

      // 可直接下钻 Worker
      const workerTrace = runInsightsTrace({ dataDir: dir, session: 's-worker' })
      expect(workerTrace).toContain('Swarm Worker @verifier（所属主会话：s-coord')
      expect(workerTrace).toContain('核验变更')
    } finally {
      removeDataDir(dir)
    }
  })

  test('双落点 blob 读取、image 二进制跳过、非法 blob ref 拒绝与 schema 不符拒绝', async () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: ['/repo'] })
    try {
      const longUserText = `头-${'用'.repeat(2500)}-尾`
      const userBlobRef = await store.blobs.put(longUserText)
      const fullToolText = `START_MARKER_${'X'.repeat(8000)}_END_MARKER`
      const toolBlobRef = await store.blobs.put(fullToolText)
      const imageBlobRef = await store.blobs.put(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))

      const sess = store.serviceFor('s-blob')
      const t1 = sess.allocateTurn(NOW - 1000)
      const userEntryId = sess.appendEntry({
        kind: 'user',
        turn: t1,
        at: NOW - 1000,
        content: { blob: userBlobRef },
        payload: {
          refs: [{ kind: 'image', at: 0, marker: 'Image#1', source: '/repo/p.png', label: 'p.png', name: 'p.png', mime: 'image/png', blob: imageBlobRef }],
        },
      })
      sess.appendEntry({ kind: 'tool-call', turn: t1, at: NOW - 900, content: { text: '' }, payload: { id: 'tc1', name: 'exec', args: { command: 'big' } } })
      const toolResultId = sess.appendEntry({
        kind: 'tool-result',
        turn: t1,
        at: NOW - 800,
        content: { text: 'truncated preview' },
        payload: { call: 'tc1', ok: true, output: { blob: toolBlobRef } },
      })
      sess.endTurn(t1, 'completed', NOW - 700)
      store.close()

      const entryUser = runInsightsEntry({ dataDir: dir, session: 's-blob', entryId: userEntryId })
      expect(entryUser).toContain('[图片附件: p.png (image/png) — 二进制内容已跳过]')
      expect(entryUser).toContain('头-')
      expect(entryUser).toContain(`来源=content_blob:${userBlobRef.slice(0, 12)}`)

      const page1 = runInsightsEntry({ dataDir: dir, session: 's-blob', entryId: toolResultId, offset: 0 })
      expect(page1).toContain(`来源=payload.output.blob:${toolBlobRef.slice(0, 12)}`)
      expect(page1).toContain('START_MARKER_')
      expect(page1).toContain('--offset 6000')
      const page2 = runInsightsEntry({ dataDir: dir, session: 's-blob', entryId: toolResultId, offset: 6000 })
      expect(page2).toContain('_END_MARKER')

      // 非法 blob ref（路径穿越）必须直接拒绝
      const db = new Database(databasePathOf(dir))
      db.query("INSERT INTO entries (id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at) VALUES (9999, 's-blob', ?, 'tool-result', 'text', 'x', NULL, ?, ?)").run(
        t1,
        JSON.stringify({ ok: true, output: { blob: '../../etc/passwd' } }),
        NOW - 600,
      )
      db.close()
      expect(() => runInsightsEntry({ dataDir: dir, session: 's-blob', entryId: 9999 })).toThrow('非法 blob 引用')

      // schema 版本不符必须报错
      const badDir = tempDataDir()
      try {
        mkdirSync(badDir, { recursive: true })
        const badDb = new Database(join(badDir, 'records.db'))
        badDb.exec("CREATE TABLE records_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO records_meta VALUES ('schema_version', '999');")
        badDb.close()
        expect(() => runInsightsOverview({ dataDir: badDir, now: NOW })).toThrow('记录库结构不符')
      } finally {
        removeDataDir(badDir)
      }
    } finally {
      removeDataDir(dir)
    }
  })

  test('48 KiB UTF-8 字节分页护栏（overview --offset 与 trace --after-turn 含极端单轮防死循环）', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: ['/repo'] })
    try {
      // 构造 80 条中文长会话触发 overview 字节分页
      for (let i = 0; i < 80; i += 1) {
        const sid = `s-bulk-${String(i).padStart(2, '0')}`
        const s = store.serviceFor(sid)
        const t = s.allocateTurn(NOW - i * 1000)
        s.appendEntry({ kind: 'user', turn: t, at: NOW - i * 1000, content: { text: `批量测试会话-${i}-${'中文内容'.repeat(40)}` } })
        s.endTurn(t, 'completed', NOW - i * 1000 + 500)
        store.setSessionTitle(sid, `会话标题-${i}-${'长标题'.repeat(12)}`, NOW - i * 1000)
      }

      // 构造含极端单轮（大量工具调用 + 超长消息）与后续轮次的会话
      const big = store.serviceFor('s-huge-turn')
      const bigT1 = big.allocateTurn(NOW - 5000)
      big.appendEntry({ kind: 'user', turn: bigT1, at: NOW - 5000, content: { text: `首轮-${'大'.repeat(3500)}` } })
      for (let j = 0; j < 220; j += 1) {
        big.appendEntry({
          kind: 'tool-call',
          turn: bigT1,
          at: NOW - 4900 + j,
          content: { text: '' },
          payload: { id: `hc-${j}`, name: 'exec', args: { command: `echo ${'命令'.repeat(35)} ${j}` } },
        })
        big.appendEntry({
          kind: 'tool-result',
          turn: bigT1,
          at: NOW - 4899 + j,
          content: { text: `失败详情-${j}-${'错'.repeat(180)}` },
          payload: { call: `hc-${j}`, ok: false, output: { text: 'err' } },
        })
      }
      big.appendEntry({ kind: 'assistant', turn: bigT1, at: NOW - 4500, content: { text: `答复-${'结'.repeat(3500)}` } })
      big.endTurn(bigT1, 'completed', NOW - 4500)

      const bigT2 = big.allocateTurn(NOW - 3000)
      big.appendEntry({ kind: 'user', turn: bigT2, at: NOW - 3000, content: { text: '第二轮收尾' } })
      big.endTurn(bigT2, 'completed', NOW - 2900)
      store.close()

      const encoder = new TextEncoder()
      const page1 = runInsightsOverview({ dataDir: dir, now: NOW, limit: 80, offset: 0 })
      expect(encoder.encode(page1).byteLength).toBeLessThanOrEqual(INSIGHTS_MAX_BYTES)
      const offsetMatch = page1.match(/--offset (\d+)/)
      expect(offsetMatch).not.toBeNull()
      const page2 = runInsightsOverview({ dataDir: dir, now: NOW, limit: 80, offset: Number(offsetMatch![1]) })
      expect(encoder.encode(page2).byteLength).toBeLessThanOrEqual(INSIGHTS_MAX_BYTES)

      // trace 极端单轮：不超过 48 KiB，且必须推进到 --after-turn 1，续读拿到第二轮
      const tPage1 = runInsightsTrace({ dataDir: dir, session: 's-huge-turn' })
      expect(encoder.encode(tPage1).byteLength).toBeLessThanOrEqual(INSIGHTS_MAX_BYTES)
      expect(tPage1).toContain('--- Turn 1')
      expect(tPage1).toContain('--after-turn 1')

      const tPage2 = runInsightsTrace({ dataDir: dir, session: 's-huge-turn', afterTurn: 1 })
      expect(encoder.encode(tPage2).byteLength).toBeLessThanOrEqual(INSIGHTS_MAX_BYTES)
      expect(tPage2).toContain('--- Turn 2')
      expect(tPage2).toContain('第二轮收尾')
    } finally {
      removeDataDir(dir)
    }
  })
})
