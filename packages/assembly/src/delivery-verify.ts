/**
 * **交付核验（T4 轻档）**——deliver 后、协调者验收前的独立无上下文核验。
 *
 * ## 视角独立性（A11 的锚）
 *
 * 输入**只有**：节点 expects＋交付包（conclusion/artifacts/verified/unresolved）＋
 * 薄证据引用核对（entry 形制的产物引用是否存在）。**不含协调者与 worker 的聊天
 * 历史**——单向妥协通道被第三方证据卡住。
 *
 * ## 边界
 *
 * - 核验**不翻 pass、不打回**——输出只是证据整理（满足/缺项/存疑），决定在协调者；
 * - 与 /goal 判决器业务语义、触发点、输入材料彻底解耦（底层评判引擎同形：无工具、
 *   无记忆的小模型调用）；
 * - 不做重档内容（验证命令执行、产物文件核对——阶段二）。
 */

import type { DeliveryVerification, ModelGateway, WorkNode } from '@magic/contracts'

/** 一次核验的回答超时——到点弃（输出全存疑，不伪造结论）。 */
const TIMEOUT_MS = 30_000

const SYSTEM_PROMPT = [
  '你是交付核验器（独立、无上下文）。你只看：节点的验收标准（expects）与交付包。',
  '你不看任何聊天历史，不评价工作过程，不做整体判定，不改变任何状态——只整理客观差距。',
  '',
  '对照验收标准逐项分拣，输出一行 JSON，不要解释、不要用引号包裹整行：',
  '{"satisfied":["…"],"missing":["…"],"uncertain":["…"]}',
  '- satisfied：交付包内容能对照验收标准确认满足的项；',
  '- missing：验收标准要求、但交付包未见对应内容的项；',
  '- uncertain：证据不足以判定的项（含只给了路径、没有可对照内容的产物）。',
].join('\n')

/** entry 形制的产物引用（`sessionId#entryId`）——薄证据核对的机械核对对象。 */
const ENTRY_REF_PATTERN = /^(.+)#(\d+)$/

export async function verifyDelivery(deps: {
  readonly gateway: ModelGateway
  readonly node: WorkNode
  readonly pack: { readonly conclusion: string; readonly artifacts: readonly string[]; readonly verified: readonly string[]; readonly unresolved: readonly string[] }
  /** 薄证据核对：entry 形制引用是否存在（装配侧给——核验器本身无工具）。 */
  readonly evidenceExists: (ref: string) => Promise<boolean>
  readonly now: () => number
}): Promise<DeliveryVerification> {
  const missing: string[] = []
  const uncertain: string[] = []
  const satisfied: string[] = []
  // 薄证据核对（机械）：entry 形制的产物引用逐一核对存在性；核不过的证据即存疑。
  const evidence: string[] = []
  for (const artifact of deps.pack.artifacts) {
    const match = ENTRY_REF_PATTERN.exec(artifact)
    if (match === null) { uncertain.push(`产物「${artifact}」无可机械核对的引用形制（路径核对属阶段二重档）`); continue }
    const exists = await deps.evidenceExists(artifact).catch(() => false)
    ;(exists ? evidence : uncertain).push(`产物引用「${artifact}」${exists ? '存在' : '不存在（账上查无此条目）'}`)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const stream = deps.gateway.stream(
      {
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: [
            `<expects>\n${deps.node.expects}\n</expects>`,
            `<delivery>\n结论：${deps.pack.conclusion}\n产物：${deps.pack.artifacts.join('、') || '无'}\n自报已核验：${deps.pack.verified.join('、') || '无'}\n未决：${deps.pack.unresolved.join('、') || '无'}\n</delivery>`,
            ...(evidence.length === 0 ? [] : [`<evidence>\n${evidence.join('\n')}\n</evidence>`]),
            ...(uncertain.length === 0 ? [] : [`<uncertain-evidence>\n${uncertain.join('\n')}\n</uncertain-evidence>`]),
          ].join('\n') },
        ],
      },
      { signal: controller.signal },
    )
    let answer = ''
    let failed = false
    for await (const event of stream.events) {
      if (event.kind === 'model.error') failed = true
      if (event.kind === 'model.delta' && event.data.channel === 'text') answer += event.data.text
    }
    const settled = await stream.result
    if (controller.signal.aborted || failed || settled.complete !== true) throw new Error('核验调用未完成')
    const line = answer
      .split('\n')
      .map(one => one.trim())
      .find(one => {
        const start = one.indexOf('{')
        const end = one.lastIndexOf('}')
        return start >= 0 && end > start && (one[start] === '{' || one.includes('{'))
      })
      ?? answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1)
    const start = line.indexOf('{')
    const end = line.lastIndexOf('}')
    if (start < 0 || end <= start) throw new Error('核验回复无法解读')
    const raw = JSON.parse(line.slice(start, end + 1)) as { satisfied?: unknown; missing?: unknown; uncertain?: unknown }
    const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []
    satisfied.push(...strings(raw.satisfied))
    missing.push(...strings(raw.missing))
    uncertain.push(...strings(raw.uncertain))
  } catch (error) {
    uncertain.push(`核验未完成：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  return {
    nodeId: deps.node.nodeId,
    delegationId: deps.node.assignee?.delegationId ?? -1,
    at: deps.now(),
    satisfied, missing, uncertain,
  }
}
