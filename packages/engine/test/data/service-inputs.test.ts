import {expect,test} from 'bun:test'
import {createRecordsStore} from '../../src/data/index.ts'
import {removeDataDir,tempDataDir} from './tmp.ts'
test('持久受理去重，重开可查；编辑撤回与消费单一胜者',()=>{
 const dataDir=tempDataDir()
 let store: ReturnType<typeof createRecordsStore> | undefined
 try {
  store=createRecordsStore({dataDir,workspace:['/isolated']})
  let inputs=store.serviceFor('s-inputs').inputs
  expect(inputs.accept({text:'original',ref:'same',purpose:'next'},1)).toMatchObject({state:'pending',revision:0})
  expect(inputs.accept({text:'duplicate',ref:'same'},2).input.text).toBe('original')
  store.close();store=createRecordsStore({dataDir,workspace:['/isolated']});inputs=store.serviceFor('s-inputs').inputs
  expect(inputs.list()).toHaveLength(1)
  expect(inputs.edit('same',0,{text:'edited',purpose:'next'})).toBe(true)
  expect(inputs.consume('same',0,{kind:'user',content:{text:'original'},at:3})).toBeUndefined()
  const entry=inputs.consume('same',1,{kind:'user',content:{text:'edited'},at:3})
  expect(entry).toBeNumber()
  expect(inputs.withdraw('same',1)).toBe(false)
  expect(inputs.consume('same',1,{kind:'user',content:{text:'edited'},at:4})).toBeUndefined()
  expect(inputs.included([])).toEqual([])
  expect(inputs.get('same')?.state).toBe('consumed')
  expect(inputs.included([entry!])).toHaveLength(1)
  expect(inputs.included([entry!])).toHaveLength(0)
  inputs.accept({text:'withdrawn',ref:'withdraw'},5)
  expect(inputs.withdraw('withdraw',0)).toBe(true)
  expect(inputs.consume('withdraw',0,{kind:'user',content:{text:'withdrawn'},at:6})).toBeUndefined()
  inputs.reject({text:'denied',ref:'denied',purpose:'next'},'busy',7,'capacity')
  inputs.accept({text:'second-order',ref:'second',purpose:'next'},6)
  expect(inputs.list().map(one=>[one.ref,one.state,one.at,one.rejectedKind??null])).toEqual([
   ['same','included',1,null],
   ['withdraw','withdrawn',5,null],
   ['second','pending',6,null],
   ['denied','rejected',7,'capacity'],
  ])
 } finally {
  store?.close()
  removeDataDir(dataDir)
 }
})

test('SQLite consume 带 merged extras 原子提交：任一 extra 已撤回则整笔中止不落条目，胜出后不可再撤回', async () => {
  const dataDir = tempDataDir()
  let store: ReturnType<typeof createRecordsStore> | undefined
  try {
    store = createRecordsStore({ dataDir, workspace: ['/isolated'] })
    const svc = store.serviceFor('s-atomic')
    svc.inputs.accept({ text: 'head', ref: 'a' }, 1)
    svc.inputs.accept({ text: 'extra-withdrawn', ref: 'b' }, 2)
    expect(svc.inputs.withdraw('b', 0)).toBe(true)

    // b 已撤回：整笔 consume 必须返回 undefined，不落条目，a 保持 pending
    expect(
      svc.inputs.consume('a', 0, { kind: 'user', content: { text: 'head\n\nextra-withdrawn' }, at: 3 }, [{ ref: 'b', revision: 0 }]),
    ).toBeUndefined()
    expect(svc.inputs.get('a')?.state).toBe('pending')
    expect(svc.inputs.get('b')?.state).toBe('withdrawn')
    expect(await Array.fromAsync(store.readEntries('s-atomic'))).toEqual([])

    // 另一条仍 pending 的 extra c：与 a 在同一事务内原子 consumed，之后 c 不可再撤回
    svc.inputs.accept({ text: 'extra-ok', ref: 'c' }, 4)
    const entryId = svc.inputs.consume(
      'a',
      0,
      { kind: 'user', content: { text: 'head\n\nextra-ok' }, at: 5, turn: 1 },
      [{ ref: 'c', revision: 0 }],
    )
    expect(entryId).toBeNumber()
    expect(svc.inputs.get('a')).toMatchObject({ state: 'consumed', entry: entryId, turn: 1 })
    expect(svc.inputs.get('c')).toMatchObject({ state: 'consumed', entry: entryId, turn: 1 })
    expect(svc.inputs.withdraw('c', 0)).toBe(false)
    expect(svc.inputs.withdraw('c', 1)).toBe(false)
  } finally {
    store?.close()
    removeDataDir(dataDir)
  }
})

test('inputs.edit 缺省保留原 insert 位，显式传入时按新值更新', () => {
  const dataDir = tempDataDir()
  let store: ReturnType<typeof createRecordsStore> | undefined
  try {
    store = createRecordsStore({ dataDir, workspace: ['/isolated'] })
    const inputs = store.serviceFor('s-edit-insert').inputs
    inputs.accept({ text: 'v0', ref: 'r1', insert: true }, 1)
    expect(inputs.edit('r1', 0, { text: 'v1' })).toBe(true)
    expect(inputs.get('r1')?.input.insert).toBe(true)

    inputs.accept({ text: 'p0', ref: 'r2' }, 2)
    expect(inputs.edit('r2', 0, { text: 'p1', insert: true })).toBe(true)
    expect(inputs.get('r2')?.input.insert).toBe(true)
  } finally {
    store?.close()
    removeDataDir(dataDir)
  }
})
