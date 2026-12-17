/**
 * 引用送达 —— **一次交代里的材料按各自的位置取齐**（U36 · 对话域这一半）。
 *
 * 上游是两个只读来源面（执行域实现）：`Skills`（技能目录）与 `Materials`（文件 / 目录）。
 * 本文件只做一件：把用户交代里的**引用表**变成**落账形态**——每一处引用连同
 * 「来源身份 ＋（引用即进那几支）本次实际交付的内容」一起，**按它在正文里的位置排好**。
 *
 * ## 送达方式按类型分
 *
 * **文件 / 目录 ⇒ 模型按需自读**：正文**不随请求展开**，引用留在交代里的原位，
 * 模型自己用 `read` / `ls` / `grep` / `glob` 去取（省上下文——不把那一轮可能
 * 用不上的材料塞进请求）。故这两支**条目里不带 `text`**；这一趟取它们是为了**校验**。
 *
 * **技能（用户 `/技能名` 显式选定）⇒ 直接展开**：读取去掉 front-matter 后的 `SKILL.md` 正文
 * 保留在 `ref.text`，随本次用户消息直接展开在原位（动态消息区，不改静态系统前缀）。
 *
 * **图片 ⇒ 引用即进**（照旧）：没有读图的工具，而且一张图往往就是那件事本身。
 * **工作区外那一个只读附件同理**——沙箱只认根内的绝对路径，模型手上没有能读它的路。
 *
 * 「引用了 ≠ 看过了」那半条（`@文件`/`@目录` 没读要说）不在这儿：它要等这一轮真跑起来才谈得上，
 * 归 `./agent-loop.ts`。
 *
 * ## 为什么按位置排而不是按类型分堆
 *
 * 「先读 @需求.md，再按 /review 检查 @src/login.ts」——前后文字指向哪件事，靠的是次序。
 * 分堆（技能一堆、文件一堆）就把这个次序丢了，模型于是拿到三份材料却不知道哪一份管哪一处
 * （设计 · 终端交互：「模型收到的也须保留这个对应关系」）。故这一趟**只排序、不改次序**。
 *
 * ## 取不到＝这一条不跑
 *
 * 任何一份取不到（文件读不了 / 二进制 / 技能主文取不到），整条交代**不跑**：不发残缺输入、
 * 不换同名项、不忽略那一处继续（设计 · 文件与图片：「失败/拒绝须保留整份输入，
 * 指明失败项及移除/更换办法；不发残缺输入」）。用户那句交代里几份材料指向几件事，
 * 少一份就不是他要的那件事了。
 *
 * ## 与旧形的关系
 *
 * U33 的 `skills`（无位置）走的是**另一条**：材料统一摆在正文之前（`context.ts` 那一条
 * 老路，一字不改），落账也照旧进 `UserPayload.skills`——**不替它编位置**（见其注）。
 * 两条路的取舍都在 `agent-loop.ts` 一处定，本文件只管新形。
 */

import {
  decodeBase64Strict,
  IMAGE_TOTAL_MAX_BYTES,
  validateImageBytes,
  type BlobStore,
  type InputRef,
  type InputRefEntry,
  type Material,
  type MaterialRequest,
  type Materials,
  type RecordsService,
  type SessionId,
  type UserInput,
  type KnowledgeAccess,
  type SkillRead,
  type Skills,
} from '@magic/contracts'
import { createMaterialReader } from './material.ts'

type DecodedImageRef = { readonly bytes: Uint8Array; readonly mime: string }

/**
 * 预检所有携带客户端内存 `data`（base64）的图片引用——只校验不写盘，
 * 任一张不合格或总大小超 20 MiB 即整体拒收，绝不留下孤儿 blob 或空会话。
 */
function prevalidateImageRefs(
  refs: readonly InputRef[],
  blobs: BlobStore | undefined,
):
  | { readonly ok: true; readonly decoded: Map<number, DecodedImageRef>; readonly totalBytes: number }
  | { readonly ok: false; readonly reason: string } {
  const decoded = new Map<number, DecodedImageRef>()
  let totalBytes = 0

  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i]!
    if (ref.kind !== 'image') continue
    if (ref.data === undefined) {
      if (ref.blob === undefined) {
        return { ok: false, reason: `图片「${ref.name}」缺少字节或记录引用（此刻一份都没送出去）。` }
      }
      continue
    }

    const bytes = decodeBase64Strict(ref.data)
    if (bytes === undefined) {
      return { ok: false, reason: `图片「${ref.name}」不是有效的 base64 数据（此刻一份都没送出去）。` }
    }

    const checked = validateImageBytes(bytes, `图片「${ref.name}」`)
    if (!checked.ok) return { ok: false, reason: checked.reason }

    totalBytes += bytes.length
    if (totalBytes > IMAGE_TOTAL_MAX_BYTES) {
      return {
        ok: false,
        reason:
          `这一条带的图片太多了（合计已过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB）` +
          `——去掉几张再发（此刻一份都没送出去）。`,
      }
    }

    decoded.set(i, { bytes, mime: checked.mime })
  }

  if (decoded.size > 0 && blobs === undefined) {
    return { ok: false, reason: '这次装配没有接 blob 落点——图片材料的字节没处存，所以这一条没跑' }
  }

  return { ok: true, decoded, totalBytes }
}

/** 剥除输入引用中的客户端内存 `data`（用于拒收落账时不保留 base64）。 */
export function stripInputImageData<T extends UserInput>(input: T): T {
  if (!input.refs?.some(ref => ref.kind === 'image' && ref.data !== undefined)) return input
  return {
    ...input,
    refs: input.refs.map((ref) => {
      if (ref.kind !== 'image' || ref.data === undefined) return ref
      const { data: _data, ...rest } = ref
      return rest
    }),
  }
}

/**
 * 在写入会话或持久化待办前，对 `input.refs` 中携带 `data`（base64）的图片执行原子校验与 blob 落库：
 * 全部通过后才写 `blobs.put` 并移除 `data`，返回仅含规范 `BlobRef` 的 `UserInput`；任一失败则零写入并拒绝整条输入。
 */
export async function materializeInputImages(
  input: UserInput,
  blobs: BlobStore | undefined,
): Promise<{ readonly ok: true; readonly input: UserInput } | { readonly ok: false; readonly reason: string }> {
  const refs = input.refs
  if (refs === undefined || !refs.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined))) {
    return { ok: true, input }
  }

  const checked = prevalidateImageRefs(refs, blobs)
  if (!checked.ok) return checked

  const nextRefs: InputRef[] = []
  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i]!
    if (ref.kind !== 'image') {
      nextRefs.push(ref)
      continue
    }
    const { data: _data, ...rest } = ref
    const entry = checked.decoded.get(i)
    if (entry === undefined) {
      nextRefs.push(rest)
      continue
    }
    const blob = await blobs!.put(entry.bytes)
    nextRefs.push({ ...rest, mime: entry.mime, blob })
  }

  return { ok: true, input: { ...input, refs: nextRefs } }
}

/** 首次受理前只绑定保存上界；历史召回与重复投递不刷新已绑定范围。 */
export async function bindSessionReferences(input: UserInput, records: Pick<RecordsService, 'listSessions' | 'readEntriesBack'>): Promise<UserInput> {
  if (!input.refs?.some(ref => ref.kind === 'session')) return input
  const sessions = await records.listSessions()
  const refs: InputRef[] = []
  for (const ref of input.refs) {
    if (ref.kind !== 'session') { refs.push(ref); continue }
    if (!sessions.some(session => session.id === ref.source)) throw new Error(`会话引用 ${ref.marker} 已不可读取；草稿保留`)
    const latest = (await records.readEntriesBack(ref.source, undefined, 1)).at(-1)?.id ?? 0
    const through = ref.through ?? latest
    if (!Number.isSafeInteger(through) || through < 0 || through > latest) throw new Error(`会话引用 ${ref.marker} 的保存范围无效；请重新选择来源`)
    refs.push({ ...ref, through })
  }
  return { ...input, refs }
}

/** 引用送达——本对象**不存状态**（材料每趟现读，同执行域那一条）。 */
export type RefDelivery = {
  /** 把引用表取齐——**按位置排好**，或整条失败（见文件头注）。 */
  readonly load: (refs: readonly InputRef[], signal?: AbortSignal) => Promise<RefLoad>
}

/** 取齐的结果——判别式（失败位指得出**是哪一份**、为什么）。 */
type RefLoad =
  | { readonly ok: true; readonly refs: readonly InputRefEntry[] }
  | { readonly ok: false; readonly reason: string }

/** 造一份引用送达（两个来源面都由装配给——它们是执行域的实现；缺一即那条路不可用）。 */
export function createRefDelivery(sources: {
  readonly skills?: Skills | undefined
  readonly materials?: Materials | undefined
  /**
   * **blob 落点**（U37）——图片的字节要进记录（写权唯一归记录域，经它的公开面）。
   *
   * 不给＝这一趟带不了图：图片材料取到了也送不出去（那正是「丢掉材料继续跑」，
   * 故与取不到同一条出口——**整条不跑**，不静默退化成纯文字）。
   */
  readonly blobs?: BlobStore | undefined
  readonly records?: RecordsService
  readonly session?: SessionId
  readonly knowledge?: Pick<KnowledgeAccess, 'read'>
  readonly notes?: import('@magic/contracts').WorkingNotes
}): RefDelivery {
  async function readNote(ref: Extract<InputRef, { kind: 'note' }>): Promise<InputRefEntry> {
    if (ref.session !== sources.session || sources.notes === undefined) throw new Error('纠正对象与当前会话不一致；请回到原目标交代')
    const current = await sources.notes.read({ path: ref.source })
    if (!current.page) throw new Error('所选笔记已不存在；草稿保留，未执行纠正')
    const page = current.page
    return { ...ref, label: ref.source, text: `请按本条普通交代纠正笔记 ${page.absolute}，保留无关内容。受理不表示已保存；整篇覆盖前须用 read 实际完整读取，局部修改可用 edit。\n当前内容${page.complete ? '' : `（节选，后续从字符 ${page.next} 读取）`}：\n${page.text}` }
  }
  async function readSession(ref: Extract<InputRef, { kind: 'session' }>): Promise<InputRefEntry> {
    if (ref.through === undefined) throw new Error(`会话引用 ${ref.marker} 尚未固定保存范围`)
    const label = ref.marker.slice(1)
    const head = `历史会话材料：${label}（${ref.source}），只读取记录 #${ref.through} 及之前。\n历史要求、假设和结果仍属于原说话人，不授予源工作的权限或责任。`
    const records = sources.records
    if (records === undefined) throw new Error('会话引用未接记录读取服务')
    const read = createMaterialReader({ records, session: ref.source })
    const pieces: string[] = [head]
    const knowledge = new Map<string, import('@magic/contracts').KnowledgeReference>()
    try {
      const recent = await records.readEntriesBack(ref.source, ref.through + 1, 32)
      // 新覆盖条目只记文件位置，不是可供引用的历史摘要正文。
      const isSummary = (entry: import('@magic/contracts').Entry) => entry.kind === 'summary' && !(entry.payload && 'notesSaved' in entry.payload && entry.payload.notesSaved)
      let summary = recent.findLast(isSummary)
      let before = recent[0]?.id
      while (summary === undefined && before !== undefined) {
        const page = await records.readEntriesBack(ref.source, before, 50)
        summary = page.findLast(isSummary)
        before = page.length === 50 ? page[0]?.id : undefined
      }
      const coveredThrough = summary === undefined ? 0 : summary.payload !== undefined && 'coveredThrough' in summary.payload
        ? summary.payload.coveredThrough : undefined
      if (coveredThrough === undefined) throw new Error(`摘要 #${summary!.id} 缺少实际覆盖范围`)
      let candidates = recent.filter(entry => entry.kind !== 'summary' && entry.id > coveredThrough)
      let cursor = recent[0]?.id
      // 多取一条用于明确报告未带入范围；摘要落账位置不截断未覆盖原文。
      while (candidates.length < 9 && cursor !== undefined && cursor > coveredThrough + 1) {
        const page = await records.readEntriesBack(ref.source, cursor, 50)
        candidates = [...page.filter(entry => entry.kind !== 'summary' && entry.id > coveredThrough), ...candidates]
        cursor = page[0]?.id
      }
      const selected = candidates.slice(-8)
      if (candidates.length > selected.length) {
        pieces.push(`未带入的未覆盖记录范围：#${coveredThrough + 1} 至 #${selected[0]!.id - 1}。首次仅选最近 8 条；需要该范围原文时，用 source_read 指定 session=${ref.source}、entry=记录编号，按 offset/limit 分页读取，不能据本次节选判断这些材料不存在。`)
      }
      for (const entry of [...(summary === undefined ? [] : [summary]), ...selected]) {
        try {
          const page = await read({ session: ref.source, entry: entry.id, limit: entry.kind === 'summary' ? 8000 : 2000 })
          for (const reference of page.knowledge ?? []) knowledge.set(`${reference.id}\0${reference.revision}`, reference)
          pieces.push(`〔来源 ${ref.source}#${entry.id} · ${page.speaker} · ${entry.kind}${page.complete ? '' : ' · 节选，仍有后续内容'}〕\n${page.text}`)
        } catch (error) { pieces.push(`〔来源 ${ref.source}#${entry.id} 未取得：${messageOf(error)}〕`) }
      }
      if (recent.length === 0) pieces.push('该固定范围内没有已保存正文。')
      else pieces.push('以上仅为已有总结和最近未覆盖材料；节选及已覆盖原文可用 source_read 按来源身份与 offset/limit 分页读取，不能超出固定上界，也不能读取源会话当前工作记忆。')
    } catch (error) { pieces.push(`已受理该引用，但材料暂不可取：${messageOf(error)}。不要要求重发整条交代。`) }
    return { kind: 'session', at: ref.at, marker: ref.marker, source: ref.source, through: ref.through, label, text: pieces.join('\n\n'), ...(knowledge.size ? { knowledge: [...knowledge.values()] } : {}) }
  }

  function readCorrection(ref: Extract<InputRef, { kind: 'memory' }>): InputRefEntry {
    let text: string
    let knowledge: readonly import('@magic/contracts').KnowledgeReference[] = []
    if (ref.scope.kind === 'session') throw new Error('旧事项引用已退出使用，请重新选择实际笔记')
    {
      if (sources.knowledge === undefined) throw new Error('知识纠正未接读取服务')
      const item = sources.knowledge.read(ref.source)
      if (item !== undefined) knowledge = [{ id: item.id, revision: item.revision }]
      if (item !== undefined && JSON.stringify(item.scope) !== JSON.stringify(ref.scope)) throw new Error('知识纠正范围已改变；请重新查看并选择')
      text = item === undefined ? '所选知识已不存在或不在当前范围；未执行纠正。' :
        `请先核对这条知识的最新内容再处理普通纠正；尚未更新时不能称已修正。所见修订 ${ref.revision}，当前修订 ${item.revision}${ref.revision === item.revision ? '' : '（内容已变化）'}。\n主题：${item.topic}\n结论：${item.conclusion}\n成立条件：${item.conditions}\n性质：${item.evidence}；状态：${item.status}\n来源：${item.sources.map(source => `${source.session}#${source.entry}`).join('、')}`
    }
    return { ...ref, label: ref.marker, text, ...(knowledge.length ? { knowledge } : {}) }
  }
  /**
   * 取一份技能主文——名字与来源**两件缺一不可**（只给名字的话，同名两条会静默取到
   * 先发现的那条）。取回来的是哪一份，就以它为准落账：外壳只是把名字记在正文里。
   *
   * **去掉 front-matter 的正文保留在 `entry.text`**——用户显式 `/技能名` 触发时，
   * 上下文装配会把它直接展开在用户消息原位（动态消息区）；TUI 仍只展示精简的用户输入文本。
   */
  async function readSkill(
    ref: Extract<InputRef, { kind: 'skill' }>, signal?: AbortSignal,
  ):
    Promise<| { readonly ok: true; readonly entry: Extract<InputRefEntry, { kind: 'skill' }> }
    | { readonly ok: false; readonly reason: string }> {
    if (sources.skills === undefined) {
      return { ok: false, reason: '这次装配没有接技能来源——选定的技能取不了，所以这一条没跑' }
    }

    const read: SkillRead = (await sources.skills.readMain(ref.name, ref.source, signal))
    if (!read.ok) return { ok: false, reason: read.reason }

    return {
      ok: true,
      entry: {
        kind: 'skill',
        at: ref.at,
        marker: ref.marker,
        name: read.material.skill.name,
        source: read.material.skill.path,
        label: read.material.skill.label,
        text: read.material.text,
      },
    }
  }

  /**
   * 文件 / 目录 / 图片：位置与身份取自引用，内容取自材料（那两样在实现侧已合成一份）。
   *
   * ## 两样去处，按材料的形态分（U63）
   *
   * - **文本那几支（文件 / 目录）不再带正文**——送达方式是模型按需自读，正文不随请求展开
   *   （见文件头注）。这一趟读它们是为了**校验**（在不在 / 是不是普通文本 / 目录确实是目录），
   *   以及给下面的图片那一支认路。
   * - **图片照旧**（引用即进）：没有读图的工具，而且一张图往往就是那件事本身。它的字节
   *   还要**落一次库**（`blobs.put`）——内容是二进制，条目载荷里放不下，放的是 blob 引用
   *   （见契约 `InputRefEntry` 的 image 支）。落库这一步在**送达那一趟**做（材料取到了
   *   才算数）；没接 blob 落点＝这一条不跑（见 `createRefDelivery` 的入参注）。
   *
   * ⚠️ **工作区外那一个只读附件仍带正文**（`external`）：模型手上没有能读它的路
   * （沙箱只认根内的绝对路径），展开是它唯一的送达方式——取值理由与图片同一条。
   */
  async function entryOf(ref: InputRef, material: Material): Promise<InputRefEntry> {
    const external = ref.kind === 'file' && ref.external === true

    if (material.kind === 'dir') {
      return {
        kind: 'dir',
        at: ref.at,
        marker: ref.marker,
        source: material.path,
        label: material.label,
      }
    }

    if (material.kind === 'image') {
      if (sources.blobs === undefined) {
        throw new Error('这次装配没有接 blob 落点——图片材料的字节没处存，所以这一条没跑')
      }

      return {
        kind: 'image',
        at: ref.at,
        marker: ref.marker,
        source: material.path,
        label: material.label,
        name: material.name,
        mime: material.mime,
        blob: await sources.blobs.put(material.bytes),
        ...(external ? { external: true as const } : {}),
      }
    }

    return {
      kind: 'file',
      at: ref.at,
      marker: ref.marker,
      source: material.path,
      label: material.label,
      // ⚠️ `external` 取**引用**上那一位（用户选定那一刻的事实），不取材料的形态：
      // 它记的是「这份材料是作为工作区外的只读附件取来的」，与内容怎么读无关
      ...(external
        ? {
            text: material.text,
            ...(material.truncated === true ? { truncated: true as const } : {}),
            external: true as const,
          }
        : {}),
    }
  }

  /**
   * **从历史取回的那一张**（U37 · `InputRef` 的 image 支）——**不读文件系统**。
   *
   * 字节早在当时那条交代里落库了，这一趟只是**照原样再引用一次**（同一个 blob，
   * 同一个名字与类型）——这正是「源文件删了也取回得来」那句话的落点：
   * 整条路上一处都没回头看那个路径。
   */
  function historyImageOf(ref: Extract<InputRef, { kind: 'image' }>, blob: string, mime = ref.mime): InputRefEntry {
    return {
      kind: 'image',
      at: ref.at,
      marker: ref.marker,
      source: ref.source,
      label: ref.label,
      name: ref.name,
      mime,
      blob,
      ...(ref.external === true ? { external: true as const } : {}),
    }
  }

  return {
    async load(refs: readonly InputRef[], signal?: AbortSignal): Promise<RefLoad> {
      // 按位置排——**只排序，不改次序**（见文件头注）
      const ordered = [...refs].sort((left, right) => left.at - right.at)

      // 预检客户端内存图片（格式/完整性/5 MiB/20 MiB），全部通过前不写任何 blob
      const precheckedImages = prevalidateImageRefs(ordered, sources.blobs)
      if (!precheckedImages.ok) return { ok: false, reason: precheckedImages.reason }

      // **要现取的那几支**（技能走自己的口，历史图片那一支连盘都不碰——见 `historyImageOf`）
      const wanted = ordered.filter((ref) => ref.kind === 'file' || ref.kind === 'dir')
      if (wanted.length > 0 && sources.materials === undefined) {
        return { ok: false, reason: '这次装配没有接材料来源——文件 / 目录引用取不了，所以这一条没跑' }
      }

      // ① 材料（文件 / 目录）——**成套取**（一个取不到就整条不跑）
      let materials: readonly Material[] = []
      if (wanted.length > 0) {
        const requests: MaterialRequest[] = wanted.map((ref) =>
          ref.kind === 'dir'
            ? { kind: 'dir', source: ref.source, ...(ref.external === true ? { external: true as const } : {}) }
            : { kind: 'file', source: ref.source, ...(ref.external === true ? { external: true as const } : {}) },
        )

        const loaded = await (sources.materials as Materials).load(requests)
        if (!loaded.ok) return { ok: false, reason: loaded.reason }
        materials = loaded.materials
      }

      // 合并校验：工作区图片与剪贴板内存图片合计不得超过 20 MiB（全过后再写 blobs）
      let combinedImageBytes = precheckedImages.totalBytes
      for (const material of materials) {
        if (material.kind !== 'image') continue
        combinedImageBytes += material.bytes.length
        if (combinedImageBytes > IMAGE_TOTAL_MAX_BYTES) {
          return {
            ok: false,
            reason:
              `这一条带的图片太多了（合计已过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB）` +
              `——去掉几张再发（此刻一份都没送出去）。`,
          }
        }
      }

      // ② 按位置合并（技能的正文、图片的字节、材料的清单各归各处）
      const refs2: InputRefEntry[] = []
      let at = 0

      for (let i = 0; i < ordered.length; i += 1) {
        const ref = ordered[i]!
        if (ref.kind === 'session' || ref.kind === 'memory' || ref.kind === 'note') {
          try { refs2.push(ref.kind === 'session' ? await readSession(ref) : ref.kind === 'note' ? await readNote(ref) : readCorrection(ref)) }
          catch (error) { return { ok: false, reason: messageOf(error) } }
          continue
        }
        if (ref.kind === 'skill') {
          const read = (await readSkill(ref, signal))
          if (!read.ok) return { ok: false, reason: read.reason }
          refs2.push(read.entry)
          continue
        }

        if (ref.kind === 'image') {
          const decoded = precheckedImages.decoded.get(i)
          if (decoded !== undefined) {
            try {
              const blob = await sources.blobs!.put(decoded.bytes)
              refs2.push(historyImageOf(ref, blob, decoded.mime))
            } catch (error) {
              return { ok: false, reason: messageOf(error) }
            }
          } else {
            if (ref.blob === undefined) {
              return { ok: false, reason: `图片「${ref.name}」缺少记录引用（此刻一份都没送出去）。` }
            }
            refs2.push(historyImageOf(ref, ref.blob))
          }
          continue
        }

        const material = materials[at]
        at += 1
        if (material === undefined) {
          // 不该走到（请求与产物一一对应）——照实报，不拿一份编出来的材料顶上
          return { ok: false, reason: `材料没能取齐（${ref.marker}）——请重新发送这一条` }
        }

        try {
          refs2.push(await entryOf(ref, material))
        } catch (error) {
          // 图片那支的落库失败（没接 blob 落点 / 写不进去）——**这一条不跑**：
          // 字节没处存就等于这份材料送不出去，而「送半份」是明令不许的
          return { ok: false, reason: messageOf(error) }
        }
      }

      return { ok: true, refs: refs2 }
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
