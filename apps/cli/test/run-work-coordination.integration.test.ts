import { expect, test } from 'bun:test'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collaborationRuntime, latch, requestText, spawnMember } from './run-work-coordination-fixture.ts'

for (const kind of ['checkpoint', 'done', 'unmentioned'] as const) {
  test(`真实 manager/socket/executor：入口让出后 ${kind} 的 @mention 唤起语义`, async () => {
    const memberReply = latch()
    const content = kind === 'unmentioned'
      ? '阶段性内部日志：暂不打扰协调者。'
      : `@coordinator [${kind}] MEMBER_${kind}_MSG`
    const f = await collaborationRuntime(`yield-${kind}`, async call => {
      if (call.model === 'entry-model') {
        if (call.index === 0) return spawnMember
        return { text: `入口已让出，等待成员 ${kind}` }
      }
      if (call.index === 0) {
        await memberReply.promise
        return { tool: 'board', args: { action: 'post', content } }
      }
      return { text: `成员已发布 ${kind}` }
    })
    try {
      f.shell.key({ kind: 'paste', text: '展开回调兼容检查，等待成员 Board 回报。' })
      f.shell.key({ kind: 'enter' })
      await f.wait('入口正文结束即让出', () => {
        const run = f.manager.runs().find(one => one.session === f.session())
        return f.requests().length === 2 && run?.state === 'idle'
      })
      const processes = f.manager.executors()
      expect(processes).toHaveLength(2)
      expect(new Set(processes.map(one => one.gen)).size).toBe(2)
      expect(processes.every(one => one.gen !== undefined)).toBe(true)

      memberReply.release()
      await f.wait('成员发帖落库', () => f.messages().some(m => m.sender === 'worker-a' && m.content === content))
      if (kind === 'unmentioned') {
        await f.wait('成员当轮结束', () => f.manager.runs().find(one => one.session === f.member()?.sessionId)?.state === 'idle')
        await Bun.sleep(350)
        expect(f.requests()).toHaveLength(2)
      } else {
        await f.wait('入口由 @coordinator 唤起重新请求模型', () => f.requests().length >= 3)
        expect(requestText(f.requests()[2])).toContain(`MEMBER_${kind}_MSG`)
        await f.wait('入口处理结束', () => f.manager.runs().find(one => one.session === f.session())?.state === 'idle')
        await Bun.sleep(350)
        expect(f.requests()).toHaveLength(3)
      }
      expect(f.errors).toEqual([])
      expect(f.events.filter(one => one.kind === 'error')).toEqual([])
    } finally { memberReply.release(); await f.close() }
  }, 30000)
}

test('两个根 TUI：成员材料拒收只回原窗口；第二读者写入被只读闸门拒，草稿与引用不串', async () => {
  const f = await collaborationRuntime('member-input-ref', call => call.model === 'entry-model' && call.index === 0 ? spawnMember : { text: '本轮已停在可补充处。' })
  try {
    f.client.send({ type: 'input.submit', text: '展开一份检查。' })
    await f.wait('根会话已开张', () => f.events.some(one => one.kind === 'message.user'))
    f.client.send({ type: 'session.list' })
    await f.wait('成员已建立且两端空闲', () => f.member() !== undefined && f.manager.runs().every(one => one.state === 'idle'))
    const second = await f.openWindow()
    const windows = [
      { shell: f.shell, events: f.events, commands: f.commands, label: '甲' },
      { ...second, label: '乙' },
    ]
    const held: { draft: string; refs: ReturnType<typeof f.shell.getView>['refs']; file: string }[] = []
    for (const window of windows) {
      const path = join(f.workspace, `${window.label}-ref.txt`)
      writeFileSync(path, '提交前可读的材料')
      window.shell.key({ kind: 'paste', text: `整体${window.label}尚未提交的草稿` })
      await f.openMember(window.shell)
      window.shell.key({ kind: 'paste', text: `成员${window.label}核对 ` })
      window.shell.key({ kind: 'char', char: '@' })
      await f.wait('真实文件候选', () => {
        const dock = window.shell.getView().dock
        return dock.kind === 'picker' && dock.picker.source === 'paths' && dock.picker.rows.some(row => row.value === path)
      }, 30000)
      f.pick(path, window.shell)
      held.push({ draft: window.shell.getView().draft, refs: window.shell.getView().refs, file: `${window.label}-ref.txt` })
      unlinkSync(path)
    }
    const before = f.calls.length
    const first = windows[0]!, secondWindow = windows[1]!
    first.shell.key({ kind: 'enter' })
    const command = first.commands.findLast(one => one.type === 'collaboration.input')
    if (command?.type !== 'collaboration.input') throw new Error('没有发送成员输入')
    expect(command.input.ref).toBeString()
    const submittedRef = command.input.ref!
    await f.wait('原窗口失败回执', () => first.events.some(one => one.kind === 'input.settled' && !one.data.ok && one.data.ref === submittedRef))
    const settled = first.events.filter(one => one.kind === 'input.settled').filter(one => one.data.ref === submittedRef && !one.data.ok)
    expect(settled).toHaveLength(1)
    const result = settled[0]!.data
    expect(result.ref).toBe(submittedRef)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain(held[0]!.file)
    expect(first.shell.getView().draft).toBe(held[0]!.draft)
    expect(first.shell.getView().refs).toEqual(held[0]!.refs)

    first.shell.key({ kind: 'tab' })
    await f.wait('回到协作列表', () => { const dock = first.shell.getView().dock; return dock.kind === 'picker' && dock.picker.source === 'collaboration' })
    f.pick('whole', first.shell)
    await f.wait('回到入口会话', () => first.shell.getView().sessionId === f.collaboration()?.collabId)
    expect(first.shell.getView().draft).toBe('整体甲尚未提交的草稿')
    expect(first.shell.getView().inputMember).toBeUndefined()
    expect(secondWindow.events.filter(one => one.kind === 'input.settled' && !one.data.ok)).toHaveLength(0)
    expect(secondWindow.events.filter(one => one.kind === 'input.settled' && one.data.ok).length).toBeLessThanOrEqual(1)
    expect(secondWindow.shell.getView().draft).not.toContain('整体甲')
    expect(f.calls).toHaveLength(before)
  } finally { await f.close() }
}, 30000)

test('无 TUI 且关窗不停止协作：成员 @coordinator 回报经同代常驻入口或无窗口入口承接', async () => {
  const informReply = latch()
  const closingReply = latch()
  const memberReply = latch()
  const resumedReply = latch()
  const inform = 'HANGUP_INFORM：当前检查仍在进行，先告知入口进展。'
  const doneMsg = 'HANGUP_DONE：关窗后已完成核对。'
  const finalText = '关窗后的常驻入口已处理成员汇报。'
  const f = await collaborationRuntime('no-tui-hangup', async call => {
    if (call.model === 'entry-model') {
      if (call.index === 0) return spawnMember
      if (call.index === 1) return { text: '已派出，等成员汇报后继续。' }
      if (call.index === 2) { await closingReply.promise; return { text: '已阅进展，等待最终结果。' } }
      await resumedReply.promise
      return { text: finalText }
    }
    if (call.index === 0) {
      await informReply.promise
      return { tool: 'board', args: { action: 'post', content: `@coordinator [checkpoint] ${inform}` } }
    }
    if (call.index === 1) {
      await memberReply.promise
      return { tool: 'board', args: { action: 'post', content: `@coordinator [done] ${doneMsg}` } }
    }
    return { text: '成员已完成汇报。' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '分出检查，等待成员汇报；关闭窗口只离开界面。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('入口正文结束即让出', () => {
      const run = f.manager.runs().find(one => one.session === f.session())
      return f.requests().length === 2 && run?.state === 'idle'
    })
    const work = f.collaboration()!
    const identity = f.manager.identity
    informReply.release()
    await f.wait('checkpoint 消息唤起入口 HTTP', () => f.requests().length === 3 && f.requests('member-model').length === 2)
    expect(requestText(f.requests()[2])).toContain(inform)
    const original = f.manager.executors().find(one => one.session === work.collabId)!
    expect(original.gen).toBeDefined()
    const before = f.commands.length
    f.closeWindows()
    closingReply.release()
    await f.wait('窗口关闭且入口执行者保持', () => f.manager.clients() === 0 &&
      !f.agentExits.some(one => one.gen === original.gen) &&
      f.manager.executors().some(one => one.session === work.collabId))
    expect({ commands: f.commands.slice(before), collabId: f.collaboration()?.collabId }).toEqual({ commands: [], collabId: work.collabId })
    expect(f.requests()).toHaveLength(3)

    memberReply.release()
    await f.wait('成员汇报由常驻入口承接 HTTP', () => f.requests().length >= 4)
    const resumed = f.manager.executors().find(one => one.session === work.collabId)!
    expect(resumed.gen).toBe(original.gen)
    expect(f.manager.identity).toEqual(identity)
    expect(f.manager.clients()).toBe(0)
    expect(requestText(f.requests()[3])).toContain(doneMsg)
    resumedReply.release()
    await f.wait('常驻入口正文落库，组收束后宽限回收', async () => f.agentExits.some(one => one.gen === resumed.gen) &&
      !f.manager.executors().some(one => one.session === work.collabId) &&
      (await Array.fromAsync(f.store.readEntries(work.collabId))).some(one => one.kind === 'assistant' && 'text' in one.content && one.content.text === finalText))
    expect(f.requests()).toHaveLength(4)
    expect(f.manager.clients()).toBe(0)
    expect(f.errors).toEqual([])
  } finally { informReply.release(); closingReply.release(); memberReply.release(); resumedReply.release(); await f.close() }
}, 30000)

test('通过 board 广播 @all 与通过成员输入补充图片/文件进入下一次实际 HTTP 请求', async () => {
  const f = await collaborationRuntime('shared-board-refs', call => {
    if (call.model === 'entry-model' && call.index === 0) return spawnMember
    if (call.model === 'member-model' && call.index === 0) return { text: '成员待命。' }
    return { text: '已核对当前要求。' }
  })
  const path = join(f.workspace, 'shared.txt')
  writeFileSync(path, 'SHARED_CURRENT_MATERIAL')
  try {
    const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF9kAAAAASUVORK5CYII=', 'base64')
    const image = await f.store.blobs.put(imageBytes)
    f.shell.key({ kind: 'paste', text: '展开并分别核对回调。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('成员建好且双方空闲', () => f.member() !== undefined && f.manager.runs().every(one => one.state === 'idle'))
    const memberCount = f.requests('member-model').length
    const text = '先读 @shared.txt，对照 Image#1，再保持公共接口兼容。'
    const ref = 'member-input-ref'
    f.client.send({
      type: 'collaboration.input',
      member: f.member()!.sessionId,
      input: {
        text,
        ref,
        refs: [
          { kind: 'file', at: text.indexOf('@'), marker: '@shared.txt', source: path },
          { kind: 'image', at: text.indexOf('Image#1'), marker: 'Image#1', source: join(f.workspace, 'saved.png'), label: '用户选定图片', name: 'saved.png', mime: 'image/png', blob: image },
        ],
      },
    })
    await f.wait('输入 ref 已接收', () => f.events.some(one => one.kind === 'input.settled' && one.data.ok && one.data.ref === ref))
    await f.wait('成员发出含补充的新 HTTP 请求', () => f.requests('member-model').length > memberCount)
    const request = f.requests('member-model')[memberCount]!
    expect(requestText(request)).toContain(`data:image/png;base64,${imageBytes.toString('base64')}`)
    expect(requestText(request)).toContain('保持公共接口兼容')
    expect(requestText(request)).toContain('@shared.txt')
    await f.wait('处理后空闲', () => f.manager.runs().every(one => one.state === 'idle'))
    expect(f.errors).toEqual([])
  } finally { await f.close() }
}, 30000)

test('U130：成员运行中切进子会话，正文实时追加；返回入口不断连、草稿各自保留', async () => {
  const memberReply = latch()
  const f = await collaborationRuntime('subsession-switch', async call => {
    if (call.model === 'entry-model') return call.index === 0 ? spawnMember : { text: '入口本轮结束。' }
    if (call.index === 0) {
      await memberReply.promise
      return { text: '成员正在检查回调。' }
    }
    return { text: '成员补充。' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '分出检查，成员先跑起来。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('成员执行中', () => f.member() !== undefined &&
      f.manager.runs().find(one => one.session === f.member()!.sessionId)?.state === 'running')
    f.shell.key({ kind: 'paste', text: '入口草稿' })
    const origin = f.session()!
    const memberSession = f.member()!.sessionId

    await f.openMember()
    expect(f.shell.getView().sessionId).toBe(memberSession)
    expect(f.shell.getView().draft).toBe('')
    expect(f.shell.getView().inputMember).toBeUndefined()

    memberReply.release()
    await f.wait('子会话正文实时追加', () => [...f.shell.getView().settled, ...f.shell.getView().rows]
      .some(row => row.kind === 'assistant' && row.text.includes('成员正在检查回调')))

    f.shell.key({ kind: 'tab' })
    await f.wait('子会话的协作列表', () => { const dock = f.shell.getView().dock; return dock.kind === 'picker' && dock.picker.source === 'collaboration' })
    const dock = f.shell.getView().dock
    if (dock.kind !== 'picker') throw new Error('没有协作列表')
    const rootSession = f.collaboration()!.collabId
    expect(dock.picker.rows.some(row => row.value === f.member()!.sessionId)).toBe(false)
    expect(dock.picker.rows.some(row => row.value === rootSession)).toBe(false)
    expect(dock.picker.rows[dock.picker.selected]?.value).toBe('whole')
    f.pick('whole')
    await f.wait('返回入口会话', () => f.shell.getView().sessionId === origin)
    expect(f.shell.getView().draft).toBe('入口草稿')
    expect(f.manager.clients()).toBe(1)
    expect(f.errors).toEqual([])
  } finally { memberReply.release(); await f.close() }
}, 30000)

test('D68：入口与子会话往返不重连、不复用当前会话当成员、不重放请求', async () => {
  const memberReply = latch()
  const f = await collaborationRuntime('d68-round-trip', async call => {
    if (call.model === 'entry-model') return call.index === 0 ? spawnMember : { text: '入口本轮结束。' }
    if (call.index === 0) {
      await memberReply.promise
      return { text: '成员结果。' }
    }
    return { text: '成员后续。' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '分出检查，切换期间成员保持运行。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('入口会话已开张', () => f.session() !== null)
    const origin = f.session()!
    await f.wait('入口空闲、成员在跑', () => f.member() !== undefined &&
      f.requests().length === 2 && f.requests('member-model').length === 1 &&
      f.manager.runs().find(one => one.session === origin)?.state === 'idle')
    const member = f.member()!
    const calls = f.calls.length
    const clients = f.manager.clients()

    await f.openMember()
    expect(f.shell.getView().sessionId).toBe(member.sessionId)
    const viewsBefore = f.events.filter(one => one.kind === 'collaboration.view').length
    f.client.send({ type: 'collaboration.read', member: member.sessionId })
    await f.wait('自读回执', () => f.events.filter(one => one.kind === 'collaboration.view').length > viewsBefore)
    const views = f.events.flatMap(one => one.kind === 'collaboration.view' ? [one.data] : [])
    expect(views.filter(view => view.entries !== undefined)).toEqual([])
    expect(views.every(view => view.selectedMember === undefined)).toBe(true)

    f.shell.key({ kind: 'tab' })
    await f.wait('子会话列表', () => { const dock = f.shell.getView().dock; return dock.kind === 'picker' && dock.picker.source === 'collaboration' })
    f.pick('whole')
    await f.wait('返回入口', () => f.shell.getView().sessionId === origin)
    expect(f.manager.clients()).toBe(clients)
    expect(f.calls.length).toBe(calls)
    expect(f.manager.runs().some(one => one.session === member.sessionId)).toBe(true)

    await f.openMember()
    f.shell.key({ kind: 'tab' })
    await f.wait('再次打开子会话列表', () => { const dock = f.shell.getView().dock; return dock.kind === 'picker' && dock.picker.source === 'collaboration' })
    f.pick('whole')
    await f.wait('再次返回入口', () => f.shell.getView().sessionId === origin)
    const rows = [...f.shell.getView().settled, ...f.shell.getView().rows]
    expect(new Set(rows.map(row => row.key)).size).toBe(rows.length)
    expect(f.errors).toEqual([])
  } finally { memberReply.release(); await f.close() }
}, 30000)

test('U130：子会话里的模型入口只改该成员的身份与执行者', async () => {
  const f = await collaborationRuntime('subsession-model', call => {
    if (call.model === 'entry-model') return call.index === 0 ? spawnMember : { text: '入口本轮结束。' }
    return { text: '成员已完成。' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '分出检查，随后在子会话里换模型。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('成员就绪并空闲', () => f.member() !== undefined && f.manager.runs().every(one => one.state === 'idle'))
    const member = f.member()!
    expect(member.model?.model).toBe('member-model')
    await f.openMember()

    f.shell.key({ kind: 'paste', text: '/model ' })
    f.shell.key({ kind: 'enter' })
    await f.wait('模型档位切换器', () => { const dock = f.shell.getView().dock; return dock.kind === 'picker' && dock.picker.source === 'model-choice' })
    f.pick('arcane')
    await f.wait('成员身份已换档', () => f.store.collaboration.getMember(f.collaboration()!.collabId, member.name)?.model?.model === 'descendant-model')
    expect(f.store.collaboration.getMember(f.collaboration()!.collabId, 'coordinator')?.model?.model).toBe('entry-model')
    expect(f.commands.filter(one => one.type === 'collaboration.configure')).toEqual([
      expect.objectContaining({ type: 'collaboration.configure', member: member.sessionId, model: { choice: 'arcane' } }),
    ])
    expect(f.commands.some(one => one.type === 'model.switch')).toBe(false)

    f.shell.key({ kind: 'paste', text: '换档后再做一步。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('成员用新档请求', () => f.requests('descendant-model').length >= 1)
    expect(f.requests('member-model')).toHaveLength(1)
    expect(f.errors).toEqual([])
  } finally { await f.close() }
}, 30000)

test('U130：子会话的标准停止只停该 worker 并标记 stopped，整组协作仍可继续', async () => {
  const memberReply = latch()
  const f = await collaborationRuntime('subsession-stop', async call => {
    if (call.model === 'entry-model') return call.index === 0 ? spawnMember : { text: '入口本轮结束。' }
    if (call.index === 0) { await memberReply.promise; return { text: '成员这一步不该跑完。' } }
    return { text: '成员后续。' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '分出检查，随后只停该成员。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('成员已在跑', () => f.member() !== undefined && f.requests('member-model').length >= 1)
    const member = f.member()!
    const work = f.collaboration()!
    await f.openMember()

    f.shell.key({ kind: 'ctrl+c' })
    await f.wait('停止当前 worker 菜单', () => { const dock = f.shell.getView().dock; return dock.kind === 'picker' && dock.picker.source === 'task' })
    f.pick('stop')

    await f.wait('成员标记 stopped', () => f.store.collaboration.getMember(work.collabId, member.name)?.state === 'stopped')
    await f.wait('成员执行者已收掉', () => !f.manager.executors().some(one => one.session === member.sessionId))
    expect(f.manager.executors().some(one => one.session === member.sessionId)).toBe(false)
    expect(f.errors).toEqual([])
  } finally { memberReply.release(); await f.close() }
}, 30000)

test('D68：成员长历史不进协作视图，切会话不重发全量', async () => {
  const huge = 'LARGE_BODY_'.repeat(120_000)
  const f = await collaborationRuntime('d68-large-history', call => {
    if (call.model === 'entry-model') return call.index === 0 ? spawnMember : { text: '入口本轮结束。' }
    return { text: huge }
  })
  try {
    f.shell.key({ kind: 'paste', text: '分出检查，成员产生长正文。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('成员长正文落库且双方空闲', () => f.member() !== undefined &&
      f.requests('member-model').length >= 1 &&
      f.store.collaboration.getMemberBySession(f.member()!.sessionId) !== undefined &&
      f.manager.runs().every(one => one.state === 'idle'))
    const origin = f.collaboration()!.collabId
    const start = f.events.length
    await f.openMember()
    f.shell.key({ kind: 'tab' })
    await f.wait('子会话列表', () => { const dock = f.shell.getView().dock; return dock.kind === 'picker' && dock.picker.source === 'collaboration' })
    f.pick('whole')
    await f.wait('返回入口', () => f.shell.getView().sessionId === origin)

    const views = f.events.slice(start).flatMap(one => one.kind === 'collaboration.view' ? [one.data] : [])
    expect(views.length).toBeGreaterThan(0)
    for (const view of views) {
      expect(view.entries).toBeUndefined()
      expect(JSON.stringify(view)).not.toContain('LARGE_BODY_')
      expect(JSON.stringify(view).length).toBeLessThan(200_000)
    }
    expect(f.manager.clients()).toBe(1)
    expect(f.errors).toEqual([])
  } finally { await f.close() }
}, 30000)
