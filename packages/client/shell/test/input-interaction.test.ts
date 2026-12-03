import { expect, test } from 'bun:test'
import { createStage } from './screen.ts'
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
test('草稿恰好是命令名时回车直接执行，不发给模型（U134）', () => {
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
function collaborationStage(consultation=false){
 const view=(data:typeof collaborationFixture)=>({...data,members:data.members.map(one=>one.agent.agentId==='worker'&&consultation?{...one,agent:{...one.agent,purpose:'consultation' as const}}:one)})
 const spy=createSpyTransport(); const shell=createShell({...spy.transport,send(command){spy.transport.send(command);if(command.type==='collaboration.read')spy.emit(event('collaboration.view',view(collaborationDetail(command.member))))}}, { magicBase: '/test/.magic' })
 spy.emit(event('session.state',{active:'origin',sessions:[{ archived: false,id:'origin',at:0},{ archived: false,id:'member',at:0}]}));spy.emit(event('collaboration.view',view(collaborationFixture)))
 const key=(kind:'tab'|'enter'|'down'|'escape')=>shell.key({kind})
 const pick=(value:string)=>{const dock=shell.getView().dock;if(dock.kind!=='picker')throw Error('没有选择器');const index=dock.picker.rows.findIndex(row=>row.value===value);if(index<0)throw Error(`没有 ${value}`);for(let i=0;i<(index-dock.picker.selected+dock.picker.rows.length)%dock.picker.rows.length;i++)key('down');key('enter')}
 return {spy,shell,key,pick,member:()=>{key('tab');pick('worker')},text:(text:string)=>shell.key({kind:'paste',text})}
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

test('option+上箭头整组撤回：多条合并成一条回输入框，账本行撤回',()=>{
 const s=createStage();s.type('第一条');s.press(enter)
 s.type('第二条');s.press(enter)
 expect(s.shell.getView().queued.map(one=>one.text)).toEqual(['第一条','第二条'])
 // 账本行回来（受理回执后的事件）——撤回要按行上的 revision 走
 const refs=s.shell.getView().queued.map(one=>one.ref)
 s.feed([event('input.pending',{inputs:refs.map((ref,index)=>({ref,input:{text:`第${['一','二'][index]}条`,ref},purpose:'current' as const,at:0,state:'pending' as const,revision:0}))})])
 s.press({kind:'alt+up'})
 expect(s.shell.getView().queued).toEqual([])
 expect(s.shell.getView().draft).toBe('第一条\n\n第二条')
 expect(s.commands().filter(c=>c.type==='input.manage'&&c.action==='withdraw')).toHaveLength(2)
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


test('协作列表取消只退真实层，不重复压栈，原稿光标保持',()=>{
 const s=collaborationStage();s.text('整体完整草稿');s.shell.key({kind:'left'});const original=s.shell.getView()
 s.key('tab');let dock=s.shell.getView().dock
 expect(dock.kind==='picker'&&dock.picker.source).toBe('collaboration')
 s.key('escape');expect(s.shell.getView().dock.kind).toBe('input')
 expect(s.shell.getView().draft).toBe(original.draft);expect(s.shell.getView().caret).toBe(original.caret)
 expect(s.shell.getView().refs).toEqual(original.refs);expect(s.shell.getView().inputMember).toBeUndefined()
})
