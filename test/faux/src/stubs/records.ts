/**
 * 记录域桩 —— `RecordsService` 的内存实现（**测试替身**，不是记录域）。
 *
 * 用处：**别家**的测试要一个能记账的记录域（对话域循环测试落条目 / 事件、控制域测试
 * 看事件流）。记录域自己的测试该测真实现——桩不替它背书。
 *
 * 语义照契约与真实现的口径取：
 * - **条目 / 事件共用 id 空间**（`RecordId` 空间归记录域，`nextId()` 是唯一取号口）；
 * - `readEvents` **按会话分束**（信封自带 `session`）；
 * - `blobs` 写权唯一归记录域——桩里就是两件事：给引用、原样取回。
 *
 * ⚠️ 一处**契约形态**的如实反映：`Entry` 不带 `session` 字段，而 `readEntries(sessionId, …)`
 * 按会话取——桩按**单会话**处理（忽略 `sessionId`）。真实现怎么分束是记录域的活。
 */

import type {
  BlobRef,
  Entry,
  EntryRange,
  KernelEvent,
  NewEntry,
  PlanSnapshot,
  RecordId,
  RecoveryScan,
  SessionId,
  SessionSummary,
  StoredInput,
} from '@magic/protocol'
import type {
  BlobStore,
  CollaborationRecords,
  RecordsService,
} from '@magic/agent-core'

export type FauxRecordsOptions = {
  /** 协作测试须明确注入真实端口或脚本桩，不在通用桩内复制状态机。 */
  readonly collaboration?: CollaborationRecords
  /** 预置的会话摘要（`listSessions` 的返回）——缺省空。 */
  readonly sessions?: readonly SessionSummary[]
  /** 预置 blob——键即 `BlobRef`。 */
  readonly blobs?: Readonly<Record<string, Uint8Array | string>>
  /** `nextId` 起始值——缺省 1。 */
  readonly from?: RecordId
  /**
   * **在途扫描的答案**（`scanInFlight`，恢复 ①）——缺省「干净会话」（无在途、无中断的轮）。
   *
   * 桩**不自己算**这个答案：判据（有 `tool.call` 无 `tool.result`）归记录域
   * （`@magic/engine 数据层` 的 `scanForRecovery`）。要验处置的用例把答案**给定**——
   * 与「桩只满足签名、不发明行为」的底线一致（同 `sessions` 那一项）。
   */
  readonly scan?: RecoveryScan | ((session: SessionId) => RecoveryScan)
}

/** 记录域桩的观察面——测试靠它断言「记了什么」。 */
export type FauxRecords = RecordsService & {
  readonly entries: readonly Entry[]
  readonly events: readonly KernelEvent[]
  /** 已存 blob 的引用（按存入序）。 */
  readonly blobRefs: readonly BlobRef[]
}

/** 造一个记录域桩。 */
export function makeFauxRecords(options: FauxRecordsOptions = {}): FauxRecords {
  let next: RecordId = options.from ?? 1
  let turnSeq = 0
  let stepSeq = 0
  let blobSeq = 0

  const entries: Entry[] = []
  const events: KernelEvent[] = []
  const blobRefs: BlobRef[] = []
  const blobs = new Map<BlobRef, Uint8Array>()

  const asBytes = (data: Uint8Array | string): Uint8Array =>
    typeof data === 'string' ? new TextEncoder().encode(data) : data

  for (const [ref, data] of Object.entries(options.blobs ?? {})) {
    blobs.set(ref, asBytes(data))
    blobRefs.push(ref)
  }

  const blobStore: BlobStore = {
    async put(data: Uint8Array | string): Promise<BlobRef> {
      blobSeq += 1
      const ref: BlobRef = `blob_${blobSeq}`
      blobs.set(ref, asBytes(data))
      blobRefs.push(ref)
      return ref
    },
    async get(ref: BlobRef): Promise<Uint8Array> {
      const found = blobs.get(ref)
      // 取不到即抛——不静默给空（真实现读不到文件同样是失败）
      if (found === undefined) throw new Error(`Faux 记录桩：没有这个 blob「${ref}」`)
      return found
    },
  }

  const pendingInputs = new Map<string, StoredInput>()
  const plans = new Map<SessionId, PlanSnapshot>()
  let prunedThrough: RecordId | null = null
  return {
    coverage: {
      read() {
        const summary = entries.findLast(entry => entry.kind === 'summary' && entry.payload !== undefined && 'coveredThrough' in entry.payload && (('notesSaved' in entry.payload && entry.payload.notesSaved === true) || ('format' in entry.payload && entry.payload.format === 'compaction-v2')))
        return { summary: summary?.id ?? null, coveredThrough: summary?.payload && 'coveredThrough' in summary.payload ? summary.payload.coveredThrough : null }
      },
      readPrunedThrough: () => prunedThrough,
      advancePrunedThrough(through) {
        if (Number.isSafeInteger(through) && through > (prunedThrough ?? 0)) prunedThrough = through
      },
      publish(input) {
        const v2 = input.format === 'compaction-v2'
        if (!v2 && !input.notesSaved) throw new Error('笔记尚未保存，未提交覆盖')
        if (v2 && (!input.text || input.text.trim() === '')) throw new Error('压缩交接正文为空，未提交覆盖')
        const current = this.read()
        if (current.summary !== input.previousSummary) throw new Error('coverage conflict')
        const id = next++
        entries.push({ id, kind: 'summary', at: input.at, content: { text: input.text ?? '接续材料已保存于本会话工作笔记' }, payload: v2
          ? { from: input.from, coveredThrough: input.through, previousSummary: input.previousSummary, format: 'compaction-v2', ...(input.retainedUsers?.length ? { retainedUsers: [...input.retainedUsers] } : {}), sources: [] }
          : { from: input.from, coveredThrough: input.through, previousSummary: input.previousSummary, notesSaved: true, brief: input.text !== undefined, sources: [] } })
        return id
      },
    },
    inputs:{
      accept(input,at){const old=pendingInputs.get(input.ref); if(old)return old; const row:StoredInput={ref:input.ref,input,purpose:input.purpose??'current',at,revision:0,state:'pending'};pendingInputs.set(input.ref,row);return row},
      reject(input,reason,at){const old=pendingInputs.get(input.ref); if(old)return old; const row:StoredInput={ref:input.ref,input,purpose:input.purpose??'current',at,revision:0,state:'rejected',reason};pendingInputs.set(input.ref,row);return row},
      get:ref=>pendingInputs.get(ref),list:()=>[...pendingInputs.values()],
      edit(ref,revision,input){const row=pendingInputs.get(ref);if(row?.state!=='pending'||row.revision!==revision)return false;const insert=input.insert??row.input.insert;pendingInputs.set(ref,{...row,input:{...input,ref,purpose:row.purpose,...(insert===undefined?{}:{insert})},revision:revision+1});return true},
      withdraw(ref,revision){const row=pendingInputs.get(ref);if(row?.state!=='pending'||row.revision!==revision)return false;pendingInputs.set(ref,{...row,state:'withdrawn',failedFrom:undefined,revision:revision+1});return true},
      rejectPending(ref,reason){const row=pendingInputs.get(ref);if(row?.state!=='pending')return false;pendingInputs.set(ref,{...row,state:'rejected',reason,revision:row.revision+1});return true},
      dequeue(ref,revision){const row=pendingInputs.get(ref);if(row?.state!=='pending'||row.revision!==revision)return false;pendingInputs.set(ref,{...row,state:'executing',revision:revision+1});return true},
      consume(ref,revision,entry,extras){
        const row=pendingInputs.get(ref)
        if((row?.state!=='pending'&&row?.state!=='executing')||row.revision!==revision)return undefined
        for(const extra of extras??[]){
          const extraRow=pendingInputs.get(extra.ref)
          if((extraRow?.state!=='pending'&&extraRow?.state!=='executing')||extraRow.revision!==extra.revision)return undefined
        }
        const id=next++
        pendingInputs.set(ref,{...row,state:'consumed',entry:id,turn:entry.turn??undefined,failedFrom:undefined,revision:revision+1})
        for(const extra of extras??[]){
          const extraRow=pendingInputs.get(extra.ref)!
          pendingInputs.set(extra.ref,{...extraRow,state:'consumed',entry:id,turn:entry.turn??undefined,failedFrom:undefined,revision:extraRow.revision+1})
        }
        entries.push({...entry,id})
        return id
      },
      attach(ref,revision,entry,turn){const row=pendingInputs.get(ref);if((row?.state!=='pending'&&row?.state!=='executing')||row.revision!==revision)return false;pendingInputs.set(ref,{...row,state:'consumed',entry,turn:turn??undefined,revision:revision+1});return true},
      hold(ref,reason){const row=pendingInputs.get(ref);if(row?.state==='pending')pendingInputs.set(ref,{...row,reason})},
      fail(ref,reason){const row=pendingInputs.get(ref);if(row?.state==='pending'||row?.state==='executing')pendingInputs.set(ref,{...row,state:'failed',failedFrom:row.state,reason,revision:row.revision+1})},
      retry(ref,revision){const row=pendingInputs.get(ref);if((row?.state!=='failed'&&row?.state!=='rejected')||row.revision!==revision)return false;pendingInputs.set(ref,{...row,state:'pending',failedFrom:undefined,reason:undefined,revision:revision+1});return true},
      included(entries){const rows=[...pendingInputs.values()].filter(row=>row.state==='consumed'&&row.entry!==undefined&&entries.includes(row.entry));for(const row of rows)pendingInputs.set(row.ref,{...row,state:'included'});return rows},
    },
    collaboration: options.collaboration ?? EMPTY_COLLABORATION,
    get entries(): readonly Entry[] {
      return entries
    },
    get events(): readonly KernelEvent[] {
      return events
    },
    get blobRefs(): readonly BlobRef[] {
      return blobRefs
    },

    nextId: (): RecordId => {
      const id = next
      next += 1
      return id
    },

    allocateTurn: (_at, after) => {
      turnSeq = Math.max(turnSeq, after ?? 0) + 1
      return turnSeq
    },
    endTurn: () => {},
    beginStep: () => {
      stepSeq += 1
      return stepSeq
    },
    endStep: () => {},

    appendEntry(entry: NewEntry): RecordId {
      const id = next
      next += 1
      entries.push({ ...entry, id })
      return id
    },

    appendEvent(event: KernelEvent): void {
      events.push(event)
    },

    // 条目不带 `session`（契约形态），桩按单会话处理——见文件头注
    readEntries: (_sessionId: SessionId, range?: EntryRange): AsyncIterable<Entry> =>
      (async function* (): AsyncIterable<Entry> {
        for (const entry of entries) {
          if (entry.kind === 'continuation' && !range?.auxiliary) continue
          if (range?.from !== undefined && entry.id < range.from) continue
          if (range?.to !== undefined && entry.id > range.to) continue
          yield entry
        }
      })(),

    // 倒序、有界读——语义照真实现（`before` 不含 · 按记录序交回 · 一次封顶）：
    // 桩在「哪些条目算数」上不发一言（那是调用方的判据），只答「之前最近的 N 条是哪几条」
    readEntriesBack: (
      _sessionId: SessionId,
      before: RecordId | undefined,
      limit: number,
    ): readonly Entry[] => {
      const ceiling = before ?? Number.MAX_SAFE_INTEGER
      const picked = entries.filter((entry) => entry.id < ceiling && entry.kind !== 'continuation').slice(-Math.max(limit, 0))
      return limit <= 0 ? [] : picked
    },

    readEvents: (sessionId: SessionId): AsyncIterable<KernelEvent> =>
      (async function* (): AsyncIterable<KernelEvent> {
        for (const event of events) {
          if (event.session === sessionId) yield event
        }
      })(),

    // 在途识别（恢复 ①）——答案由用例给定（见 `FauxRecordsOptions.scan`）
    scanInFlight: async (sessionId: SessionId): Promise<RecoveryScan> => {
      const scripted = options.scan
      if (scripted === undefined) {
        return { session: sessionId, openTurn: null, lastTurn: null, calls: [] }
      }

      return typeof scripted === 'function' ? scripted(sessionId) : scripted
    },

    readPlan: (sessionId: SessionId): PlanSnapshot => plans.get(sessionId) ?? { entry: null, plan: null },
    writePlan: (sessionId: SessionId, snapshot: PlanSnapshot): void => {
      if (snapshot.entry === null && snapshot.plan === null) plans.delete(sessionId)
      else plans.set(sessionId, snapshot)
    },

    listSessions: async (): Promise<readonly SessionSummary[]> => options.sessions ?? [],

    blobs: blobStore,
  }
}

/** 普通单会话桩没有协作；写协作须注入脚本端口，避免另造内存状态机。 */
function unscripted(): never { throw new Error('Faux records: collaboration mutation was not scripted') }
const EMPTY_COLLABORATION: CollaborationRecords = {
  collabForSession: () => undefined,
  ensureCoordinator: unscripted,
  listMembers: () => [],
  getMember: () => undefined,
  getMemberBySession: () => undefined,
  registerWorker: unscripted,
  updateMemberState: unscripted,
  updateMemberModel: unscripted,
  updateMemberWorktree: unscripted,
  bindMemberTask: unscripted,
  postMessage: unscripted,
  getMessage: () => undefined,
  readMessages: () => [],
  unreadMessages: () => ({ messages: [], hasMention: false }),
  markRead: unscripted,
  consumeBoard: () => ({ messages: [], entryIds: [], hasMention: false }),
  listTasks: () => [],
  mutateTasks: unscripted,
}
