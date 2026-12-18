/** 计划翻页脚本专用的受控终端夹具。 */
import { runTui } from '../../src/run.ts'
import {createSpyTransport} from '../../test/fakes.ts'
import {event} from '../../test/events.ts'
const spy=createSpyTransport()
const tui=await runTui({ magicBase: '/test/.magic',transport:spy.transport,spinnerStyle:'off',boot:async()=>{
 spy.emit(event('session.state',{active:'session-test',sessions:[{ archived: false,id:'session-test',at:0}]}))
 spy.emit(event('plan.changed',{entry:1,plan:{steps:Array.from({length:80},(_,i)=>({text:`真实计划步骤${String(i+1).padStart(3,'0')}`,status:'pending' as const})),notes:''}}))
}})
await tui.waitUntilExit()
