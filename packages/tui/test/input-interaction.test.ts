import { expect, test } from 'bun:test'
import { makeFauxRecords } from '@magic/faux'
import { pendingViews } from '@magic/protocol'
import { chromeHeightOf, dockHeightOf } from '../src/components/app.ts'
import { createEventRouter } from '../src/controllers/event-router.ts'
import { createView, openPicker, type ShellView } from '../src/view.ts'
import { createStage } from './screen.ts'
import { withFakeTimers } from './timers.ts'
import { event } from './events.ts'
import { parseScreenKeys } from '../src/screen.ts'
import { rowLines } from '../src/components/log.ts'

const enter = { kind: 'enter' } as const

test('多行上下不召回历史，Ctrl+P/N 归还完整原稿', () => {
 const s = createStage(); s.type('history'); s.press(enter)
 s.press({kind:'paste', text:'one\ntwo\nthree'}); s.press({kind:'up'})
 expect(s.shell.getView().draft).toBe('one\ntwo\nthree')
 expect(s.shell.getView().caret).toBe(7)
 s.press({kind:'ctrl+p'}); expect(s.shell.getView().draft).toBe('history')
 s.press({kind:'ctrl+n'}); expect(s.shell.getView().draft).toBe('one\ntwo\nthree')
 expect(s.shell.getView().caret).toBe(7)
})
test('带参数的命令名、绝对路径和不认得的词是正文，Enter 照发', () => {
 for (const text of ['/helpful text', '/Users/jamie/file check', '/unknown value']) {
  const s=createStage(); s.type(text); s.press(enter)
  expect(s.commands()).toContainEqual(expect.objectContaining({type:'input.submit',text}))
 }
})
test('本地命令原文进入记录和历史，Esc 不清稿', () => {
 const s=createStage(); s.type('/help '); s.press(enter)
 expect(s.commands().filter(x=>x.type==='input.submit' && x.local!==true)).toHaveLength(0)
 expect([...s.shell.getView().settled,...s.shell.getView().rows]).toContainEqual(expect.objectContaining({kind:'user',text:'/help '}))
 s.type('draft'); s.press({kind:'up'}); expect(s.shell.getView().draft).toBe('/help ')
 s.press({kind:'down'}); s.press({kind:'escape'}); expect(s.shell.getView().draft).toBe('draft')
})
test('草稿恰好是命令名时回车直接执行，不发给模型', () => {
 for (const text of ['/help','/model','/status','/resume']) {
  const s=createStage(); s.type(text); s.press(enter)
  expect(s.shell.getView().draft).toBe('')                                     // 执行即清稿
  expect(s.commands().some(c=>c.type==='input.submit'&&c.local!==true)).toBe(false)
 }
})
test('PgUp/PgDn 是翻页，未知序列不污染搜索或退出', () => {
 expect(parseScreenKeys('\x1b[5~')).toEqual([{kind:'pageUp'}])
 expect(parseScreenKeys('\x1b[6~')).toEqual([{kind:'pageDown'}])
 expect(parseScreenKeys('\x1b[99~')).toEqual([])
})
test('放得下的思考和摘要不省略',()=>{
 for(const columns of [200,100]) {
 const text='WIDTH_PROBE_'+ 'a'.repeat(columns - 50)
 const thinking={kind:'thinking',key:'t',text,flowing:false,startedAt:null,lastAt:null} as const
 const tool={kind:'tool',key:'x',call:1,name:'exec',argsText:'',args:null,elapsedMs:1,startedAt:null,output:[text]} as const
 for(const row of [thinking,...(['ok','failed','rejected'] as const).map(state=>({...tool,state}))]) {
  const lines=rowLines(row,{columns,expanded:false,spaced:false}).map(x=>x.segments.map(s=>s.text).join(''))
  expect(lines.join('\n')).toContain(text);expect(lines.join('\n')).not.toContain('…')
 }
 }
})

test('路径原位查询取消，完整原稿及插入点恢复',()=>{
 const s=createStage();s.type('original tail');s.press({kind:'left'});s.press({kind:'left'});s.press({kind:'left'});s.press({kind:'left'})
 const before=s.shell.getView();s.press({kind:'char',char:'@'})
 s.press({kind:'paste',text:'docs/no-match'});s.press({kind:'left'});s.press({kind:'char',char:'X'})
 expect(s.shell.getView().dock.kind).toBe('picker')
 s.press({kind:'escape'});const after=s.shell.getView()
 expect(after.draft).toBe(before.draft);expect(after.caret).toBe(before.caret);expect(after.refs).toEqual(before.refs)
})

import { computePanelLayout, detailWindowOf } from '../src/ui/overlays/panels/helpers.tsx'
import {createShell} from '../src/shell.ts'
import {createSpyTransport} from './fakes.ts'
import {collaborationDetail,collaborationFixture} from './work-graph-fixture.ts'
function collaborationStage(){
 const spy=createSpyTransport(); const shell=createShell({...spy.transport,send(command){spy.transport.send(command);if(command.type==='collaboration.read')spy.emit(event('collaboration.view',collaborationDetail(command.member)))}}, { magicBase: '/test/.magic' })
 spy.emit(event('session.state',{active:'origin',sessions:[{ archived: false,id:'origin',at:0},{ archived: false,id:'member',at:0}]}));spy.emit(event('collaboration.view',collaborationFixture))
 const key=(kind:'tab'|'enter'|'down'|'escape')=>shell.key({kind})
 const pick=(value:string)=>{const dock=shell.getView().dock;if(dock.kind!=='picker')throw Error('没有选择器');const index=dock.picker.rows.findIndex(row=>row.value===value);if(index<0)throw Error(`没有 ${value}`);for(let i=0;i<(index-dock.picker.selected+dock.picker.rows.length)%dock.picker.rows.length;i++)key('down');key('enter')}
 return {spy,shell,key,pick,member:()=>{key('tab');pick('member')},text:(text:string)=>shell.key({kind:'paste',text})}
}
import {displayWidth} from '../src/components/lines.ts'

test('菜单按真实行高，长详情逐页可读且不挤掉焦点',()=>{
 const text=Array.from({length:40},(_,i)=>`详情${i} 中文🙂é ${'a'.repeat(150)}`)
 const picker={source:'skills',selected:2,title:'技能名称与来源',rows:Array.from({length:6},(_,i)=>({current:false,label:`技能${i}`,value:String(i),meta:'用途说明',detail:i===2?text:[]})),hint:'Enter 选定 · Esc 返回'} as const
 for(const columns of [200,100]) {
  const detailLines=picker.rows[2]!.detail!, maxRows=14, maxHalf=Math.max(4,Math.floor((maxRows-1)/2)), read:string[]=[]
  let top=0,total=Infinity
  while(top<total){
   const layout=computePanelLayout({...picker,detail:detailLines,detailTop:top},columns,maxRows,{maxDetailLines:Math.max(2,Math.min(6,maxHalf-4))})
   const win=detailWindowOf(detailLines,top,columns,Math.max(2,Math.min(6,maxHalf-4)))
   expect(layout.totalHeight).toBeLessThanOrEqual(maxHalf+2)
   expect(layout.items[picker.selected]?.label).toBe('技能2')
   read.push(...win.lines);total=win.total
   expect(win.lines.length).toBeGreaterThan(0)
   if(win.start+win.lines.length>=total)break
   top=win.start+win.lines.length
  }
  const joined=read.join('');for(let i=0;i<40;i++)expect(joined).toContain(`详情${i}`)
 }
})
test('同宽缓存与不同宽字素折行守住真实列宽',()=>{
 const text=('中文🙂é\t'+'x'.repeat(260)+'\n').repeat(5)
 const row={kind:'assistant',key:'width',text,flowing:false} as const
 for(const columns of [200,100,200]){
  const lines=rowLines(row,{columns,expanded:true,spaced:false})
  expect(lines.length).toBeGreaterThan(5)
  for(const line of lines)expect(displayWidth(line.segments.map(s=>s.text).join(''))).toBeLessThanOrEqual(columns)
 }
})
test('双模式提交：回车＝缺省（队列），option+回车＝另一种（插入）',()=>{
 const s=createStage();s.type('工作稿')
 s.press(enter);expect(s.commands()).toContainEqual(expect.objectContaining({type:'input.submit',text:'工作稿'}))
 expect(s.shell.getView().queued.map(one=>one.text)).toEqual(['工作稿'])
 s.type('纠正一下')
 s.press({kind:'alt+enter'});expect(s.commands()).toContainEqual(expect.objectContaining({type:'input.submit',text:'纠正一下',insert:true}))
 s.type('再排一条');s.press(enter);expect(s.commands().filter(c=>c.type==='input.submit').at(-1)).toEqual(expect.objectContaining({type:'input.submit',text:'再排一条'}))
 // 插入式的也先在队列条里——并入了才移进记录区
 expect(s.shell.getView().queued.map(one=>one.text)).toEqual(['工作稿','纠正一下','再排一条'])
})

test('option+上箭头服务端确认撤回：按 withdrawnRefs 回填草稿、零冗余回执与零 toast',()=>{
 const settledText = (view: ReturnType<ReturnType<typeof createStage>['shell']['getView']>) =>
  view.settled.map(r => (r.kind === 'receipt' || r.kind === 'user' || r.kind === 'assistant' ? r.text : '')).join('\n')

 // 1) 单条 pending：Alt+↑ 发 withdraw 但不提前改 draft/queued；收到 withdrawnRefs 后清空队列并恢复草稿
 {
  const records = makeFauxRecords()
  const s = createStage()
  const settledBefore = s.shell.getView().settled.length
  s.type('单条排队'); s.press(enter)
  const [ref] = s.shell.getView().queued.map(one => one.ref)
  records.inputs.accept({ text: '单条排队', ref: ref! }, 1)
  s.feed([event('input.pending', { inputs: pendingViews(records.inputs.list()) })])

  s.press({ kind: 'alt+up' })
  expect(s.shell.getView().queued.map(one => one.ref)).toEqual([ref!])
  expect(s.shell.getView().draft).toBe('')
  const withdraws = s.commands().filter(c => c.type === 'input.manage' && c.action === 'withdraw')
  expect(withdraws).toHaveLength(1)

  // 重复按 Alt+↑ 去重，不重发 withdraw
  s.press({ kind: 'alt+up' })
  expect(s.commands().filter(c => c.type === 'input.manage' && c.action === 'withdraw')).toHaveLength(1)

  for (const cmd of withdraws) {
   if (cmd.type !== 'input.manage' || cmd.action !== 'withdraw') continue
   expect(records.inputs.withdraw(cmd.ref, cmd.revision)).toBe(true)
   s.feed([event('input.pending', { inputs: pendingViews(records.inputs.list()), withdrawnRefs: [cmd.ref] })])
  }

  expect(records.inputs.get(ref!)?.state).toBe('withdrawn')
  expect(s.shell.getView().queued).toEqual([])
  expect(s.shell.getView().draft).toBe('单条排队')
  expect(s.shell.getView().caret).toBe('单条排队'.length)
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
  expect(settledText(s.shell.getView())).not.toContain('已撤回未消费输入')
  expect(s.shell.getView().toast).toBeNull()
 }

 // 2) 多条 pending：保持队列顺序回填、引用偏移与图片名接管，settled 零新增、无 toast
 {
  const records = makeFauxRecords()
  const s = createStage()
  const settledBefore = s.shell.getView().settled.length
  s.press({ kind: 'paste', text: '第一条 @a.ts' }); s.press(enter)
  s.press({ kind: 'paste', text: '第二条 @b.ts' }); s.press(enter)
  const refs = s.shell.getView().queued.map(one => one.ref)
  records.inputs.accept({
   text: '第一条 @a.ts',
   ref: refs[0]!,
   refs: [{ kind: 'file', at: 4, marker: '@a.ts', source: '/repo/a.ts' }],
  }, 1)
  records.inputs.accept({
   text: '第二条 @b.ts',
   ref: refs[1]!,
   refs: [{ kind: 'file', at: 4, marker: '@b.ts', source: '/repo/b.ts' }],
  }, 2)
  s.feed([event('input.pending', { inputs: pendingViews(records.inputs.list()) })])

  s.press({ kind: 'alt+up' })
  expect(s.shell.getView().queued).toHaveLength(2)
  expect(s.shell.getView().draft).toBe('')
  const withdraws = s.commands().filter(c => c.type === 'input.manage' && c.action === 'withdraw')
  expect(withdraws).toHaveLength(2)
  for (const cmd of withdraws) {
   if (cmd.type !== 'input.manage' || cmd.action !== 'withdraw') continue
   expect(records.inputs.withdraw(cmd.ref, cmd.revision)).toBe(true)
   s.feed([event('input.pending', { inputs: pendingViews(records.inputs.list()), withdrawnRefs: [cmd.ref] })])
  }

  expect(refs.every(ref => records.inputs.get(ref)?.state === 'withdrawn')).toBe(true)
  expect(s.shell.getView().queued).toEqual([])
  expect(s.shell.getView().draft).toBe('第一条 @a.ts\n\n第二条 @b.ts')
  expect(s.shell.getView().refs).toEqual([
   { kind: 'file', start: 4, end: 9, marker: '@a.ts', source: '/repo/a.ts' },
   { kind: 'file', start: 15, end: 20, marker: '@b.ts', source: '/repo/b.ts' },
  ])
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
  expect(settledText(s.shell.getView())).not.toContain('已撤回未消费输入')
  expect(s.shell.getView().toast).toBeNull()

  // 旧引擎若仍下发任一旧版撤回文案，TUI 均静默忽略
  s.feed([
   event('input.pending', { inputs: [], note: '已撤回未消费输入' }),
   event('input.pending', { inputs: [], note: '输入已消费或已改变，未撤回' }),
  ])
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
  expect(s.shell.getView().toast).toBeNull()
 }
})

test('二元互斥原子撤回竞态：插入胜出仅进对话、撤回胜出仅回草稿，零副本零 toast 零 settled', () => {
 // 1) [A, B] 竞态：A 已被插入消费（message.user + withdraw(A) 无 withdrawnRefs/note），B 撤回胜出（withdrawnRefs: [B]）
 {
  const s = createStage()
  const settledBefore = s.shell.getView().settled.length
  s.type('消息A'); s.press(enter)
  s.type('消息B'); s.press(enter)
  const [refA, refB] = s.shell.getView().queued.map(one => one.ref)
  s.feed([event('input.pending', {
   inputs: [
    { ref: refA!, input: { text: '消息A', ref: refA! }, purpose: 'current', at: 1, state: 'pending', revision: 0 },
    { ref: refB!, input: { text: '消息B', ref: refB! }, purpose: 'current', at: 2, state: 'pending', revision: 0 },
   ],
  })])

  s.press({ kind: 'alt+up' })
  // 服务端先后回包：A 已消费（无 withdrawnRefs、无 note）+ message.user 上屏；B 原子撤回成功
  s.feed([
   event('input.pending', {
    inputs: [
     { ref: refA!, input: { text: '消息A', ref: refA! }, purpose: 'current', at: 1, state: 'consumed', entry: 1, revision: 1 },
     { ref: refB!, input: { text: '消息B', ref: refB! }, purpose: 'current', at: 2, state: 'pending', revision: 0 },
    ],
   }),
   event('message.user', { entry: 1, refs: [refA!] }),
   event('input.pending', {
    inputs: [
     { ref: refA!, input: { text: '消息A', ref: refA! }, purpose: 'current', at: 1, state: 'consumed', entry: 1, revision: 1 },
    ],
    withdrawnRefs: [refB!],
   }),
  ])
  expect(s.shell.getView().rows.filter(r => r.kind === 'user')).toEqual([
   expect.objectContaining({ kind: 'user', text: '消息A', entry: 1 }),
  ])
  expect(s.shell.getView().draft).toBe('消息B')
  expect(s.shell.getView().queued).toEqual([])
  expect(s.shell.getView().toast).toBeNull()
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
 }

 // 2) executing 状态：Alt+↑ 不发 withdraw，保留 queued 等 message.user 正常上屏
 {
  const s = createStage()
  s.type('已在执行'); s.press(enter)
  const [ref] = s.shell.getView().queued.map(one => one.ref)
  s.feed([event('input.pending', {
   inputs: [{ ref: ref!, input: { text: '已在执行', ref: ref! }, purpose: 'current', at: 1, state: 'executing', revision: 1 }],
  })])

  s.press({ kind: 'alt+up' })
  expect(s.commands().filter(c => c.type === 'input.manage' && c.action === 'withdraw')).toHaveLength(0)
  expect(s.shell.getView().queued.map(one => one.ref)).toEqual([ref!])
  expect(s.shell.getView().draft).toBe('')

  s.feed([event('message.user', { entry: 2, refs: [ref!] })])
  expect(s.shell.getView().queued).toEqual([])
  expect(s.shell.getView().rows).toContainEqual(expect.objectContaining({ kind: 'user', text: '已在执行', entry: 2 }))
  expect(s.shell.getView().draft).toBe('')
  expect(s.shell.getView().toast).toBeNull()
 }

 // 3) 未受理在途（row === undefined）：延迟到 input.pending 补发 withdraw；若先 message.user 或 input.settled(ok:false) 则自动丢弃
 {
  const s1 = createStage()
  s1.type('在途撤回'); s1.press(enter)
  const [ref1] = s1.shell.getView().queued.map(one => one.ref)
  s1.press({ kind: 'alt+up' })
  expect(s1.commands().filter(c => c.type === 'input.manage' && c.action === 'withdraw')).toHaveLength(0)
  expect(s1.shell.getView().queued.map(one => one.ref)).toEqual([ref1!])
  expect(s1.shell.getView().draft).toBe('')

  // 无关空刷新不应误清在途待撤回记录；随后真正 pending 到达立即补发 withdraw
  s1.feed([event('input.pending', { inputs: [] })])
  s1.feed([event('input.pending', {
   inputs: [{ ref: ref1!, input: { text: '在途撤回', ref: ref1! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  })])
  expect(s1.commands().filter(c => c.type === 'input.manage' && c.action === 'withdraw')).toEqual([
   expect.objectContaining({ type: 'input.manage', action: 'withdraw', ref: ref1!, revision: 0 }),
  ])
  s1.feed([event('input.pending', { inputs: [], withdrawnRefs: [ref1!] })])
  expect(s1.shell.getView().draft).toBe('在途撤回')
  expect(s1.shell.getView().queued).toEqual([])
  expect(s1.shell.getView().toast).toBeNull()

  // 未受理在途先收到 message.user：正常上屏且绝不再补发 withdraw
  const s2 = createStage()
  s2.type('在途先上屏'); s2.press(enter)
  const [ref2] = s2.shell.getView().queued.map(one => one.ref)
  s2.press({ kind: 'alt+up' })
  s2.feed([event('message.user', { entry: 3, refs: [ref2!] })])
  s2.feed([event('input.pending', {
   inputs: [{ ref: ref2!, input: { text: '在途先上屏', ref: ref2! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  })])
  expect(s2.commands().filter(c => c.type === 'input.manage' && c.action === 'withdraw')).toHaveLength(0)
  expect(s2.shell.getView().draft).toBe('')

  // 未受理在途先收到 input.settled(ok:false)：已由 settled 还稿且绝不再补发 withdraw
  const s3 = createStage()
  s3.type('在途被拒'); s3.press(enter)
  const [ref3] = s3.shell.getView().queued.map(one => one.ref)
  s3.press({ kind: 'alt+up' })
  s3.feed([event('input.settled', { ref: ref3!, ok: false, reason: '待办已满' })])
  s3.feed([event('input.pending', {
   inputs: [{ ref: ref3!, input: { text: '在途被拒', ref: ref3! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  })])
  expect(s3.commands().filter(c => c.type === 'input.manage' && c.action === 'withdraw')).toHaveLength(0)
  expect(s3.shell.getView().draft).toBe('在途被拒')
 }

 // 4) /inputs 浮层撤回（非 Alt+↑ 发起）：仅从 view.queued 摘除，不塞回草稿，零 toast 零 settled
 {
  const s = createStage()
  const settledBefore = s.shell.getView().settled.length
  s.type('浮层撤回项'); s.press(enter)
  const [ref] = s.shell.getView().queued.map(one => one.ref)
  s.feed([event('input.pending', {
   inputs: [{ ref: ref!, input: { text: '浮层撤回项', ref: ref! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  })])
  s.feed([event('input.pending', { inputs: [], withdrawnRefs: [ref!] })])
  expect(s.shell.getView().queued).toEqual([])
  expect(s.shell.getView().draft).toBe('')
  expect(s.shell.getView().toast).toBeNull()
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
 }

 // 5) 会话切换隔离：在 s1 按 Alt+↑ 后切到 s2，s1 迟到或同 ref 撤回绝不污染 s2 草稿
 {
  const s = createStage()
  s.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }, { archived: false, id: 's2', at: 1 }] }, { session: 's1' })])
  s.type('会话一排队'); s.press(enter)
  const [ref] = s.shell.getView().queued.map(one => one.ref)
  s.feed([event('input.pending', {
   inputs: [{ ref: ref!, input: { text: '会话一排队', ref: ref! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  }, { session: 's1' })])
  s.press({ kind: 'alt+up' })

  s.feed([event('session.state', { active: 's2', sessions: [{ archived: false, id: 's1', at: 0 }, { archived: false, id: 's2', at: 1 }] }, { session: 's2' })])
  s.feed([
   event('input.pending', { inputs: [], withdrawnRefs: [ref!] }, { session: 's1' }),
   event('input.pending', { inputs: [], withdrawnRefs: [ref!] }, { session: 's2' }),
  ])
  expect(s.shell.getView().draft).toBe('')
  expect(s.shell.getView().toast).toBeNull()
 }
})

test('Alt+↑ 抗乱序空刷新、超 8KiB 截断不丢全文与断线重连不重复回填', async () => {
 // 1) 乱序空刷新：Alt+↑ 后在 withdrawnRefs 到达前穿插无关 input.pending({ inputs: [] })，不得误删 pendingRecalls
 {
  const s = createStage()
  const settledBefore = s.shell.getView().settled.length
  s.type('防丢草稿'); s.press(enter)
  const [ref] = s.shell.getView().queued.map(one => one.ref)
  s.feed([event('input.pending', {
   inputs: [{ ref: ref!, input: { text: '防丢草稿', ref: ref! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  })])

  s.press({ kind: 'alt+up' })
  // 模拟执行器/目录先读共享库发回不含 withdrawnRefs 的 input.pending（q1 已 withdrawn 故不在 inputs 中）
  s.feed([event('input.pending', { inputs: [] })])
  expect(s.shell.getView().queued.map(one => one.ref)).toEqual([ref!])
  expect(s.shell.getView().draft).toBe('')

  // 随后真正的 withdrawnRefs 到达：仍完整恢复草稿
  s.feed([event('input.pending', { inputs: [], withdrawnRefs: [ref!] })])
  expect(s.shell.getView().queued).toEqual([])
  expect(s.shell.getView().draft).toBe('防丢草稿')
  expect(s.shell.getView().toast).toBeNull()
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
 }

 // 2) 超 8 KiB 长消息（含尾部引用）：经真实 pendingViews() 截断后 Alt+↑ 仍保留完整本地正文与合法引用区间
 {
  const body = '长'.repeat(3000)
  const fullText = `${body} @tail.ts`
  const tailAt = body.length + 1
  const tailRef = { kind: 'file' as const, at: tailAt, marker: '@tail.ts', source: '/repo/tail.ts' }

  // 2a) 已受理截断行
  const s1 = createStage()
  s1.press({ kind: 'paste', text: fullText }); s1.press(enter)
  const [ref1] = s1.shell.getView().queued.map(one => one.ref)
  const views1 = pendingViews([{
   ref: ref1!,
   input: { text: fullText, ref: ref1!, refs: [tailRef] },
   purpose: 'current',
   at: 1,
   state: 'pending',
   revision: 0,
  }])
  expect(views1[0]?.truncated).toBe(true)
  expect(views1[0]!.input.text.length).toBeLessThan(fullText.length)

  s1.feed([event('input.pending', { inputs: views1 })])
  s1.press({ kind: 'alt+up' })
  s1.feed([event('input.pending', { inputs: [], withdrawnRefs: [ref1!] })])
  expect(s1.shell.getView().draft).toBe(fullText)
  expect(s1.shell.getView().refs).toEqual([{ kind: 'file', start: tailAt, end: tailAt + '@tail.ts'.length, marker: '@tail.ts', source: '/repo/tail.ts' }])
  expect(s1.shell.getView().draft.slice(s1.shell.getView().refs[0]!.start, s1.shell.getView().refs[0]!.end)).toBe('@tail.ts')

  // 2b) 未受理在途按下 Alt+↑ -> 收到截断 pendingViews -> withdrawnRefs 确认：同样保留完整正文
  const s2 = createStage()
  s2.press({ kind: 'paste', text: fullText }); s2.press(enter)
  const [ref2] = s2.shell.getView().queued.map(one => one.ref)
  const views2 = pendingViews([{
   ref: ref2!,
   input: { text: fullText, ref: ref2!, refs: [tailRef] },
   purpose: 'current',
   at: 1,
   state: 'pending',
   revision: 0,
  }])
  s2.press({ kind: 'alt+up' })
  s2.feed([event('input.pending', { inputs: views2 })])
  s2.feed([event('input.pending', { inputs: [], withdrawnRefs: [ref2!] })])
  expect(s2.shell.getView().draft).toBe(fullText)
  expect(s2.shell.getView().draft.slice(s2.shell.getView().refs[0]!.start, s2.shell.getView().refs[0]!.end)).toBe('@tail.ts')
 }

 // 3) 断线重连：disconnect 走 composer.restoreQueuedOnOffline 并清空 pendingRecalls，重连后不误发 withdraw 也不双份回填
 {
  const spy = createSpyTransport()
  const shell = createShell(spy.transport, {
   magicBase: '/test/.magic',
   reopen: async () => {},
  })
  spy.emit(event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }] }, { session: 's1' }))
  for (const ch of 'hello') shell.key({ kind: 'char', char: ch })
  shell.key(enter)
  const [ref] = shell.getView().queued.map(one => one.ref)
  shell.key({ kind: 'alt+up' }) // unacked sent: false
  expect(spy.commands.filter(c => c.type === 'input.manage' && c.action === 'withdraw')).toHaveLength(0)

  // 断线：未受理排队条还回草稿并清空 pendingRecalls
  shell.hostGone()
  expect(shell.getView().draft).toBe('hello')
  expect(shell.getView().queued).toEqual([])

  // Ctrl+R 重连后收到服务端残留的 pending 列表与迟到 withdrawnRefs：绝不补发 withdraw，草稿不重复拼接
  shell.key({ kind: 'ctrl+r' })
  await Promise.resolve()
  await Promise.resolve()
  spy.emit(event('input.pending', {
   inputs: [{ ref: ref!, input: { text: 'hello', ref: ref! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  }, { session: 's1' }))
  spy.emit(event('input.pending', { inputs: [], withdrawnRefs: [ref!] }, { session: 's1' }))
  expect(spy.commands.filter(c => c.type === 'input.manage' && c.action === 'withdraw')).toHaveLength(0)
  expect(shell.getView().draft).toBe('hello')
  shell.dispose()
 }
})

test('其余 input.pending note（edit/retry/continue/consume）分级路由与旧撤回文案静默忽略', () => {
 const s = createStage()
 const settledBefore = s.shell.getView().settled.length

 // 1) 空白 note 与两类旧版撤回文案均静默忽略
 for (const ignored of ['', '   \t\n ', '已撤回未消费输入', '输入已消费或已改变，未撤回']) {
  s.feed([event('input.pending', { inputs: [], note: ignored })])
  expect(s.shell.getView().toast).toBeNull()
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
 }

 // 2) 瞬时确认与状态冲突：仅底部 toast，不写入 view.settled
 const transientCases: readonly { readonly note: string; readonly tone: 'ok' | 'warn' | 'info' }[] = [
  { note: '已保存未消费输入', tone: 'ok' },
  { note: '输入已消费或已改变，未修改', tone: 'warn' },
  { note: '已重试，重新送达', tone: 'ok' },
  { note: '已重新受理，重新送达', tone: 'ok' },
  { note: '已重新入队——重试', tone: 'ok' },
  { note: '输入已消费或已改变，未重试', tone: 'warn' },
  { note: '只有失败或被拒的输入才能重试——待办里的直接点「立即消费」', tone: 'warn' },
  { note: '输入不在可重试状态（只从失败/被拒起）或已改变，未重试', tone: 'warn' },
  { note: '输入已消费或已改变，未继续', tone: 'warn' },
  { note: '输入不在待消费状态（立即消费只对未开始的输入），未消费', tone: 'warn' },
  { note: '其他临时提示', tone: 'info' },
 ]
 for (const item of transientCases) {
  s.feed([event('input.pending', { inputs: [], note: item.note })])
  expect(s.shell.getView().toast).toEqual({ message: item.note, tone: item.tone })
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
 }

 // 3) 关键编辑错误、执行者不可用与可能重复副作用警告：弹 toast 同时持久化到 view.settled
 const persistedCases: readonly { readonly note: string; readonly tone: 'danger' | 'warn' }[] = [
  { note: '未修改输入：所选笔记已不可读取；原稿保留', tone: 'danger' },
  { note: '当前执行者不可用，输入保留在待办', tone: 'danger' },
  { note: '已重试——它可能已执行过一部分，重新送达', tone: 'warn' },
  { note: '已重新入队——重新执行（可能重复副作用；先前那一轮跑到哪一步无从判定，先核对再继续）', tone: 'warn' },
 ]
 let expectedSettled = settledBefore
 for (const item of persistedCases) {
  s.feed([event('input.pending', { inputs: [], note: item.note })])
  expectedSettled += 1
  expect(s.shell.getView().toast).toEqual({ message: item.note, tone: item.tone })
  expect(s.shell.getView().settled).toHaveLength(expectedSettled)
  expect(s.shell.getView().settled.at(-1)).toMatchObject({ kind: 'receipt', text: item.note })
 }
})

test('input.pending 瞬时 toast 在 createShell 中于 2200ms 后自动消隐，settled 保持干净', async () => {
 await withFakeTimers(async (clock) => {
  const s = createStage()
  const settledBefore = s.shell.getView().settled.length
  s.feed([event('input.pending', { inputs: [], note: '输入已消费或已改变，未修改' })])
  expect(s.shell.getView().toast).toEqual({ message: '输入已消费或已改变，未修改', tone: 'warn' })
  await clock.advance(2100)
  expect(s.shell.getView().toast).toEqual({ message: '输入已消费或已改变，未修改', tone: 'warn' })
  await clock.advance(200)
  expect(s.shell.getView().toast).toBeNull()
  expect(s.shell.getView().settled).toHaveLength(settledBefore)
  s.shell.dispose()
 })
})

test('流式满屏期间单行与折行长 toast 不挤掉召回草稿与活动栏，高度预算与实际渲染一致', async () => {
 // 1) 多条单行 live 行（18 条工具行占满 80x24 视口）+ 单行 toast：召回草稿、活动栏与 toast 同时可见
 {
  const s = createStage()
  s.feed([
   event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }] }, { session: 's1' }),
   event('turn.start', {}, { session: 's1' }),
   ...Array.from({ length: 18 }, (_, i) =>
    event('tool.call', { name: 'exec', args: { command: `cmd_${i + 1}` } }, { id: i + 1, session: 's1' }),
   ),
  ])
  s.type('RECALLED_DRAFT_TOKEN'); s.press(enter)
  const [ref] = s.shell.getView().queued.map(one => one.ref)
  s.feed([event('input.pending', {
   inputs: [{ ref: ref!, input: { text: 'RECALLED_DRAFT_TOKEN', ref: ref! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  }, { session: 's1' })])
  s.press({ kind: 'alt+up' })
  s.feed([event('input.pending', { inputs: [], withdrawnRefs: [ref!] }, { session: 's1' })])

  s.feed([event('input.pending', { inputs: [], note: '输入已消费或已改变，未修改' }, { session: 's1' })])
  const conflictScreen = await s.screen({ columns: 80, rows: 24 })
  expect(conflictScreen.has('输入已消费或已改变，未修改')).toBe(true)
  expect(conflictScreen.has('RECALLED_DRAFT_TOKEN')).toBe(true)
  expect(conflictScreen.has('Running 18 tools…')).toBe(true)
 }

 // 2) 单个长流式正文（20 行 model.delta）+ 窄宽多行折行长 toast（56x24）：召回草稿、活动栏与折行 toast 均不被挤出视口
 {
  const s = createStage()
  s.feed([
   event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }] }, { session: 's1' }),
   event('turn.start', {}, { session: 's1' }),
   event('model.delta', { channel: 'text', text: Array.from({ length: 20 }, (_, i) => `STREAM_LINE_${i + 1}`).join('\n') }, { id: 10, session: 's1' }),
  ])
  s.type('RECALLED_DRAFT_TOKEN'); s.press(enter)
  const [ref] = s.shell.getView().queued.map(one => one.ref)
  s.feed([event('input.pending', {
   inputs: [{ ref: ref!, input: { text: 'RECALLED_DRAFT_TOKEN', ref: ref! }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  }, { session: 's1' })])
  s.press({ kind: 'alt+up' })
  s.feed([event('input.pending', { inputs: [], withdrawnRefs: [ref!] }, { session: 's1' })])

  const longWarn = '已重新入队——重新执行（可能重复副作用；先前那一轮跑到哪一步无从判定，先核对再继续）'
  s.feed([event('input.pending', { inputs: [], note: longWarn }, { session: 's1' })])
  expect(chromeHeightOf(s.shell.getView(), 56)).toBeGreaterThan(4)
  const wrappedScreen = await s.screen({ columns: 56, rows: 24 })
  expect(wrappedScreen.has('已重新入队——重新执行')).toBe(true)
  expect(wrappedScreen.has('先核对再继续')).toBe(true)
  expect(wrappedScreen.has('RECALLED_DRAFT_TOKEN')).toBe(true)
  expect(wrappedScreen.has('Thinking…')).toBe(true)
 }

 // 3) dockHeightOf 不计入 flash，chromeHeightOf 对 toast + flash / exitArmed 不重复计高
 const baseView = createView()
 expect(dockHeightOf({ ...baseView, flash: '正在保存…' }, 80, 24)).toBe(dockHeightOf(baseView, 80, 24))
 expect(chromeHeightOf({ ...baseView, flash: '正在保存…', toast: { message: '输入已消费或已改变，未修改', tone: 'warn' }, exitArmed: true }, 80))
  .toBe(chromeHeightOf({ ...baseView, toast: { message: '输入已消费或已改变，未修改', tone: 'warn' } }, 80))
})

test('input.pending 跨会话事件过滤与 input-pending 浮层打开时刷新列表并展示 toast', () => {
 // 1) 跨会话过滤：活跃会话 s1 收到 s2 的 input.pending 时完全忽略
 const s = createStage()
 s.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 0 }] }, { session: 's1' })])
 const settledBefore = s.shell.getView().settled.length
 s.feed([event('input.pending', {
  inputs: [{ ref: 'other-ref', input: { text: '他会话输入', ref: 'other-ref' }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
  note: '输入已消费或已改变，未修改',
 }, { session: 's2' })])
 expect(s.shell.getView().pendingInputs).toEqual([])
 expect(s.shell.getView().toast).toBeNull()
 expect(s.shell.getView().settled).toHaveLength(settledBefore)

 // 2) input-pending 浮层打开时：收到 input.pending 立即刷新列表并路由 toast / persist
 let view: ShellView = openPicker(
  { ...createView(), sessionId: 's1' },
  { source: 'input-pending', title: '输入受理记录', selected: 0, rows: [], hint: 'Enter 查看详情 · Esc 返回' },
 )
 const toasts: { message: string; tone?: string }[] = []
 let refreshed = 0
 const router = createEventRouter({
  isDisposed: () => false,
  isConnected: () => true,
  isReopening: () => false,
  getView: () => view,
  commit: (next) => { view = next },
  showToast: (message, tone) => {
   toasts.push({ message, tone })
   view = { ...view, toast: { message, tone: tone ?? 'ok' } }
  },
  noteResult: (from) => from,
  accumulateHistory: () => {},
  memory: { receive: () => false } as never,
  directory: {} as never,
  models: {} as never,
  workPanel: {} as never,
  pathsSkills: {} as never,
  scheduleCtl: {} as never,
  sessionActions: {} as never,
  taskExit: {} as never,
  composer: { isLastSubmitLocal: () => false, reconcilePendingInputs: () => {}, prunePendingRecalls: () => {} } as never,
  submission: { matchBatchReply: () => {} } as never,
  media: {} as never,
  overlay: { getWaiting: () => null, getTurn: () => null } as never,
  overlayPickers: {
   openPendingInputs: () => {
    refreshed += 1
    view = openPicker(view, {
     source: 'input-pending',
     title: '输入受理记录',
     selected: 0,
     rows: view.pendingInputs.map(one => ({ label: one.input.text, meta: one.state, value: one.ref, current: false })),
     hint: 'Enter 查看详情 · Esc 返回',
    })
   },
  } as never,
  targetSync: { advanceStartup: () => {} } as never,
 })

 router(event('input.pending', {
  inputs: [{ ref: 'p1', input: { text: '已改正文', ref: 'p1' }, purpose: 'current', at: 1, state: 'pending', revision: 1 }],
  note: '已保存未消费输入',
 }, { session: 's1' }))
 expect(refreshed).toBe(1)
 expect(view.dock.kind === 'picker' && view.dock.picker.rows.map(r => r.label)).toEqual(['已改正文'])
 expect(toasts).toEqual([{ message: '已保存未消费输入', tone: 'ok' }])
 expect(view.settled).toEqual([])

 router(event('input.pending', {
  inputs: [{ ref: 'p1', input: { text: '已改正文', ref: 'p1' }, purpose: 'current', at: 1, state: 'pending', revision: 1 }],
  note: '未修改输入：所选笔记已不可读取；原稿保留',
 }, { session: 's1' }))
 expect(refreshed).toBe(2)
 expect(toasts.at(-1)).toEqual({ message: '未修改输入：所选笔记已不可读取；原稿保留', tone: 'danger' })
 expect(view.settled).toEqual([expect.objectContaining({ kind: 'receipt', text: '未修改输入：所选笔记已不可读取；原稿保留' })])
})

test('延迟受理与拒绝如实还稿，已受理也保留配对身份且不盖后来编辑',async()=>{
 const s=createStage();s.type('delayed');s.press(enter)
 const submit=s.commands().find(c=>c.type==='input.submit'&&c.local!==true)
 if(submit?.type!=='input.submit')throw Error('没有提交')
 expect(s.shell.getView().queued.map(one=>one.text)).toEqual(['delayed'])
 expect(s.shell.getView().draft).toBe('')
 s.feed([event('input.settled',{ref:submit.ref,ok:true,stage:'accepted'})])
 expect(s.shell.getView().queued.map(one=>one.text)).toEqual(['delayed'])
 s.feed([event('input.settled',{ref:submit.ref,ok:false,reason:'受控拒绝'})])
 expect(s.shell.getView().draft).toBe('delayed');expect(s.shell.getView().queued).toEqual([])
 const rejected=await s.screen({columns:100,rows:40})
 // 失败回执只进记录区（瞬时回执），不在输入区报错。
 expect([...s.shell.getView().settled,...s.shell.getView().rows].some(r=>r.kind==='receipt'&&r.text.includes('没送出：受控拒绝'))).toBe(true)
 expect(rejected.has('失败：受控拒绝')).toBe(false)
 expect(rejected.has('提交中：')).toBe(false);expect(rejected.has('待带入：')).toBe(false)
 s.press(enter);const second=s.commands().filter(c=>c.type==='input.submit').at(-1)
 if(second?.type!=='input.submit')throw Error('没有第二次提交')
 s.type('new draft')
 s.feed([event('input.settled',{ref:second.ref,ok:false,reason:'受控断线，未确认接收'})])
 expect(s.shell.getView().draft).toBe('new draft')
 expect([...s.shell.getView().settled,...s.shell.getView().rows].some(r=>r.kind==='receipt'&&r.text.includes('未确认接收'))).toBe(true)
})


test('监听端上屏他端提交的输入：input.pending 先到、message.user 后到 ⇒ 取回正文且只铺一行', () => {
 const s = createStage()
 // 他端那一行从未经过本端 composer：本端 queued 为空，正文只在扇出的账本视图里
 const remote = { ref: 'r-remote', input: { text: '把日志调成 debug' }, purpose: 'current' as const, at: 1, revision: 0, state: 'pending' as const }
 s.feed([
  event('input.pending', { inputs: pendingViews([remote]) }),
  event('message.user', { entry: 11, refs: ['r-remote'] }),
  // 消费后引擎再扇一帧（同一条带 entry）：仍不得重复铺行
  event('input.pending', { inputs: pendingViews([{ ...remote, state: 'consumed' as const, revision: 1, entry: 11 }]) }),
 ])
 const users = s.shell.getView().rows.filter(r => r.kind === 'user')
 expect(users).toHaveLength(1)
 expect(users[0]).toMatchObject({ kind: 'user', text: '把日志调成 debug', entry: 11 })
 expect(s.shell.getView().queued).toEqual([])
})

test('监听端迟到 input.pending 补全（含超长截断提示）、混合合并与切会话清空 pendingInputs', () => {
 const s = createStage()
 s.feed([event('session.state', { active: 's1', sessions: [{ archived: false, id: 's1', at: 1 }] }, { session: 's1' })])

 // 1) message.user 先到、input.pending 后到（且正文经 pendingViews 截断）⇒ 补全用户行并附截断提示，重发不重复铺行
 const longText = '他'.repeat(4000)
 const longRemote = { ref: 'r-late-long', input: { text: longText }, purpose: 'current' as const, at: 2, revision: 1, state: 'consumed' as const, entry: 12 }
 const clippedViews = pendingViews([longRemote])
 expect(clippedViews[0]!.truncated).toBe(true)

 s.feed([
  event('message.user', { entry: 12, refs: ['r-late-long'] }, { session: 's1' }),
 ])
 expect(s.shell.getView().rows.filter(r => r.kind === 'user')).toHaveLength(0)

 s.feed([
  event('input.pending', { inputs: clippedViews }, { session: 's1' }),
  event('input.pending', { inputs: clippedViews }, { session: 's1' }),
 ])
 const lateUsers = s.shell.getView().rows.filter(r => r.kind === 'user')
 expect(lateUsers).toHaveLength(1)
 expect(lateUsers[0]!.text).toContain(`…（已截断，共 ${clippedViews[0]!.textBytes} 字节，重开会话查看全文）`)

 // 2) 切到 s2 时立即清空 s1 的 pendingInputs，且同号 entry=12 不串出 s1 文本
 s.feed([
  event('session.state', { active: 's2', sessions: [{ archived: false, id: 's1', at: 1 }, { archived: false, id: 's2', at: 2 }] }, { session: 's2' }),
 ])
 expect(s.shell.getView().pendingInputs).toEqual([])
 s.feed([
  event('message.user', { entry: 12, refs: ['r-s2'] }, { session: 's2' }),
 ])
 expect(s.shell.getView().rows.filter(r => r.kind === 'user')).toHaveLength(0)

 // 3) 混合本端与他端合并输入：本端提交入 queued，他端输入在 pendingInputs，按 refs 原序拼装成一行
 s.type('本地第一句')
 s.press(enter)
 const localSubmit = s.commands().find(c => c.type === 'input.submit' && c.local !== true)
 if (localSubmit?.type !== 'input.submit' || localSubmit.ref === undefined) throw Error('没有本地提交')
 const remoteSecond = { ref: 'r-s2-remote', input: { text: '他端第二句' }, purpose: 'current' as const, at: 3, revision: 0, state: 'pending' as const }
 s.feed([
  event('input.pending', { inputs: pendingViews([remoteSecond]) }, { session: 's2' }),
  event('message.user', { entry: 13, refs: [localSubmit.ref, 'r-s2-remote'] }, { session: 's2' }),
 ])
 const mixedUsers = s.shell.getView().rows.filter(r => r.kind === 'user')
 expect(mixedUsers).toHaveLength(1)
 expect(mixedUsers[0]).toMatchObject({ entry: 13, inputRef: localSubmit.ref, text: '本地第一句\n\n他端第二句' })
 expect(s.shell.getView().queued).toEqual([])
})

test('历史重建期间实时到达的未补全 message.user 保留至重建后由迟到 input.pending 补全，已入历史条目不重复铺行', () => {
 const s = createStage()
 s.feed([event('session.state', { active: 's-live', sessions: [{ archived: false, id: 's-live', at: 1 }] }, { session: 's-live' })])

 // 历史读包到达前，新一轮 live message.user(50) 与 model.delta 已先到达
 s.feed([
  event('message.user', { entry: 50, refs: ['r-50'] }, { session: 's-live' }),
  event('model.delta', { channel: 'text', text: '正在回答 50' }, { session: 's-live' }),
 ])
 expect(s.shell.getView().unresolvedUserMessages).toHaveLength(1)

 // session.history(done:true) 只包含旧条目 1..2（不含 50）：重建应保留 entry=50 的未补全登记与 live 回复
 s.feed([
  event('session.history', {
   session: 's-live',
   done: true,
   entries: [
    { id: 1, kind: 'user', at: 10, content: { text: '历史问题 1' } },
    { id: 2, kind: 'assistant', at: 11, content: { text: '历史回答 2' } },
   ],
  }, { session: 's-live' }),
 ])
 expect(s.shell.getView().unresolvedUserMessages.map(one => one.entry)).toEqual([50])
 expect(s.shell.getView().rows.map(r => r.kind)).toEqual(['assistant'])

 // 迟到 input.pending 到达后：user.50 补全在历史之后、live assistant 之前
 const r50 = { ref: 'r-50', input: { text: '最新实时问题 50' }, purpose: 'current' as const, at: 50, revision: 1, state: 'consumed' as const, entry: 50 }
 s.feed([event('input.pending', { inputs: pendingViews([r50]) }, { session: 's-live' })])
 expect(s.shell.getView().settled.filter(r => r.kind === 'user').map(r => r.text)).toEqual(['历史问题 1'])
 expect(s.shell.getView().rows.map(r => (r.kind === 'user' || r.kind === 'assistant' ? `${r.kind}:${r.text}` : r.kind))).toEqual([
  'user:最新实时问题 50',
  'assistant:正在回答 50',
 ])
 expect(s.shell.getView().unresolvedUserMessages).toEqual([])

 // 若 session.history 已包含该条目，重建应清掉其未补全登记，后续 input.pending 不重复铺行
 s.feed([event('message.user', { entry: 60, refs: ['r-60'] }, { session: 's-live' })])
 expect(s.shell.getView().unresolvedUserMessages.map(one => one.entry)).toEqual([60])
 s.feed([
  event('session.history', {
   session: 's-live',
   done: true,
   entries: [
    { id: 1, kind: 'user', at: 10, content: { text: '历史问题 1' } },
    { id: 50, kind: 'user', at: 50, content: { text: '最新实时问题 50' } },
    { id: 60, kind: 'user', at: 60, content: { text: '历史里完整的 60' } },
   ],
  }, { session: 's-live' }),
 ])
 expect(s.shell.getView().unresolvedUserMessages).toEqual([])
 const r60 = { ref: 'r-60', input: { text: '历史里完整的 60' }, purpose: 'current' as const, at: 60, revision: 1, state: 'consumed' as const, entry: 60 }
 s.feed([event('input.pending', { inputs: pendingViews([r60]) }, { session: 's-live' })])
 expect(s.shell.getView().rows.filter(r => r.kind === 'user')).toHaveLength(0)
 expect(s.shell.getView().settled.filter(r => r.kind === 'user' && r.entry === 60)).toHaveLength(1)
})

test('event-router 在 inputMember 指向协作成员时仍为主会话迟到 input.pending 补全且不串入成员输入', () => {
 let view: ShellView = {
  ...createView(),
  sessionId: 's-coord',
  inputMember: 'worker-1',
  collaboration: {
   collabId: 'c1',
   originSession: 's-coord',
   status: 'running',
   members: [
    { member: { name: 'coordinator', sessionId: 's-coord', state: 'running' }, pending: 0 },
    { member: { name: 'worker-1', sessionId: 's-w1', state: 'running' }, pending: 0 },
   ],
  } as unknown as NonNullable<ShellView['collaboration']>,
  pendingInputs: [
   { ref: 'w-pending', input: { text: '给 worker 的待办', ref: 'w-pending' }, purpose: 'current', at: 1, state: 'pending', revision: 0 },
  ],
  unresolvedUserMessages: [{ entry: 70, refs: ['r-coord-70'] }],
 }
 const router = createEventRouter({
  isDisposed: () => false,
  isConnected: () => true,
  isReopening: () => false,
  getView: () => view,
  commit: (next) => { view = next },
  showToast: () => {},
  noteResult: (from) => from,
  accumulateHistory: () => {},
  memory: { receive: () => false } as never,
  directory: { open: () => {}, refresh: () => {} } as never,
  models: { receive: () => {} } as never,
  workPanel: { syncBackgroundEvent: () => {}, appendCollaborationMessages: () => {}, syncCollaborationEvent: () => {} } as never,
  pathsSkills: { refreshPaths: () => {}, receiveSessionReferences: () => {}, identifyPicked: () => {} } as never,
  scheduleCtl: { handleEvent: () => {} } as never,
  sessionActions: { handleSessionChanged: () => {}, handleSessionManaged: () => {}, handleHistoryPreview: () => false, nameOfSession: (id: string) => id } as never,
  taskExit: { onSessionState: () => {}, onTurnEndWithoutSession: () => {} } as never,
  composer: {
   isLastSubmitLocal: () => false,
   settleDraft: () => {},
   lastSubmitRef: () => null,
   reconcilePendingInputs: () => {},
   saveWorkContextBeforeSwitch: () => {},
   prunePendingRecalls: () => {},
   restoreWorkContextAfterSwitch: () => {},
   withCompletion: (v: ShellView) => v,
  } as never,
  submission: { handleCompactDraftEvent: () => {}, matchBatchReply: () => {}, handleInputSettled: () => {} } as never,
  media: { handleImageExported: async () => {} } as never,
  overlay: {
   getWaiting: () => null,
   setWaiting: () => {},
   getTurn: () => null,
   clearTurn: () => {},
   getCollaborationQuery: () => null,
   setCollaborationQuery: () => {},
   onTurnEndClearSecret: () => {},
   resolveConfigPending: () => {},
   onSessionSwitchedCleanup: () => {},
   onSkillsCatalog: () => {},
   onMcpCatalog: () => {},
   onWebState: () => {},
   onWorktreeCatalog: () => {},
  } as never,
  overlayPickers: { showCompactions: () => {}, openPendingInputs: () => {}, refreshWebPicker: () => {} } as never,
  targetSync: { advanceStartup: () => {} } as never,
 })

 // 成员会话 s-w1 的 input.pending 绝不补全主会话 s-coord 的 unresolvedUserMessages
 router(event('input.pending', {
  inputs: [
   { ref: 'w-pending', input: { text: '给 worker 的待办', ref: 'w-pending' }, purpose: 'current', at: 1, state: 'pending', revision: 0 },
   { ref: 'r-coord-70', input: { text: '错误串入', ref: 'r-coord-70' }, purpose: 'current', at: 2, state: 'consumed', revision: 1, entry: 70 },
  ],
 }, { session: 's-w1' }))
 expect(view.rows.filter(r => r.kind === 'user')).toEqual([])
 expect(view.unresolvedUserMessages).toHaveLength(1)

 // 主会话 s-coord 的 input.pending 即使当前 inputMember 指向 worker-1，仍补全主会话用户行且保留 worker pendingInputs
 router(event('input.pending', {
  inputs: [{ ref: 'r-coord-70', input: { text: '主会话迟到正文', ref: 'r-coord-70' }, purpose: 'current', at: 3, state: 'consumed', revision: 1, entry: 70 }],
 }, { session: 's-coord' }))
 expect(view.rows.filter(r => r.kind === 'user')).toHaveLength(1)
 expect(view.rows.find(r => r.kind === 'user')).toMatchObject({ entry: 70, text: '主会话迟到正文' })
 expect(view.unresolvedUserMessages).toEqual([])
 expect(view.pendingInputs.map(one => one.ref)).toEqual(['w-pending', 'r-coord-70'])
})

test('协作列表取消只退真实层，不重复压栈，原稿光标保持',()=>{
 const s=collaborationStage();s.text('整体完整草稿');s.shell.key({kind:'left'});const original=s.shell.getView()
 s.key('tab');let dock=s.shell.getView().dock
 expect(dock.kind==='picker'&&dock.picker.source).toBe('collaboration')
 s.key('escape');expect(s.shell.getView().dock.kind).toBe('input')
 expect(s.shell.getView().draft).toBe(original.draft);expect(s.shell.getView().caret).toBe(original.caret)
 expect(s.shell.getView().refs).toEqual(original.refs);expect(s.shell.getView().inputMember).toBeUndefined()
})
