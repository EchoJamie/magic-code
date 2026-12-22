import {expect,test} from 'bun:test'
import {prepareInput} from '../../src/conversation/input-intake.ts'
import {createConversationSession} from '../../src/conversation/service.ts'
import {makeStage,makeLoopRuntime,waitFor,waitUntilIdle} from './support/harness.ts'

function open(stage:ReturnType<typeof makeStage>){const runtime=makeLoopRuntime(stage);return createConversationSession({session:runtime.session,prompt:stage.promptVars,gateway:stage.gateway,tools:stage.toolDomain,records:stage.records,sink:stage.sink,stamper:stage.stamper,now:runtime.now})}
test('忙时提交按序排队，收束后处理；纯文本多条并入合并为一条',async()=>{
 let release:()=>void=()=>{}
 const latch=new Promise<void>(resolve=>{release=resolve})
 const stage=makeStage({turns:[{toolCalls:[{name:'exec',args: { command:'long'}},{name:'exec',args: { command:'old-next'}}]},{text:'rejudged'},{text:'work-a'},{text:'work-b'}],handlers:{exec:async call=>{if(call.args.command==='long')await latch;return {ok:true,output:String(call.args.command)}}}})
 const service=open(stage)
 service.submit({text:'first',ref:'first'})
 await waitFor(()=>stage.tools.calls.length>=1?true:undefined,'长工具已经执行')
 service.submit({text:'current-change',ref:'current'})
 service.submit({text:'queue-more',ref:'queue'})
 service.submit({text:'next-only',purpose:'next',ref:'next'})
 service.submit({text:'retransmit',purpose:'next',ref:'next'})
 expect(stage.records.inputs.list()).toHaveLength(4)
 expect(stage.records.inputs.get('current')?.state).toBe('pending')
 release();await waitUntilIdle(stage.sink)
 // **已派发的工具如实完成**；忙时提交按序排队——当前工作收束后才处理
 expect(stage.tools.calls.map(call=>call.args.command)).toEqual(['long','old-next'])
 expect(stage.gateway.requests).toHaveLength(4)
 const bodies=stage.gateway.requests.map(request=>JSON.stringify(request.messages))
 expect(bodies[0]).not.toContain('current-change')
 expect(bodies[1]).not.toContain('current-change') // 队列按序：运行中不再中途回带
 expect(bodies[2]).toContain('current-change');expect(bodies[2]).toContain('queue-more') // 队列多条并入合并为一条
 expect(bodies[3]).toContain('next-only');expect(bodies.join()).not.toContain('retransmit')
 expect(stage.records.entries.filter(entry=>entry.kind==='user')).toHaveLength(3)
 const merged=stage.records.entries.filter(entry=>entry.kind==='user').at(-2)
 expect(merged&&'text'in merged.content&&merged.content.text).toBe('current-change\n\nqueue-more')
 for(const ref of ['first','current','queue','next'])expect(stage.sink.byKind('input.settled').filter(event=>event.data.ref===ref&&event.data.stage==='included')).toHaveLength(1)
})
test('停止保留未消费输入，新的执行实例不自动消费遗留',async()=>{
 const stage=makeStage({turns:[{text:['one','two','three']}],stepDelayMs:10})
 const service=open(stage);service.submit({text:'first',ref:'first'})
 await waitFor(()=>stage.sink.byKind('model.delta').length>0?true:undefined,'请求已发')
 service.submit({text:'pending',ref:'pending',purpose:'next'});service.interrupt();await waitUntilIdle(stage.sink)
 expect(stage.records.inputs.get('pending')?.state).toBe('pending')
 expect(stage.records.entries.filter(entry=>entry.kind==='user')).toHaveLength(1)
 const restarted=open(stage);restarted.manage({type:'input.manage',action:'list'})
 expect(stage.records.entries.filter(entry=>entry.kind==='user')).toHaveLength(1)
 expect(stage.gateway.requests).toHaveLength(1)
})
test('本地命令记录不进入真正装配请求',async()=>{
 const stage=makeStage({turns:[{text:'done'}]});const service=open(stage)
 service.submit({text:'/help ',local:true,refs:[],ref:'command'})
 service.submit({text:'actual input',ref:'input'});await waitUntilIdle(stage.sink)
 expect(stage.records.entries.some(entry=>entry.kind==='user'&&'text'in entry.content&&entry.content.text==='/help ')).toBe(false)
 expect(stage.sink.byKind('input.local')).toContainEqual(expect.objectContaining({data:{text:'/help ',refs:[],ref:'command'}}))
 expect(JSON.stringify(stage.gateway.requests[0]!.messages)).not.toContain('/help ')
})

test('prepareInput 在 revision 冲突重试时保留合并 tail 与 refs，头部不匹配时不附加 mergedRefs', async () => {
  const stage = makeStage()
  stage.records.inputs.accept({ text: 'old-head', ref: 'head' }, 1)
  stage.records.inputs.accept({ text: 'second', ref: 'extra' }, 2)
  const originalConsume = stage.records.inputs.consume
  let attempts = 0
  const records = {
    ...stage.records,
    inputs: {
      ...stage.records.inputs,
      consume: (ref: string, revision: number, entry: Parameters<typeof originalConsume>[2]) => {
        attempts += 1
        if (attempts === 1) {
          stage.records.inputs.edit('head', revision, { text: 'edited-head' })
          return undefined
        }
        return originalConsume(ref, revision, entry)
      },
    },
  }
  const runtime = makeLoopRuntime(stage, { records })
  const prepared = await prepareInput(runtime, { text: 'old-head\n\nsecond', ref: 'head', mergedRefs: ['extra'] })
  expect(prepared?.latestInput).toBe('edited-head\n\nsecond')
  const userEntry = stage.records.entries.find(e => e.kind === 'user')
  expect(userEntry?.content).toEqual({ text: 'edited-head\n\nsecond' })
  const msgEvent = stage.sink.byKind('message.user')[0]
  expect(msgEvent?.data.refs).toEqual(['head', 'extra'])

  // 头部正文不以 stored.input.text + '\n\n' 开头时，不伪造附加 mergedRefs
  const stage2 = makeStage()
  stage2.records.inputs.accept({ text: 'orig-head', ref: 'h2' }, 1)
  const origConsume2 = stage2.records.inputs.consume
  let attempts2 = 0
  const records2 = {
    ...stage2.records,
    inputs: {
      ...stage2.records.inputs,
      consume: (ref: string, revision: number, entry: Parameters<typeof origConsume2>[2]) => {
        attempts2 += 1
        if (attempts2 === 1) {
          stage2.records.inputs.edit('h2', revision, { text: 'fresh-head' })
          return undefined
        }
        return origConsume2(ref, revision, entry)
      },
    },
  }
  const runtime2 = makeLoopRuntime(stage2, { records: records2 })
  const prepared2 = await prepareInput(runtime2, { text: 'unrelated-text', ref: 'h2', mergedRefs: ['ghost'] })
  expect(prepared2?.latestInput).toBe('fresh-head')
  expect(stage2.sink.byKind('message.user')[0]?.data.refs).toEqual(['h2'])
})

test('prepareInput 在落账返回 undefined、抛错或 accepted 抛错时回收新分配轮次，但不动已有轮次', async () => {
  // 1) appendUserEntry 返回 undefined（admit 二次拒绝）
  const ended1: { turn: number; status: string }[] = []
  const stage1 = makeStage()
  let admitCount = 0
  const runtime1 = makeLoopRuntime(stage1, {
    records: {
      ...stage1.records,
      endTurn: (turn, status) => { ended1.push({ turn, status }) },
    },
    collaboration: {
      context: async () => undefined,
      consume: async () => false,
      requested: () => {},
      admit: () => (++admitCount === 2 ? '拒绝' : undefined),
    },
  })
  expect(await prepareInput(runtime1, { text: '会被拒' })).toBeUndefined()
  expect(runtime1.turn).toBeUndefined()
  expect(ended1).toEqual([{ turn: 1, status: 'aborted' }])

  // 2) appendEntry 抛错
  const ended2: { turn: number; status: string }[] = []
  const stage2 = makeStage()
  const runtime2 = makeLoopRuntime(stage2, {
    records: {
      ...stage2.records,
      appendEntry: () => { throw new Error('写入失败') },
      endTurn: (turn, status) => { ended2.push({ turn, status }) },
    },
  })
  expect(await prepareInput(runtime2, { text: '会抛错' })).toBeUndefined()
  expect(runtime2.turn).toBeUndefined()
  expect(ended2).toEqual([{ turn: 1, status: 'failed' }])

  // 3) accepted 抛错：回收本调用新分配的轮次
  const ended3: { turn: number; status: string }[] = []
  const stage3 = makeStage()
  const runtime3 = makeLoopRuntime(stage3, {
    records: {
      ...stage3.records,
      endTurn: (turn, status) => { ended3.push({ turn, status }) },
    },
  })
  expect(await prepareInput(runtime3, { text: '发布失败' }, () => { throw new Error('发布失败') })).toBeUndefined()
  expect(runtime3.turn).toBeUndefined()
  expect(ended3).toEqual([{ turn: 1, status: 'failed' }])

  // 4) 轮内已有 runtime.turn 时（补充输入），accepted 抛错不得清空或结束外层轮次
  const ended4: { turn: number; status: string }[] = []
  const stage4 = makeStage()
  const runtime4 = makeLoopRuntime(stage4, {
    turn: 42,
    records: {
      ...stage4.records,
      endTurn: (turn, status) => { ended4.push({ turn, status }) },
    },
  })
  expect(await prepareInput(runtime4, { text: '轮内补充失败' }, () => { throw new Error('补充发布失败') })).toBeUndefined()
  expect(runtime4.turn).toBe(42)
  expect(ended4).toEqual([])
})

test('manageInput 撤回成功附带 withdrawnRefs 且无 note，已撤回/已消费时既无 withdrawnRefs 也无 note', () => {
  const stage = makeStage()
  const service = open(stage)
  stage.records.inputs.accept({ text: '第一条', ref: 'q1' }, 1)
  stage.records.inputs.accept({ text: '第二条', ref: 'q2' }, 2)

  service.manage({ type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 0 })
  expect(stage.records.inputs.get('q1')?.state).toBe('withdrawn')
  const firstEvent = stage.sink.byKind('input.pending').at(-1)
  expect(firstEvent?.data.note).toBeUndefined()
  expect(firstEvent?.data.withdrawnRefs).toEqual(['q1'])
  expect(firstEvent?.data.inputs.map(one => one.ref)).toEqual(['q2'])

  service.manage({ type: 'input.manage', action: 'withdraw', ref: 'q2', revision: 0 })
  expect(stage.records.inputs.get('q2')?.state).toBe('withdrawn')
  const secondEvent = stage.sink.byKind('input.pending').at(-1)
  expect(secondEvent?.data.note).toBeUndefined()
  expect(secondEvent?.data.withdrawnRefs).toEqual(['q2'])
  expect(secondEvent?.data.inputs).toEqual([])

  // 已撤回 / revision 过期再次撤回：静默回传最新列表，无 withdrawnRefs 亦无 note
  service.manage({ type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 0 })
  const conflictEvent = stage.sink.byKind('input.pending').at(-1)
  expect(conflictEvent?.data.note).toBeUndefined()
  expect(conflictEvent?.data.withdrawnRefs).toBeUndefined()
})

test('mergedExtras 竞态互斥：prepareInput 期间被撤回的后续项绝不进入用户条目，已并入项不可再撤回', async () => {
  // 1) 合并项 extra 在 consume 原子边界前被撤回 -> 整笔重算为仅保留 head，条目不含 extra 文本，message.user 仅含 head
  const stage1 = makeStage()
  stage1.records.inputs.accept({ text: 'head-text', ref: 'head' }, 1)
  stage1.records.inputs.accept({ text: 'withdrawn-extra', ref: 'extra' }, 2)
  const originalConsume = stage1.records.inputs.consume
  let intercepted = false
  const runtime1 = makeLoopRuntime(stage1, {
    records: {
      ...stage1.records,
      inputs: {
        ...stage1.records.inputs,
        consume: (ref, revision, entry, extras) => {
          if (!intercepted) {
            intercepted = true
            expect(stage1.records.inputs.withdraw('extra', 0)).toBe(true)
          }
          return originalConsume(ref, revision, entry, extras)
        },
      },
    },
  })
  const prepared1 = await prepareInput(runtime1, {
    text: 'head-text\n\nwithdrawn-extra',
    ref: 'head',
    mergedRefs: ['extra'],
  })
  expect(prepared1?.latestInput).toBe('head-text')
  const userEntries1 = stage1.records.entries.filter(e => e.kind === 'user')
  expect(userEntries1).toHaveLength(1)
  expect(userEntries1[0]?.content).toEqual({ text: 'head-text' })
  expect(stage1.sink.byKind('message.user')[0]?.data.refs).toEqual(['head'])
  expect(stage1.records.inputs.get('extra')?.state).toBe('withdrawn')

  // 2) 合并项 extra 未被撤回：consume 原子将 head 与 extra 同时转 consumed，随后 withdraw(extra) 必为 false
  const stage2 = makeStage()
  stage2.records.inputs.accept({ text: 'head-2', ref: 'h2' }, 1)
  stage2.records.inputs.accept({ text: 'extra-2', ref: 'e2' }, 2)
  const runtime2 = makeLoopRuntime(stage2)
  const prepared2 = await prepareInput(runtime2, {
    text: 'head-2\n\nextra-2',
    ref: 'h2',
    mergedRefs: ['e2'],
  })
  expect(prepared2?.latestInput).toBe('head-2\n\nextra-2')
  expect(stage2.records.inputs.get('h2')?.state).toBe('consumed')
  expect(stage2.records.inputs.get('e2')?.state).toBe('consumed')
  expect(stage2.records.inputs.withdraw('e2', 0)).toBe(false)
  expect(stage2.sink.byKind('message.user')[0]?.data.refs).toEqual(['h2', 'e2'])
})

test('mergedExtras 编辑与部分撤回竞态：未并入项必须回队不误标 consumed，已编辑项必带新正文', async () => {
  // 1) (b) prepareInput 落账前 extra 被编辑为新正文：不得用旧快照 text + 新 revision 静默吃掉编辑
  {
    const stage = makeStage()
    stage.records.inputs.accept({ text: 'A', ref: 'q1' }, 1)
    stage.records.inputs.accept({ text: 'B', ref: 'q2' }, 2)
    expect(stage.records.inputs.edit('q2', 0, { text: 'B_EDITED' })).toBe(true)
    const runtime = makeLoopRuntime(stage)
    const prepared = await prepareInput(runtime, { text: 'A\n\nB', ref: 'q1', mergedRefs: ['q2'] })
    expect(prepared?.latestInput).toBe('A\n\nB_EDITED')
    expect(stage.records.entries.find(e => e.kind === 'user')?.content).toEqual({ text: 'A\n\nB_EDITED' })
    expect(stage.records.inputs.get('q2')?.state).toBe('consumed')
    expect(stage.sink.byKind('message.user')[0]?.data.refs).toEqual(['q1', 'q2'])
  }

  // 1b) head 编辑 A -> A2 且 q3 撤回，q2(B) 仍保持可并入 pending -> 重建为 A2\n\nB 且 refs 为 [q1, q2]
  {
    const stage = makeStage()
    stage.records.inputs.accept({ text: 'A', ref: 'q1' }, 1)
    stage.records.inputs.accept({ text: 'B', ref: 'q2' }, 2)
    stage.records.inputs.accept({ text: 'C', ref: 'q3' }, 3)
    expect(stage.records.inputs.edit('q1', 0, { text: 'A2' })).toBe(true)
    expect(stage.records.inputs.withdraw('q3', 0)).toBe(true)
    const runtime = makeLoopRuntime(stage)
    const prepared = await prepareInput(runtime, { text: 'A\n\nB\n\nC', ref: 'q1', mergedRefs: ['q2', 'q3'] })
    expect(prepared?.latestInput).toBe('A2\n\nB')
    expect(stage.records.entries.find(e => e.kind === 'user')?.content).toEqual({ text: 'A2\n\nB' })
    expect(stage.records.inputs.get('q1')?.state).toBe('consumed')
    expect(stage.records.inputs.get('q2')?.state).toBe('consumed')
    expect(stage.records.inputs.get('q3')?.state).toBe('withdrawn')
    expect(stage.sink.byKind('message.user')[0]?.data.refs).toEqual(['q1', 'q2'])
  }

  // 2) (a) drain 合并 [q1(A), q2(B), q3(C)] 后，落账前 q2 被改为不可并入（insert: true）且 q3 被撤回：
  //    q1 仅单独提交 A，q2 不得被误标 consumed，而是回队首在下一轮独立执行，q3 永不进入对话。
  {
    let release!: () => void
    const latch = new Promise<void>(resolve => { release = resolve })
    const stage = makeStage({
      turns: [
        { toolCalls: [{ name: 'exec', args: { command: 'block' } }] },
        { text: 'turn-1-done' },
        { text: 'turn-q1-done' },
        { text: 'turn-q2-done' },
      ],
      handlers: {
        exec: async () => {
          await latch
          return { ok: true, output: 'unblocked' }
        },
      },
    })
    const originalConsume = stage.records.inputs.consume
    let mutated = false
    const records = {
      ...stage.records,
      inputs: {
        ...stage.records.inputs,
        consume: (ref: string, revision: number, entry: Parameters<typeof originalConsume>[2], extras?: Parameters<typeof originalConsume>[3]) => {
          if (ref === 'q1' && !mutated) {
            mutated = true
            // 在 q1+q2+q3 已拼好并进入 consume 的瞬间：q2 改为不可合并（insert: true），q3 撤回
            expect(stage.records.inputs.edit('q2', 0, { text: 'B_NON_MERGEABLE', insert: true })).toBe(true)
            expect(stage.records.inputs.withdraw('q3', 0)).toBe(true)
          }
          return originalConsume(ref, revision, entry, extras)
        },
      },
    }
    const runtime = makeLoopRuntime(stage, { records })
    const service = createConversationSession({
      session: runtime.session,
      prompt: stage.promptVars,
      gateway: stage.gateway,
      tools: stage.toolDomain,
      records,
      sink: stage.sink,
      stamper: stage.stamper,
      now: runtime.now,
    })

    service.submit({ text: 'first', ref: 'first' })
    await waitFor(() => stage.tools.calls.length >= 1 ? true : undefined, '首轮长工具已启动')
    service.submit({ text: 'A', ref: 'q1' })
    service.submit({ text: 'B', ref: 'q2' })
    service.submit({ text: 'C', ref: 'q3' })
    release()
    await waitUntilIdle(stage.sink)

    const userTexts = stage.records.entries
      .filter(e => e.kind === 'user')
      .map(e => ('text' in e.content ? e.content.text : ''))
    expect(userTexts).toEqual(['first', 'A', 'B_NON_MERGEABLE'])
    expect(stage.records.inputs.get('q1')?.state).toBe('included')
    expect(stage.records.inputs.get('q2')?.state).toBe('included')
    expect(stage.records.inputs.get('q3')?.state).toBe('withdrawn')
    expect(stage.records.inputs.get('q1')?.entry).not.toBe(stage.records.inputs.get('q2')?.entry)
  }
})

test('manageInput retry 按重试前 failedFrom 分档文案：执行中失败必须带副作用风险提示', async () => {
  const stage = makeStage({ turns: [{ text: 'done-1' }, { text: 'done-2' }, { text: 'done-3' }] })
  const service = open(stage)

  // 1) 执行中失败（pending -> executing -> failed，failedFrom === 'executing'）
  stage.records.inputs.accept({ text: 'executing-fail', ref: 'r-exec' }, 1)
  expect(stage.records.inputs.dequeue('r-exec', 0)).toBe(true)
  stage.records.inputs.fail('r-exec', '进程异常中止')
  const execRow = stage.records.inputs.get('r-exec')!
  expect(execRow.state).toBe('failed')
  expect(execRow.failedFrom).toBe('executing')
  service.manage({ type: 'input.manage', action: 'retry', ref: 'r-exec', revision: execRow.revision })
  const execRetryEvent = stage.sink.byKind('input.pending').find(
    ev => ev.data.note === '已重新入队——重新执行（可能重复副作用；先前那一轮跑到哪一步无从判定，先核对再继续）',
  )
  expect(execRetryEvent).toBeDefined()
  await waitUntilIdle(stage.sink)

  // 2) 执行前失败（pending -> failed，failedFrom === 'pending'）
  stage.records.inputs.accept({ text: 'pending-fail', ref: 'r-pend' }, 2)
  stage.records.inputs.fail('r-pend', '前置检查失败')
  const pendRow = stage.records.inputs.get('r-pend')!
  expect(pendRow.failedFrom).toBe('pending')
  service.manage({ type: 'input.manage', action: 'retry', ref: 'r-pend', revision: pendRow.revision })
  const pendRetryEvent = stage.sink.byKind('input.pending').filter(ev => ev.data.note === '已重新入队——重试')
  expect(pendRetryEvent.length).toBeGreaterThanOrEqual(1)
  await waitUntilIdle(stage.sink)

  // 3) 被拒输入重试（rejected -> pending）
  stage.records.inputs.reject({ text: 'rejected-item', ref: 'r-rej' }, '待办已满', 3, 'capacity')
  const rejRow = stage.records.inputs.get('r-rej')!
  service.manage({ type: 'input.manage', action: 'retry', ref: 'r-rej', revision: rejRow.revision })
  expect(stage.sink.byKind('input.pending').filter(ev => ev.data.note === '已重新入队——重试').length).toBeGreaterThanOrEqual(2)
  await waitUntilIdle(stage.sink)
})
