import { expect, test } from 'bun:test'
import { collaborationRuntime, latch, requestText, spawnMember } from './run-work-coordination-fixture.ts'

test('下一件等待真实委派结束，保留当前消费意图，结束事件后实际请求带入', async () => {
  const entryGate = latch(), memberReply = latch()
  const f = await collaborationRuntime('u114-next-delegation', async call => {
    if (call.model === 'entry-model') {
      if (call.index === 0) return spawnMember
      if (call.index === 1) { await entryGate.promise; return { text: '入口当前回合已完成' } }
      return { text: '下一件已处理' }
    }
    if (call.index === 0) {
      await memberReply.promise
      return { tool: 'board', args: { action: 'post', content: '@coordinator [done] 受控结束前项检查' } }
    }
    return { text: '成员检查已结束' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '先分出受控前项' }); f.shell.key({ kind: 'enter' })
    await f.wait('前项 worker 在途且入口正在收尾回合', () => f.member() !== undefined && f.requests().length === 2)
    // 目的位（下一件）在入口本回合在途时提交：必须留在 pending 等待当前回合结束，且不中止成员运行
    f.client.send({ type: 'input.submit', text: 'U114_NEXT_AFTER_DELEGATION', purpose: 'next' })
    await f.wait('下一件已可靠接收', () => f.store.serviceFor(f.session()!).inputs.list().some(one => one.input.text === 'U114_NEXT_AFTER_DELEGATION' && one.state === 'pending'))
    await Bun.sleep(450)
    expect(f.requests().some(call => requestText(call).includes('U114_NEXT_AFTER_DELEGATION'))).toBe(false)
    expect(f.manager.executors().some(one => one.session === f.session())).toBe(true)
    entryGate.release()
    await f.wait('当前回合结束后下一件真正带入', () => f.requests().some(call => requestText(call).includes('U114_NEXT_AFTER_DELEGATION')))
    memberReply.release()
    await f.wait('worker 汇报完成', () => f.messages().some(one => one.content.includes('受控结束前项检查')))
    await f.wait('下一件已带入回执', () => f.store.serviceFor(f.session()!).inputs.list().some(one => one.input.text === 'U114_NEXT_AFTER_DELEGATION' && one.state === 'included'))
    expect(f.errors).toEqual([])
  } finally { entryGate.release(); memberReply.release(); await f.close() }
},30000)

test('真实 socket 延迟提交与未确认断线；重传同身份只消费一次', async () => {
  const f = await collaborationRuntime('u114-delayed-disconnect', () => ({ text: '真实请求已完成' }))
  const send = f.client.send.bind(f.client)
  const held: Parameters<typeof send>[0][] = []
  f.client.send = command => { if (command.type === 'input.submit') held.push(command); else send(command) }
  try {
    f.shell.key({kind:'paste',text:'U114_DELAYED_WIRE'});f.shell.key({kind:'enter'})
    await Bun.sleep(250)
    expect(f.calls).toHaveLength(0)
    expect(await f.store.listSessions()).toEqual([])
    expect(f.shell.getView().queued.some(one=>one.text.includes('U114_DELAYED_WIRE'))).toBe(true)
    const command=held.shift()!
    send(command);send(command)
    await f.wait('真实请求与实际带入回执',()=>f.events.some(event=>event.kind==='input.settled'&&event.data.stage==='included'))
    expect(f.calls).toHaveLength(1)
    expect(f.store.serviceFor(f.session()!).inputs.list()).toHaveLength(1)
    expect(requestText(f.calls[0])).toContain('U114_DELAYED_WIRE')
    // 本次提交还未进入 wire；真实连接 EOF 后必须显示未确认，而不是伪造失败／受理。
    f.shell.key({kind:'paste',text:'U114_UNCONFIRMED_WIRE'});f.shell.key({kind:'enter'})
    f.client.close()
    await f.wait('真实连接关闭反馈',()=>f.shell.getView().draft==='U114_UNCONFIRMED_WIRE')
    expect(f.shell.getView().queued.some(one=>one.text.includes('U114_UNCONFIRMED_WIRE')&&one.ack!==true)).toBe(false)
    expect(f.store.serviceFor(f.session()!).inputs.list().map(row=>row.input.text)).toEqual(['U114_DELAYED_WIRE'])
  } finally {await f.close()}
},30000)


test('与只读 worker 集成：readonly 属性落库且只读工具面不开放写入/造控', async()=>{
 const pending=latch()
 const f=await collaborationRuntime('u114-readonly-worker-pending',async call=>{
  if(call.model==='entry-model')return call.index===0?{tool:'agent',args:{action:'spawn',name:'scout',readonly:true,brief:'只读查证并返回事实'}}:{text:'原工作保持责任'}
  await pending.promise;return {text:'只读建议'}
 })
 try{
  f.shell.key({kind:'paste',text:'请只读 worker 查证'});f.shell.key({kind:'enter'})
  await f.wait('只读 worker 在途',()=>f.requests().length>=2&&f.member()!==undefined)
  const member=f.member()!,inputs=f.store.serviceFor(member.sessionId).inputs
  expect(member.readonly).toBe(true)
  const memberTools=(f.calls.find(one=>one.kind==='agent'&&one.index===0&&one.model!=='entry-model')?.body['tools'] as {function:{name:string}}[]|undefined)??[]
  if(memberTools.length>0){
   const names=memberTools.map(t=>t.function.name)
   expect(names).not.toContain('agent')
   expect(names).not.toContain('write')
   expect(names).not.toContain('edit')
  }
  const row=inputs.accept({ref:'readonly-pending',text:'受控待处理夹具',purpose:'next'},Date.now())
  f.client.send({type:'input.manage',action:'list',member:member.sessionId})
  await f.wait('列举已回传',()=>f.events.some(event=>event.kind==='input.pending'&&event.session===member.sessionId&&event.data.inputs.some(one=>one.ref===row.ref)))
  expect(f.errors).toEqual([])
 }finally{pending.release();await f.close()}
},20000)
