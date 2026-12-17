/**
 * **v7 旧库复活回归锚**（closeCollaboration 生命周期退役 · 2026-12-08）。
 *
 * 旧 bug（截图砖死）：协作被「收尾」后（旧库残留 state='closed'），入口会话从此被
 * manager 的「工作收尾中，未受理新输入」闸永久拒收——用户再也无法对该协作说话。
 * 退役后的两道修复都由本用例锚定：
 * ① v7→v8 迁移把残留 closing/closed 归一为 open（引擎启动 bootstrap 完成）；
 * ② manager 拒收闸已删——迁移后的入口会话提交输入正常受理并开出新一代运行。
 *
 * 放进 fast 套件（`.test.ts` 后缀，非 `.integration`）：这是关键回归锚，须随每次
 * 提交门禁跑，不能只在全量 check 里跑——代价是真 manager/socket/executor 一轮（约数秒）。
 */
import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createRecordsStore } from '@magic/data'
import { connectManager } from '@magic/host'
import type { KernelEvent } from '@magic/contracts'
import { collaborationRuntime } from './run-work-coordination-fixture.ts'
import { magicAt, tempDir } from './tmp.ts'

/** 播种用模型形状（照 data 层 fixture 冻结字面——账本只存形状，不发起请求）。 */
const seedModel = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'test-model' }

test('v7 旧库 closed 协作经引擎启动迁移后复活：入口会话提交输入受理并开出新一代运行', async () => {
  // 1. 播种一份「收尾前」的库：origin 会话 + 入口身份 + open 协作（照 migrateV7toV8 用例同款手法）。
  // realpath 对齐：装配校验 identity.workspace 与 workspace.roots() 逐字节相等（macOS /var 是
  // /private/var 的符号链接），播种、fixture、连接三处必须用同一 realpath 形式。
  const root = realpathSync(tempDir('magic-revive-'))
  const magic = magicAt(root)
  const dataDir = magic.base
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const originSession = 'revive-root'
  const seeded = createRecordsStore({ dataDir, workspace: [workspace] })
  const originEntry = seeded.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '收尾前的旧交代' }, at: 1 })
  const coordinator = seeded.collaboration.registerAgent({ operationId: 'seed-coordinator', sessionId: originSession, name: '入口', role: '', model: seedModel, at: 2 })
  const seededCollab = seeded.collaboration.openCollaboration(coordinator.agentId, { operationId: 'seed-open', origin: { sessionId: originSession, entryId: originEntry }, at: 3 })
  seeded.close()

  // 2. 降级注入退役态：协作 closed + schema_version 7（模拟旧引擎留下的 v7 旧库）。
  const downgrade = new Database(join(dataDir, 'records.db'))
  try {
    downgrade.query("UPDATE ledgers SET data = json_set(data, '$.state', 'closed') WHERE id = ?").run(seededCollab.collaborationId)
    downgrade.query("UPDATE records_meta SET value = '7' WHERE key = 'schema_version'").run()
  } finally { downgrade.close() }

  // 3. 引擎 bootstrap：manager 打开这份旧库即触发 v7→v8 迁移；受控 HTTP 只答入口正文。
  const f = await collaborationRuntime('revive-v7-closed', async call => {
    if (call.kind === 'internal') return { text: 'ok' }
    return { text: '新一代已接手：旧协作已复活。' }
  }, { root })
  try {
    // 迁移事实：账面只剩 open，schema 已到 8。
    expect(f.store.collaboration.getCollaboration(seededCollab.collaborationId)?.state).toBe('open')
    const snapshot = new Database(join(dataDir, 'records.db'), { readonly: true })
    try {
      expect(snapshot.query<{ value: string }, []>("SELECT value FROM records_meta WHERE key = 'schema_version'").get()?.value).toBe('10')
      expect(snapshot.query<{ n: number }, []>("SELECT count(*) AS n FROM ledgers WHERE json_extract(data, '$.state') != 'open'").get()?.n).toBe(0)
    } finally { snapshot.close() }

    // 4. 向该协作的 originSession 提交用户输入（旧 bug 在这里被「工作收尾中」永久拒收）。
    // 播种身份的 model 是占位形状（账本只存形状）；装配按账本 savedAgent.model 发请求——
    // 先把它改指受控服务器，新一代入口才会向我们发轮。
    f.store.collaboration.updateAgent(coordinator.agentId, {
      model: { protocol: 'chat-completions' as const, endpoint: `http://127.0.0.1:${f.port}/v1`, choice: 'cantrip', provider: 'controlled', model: 'entry-model' },
    })
    const entry = await connectManager(f.manager.socketPath, { cwd: workspace, session: originSession, label: 'revive-entry', expectedIdentity: f.manager.identity, environment: process.env })
    if (entry === undefined) throw new Error('复活用例：客户端连不上管理者')
    /** 事件流按选中会话广播给各连接；这条连接选中 originSession，事件在这里收。 */
    const reviveEvents: KernelEvent[] = []
    entry.onEvent(event => reviveEvents.push(event))
    try {
      entry.send({ type: 'input.submit', text: '继续这项已收尾的工作' })

      // 5. 受理成功 + 开出新一代运行：入口模型收到新请求、本轮正常落定、输入账无拒绝。
      await f.wait('入口新一代运行落定', () => {
        const run = f.manager.runs().find(one => one.session === originSession)
        return f.requests('entry-model').some(one => one.kind === 'agent') && run?.state === 'idle'
      })
      // 事件是异步广播的：等受理与新代运行的事件事实到位再断言（避免派发竞态）。
      await f.wait('受理与新代运行事件到位', () =>
        reviveEvents.some(one => one.kind === 'message.user' && one.session === originSession) &&
        reviveEvents.some(one => one.kind === 'turn.end' && one.session === originSession))
      const inputs = f.store.serviceFor(originSession).inputs.list()
      expect(inputs.some(one => one.state === 'rejected')).toBe(false)
      // included＝输入被新一代运行消费并并入轮——比受理更强的事实。
      expect(inputs.some(one => one.state === 'pending' || one.state === 'consumed' || one.state === 'included')).toBe(true)
      expect(reviveEvents.some(one => one.kind === 'message.user' && one.session === originSession)).toBe(true)
      expect(reviveEvents.filter(one => one.kind === 'input.settled' && (one.data as { ok?: boolean }).ok === false)).toEqual([])
      expect(f.errors).toEqual([])
      expect(reviveEvents.filter(one => one.kind === 'error')).toEqual([])
    } finally { entry.close() }
  } finally { await f.close() }
}, 30000)
