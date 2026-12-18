import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createModelGateway, type EventStamper, type ModelGateway } from '@magic/agent-core'
import type { InputRef, KernelEvent, ModelMessage } from '@magic/protocol'
import { attachShell, runShellScript, type ShellHandle } from './support/faux.ts'
import { eventsOfKind, lastModel, makeStage, readDatabase, removeDir, tempDir, type Stage } from './support/stage.ts'

function skillRefs(skills: readonly { readonly name: string; readonly path: string }[]): readonly InputRef[] {
  return skills.map(s => ({ kind: 'skill', name: s.name, source: s.path, at: 0, marker: '' }))
}

function waitIdle(shell: ShellHandle, times: number): Promise<void> {
  let idle = shell.events.filter(event => event.kind === 'agent.state' && event.data.state === 'waiting').length
  if (idle >= times) return Promise.resolve()
  return shell.until(event => {
    if (event.kind === 'agent.state' && event.data.state === 'waiting') idle += 1
    return idle >= times
  }).then(() => {})
}

function sendAndWait(
  shell: ShellHandle,
  input: { readonly text: string; readonly skills?: readonly { readonly name: string; readonly path: string }[]; readonly ref?: string },
): Promise<void> {
  const before = shell.events.filter(
    (event: KernelEvent) => event.kind === 'agent.state' && event.data.state === 'waiting',
  ).length
  const { skills, ...rest } = input
  const settled = waitIdle(shell, before + 1)
  shell.send({ type: 'input.submit', ...rest, ...(skills === undefined ? {} : { refs: skillRefs(skills) }) })
  return settled
}

function waitDrain(shell: ShellHandle, turns: number): Promise<void> {
  const ready = () =>
    shell.events.filter(event => event.kind === 'turn.end').length >= turns &&
    shell.events.some(event => event.kind === 'agent.state' && event.data.state === 'waiting')
  if (ready()) return Promise.resolve()
  return shell.until(() => ready()).then(() => {})
}

function put(where: string, relative: string, text: string): string {
  const path = join(where, relative)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text, 'utf8')
  return path
}

function skillText(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}

function projectSkill(stage: Stage, name: string): string {
  return join(stage.workspace, '.magic', 'skills', name)
}

function realSkill(stage: Stage, name: string): string {
  return realpathSync(projectSkill(stage, name))
}

function textOfUser(message: ModelMessage | undefined): string {
  if (message === undefined || !('content' in message)) return ''
  const content = message.content
  return typeof content === 'string'
    ? content
    : content.map(part => (part.type === 'text' ? part.text : '〔图片〕')).join('')
}

function requestText(stage: Stage, index: number): string {
  return (lastModel(stage).requests[index]?.messages ?? [])
    .map(message => {
      if (message.role === 'tool') return message.output
      if (message.role === 'assistant') {
        const calls = (message.toolCalls ?? []).map(call => `${call.name} ${JSON.stringify(call.args)}`)
        return [message.content, ...calls].join('\n')
      }
      return message.content
    })
    .join('\n')
}

function userRows(assembly: { paths: { database: string } }) {
  const raw = readDatabase(assembly.paths.database)
  const rows = raw.entries.filter(row => row.kind === 'user')
  raw.close()
  return rows
}

async function askSkills(handle: ShellHandle): Promise<Extract<KernelEvent, { kind: 'skills.catalog' }>> {
  const armed = handle.until(event => event.kind === 'skills.catalog')
  handle.send({ type: 'skills.list' })
  const event = await armed
  if (event.kind !== 'skills.catalog') throw new Error(`等来的不是技能目录：${event.kind}`)
  return event
}

describe('开局只发现元数据', () => {
  test('系统提示词里有名称与描述，正文不提前进入上下文；无技能时不渲染空块', async () => {
    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/pdf/SKILL.md', skillText('pdf', '处理 PDF：抽文本、填表、合并。用户提到 PDF 时用。', '正文：第一步先看一眼页数。'))
        const assembly = stage.assemble({ turns: [{ text: '你好' }] })
        const shell = attachShell(assembly.shell)
        await shell.submit('你好')
        shell.dispose()

        const system = lastModel(stage).requests[0]?.messages[0]
        const prompt = system?.role === 'system' ? system.content : ''
        expect(prompt).toContain('## 可用技能')
        expect(prompt).toContain('`pdf`')
        expect(prompt).toContain('处理 PDF：抽文本、填表、合并')
        expect(prompt).not.toContain('第一步先看一眼页数')
        expect(requestText(stage, 0)).not.toContain('第一步先看一眼页数')
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const assembly = stage.assemble({ turns: [{ text: '你好' }] })
        const shell = attachShell(assembly.shell)
        await shell.submit('你好')
        shell.dispose()
        const system = lastModel(stage).requests[0]?.messages[0]
        const prompt = system?.role === 'system' ? system.content : ''
        expect(prompt).not.toContain('## 可用技能')
        assembly.close()
      } finally { stage.dispose() }
    }
  })
})

describe('技能目录的读侧', () => {
  test('skills.list 返回元数据并支持实时重扫、诊断错误、同档/跨档优先级与空会话查询', async () => {
    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/pdf/SKILL.md', skillText('pdf', '处理 PDF：抽文本、填表、合并。', '正文：第一步先看一眼页数。'))
        const assembly = stage.assemble({ turns: [{ text: '你好' }] })
        const handle = attachShell(assembly.shell)
        const catalog = await askSkills(handle)
        expect(catalog.data.skills).toEqual([
          {
            name: 'pdf',
            description: '处理 PDF：抽文本、填表、合并。',
            path: realpathSync(join(stage.workspace, '.magic/skills/pdf')),
            label: '项目 .magic/skills',
            source: 'project',
            origin: 'magic',
          },
        ])
        expect(catalog.data.problems).toEqual([])
        expect(JSON.stringify(catalog.data)).not.toContain('第一步先看一眼页数')
        handle.dispose()
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const assembly = stage.assemble({ turns: [{ text: '你好' }] })
        const handle = attachShell(assembly.shell)
        expect((await askSkills(handle)).data.skills).toEqual([])
        put(stage.workspace, '.magic/skills/late/SKILL.md', skillText('late', '后来才有的', '正文。'))
        expect((await askSkills(handle)).data.skills.map(row => row.name)).toEqual(['late'])
        handle.dispose()
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/broken/SKILL.md', '---\nname: broken\n---\n\n没有 description\n')
        const assembly = stage.assemble({ turns: [{ text: '你好' }] })
        const handle = attachShell(assembly.shell)
        const catalog = await askSkills(handle)
        expect(catalog.data.skills).toEqual([])
        expect(catalog.data.problems).toHaveLength(1)
        expect(catalog.data.problems[0]?.kind).toBe('error')
        expect(catalog.data.problems[0]?.message).toContain('description')
        handle.dispose()
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/second/SKILL.md', skillText('twins', '独立验证技能', '第二份正文。'))
        put(stage.workspace, '.magic/skills/first/SKILL.md', skillText('twins', '独立验证技能', '第一份正文。'))
        const assembly = stage.assemble({ turns: [{ text: '你好' }] })
        const handle = attachShell(assembly.shell)
        const catalog = await askSkills(handle)
        expect(catalog.data.skills.map(row => `${row.name}（${row.label}）`)).toEqual(['twins（项目 .magic/skills/first）'])
        expect(catalog.data.skills.map(row => row.path)).toEqual([realpathSync(join(stage.workspace, '.magic/skills/first'))])
        expect(JSON.stringify(catalog.data)).not.toContain('第一份正文')
        handle.dispose()
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/pdf/SKILL.md', skillText('pdf', '项目那一份', '正文。'))
        put(stage.root, '.magic/skills/pdf/SKILL.md', skillText('pdf', '用户那一份', '正文。'))
        const assembly = stage.assemble({ turns: [{ text: '你好' }] })
        const handle = attachShell(assembly.shell)
        const catalog = await askSkills(handle)
        expect(catalog.data.skills.map(row => `${row.name}@${row.label}`)).toEqual(['pdf@项目 .magic/skills'])
        expect(catalog.data.skills[0]?.description).toBe('项目那一份')
        handle.dispose()
        assembly.close()
      } finally { stage.dispose() }
    }
  })
})

describe('显式选定与模型自主选用', () => {
  test('显式技能主文随用户消息送达且落账保留身份', async () => {
    const stage = makeStage()
    try {
      const path = projectSkill(stage, 'pdf')
      put(stage.workspace, '.magic/skills/pdf/SKILL.md', skillText('pdf', '处理 PDF 的专项做法', '正文：先数页数，再抽文本。'))
      put(stage.workspace, '.magic/skills/other/SKILL.md', skillText('other', '别的技能', '正文：别的做法。'))
      const assembly = stage.assemble({ turns: [{ text: '照它做' }] })
      const shell = attachShell(assembly.shell)
      await sendAndWait(shell, { text: '照它做', skills: [{ name: 'pdf', path }], ref: 'draft-1' })
      shell.dispose()

      const messages = lastModel(stage).requests[0]?.messages ?? []
      const user = messages.filter(message => message.role === 'user')
      expect(user).toHaveLength(1)
      const said = textOfUser(user[0])
      expect(said).toContain('〔本次技能 · pdf〕')
      expect(said).toContain('先数页数，再抽文本')
      expect(said.indexOf('先数页数')).toBeLessThan(said.indexOf('照它做'))
      expect(requestText(stage, 0)).not.toContain('别的做法')

      const used = eventsOfKind(shell.events, 'skill.used')
      expect(used).toHaveLength(1)
      expect(used[0]?.data.skills.map(one => one.name)).toEqual(['pdf'])
      expect(used[0]?.data.skills[0]?.label).toBe('项目 .magic/skills')
      expect(eventsOfKind(shell.events, 'input.settled').map(event => event.data.stage)).toEqual(['accepted', 'included'])
      const kinds = shell.events.map(event => event.kind)
      expect(kinds.indexOf('model.call.start')).toBeLessThan(kinds.indexOf('skill.used'))

      const rows = userRows(assembly)
      expect(rows).toHaveLength(1)
      const payload = JSON.parse(rows[0]?.payload ?? '{}')
      expect(payload.refs[0]).toMatchObject({ name: 'pdf', source: realSkill(stage, 'pdf'), label: '项目 .magic/skills' })
      expect(payload.refs[0].text).toContain('先数页数')
      expect(rows[0]?.content_text).toBe('照它做')
      assembly.close()
    } finally { stage.dispose() }
  })

  test('模型调 skill 取主文与引用进入工具结果，失败不报成功，同名取项目级', async () => {
    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/pdf/SKILL.md', skillText('pdf', '处理 PDF 的专项做法', '正文：先数页数。引用见 references/guide.md。'))
        put(stage.workspace, '.magic/skills/pdf/references/guide.md', '引用正文：抽文本用 pdftotext。')
        const assembly = stage.assemble({
          turns: [
            { toolCalls: [{ name: 'skill', args: { name: 'pdf' } }] },
            { toolCalls: [{ name: 'skill', args: { name: 'pdf', relative: 'references/guide.md' } }] },
            { text: '照它做完了' },
          ],
        })
        const shell = attachShell(assembly.shell)
        await shell.submit('处理这个 PDF')
        shell.dispose()

        expect(eventsOfKind(shell.events, 'tool.result').map(event => event.data.ok)).toEqual([true, true])
        expect(eventsOfKind(shell.events, 'tool.decision').map(event => event.data.decider)).toEqual(['auto', 'auto'])
        expect(requestText(stage, 2)).toContain('先数页数')
        expect(requestText(stage, 2)).toContain('抽文本用 pdftotext')

        const raw = readDatabase(assembly.paths.database)
        const tools = raw.entries.filter(row => row.kind === 'tool-result')
        expect(tools).toHaveLength(2)
        expect(tools[0]?.content_text).toContain('先数页数')
        expect(raw.entries.filter(row => row.kind === 'user' && row.payload !== null)).toHaveLength(0)
        raw.close()
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/dup/SKILL.md', skillText('dup', '项目那一份', '项目正文。'))
        put(stage.root, '.magic/skills/dup/SKILL.md', skillText('dup', '用户那一份', '用户正文。'))
        const assembly = stage.assemble({ turns: [{ toolCalls: [{ name: 'skill', args: { name: 'dup' } }] }, { text: '好了' }] })
        const shell = attachShell(assembly.shell)
        await shell.submit('用那个技能')
        shell.dispose()
        expect(eventsOfKind(shell.events, 'tool.result')[0]?.data.ok).toBe(true)
        const raw = readDatabase(assembly.paths.database)
        expect(JSON.parse(raw.entries.filter(row => row.kind === 'tool-result')[0]?.payload ?? '{}').skill).toEqual({
          name: 'dup', source: realSkill(stage, 'dup'), label: '项目 .magic/skills',
        })
        raw.close()
        expect(requestText(stage, 1)).toContain('项目正文')
        expect(requestText(stage, 1)).not.toContain('用户正文')
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const assembly = stage.assemble({ turns: [{ toolCalls: [{ name: 'skill', args: { name: 'nope' } }] }, { text: '算了' }] })
        const shell = attachShell(assembly.shell)
        await shell.submit('用那个技能')
        shell.dispose()
        expect(eventsOfKind(shell.events, 'tool.result')[0]?.data.ok).toBe(false)
        expect(eventsOfKind(shell.events, 'skill.used')).toEqual([])
        assembly.close()
      } finally { stage.dispose() }
    }
  })
})

describe('回执去重、排队失效、中断保留与历史快照', () => {
  test('多轮工具仍只报一次 skill.used；自主取引用不再重复报', async () => {
    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'test')
        put(stage.workspace, '.magic/skills/test/SKILL.md', skillText('test', '说明', '正文'))
        const assembly = stage.assemble({
          turns: [{ toolCalls: [{ name: 'ls', args: {} }] }, { toolCalls: [{ name: 'ls', args: {} }] }, { text: '做完了' }],
        })
        const shell = attachShell(assembly.shell)
        await sendAndWait(shell, { text: '照它做', skills: [{ name: 'test', path }], ref: 'one-ref' })
        shell.dispose()
        expect(lastModel(stage).requests.length).toBeGreaterThanOrEqual(3)
        expect(eventsOfKind(shell.events, 'skill.used')).toHaveLength(1)
        expect(eventsOfKind(shell.events, 'input.settled').map(event => event.data)).toEqual([
          { ref: 'one-ref', ok: true, stage: 'accepted', refs: skillRefs([{ name: 'test', path }]) },
          { ref: 'one-ref', ok: true, stage: 'included' },
        ])
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/pdf/SKILL.md', skillText('pdf', '处理 PDF', '正文：先数页数。'))
        put(stage.workspace, '.magic/skills/pdf/references/x.md', '引用正文。')
        const assembly = stage.assemble({
          turns: [
            { toolCalls: [{ name: 'skill', args: { name: 'pdf' } }] },
            { toolCalls: [{ name: 'skill', args: { name: 'pdf', relative: 'references/x.md' } }] },
            { toolCalls: [{ name: 'skill', args: { name: 'pdf' } }] },
            { text: '做完了' },
          ],
        })
        const shell = attachShell(assembly.shell)
        await shell.submit('处理这个 PDF')
        shell.dispose()
        const used = eventsOfKind(shell.events, 'skill.used')
        expect(used).toHaveLength(1)
        expect(used[0]?.data.skills).toEqual([{ name: 'pdf', source: realSkill(stage, 'pdf'), label: '项目 .magic/skills' }])
        const kinds = shell.events.map(event => event.kind)
        const firstCallStart = kinds.indexOf('model.call.start')
        const secondCallStart = kinds.indexOf('model.call.start', firstCallStart + 1)
        expect(kinds.indexOf('skill.used')).toBeGreaterThan(secondCallStart)
        const raw = readDatabase(assembly.paths.database)
        const payloads = raw.entries.filter(row => row.kind === 'tool-result').map(row => JSON.parse(row.payload ?? '{}'))
        expect(payloads[0]?.skill).toEqual({ name: 'pdf', source: realSkill(stage, 'pdf'), label: '项目 .magic/skills' })
        expect(payloads[1]?.skill).toBeUndefined()
        raw.close()
        assembly.close()
      } finally { stage.dispose() }
    }
  })

  test('来源失效不顶替且不阻塞队列；同队异技能不串身份；停下时未入队输入标未执行', async () => {
    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/alpha/SKILL.md', skillText('alpha', '甲的说明', '甲的做法。'))
        const doomed = put(stage.workspace, '.magic/skills/doomed/SKILL.md', skillText('doomed', '会失效的技能', '乙的正文。')).replace(/\/SKILL\.md$/, '')
        put(stage.workspace, '.magic/skills/doomed-v2/SKILL.md', skillText('doomed', '顶替者', '顶替正文。'))
        rmSync(doomed, { recursive: true, force: true })

        const assembly = stage.assemble({ turns: [{ text: '甲做完了' }, { text: '第三件做完了' }] })
        const shell = attachShell(assembly.shell)
        const drained = waitDrain(shell, 2)
        shell.send({ type: 'input.submit', purpose: 'next', text: '照 alpha 做', refs: skillRefs([{ name: 'alpha', path: projectSkill(stage, 'alpha') }]) })
        shell.send({ type: 'input.submit', purpose: 'next', text: '照 doomed 做', refs: skillRefs([{ name: 'doomed', path: doomed }]), ref: 'draft-bad' })
        shell.send({ type: 'input.submit', purpose: 'next', text: '第三件' })
        await drained
        shell.dispose()

        const failed = eventsOfKind(shell.events, 'input.settled').filter(event => event.data.ok === false)
        expect(failed).toHaveLength(1)
        expect(failed[0]?.data.ref).toBe('draft-bad')
        expect(failed[0]?.data.reason).toContain('doomed')
        const all = lastModel(stage).requests.map((_r, index) => requestText(stage, index)).join('\n')
        expect(all).not.toContain('照 doomed 做')
        expect(all).not.toContain('顶替正文')
        expect(all).not.toContain('乙的正文')
        expect(userRows(assembly).map(row => row.content_text)).toEqual(['照 alpha 做', '第三件'])
        expect(all).toContain('第三件')
        expect(shell.events.filter(event => event.kind === 'message.assistant').length).toBeGreaterThanOrEqual(2)
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const alpha = projectSkill(stage, 'alpha')
        const beta = projectSkill(stage, 'beta')
        put(stage.workspace, '.magic/skills/alpha/SKILL.md', skillText('alpha', '甲的说明', '甲的做法：先甲后乙。'))
        put(stage.workspace, '.magic/skills/beta/SKILL.md', skillText('beta', '乙的说明', '乙的做法：先乙后甲。'))
        const assembly = stage.assemble({ turns: [{ text: '甲做完了' }, { text: '乙也做完了' }] })
        const shell = attachShell(assembly.shell)
        const drained = waitDrain(shell, 2)
        shell.send({ type: 'input.submit', purpose: 'next', text: '做甲', refs: skillRefs([{ name: 'alpha', path: alpha }]) })
        shell.send({ type: 'input.submit', purpose: 'next', text: '做乙', refs: skillRefs([{ name: 'beta', path: beta }]) })
        await drained
        shell.dispose()

        expect(requestText(stage, 0)).toContain('甲的做法')
        expect(requestText(stage, 0)).not.toContain('乙的做法')
        const second = requestText(stage, 1)
        expect(second).toContain('乙的做法')
        expect(second).toContain('〔本次技能 · beta〕')
        expect(second).toContain('〔本次技能 · alpha〕')
        expect(eventsOfKind(shell.events, 'skill.used').map(event => event.data.skills.map(one => one.name))).toEqual([['alpha'], ['beta']])
        const payloads = userRows(assembly).map(row => JSON.parse(row.payload ?? '{}'))
        expect(payloads[0].refs[0]).toMatchObject({ name: 'alpha', source: realSkill(stage, 'alpha') })
        expect(payloads[1].refs[0]).toMatchObject({ name: 'beta', source: realSkill(stage, 'beta') })
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'test')
        put(stage.workspace, '.magic/skills/test/SKILL.md', skillText('test', '说明', '正文'))
        const assembly = stage.assemble({ turns: [{ text: '第一件' }], stepDelayMs: 25 })
        const shell = attachShell(assembly.shell, { timeoutMs: 8000 })
        const begun = shell.until(event => event.kind === 'model.call.start', 8000)
        const done = shell.submit('先跑这件', 8000)
        await begun
        shell.send({ type: 'input.submit', text: '排队那句', refs: skillRefs([{ name: 'test', path }]), ref: 'queued-ref' })
        shell.send({ type: 'turn.interrupt' })
        await done
        shell.dispose()
        expect(eventsOfKind(shell.events, 'input.settled').filter(event => !event.data.ok).map(event => event.data)).toEqual([
          { ref: 'queued-ref', ok: false, reason: '停下了——这一条还没轮到，标着「未执行」留着（没有接着跑）' },
        ])
        expect(userRows(assembly).map(row => row.content_text)).toEqual(['先跑这件'])
        assembly.close()
      } finally { stage.dispose() }
    }
  })

  test('改写源文件不影响既有条目和 history.read 复原；目录越界拒读；加载 skills.sources 与 --script 与纯文本', async () => {
    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'doc')
        put(stage.workspace, '.magic/skills/doc/SKILL.md', skillText('doc', '写文档的做法', '第一版：先写提纲。'))
        const assembly = stage.assemble({ turns: [{ text: '先写' }] })
        const shell = attachShell(assembly.shell)
        await sendAndWait(shell, { text: '先写', skills: [{ name: 'doc', path }] })
        shell.dispose()
        expect(JSON.parse(userRows(assembly)[0]?.payload ?? '{}').refs[0].text).toContain('第一版：先写提纲')
        assembly.close()

        put(stage.workspace, '.magic/skills/doc/SKILL.md', skillText('doc', '写文档的做法', '第二版：先写结论。'))
        const reopened = stage.assemble({ turns: [{ text: '再写' }] })
        const shell2 = attachShell(reopened.shell)
        await sendAndWait(shell2, { text: '再写', skills: [{ name: 'doc', path }] })
        shell2.dispose()
        expect(requestText(stage, 0)).toContain('第二版：先写结论')
        const rows = userRows(reopened)
        const old = JSON.parse(rows[0]?.payload ?? '{}')
        const fresh = JSON.parse(rows[1]?.payload ?? '{}')
        expect(old.refs[0].text).toContain('第一版：先写提纲')
        expect(fresh.refs[0].text).toContain('第二版：先写结论')
        expect(fresh.refs[0]).toMatchObject({ name: old.refs[0].name, source: old.refs[0].source })
        reopened.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'doc')
        put(stage.workspace, '.magic/skills/doc/SKILL.md', skillText('doc', '说明', '当时的那一版。'))
        const assembly = stage.assemble({ turns: [{ text: '做吧' }] })
        const shell = attachShell(assembly.shell)
        await sendAndWait(shell, { text: '做吧', skills: [{ name: 'doc', path }] })
        shell.dispose()
        put(stage.workspace, '.magic/skills/doc/SKILL.md', skillText('doc', '说明', '后来改的那一版。'))
        const shell2 = attachShell(assembly.shell)
        const done = shell2.until(event => event.kind === 'session.history' && event.data.done)
        shell2.send({ type: 'history.read' })
        await done
        const entries = eventsOfKind(shell2.events, 'session.history').flatMap(event => event.data.entries)
        shell2.dispose()
        const userEntry = entries.find(entry => (entry as { kind?: string }).kind === 'user')
        const payload = (userEntry as { payload?: { refs?: { text: string }[] } } | undefined)?.payload
        expect(payload?.refs?.[0]?.text).toContain('当时的那一版')
        expect(JSON.stringify(payload)).not.toContain('后来改的那一版')
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/one/SKILL.md', skillText('one', '说明', '正文。'))
        put(stage.workspace, 'secret.md', '工作区里的秘密')
        const assembly = stage.assemble({
          turns: [{ toolCalls: [{ name: 'skill', args: { name: 'one', relative: '../../secret.md' } }] }, { text: '算了' }],
        })
        const shell = attachShell(assembly.shell)
        await shell.submit('读引用的那份')
        shell.dispose()
        expect(eventsOfKind(shell.events, 'tool.result')[0]?.data.ok).toBe(false)
        const all = lastModel(stage).requests.map((_r, index) => requestText(stage, index)).join('\n')
        expect(all).not.toContain('工作区里的秘密')
        expect(all).toContain('越出了技能目录')
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const land = tempDir('magic-skills-cfg-')
      try {
        const extra = join(land, 'shared-skills')
        put(extra, 'shared/SKILL.md', skillText('shared', '共享盘上的做法', '共享正文。'))
        const stage = makeStage({ config: { skills: { sources: [extra] } } })
        const assembly = stage.assemble({ turns: [{ text: '你好' }] })
        const shell = attachShell(assembly.shell)
        await shell.submit('你好')
        shell.dispose()
        const system = lastModel(stage).requests[0]?.messages[0]
        const prompt = system?.role === 'system' ? system.content : ''
        expect(prompt).toContain('`shared`')
        expect(prompt).toContain('共享盘上的做法')
        expect(prompt).not.toContain('共享正文')
        assembly.close()
        stage.dispose()
      } finally { removeDir(land) }
    }

    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'pdf')
        put(stage.workspace, '.magic/skills/pdf/SKILL.md', skillText('pdf', '处理 PDF', '正文：先数页数。'))
        const assembly = stage.assemble({ turns: [{ text: '照它做完了' }] })
        const handle = await runShellScript(assembly.shell, {
          inputs: [{ input: { text: '照它做', refs: skillRefs([{ name: 'pdf', path }]), ref: 'draft-1' } }],
        })
        expect(requestText(stage, 0)).toContain('先数页数')
        expect(requestText(stage, 0)).toContain('照它做')
        expect(eventsOfKind(handle.events, 'skill.used').map(event => event.data.skills.map(one => one.name))).toEqual([['pdf']])
        handle.dispose()
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        put(stage.workspace, '.magic/skills/pdf/SKILL.md', skillText('pdf', 'PDF 的做法', '正文。'))
        const assembly = stage.assemble({ turns: [{ text: '普通一句' }] })
        const shell = attachShell(assembly.shell)
        await shell.submit('普通一句')
        shell.dispose()
        const rows = userRows(assembly)
        expect(rows[0]?.payload).toBeNull()
        expect(rows[0]?.content_text).toBe('普通一句')
        expect(eventsOfKind(shell.events, 'skill.used')).toEqual([])
        assembly.close()
      } finally { stage.dispose() }

      const stage2 = makeStage()
      try {
        const long = '长'.repeat(9000)
        const assembly2 = stage2.assemble({ turns: [{ text: '收到' }] })
        const shell2 = attachShell(assembly2.shell)
        await shell2.submit(long)
        shell2.dispose()
        expect(userRows(assembly2)[0]?.content_kind).toBe('blob')
        expect(readFileSync(assembly2.paths.database).length).toBeGreaterThan(0)
        assembly2.close()
      } finally { stage2.dispose() }
    }
  })
})

function sse(...chunks: readonly unknown[]): Response {
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}

function chunk(delta: Readonly<Record<string, unknown>>, finish: string | null = null): unknown {
  return { id: 'chat-1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta, finish_reason: finish }] }
}

function realGateway(options: { readonly respond?: (callIndex: number) => Response | Promise<Response>; readonly localError?: boolean }) {
  const state = { fetchCalls: 0, bodies: [] as string[] }
  const make = (stamper: EventStamper): ModelGateway =>
    createModelGateway({
      model: 'test-model',
      providerId: 'test',
      config: { protocol: 'chat-completions', baseURL: 'http://test.invalid/v1', apiKey: 'fake-test-key' },
      env: {},
      stamper,
      maxCompletionTokens: options.localError === true ? -1 : 8192,
      retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      fetch: async (_input, init) => {
        state.fetchCalls += 1
        state.bodies.push(String(init?.body))
        if (init?.signal?.aborted === true) throw new DOMException('aborted before dispatch', 'AbortError')
        return options.respond === undefined ? sse(chunk({ content: '好' }), chunk({}, 'stop')) : options.respond(state.fetchCalls)
      },
    })
  return { make, state }
}

describe('回执只在真实传输发送之后发出；disable-model-invocation 生效', () => {
  test('健康请求、SDK 本地错误、发前中止与空/纯工具响应均满足 skill.used 兑现条件', async () => {
    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'test')
        put(stage.workspace, '.magic/skills/test/SKILL.md', skillText('test', '说明', 'ACTUAL_MATERIAL_MARKER'))
        const gateway = realGateway({})
        const assembly = stage.assemble({ modelGateway: gateway.make })
        const seen: { kind: string; fetchCalls: number }[] = []
        const shell = attachShell(assembly.shell, {
          onEvent(event) {
            if (['model.call.start', 'skill.used', 'input.settled', 'model.call.end'].includes(event.kind)) {
              seen.push({ kind: event.kind, fetchCalls: gateway.state.fetchCalls })
            }
          },
        })
        await sendAndWait(shell, { text: '照它做', skills: [{ name: 'test', path }], ref: 'real-ref' })
        shell.dispose()
        expect(seen.find(one => one.kind === 'model.call.start')?.fetchCalls).toBe(0)
        expect(seen.find(one => one.kind === 'skill.used')?.fetchCalls).toBeGreaterThanOrEqual(1)
        expect(seen.find(one => one.kind === 'input.settled')?.fetchCalls).toBe(0)
        expect(gateway.state.bodies.some(body => body.includes('ACTUAL_MATERIAL_MARKER'))).toBe(true)
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'test')
        put(stage.workspace, '.magic/skills/test/SKILL.md', skillText('test', '说明', 'ACTUAL_MATERIAL_MARKER'))
        const gateway = realGateway({ localError: true })
        const assembly = stage.assemble({ modelGateway: gateway.make })
        const shell = attachShell(assembly.shell)
        await sendAndWait(shell, { text: '照它做', skills: [{ name: 'test', path }], ref: 'local-ref' })
        shell.dispose()
        expect(gateway.state.fetchCalls).toBe(0)
        expect(eventsOfKind(shell.events, 'model.error').length).toBeGreaterThanOrEqual(1)
        expect(eventsOfKind(shell.events, 'skill.used')).toEqual([])
        expect(eventsOfKind(shell.events, 'input.settled').map(event => event.data)).toEqual([
          { ref: 'local-ref', ok: true, stage: 'accepted', refs: skillRefs([{ name: 'test', path }]) },
        ])
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'test')
        put(stage.workspace, '.magic/skills/test/SKILL.md', skillText('test', '说明', 'ACTUAL_MATERIAL_MARKER'))
        const gateway = realGateway({ respond: () => sse(chunk({ content: '好' }), chunk({}, 'stop')) })
        const assembly = stage.assemble({ modelGateway: gateway.make })
        const shell = attachShell(assembly.shell, {
          onEvent(event) {
            if (event.kind === 'model.call.start') shell.send({ type: 'turn.interrupt' })
          },
        })
        await sendAndWait(shell, { text: '照它做', skills: [{ name: 'test', path }], ref: 'stop-ref' })
        shell.dispose()
        expect(eventsOfKind(shell.events, 'skill.used')).toEqual([])
        expect(eventsOfKind(shell.events, 'input.settled').map(event => event.data)).toEqual([
          { ref: 'stop-ref', ok: true, stage: 'accepted', refs: skillRefs([{ name: 'test', path }]) },
        ])
        assembly.close()
      } finally { stage.dispose() }
    }

    {
      const stage = makeStage()
      try {
        const path = projectSkill(stage, 'test')
        put(stage.workspace, '.magic/skills/test/SKILL.md', skillText('test', '说明', 'M'))
        const empty = realGateway({ respond: () => sse(chunk({}, 'stop')) })
        const first = stage.assemble({ modelGateway: empty.make })
        const shell = attachShell(first.shell)
        await sendAndWait(shell, { text: '一句', skills: [{ name: 'test', path }], ref: 'empty-ref' })
        shell.dispose()
        expect(eventsOfKind(shell.events, 'skill.used')).toHaveLength(1)
        first.close()

        const toolOnly = realGateway({
          respond: nth => nth === 1
            ? sse(chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ls', arguments: '{}' } }] }), chunk({}, 'tool_calls'))
            : sse(chunk({ content: '看见了' }), chunk({}, 'stop')),
        })
        const second = stage.assemble({ modelGateway: toolOnly.make })
        const shell2 = attachShell(second.shell)
        await sendAndWait(shell2, { text: '两句', skills: [{ name: 'test', path }], ref: 'tool-ref' })
        shell2.dispose()
        expect(eventsOfKind(shell2.events, 'skill.used')).toHaveLength(1)
        expect(eventsOfKind(shell2.events, 'tool.result').length).toBeGreaterThanOrEqual(1)
        second.close()
      } finally { stage.dispose() }
    }
  })

  test('disable-model-invocation 隐藏目录项并拒绝工具读取主文，放行引用与显式 /name 展开', async () => {
    const stage = makeStage()
    try {
      put(
        stage.workspace,
        '.magic/skills/deploy/SKILL.md',
        '---\nname: deploy\ndescription: 发布生产服务\ndisable-model-invocation: true\n---\n\n发布主文：先检查健康状态，再看 references/checklist.md。\n',
      )
      put(stage.workspace, '.magic/skills/deploy/references/checklist.md', '清单内容：确认回滚点。')
      put(stage.workspace, '.magic/skills/normal/SKILL.md', skillText('normal', '普通可见技能', '普通正文。'))

      const deployPath = realSkill(stage, 'deploy')
      const assembly = stage.assemble({
        turns: [
          { toolCalls: [{ name: 'skill', args: { name: 'deploy' } }] },
          { toolCalls: [{ name: 'skill', args: { name: 'deploy', relative: 'references/checklist.md' } }] },
          { text: '已确认' },
        ],
      })
      const shell = attachShell(assembly.shell)
      const catalog = await askSkills(shell)
      expect(catalog.data.skills.map(row => row.name)).toEqual(['deploy', 'normal'])

      const done = waitIdle(shell, 1)
      shell.send({
        type: 'input.submit',
        text: '/deploy 执行本次发布',
        refs: [{ kind: 'skill', at: 0, marker: '/deploy', name: 'deploy', source: deployPath }],
        ref: 'deploy-1',
      })
      await done
      shell.dispose()

      const requests = lastModel(stage).requests
      const sys0 = requests[0]?.messages[0]?.role === 'system' ? requests[0].messages[0].content : ''
      const sys1 = requests[1]?.messages[0]?.role === 'system' ? requests[1].messages[0].content : ''
      expect(sys0).toBe(sys1)
      expect(sys0).toContain('- `normal`：普通可见技能')
      expect(sys0).not.toContain('（来源')
      expect(sys0).not.toContain('`deploy`')
      expect(sys0).not.toContain('发布生产服务')

      const firstUser = textOfUser(requests[0]?.messages.find(m => m.role === 'user'))
      expect(firstUser).toContain('〔本次技能 · deploy〕\n发布主文：先检查健康状态，再看 references/checklist.md。\n\n〔技能完 · deploy〕')
      expect(firstUser).not.toContain('disable-model-invocation')
      expect(userRows(assembly)[0]?.content_text).toBe('/deploy 执行本次发布')

      expect(eventsOfKind(shell.events, 'tool.result').map(event => event.data.ok)).toEqual([false, true])
      expect(requestText(stage, 2)).toContain('清单内容：确认回滚点。')
      const used = eventsOfKind(shell.events, 'skill.used')
      expect(used).toHaveLength(1)
      expect(used[0]?.data.skills.map(one => one.name)).toEqual(['deploy'])
      expect(eventsOfKind(shell.events, 'input.unread')).toEqual([])
      assembly.close()
    } finally { stage.dispose() }
  })
})
