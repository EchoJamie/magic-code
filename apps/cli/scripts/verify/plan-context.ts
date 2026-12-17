/** 导出本地模型夹具收到的计划上下文、记录和事件，供人工核对。 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelMessage, PlanNote } from '@magic/contracts'
import { attachShell } from '../../src/index.ts'
import type { Stage } from '../../test/support.ts'
import { lastModel, makeStage, readDatabase } from '../../test/support.ts'

const argv = process.argv.slice(2)
const at = argv.indexOf('--out')
const out = at === -1 ? undefined : argv[at + 1]
if (out === undefined) throw new Error('跑法：bun apps/cli/scripts/verify/plan-context.ts --out <目录>')
mkdirSync(out, { recursive: true })

const PLAN: PlanNote = {
  steps: [
    { text: '定位登录失败提示', status: 'completed' },
    { text: '覆盖空密码与网络失败', status: 'in_progress' },
    { text: '补一条正常登录的回归', status: 'pending' },
  ],
  notes: '约束：保留用户已输入的内容；失败分支按 401 / 网络错误分别处理',
}

/** 一条消息 → 一行文本（判别联合两支都取得到正文）。 */
function lineOf(message: ModelMessage): string {
  const body = message.role === 'tool' ? message.output : message.content
  const toolCalls =
    message.role === 'assistant' && message.toolCalls !== undefined
      ? ` ⇢ ${message.toolCalls.map((call) => `${call.name}(${JSON.stringify(call.args)})`).join(' · ')}`
      : ''
  const head = message.role === 'tool' ? `tool[${message.name}/${message.ok ? 'ok' : '失败'}]` : message.role

  return `── ${head}\n${body}${toolCalls}`
}

/** 每趟请求落成一段文本。 */
function requestsText(stage: Stage): string {
  return lastModel(stage)
    .requests.map((request, index) => {
      const tools = (request.tools ?? []).map((tool) => tool.name).join(' · ')
      const messages = request.messages.map(lineOf).join('\n\n')
      return `═══ 请求 #${index}（工具表：${tools || '（无）'}）\n\n${messages}`
    })
    .join('\n\n\n')
}

/** 裸读库表——条目（含计划载荷那一条）。 */
function entriesText(stage: ReturnType<Stage['assemble']>): string {
  const db = readDatabase(stage.paths.database)
  const lines = db.entries.map((entry) => {
    const payload = entry.payload === null ? '（无载荷）' : entry.payload
    const content = entry.content_text ?? `（blob ${entry.content_blob}）`
    return `#${entry.id} ${entry.kind}\n  正文：${content}\n  载荷：${payload}`
  })
  const events = db.events.map((event) => `#${event.id} ${event.kind} ${event.data}`)
  db.close()

  return `【条目】\n${lines.join('\n')}\n\n【事件（落库的那些）】\n${events.join('\n')}\n`
}

const stage = makeStage()

try {
  // —— 第一条会话：建计划 →（用量越阈值）→ 压缩 → 回查 → 清空 ——
  const assembly = stage.assemble({
    // ⚠️ 脚本按**每次提交实际会走的那几趟调用**排（一段一轮）：一次提交里
    // 「工具调用那一趟 → 结果回填 → 再走一趟」，故每多一次工具往返就多一段。
    turns: [
      // ① 建计划（这一趟的答复把用量顶过阈值，好让下一次提交开跑前压一次）
      { toolCalls: [{ name: 'plan', args: PLAN }], usage: { inputTokens: 500, outputTokens: 20 } },
      { text: '记下了。先定位登录失败那一条提示。', usage: { inputTokens: 500, outputTokens: 20 } },
      // ② 压缩（内核自己的那一次调用）→ 回查历史 → **压完再读一次笔记** → 收尾那一趟
      { text: '摘要：改登录失败提示，已定位、正在覆盖失败分支；约束是保留用户已输入内容。' },
      { toolCalls: [{ name: 'history_read', args: {} }], usage: { inputTokens: 30, outputTokens: 20 } },
      { toolCalls: [{ name: 'plan', args: { action: 'read' } }], usage: { inputTokens: 30, outputTokens: 20 } },
      { text: '回查过了：第一句交代是「把登录失败提示改清楚」，笔记也还在。' },
      // ③ 收尾：清空
      { toolCalls: [{ name: 'plan', args: { steps: [], notes: '' } }], usage: { inputTokens: 30, outputTokens: 20 } },
      { text: '这件事收了，清单撤了。' },
    ],
    // 阈值与近段压到脚本体量（装配期入参，不是用户配置）——为的是在一段短会话里真看见压缩
    context: { compactAtTokens: 100, nearTokens: 0 },
  })
  const shell = attachShell(assembly.shell)

  await shell.submit('把登录失败提示改清楚，保留我已经输入的内容')
  await shell.submit('再做一件事，随便什么')
  await shell.submit('收尾吧')
  shell.dispose()

  const session = assembly.session
  writeFileSync(join(out, '请求.txt'), requestsText(stage))
  writeFileSync(join(out, '记录.txt'), entriesText(assembly))
  writeFileSync(
    join(out, '事件.txt'),
    shell.events
      .map((event) => `${String(event.id).padStart(3)} ${event.kind} ${JSON.stringify(event.data)}`)
      .join('\n') + '\n',
  )
  assembly.close()

  // —— 对照：重开同一条会话（读得到）vs 空手另开一条（读不到）——
  const reopened = stage.assemble({
    turns: [
      { toolCalls: [{ name: 'plan', args: { action: 'read' } }] },
      { text: '（重开那一条的答复）' },
    ],
    session,
  })
  const handle = attachShell(reopened.shell)
  await handle.submit('接着来')
  handle.dispose()
  const reopenedRequests = requestsText(stage)
  reopened.close()

  const fresh = stage.assemble({
    turns: [
      { toolCalls: [{ name: 'plan', args: { action: 'read' } }] },
      { text: '（新会话那一条的答复）' },
    ],
  })
  const other = attachShell(fresh.shell)
  await other.submit('这边是另一件事')
  other.dispose()
  const freshRequests = requestsText(stage)
  fresh.close()

  writeFileSync(
    join(out, '会话.txt'),
    [
      '【重开同一条会话（给了 resume 那种）——那边已经清空过，读到的是「已清空」：',
      '  清空生效、重开不复活（旧清单不会自己回来）】',
      reopenedRequests.split('═══ 请求').at(-1) ?? '',
      '',
      '【空手另开一条会话——那边从没建过计划，读到的是「还没有计划笔记」：',
      '  读面绑会话，不是绑进程】',
      freshRequests.split('═══ 请求').at(-1) ?? '',
    ].join('\n'),
  )

  // —— 长内容那两处（返修的反例）：长输入整份送达 ＋ 长记录的续读参数 ——
  //
  // 独立验收退回的两条都在这一小段里看得见：① 内联正文**不**那条 2000 字符的节选管
  // （2225 字符的交代整份送达，尾巴上的要求不丢）；② 节选那一条把 `entry` / `offset`
  // 交给模型（照着重读就是后半段）——两处都从**真实发送的那一份请求**里读出来。
  const long = `${'a'.repeat(2200)}TAIL_REQUIREMENT_PRESERVE`
  const longs = stage.assemble({
    turns: [
      { text: '答复一', usage: { inputTokens: 500, outputTokens: 5 } },
      { text: '摘要：前面那一条很长' },
      { toolCalls: [{ name: 'history_read', args: {} }], usage: { inputTokens: 1, outputTokens: 1 } },
      { text: '接着读', usage: { inputTokens: 1, outputTokens: 1 } },
    ],
    context: { compactAtTokens: 100, nearTokens: 0 },
  })
  const longHandle = attachShell(longs.shell)
  await longHandle.submit(long)
  await longHandle.submit('第二件事')
  longHandle.dispose()

  const longRequests = lastModel(stage).requests
  const first = longRequests[0]?.messages ?? []
  const user = first.find((message) => message.role === 'user')
  const userBody = user === undefined ? '' : lineOf(user)
  const toolPart = longRequests
    .flatMap((request) => request.messages)
    .filter((message) => message.role === 'tool')
    .map(lineOf)
    .join('\n')

  writeFileSync(
    join(out, '长内容.txt'),
    [
      '【① 长用户交代整份送达（内联正文不受那条 2000 字符的节选约束）】',
      `提交的输入长度：${long.length}`,
      `模型收到的那条消息长度：${userBody.length - '── user\n'.length}`,
      `尾部要求（TAIL_REQUIREMENT_PRESERVE）在不在：${userBody.includes('TAIL_REQUIREMENT_PRESERVE') ? '在' : '丢了'}`,
      `有没有被标截断：${userBody.includes('截断') ? '有（不该有）' : '没有'}`,
      '',
      '【② 长记录在回查里标节选，并把续读参数交给模型（下面这条是真实发出的工具消息）】',
      toolPart,
    ].join('\n'),
  )
  longs.close()

  console.log(`证据已落到 ${out}`)
} finally {
  stage.dispose()
}
