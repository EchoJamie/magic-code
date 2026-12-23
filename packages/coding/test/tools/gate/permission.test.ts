import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import type { KernelEvent, PermissionContext, ToolCall } from '@magic/protocol'
import type { EventSink, EventStamper } from '@magic/agent-core'
import type { WorkspaceService } from '@magic/coding'
import { makeFauxRecords, makeFauxSandbox, makeFauxSink, makeTestStamper } from '../../support/faux/index.ts'
import { makeGateHooks } from '../helpers.ts'
import { createToolRuntime, defineAgentTools, defineMcpTools, definePlanTools, defineSkillTool, defineWebFetchTool, defineWebSearchTool } from '@magic/agent-core'
import {
  analyze,
  createCodingToolExtension,
  createPermissionGate,
  defineBackgroundTools,
  defineToolsetV1,
  defineWorktreeTools,
} from '@magic/coding'

const ctx: PermissionContext = {
  roots: ['/work/proj'],
  declaredRoots: ['/work/proj'],
  defaultRoot: '/work/proj',
}

const call = (command: string): ToolCall => ({ id: 'c1', name: 'exec', args: { description: '测试命令', command } })

function harness() {
  const events: KernelEvent[] = []
  const sink: EventSink = { emit: (event) => { events.push(event) } }
  let id = 0
  const stamper: EventStamper = { stamp: (kind, data) => ({ id: ++id, turn: null, at: id, session: 's', kind, data }) as KernelEvent, beginTurn: () => {} }
  const gate = createPermissionGate({ sink, stamper, now: () => 10 })
  return { gate, events }
}

describe('默认放行', () => {
  test.each([
    ['ls -la', '只读命令'],
    ['mv src old-src', '移动'],
    ['chmod 755 x', '改权限'],
    ['chown me x', '改属主'],
    ['git reset --hard HEAD~1', '破坏性 git'],
    ['curl -X POST https://example.com', '外发'],
    ['cd /tmp && rm-not-really x', '判不出的命令'],
    ['/bin/echo hi', '绝对路径的普通程序'],
    ['echo sudo', '把 sudo 当正文'],
    ["grep 'rm -rf' notes.txt", '把删除写法当正文'],
    ['remove dead-code', '不存在 remove 命令，不再误拒'],
    ['command -v rm', '只查路径不执行'],
    ['command -V sudo', '只查路径不执行'],
    ['command -pv rm', '组合短旗标查路径'],
    ['env', '裸 env'],
    ['exec >/dev/null', '仅重定向'],
  ])('%s（%s）不问、直接放行', async (cmd) => {
    const { gate } = harness()
    expect(await gate.decide(call(cmd), ctx, 7)).toBe('approve')
    expect(gate.refusalOf?.(call(cmd), ctx)).toBeUndefined()
  })

  test.each([
    ["find node_modules/.bun -path '*addon-unicode11*' -name '*.js' | head -3; find node_modules/.bun -path '*addon-unicode11*' -name '*.js' -exec grep -l 'Segmenter\\|grapheme\\|stringToChars' {} \\; | head -3", 'find -exec grep 只读查询'],
    ['find "$od" -type f -exec sh -c \'echo "--- $1"; cat "$1"\' _ {} \\; 2>/dev/null | head -25', 'find -exec sh -c 只读查看'],
    ['find . -maxdepth 4 -name package.json -not -path "*/node_modules/*" -exec grep -l \'"bun"\\|bun@\' {} \\; 2>/dev/null | grep -v "^./magic/" | head -15', 'find -exec grep 跨项目查询'],
    ["find . -name '*.ts' -exec wc -l {} +", 'find -exec wc'],
    ["find . -type f -execdir ls -lh {} +", 'find -execdir ls'],
    ['find . -name -exec', '-name 的值恰好叫 -exec'],
    ['find . -name "-delete"', '-name 的值恰好叫 -delete'],
    ["cat <<'EOF' > cleanup.sh\n#!/bin/sh\nrm -rf tmp\nEOF", 'here-doc 写脚本'],
    ["git commit -F - <<'EOF'\nrefactor: cleanup\n\nremove dead code\nEOF", 'here-doc commit'],
    ["cat <<'EOF' > table.md\n| cmd | desc |\n| rm | delete |\nEOF", 'here-doc markdown 表格'],
    ["cat <<'EOF' > note.txt\ndon't worry\nEOF\necho 'a; rm -rf'", 'here-doc 含撇号不翻引号'],
    ["cat <<-EOF\n\tremove old\n\tEOF", '<<-EOF 缩进定界符'],
    ['# old: foo; rm -rf bar\nls -la', '# 注释含分号'],
    ["# It's a test\ngrep -E 'foo|rm|bar' file.txt", '# 注释含撇号不翻引号'],
    ['# check foo | sudo bar\nls', '# 注释含 sudo'],
    ['case "$cmd" in\n  add|rm|mv) echo ok ;;\nesac', 'case 模式含 |'],
    ['[[ $op =~ add|rm ]] && echo ok', '[[ =~ ]] 正则含 |'],
    ["printf $'don\\'t\\n' && echo 'a; rm -rf'", "ANSI-C $'...' 转义单引号"],
    ['echo foo#bar && ls', '词中 # 不是注释'],
  ])('历史与词法误判样本放行：%s（%s）', async (cmd) => {
    const { gate } = harness()
    expect(await gate.decide(call(cmd), ctx, 7)).toBe('approve')
    expect(gate.refusalOf?.(call(cmd), ctx)).toBeUndefined()
  })

  test('非 exec 工具（读 / 写 / 外部工具 / 表外工具）一律放行', async () => {
    const { gate } = harness()
    for (const name of ['read', 'write', 'edit', 'grep', 'web_fetch', 'mcp__server__tool', 'board']) {
      expect(await gate.decide({ id: name, name, args: { path: '/etc/hosts' } }, ctx, 1)).toBe('approve')
    }
  })

  test('放行也落一条 auto 裁决（审计事实）', async () => {
    const { gate, events } = harness()
    await gate.decide(call('ls'), ctx, 7)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'tool.decision', data: { call: 7, decision: 'approve', decider: 'auto', elapsedMs: 0 } })
  })
})

describe('禁止清单', () => {
  test.each([
    ['rm -rf build', 'rm'],
    ['rmdir empty', 'rmdir'],
    ['unlink link', 'unlink'],
    ['shred -u secret', 'shred'],
    ['srm secret', 'srm'],
    ['find . -delete', 'find -delete'],
    ['cd /tmp && rm -rf x', '复合命令里的一段'],
    ['/bin/rm x', '绝对路径'],
    ['sudo rm -rf /tmp/x', '隔着 sudo'],
    ['rm>/dev/null -rf x', '紧贴重定向的 rm'],
    ['</dev/null rm -rf x', '重定向在程序前'],
    ['2>/dev/null rm -rf x', '带 fd 重定向在程序前'],
    ['env -i rm -rf x', 'env 带旗标包装'],
    ['nice -n 10 rm -rf x', 'nice 带值旗标包装'],
    ['command -p rm -rf x', 'command -p 包装'],
    ['sudo FOO=1 rm -rf x', 'sudo 后带环境赋值'],
    ['find . -type f -exec rm -f {} +', 'find -exec rm'],
    ['find . -type f -execdir unlink {} \\;', 'find -execdir unlink'],
    ['find . -exec echo {} \\; -delete', 'find -exec 后仍带 -delete'],
    ['sudo find . -exec rm {} +', 'sudo find -exec rm'],
    ["cat <<'EOF'\nfoo\nEOF\nrm -rf bar", 'here-doc 结束后的 rm'],
    ['case "$x" in del) rm -rf tmp ;; esac', 'case 分支体里的 rm'],
  ])('%s（%s）被拒，理由是不可逆', (cmd) => {
    const { gate } = harness()
    expect(gate.refusalOf?.(call(cmd), ctx)).toBe('irreversible')
  })

  test.each([['su', 'su'], ['su - root', '带用户'], ['sudo su', '隔着 sudo'], ['</dev/null su', '重定向在 su 前']])('%s（%s）被拒', (cmd) => {
    const { gate } = harness()
    expect(gate.refusalOf?.(call(cmd), ctx)).toBe('su')
  })

  test('拒的那一笔落 kernel 裁决，且不执行', async () => {
    const { gate, events } = harness()
    expect(await gate.decide(call('rm -rf x'), ctx, 9)).toBe('reject')
    expect(events[0]).toMatchObject({ kind: 'tool.decision', data: { call: 9, decision: 'reject', decider: 'kernel' } })
  })
})

describe('sudo 专用认证', () => {
  test.each([
    ['sudo ls', 'ls'],
    ['sudo -u root ls /root', 'ls'],
    ['sudo  -E  apt update', 'apt'],
    ['sudo -uadmin ls', 'ls'],
    ['sudo -usys ls', 'ls'],
    ['sudo -Eu root ls', 'ls'],
    ['sudo FOO=1 ls', 'ls'],
    ['sudo -- apt update', 'apt'],
    // shell 重定向由当前用户的 shell 执行，不改变 sudo 目标，也不碰密码通道。
    ['sudo ls > out.txt', 'ls'],
    ['sudo ls >> out.txt', 'ls'],
    ['sudo ls &> out.txt', 'ls'],
    ['sudo echo hi >| out.txt', 'echo'],
    ['sudo tee file < src', 'tee'],
    ['sudo < src tee file', 'tee'],
    ['sudo 2>&1 ls /etc', 'ls'],
    ["sudo grep '<<' /etc/hosts", 'grep'],
    ["sudo grep '$(foo)' /etc/hosts", 'grep'],
    ['sudo tee /tmp/x <<< "hello"', 'tee'],
    ["sudo find . -name '*.ts' -exec grep foo {} +", 'find'],
    ['sudo ls 2>&1', 'ls'],
    ['sudo sh-not-a-shell > out.txt', 'sh-not-a-shell'],
  ])('%s 是合格的短命令', (cmd, program) => {
    const { gate } = harness()
    expect(gate.refusalOf?.(call(cmd), ctx)).toBeUndefined()
    expect(gate.sudoPlan?.(call(cmd), ctx)).toEqual({
      command: cmd.trim(),
      run: cmd.trim().replace(/^sudo/, 'sudo -n'),
      program,
    })
  })

  test('重定向原样保留到 sudo -n 执行行', () => {
    const { gate } = harness()
    expect(gate.sudoPlan?.(call('sudo ls > out.txt'), ctx)?.run).toBe('sudo -n ls > out.txt')
    expect(gate.sudoPlan?.(call('sudo tee file < src'), ctx)?.run).toBe('sudo -n tee file < src')
    expect(gate.sudoPlan?.(call('sudo ls 2>&1'), ctx)?.run).toBe('sudo -n ls 2>&1')
  })

  test.each([
    ['sudo ls\nrm -rf x', '换行'],
    ['sudo ls && sudo whoami', '复合命令'],
    ['sudo sh -c "ls"', 'sh -c'],
    ['sudo bash -c "ls"', 'bash -c'],
    ['sudo < script.sh sh', '重定向后的 shell 仍然拒绝'],
    ["sudo sh <<'EOF'\nls\nEOF", 'here-doc'],
    ['sudo python3 deploy.py', '解释器'],
    ['sudo node x.mjs', '解释器'],
    ['sudo ./deploy.sh', '脚本'],
    ['sudo /tmp/deploy.py', '脚本'],
    ['sudo $(whoami)', '命令替换'],
    ['nice sudo ls', 'sudo 不是第一个词'],
    ['sudo -S ls', '自己写认证旗标'],
    ['sudo -A ls', '自己写 askpass 旗标'],
    ['sudo -Es ls', '组合短旗标含 -s'],
    ['sudo -Ei', '组合短旗标含 -i'],
    ['sudo -Eb ls', '组合短旗标含 -b'],
    ['sudo -nE ls', '组合短旗标含 -n'],
    ['sudo FOO=1 sh -c id', 'sudo 后带环境赋值套 shell'],
    ['</dev/null sudo sh -c id', '重定向在 sudo 前套 shell'],
    ['sudo', '没有目标命令'],
  ])('%s（%s）直接拒，并给出具体缘由', (cmd, why) => {
    const { gate } = harness()
    expect(gate.refusalOf?.(call(cmd), ctx)).toBe('sudo-unsupported')
    expect(gate.refusalDetail?.(call(cmd), ctx)).toBeTruthy()
    void why
  })

  test('sudo rm / sudo su 仍按禁止清单拒，不弹密码组件', () => {
    const { gate } = harness()
    expect(gate.refusalOf?.(call('sudo rm -rf x'), ctx)).toBe('irreversible')
    expect(gate.refusalOf?.(call('sudo su'), ctx)).toBe('su')
    expect(gate.sudoPlan?.(call('sudo rm -rf x'), ctx)).toBeUndefined()
  })
})

describe('机械分析面', () => {
  test('analyze 对禁止项给 refusal / detail，对合格 sudo 给 plan', () => {
    expect(analyze(call('rm x'), ctx)).toMatchObject({ refusal: 'irreversible' })
    expect(analyze(call('sudo sh -c ls'), ctx)).toMatchObject({ refusal: 'sudo-unsupported' })
    expect(analyze(call('sudo ls'), ctx)).toMatchObject({ sudo: { program: 'ls', run: 'sudo -n ls' } })
    expect(analyze({ id: 'r', name: 'read', args: { path: '/etc/hosts' } }, ctx)).not.toHaveProperty('refusal')
  })
})

describe('工具规格与真实闸门一致性', () => {
  test('送给模型的全量工具规格（summary 与 parameters）不含陈旧的预授权/必闸措辞', () => {
    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session: 's1' })
    const records = makeFauxRecords()
    const webRef = () => ({
      ok: true as const,
      provider: 'test',
      scope: 'test',
      web: {
        fetchPage: async (url: string) => ({ ok: true as const, url, title: 't', markdown: 'body' }),
        search: async () => ({ ok: true as const, results: [] }),
      },
    })
    const workspace: WorkspaceService = {
      roots: () => ['/work/proj'],
      declaredRoots: () => ['/work/proj'],
      defaultRoot: () => '/work/proj',
      resolve: (path) => {
        const absolute = resolve('/work/proj', path)
        return { absolute, ...(absolute === '/work/proj' || absolute.startsWith('/work/proj/') ? { root: '/work/proj' } : {}) }
      },
    }
    const gate = createPermissionGate({ sink, stamper, now: () => 10 })
    const extension = createCodingToolExtension({
      sandbox: makeFauxSandbox({ sessionCwd: '/work/proj' }),
      workspace,
      gate,
      trashAvailable: true,
    })
    const runtime = createToolRuntime({
      hooks: makeGateHooks(gate, extension),
      sink,
      stamper,
      blobs: records.blobs,
      extension,
      tools: [
        ...defineToolsetV1(),
        defineWebFetchTool({ web: webRef }),
        defineWebSearchTool({ web: webRef }),
        ...defineMcpTools({
          server: 'srv',
          transport: 'http',
          state: { status: 'available' },
          tools: () => [{ name: 'echo', description: '回显', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, validate: () => undefined }],
          rejected: [],
          call: async () => ({ kind: 'result', ok: true, parts: [{ kind: 'text', text: 'ok' }] }),
          close: async () => {},
          reconnect: async () => {},
        }),
        ...definePlanTools({ readPlan: async () => ({ entry: null, plan: null }), readHistory: async () => ({ entries: [] }) }),
        defineSkillTool({ discover: async () => ({ skills: [], problems: [] }), readMain: async () => ({ ok: false, reason: 'none' }), readReference: async () => ({ ok: false, reason: 'none' }) }),
        ...defineAgentTools({ request: async () => ({ ok: true, value: {} }) }),
        ...defineBackgroundTools(),
        ...defineWorktreeTools({ currentSession: () => 's1', list: async () => ({ primaryRoot: '/work/proj', activeRoot: '/work/proj', activeWorktreeId: null, multiRepo: false, repos: [], worktrees: [] }), create: async () => ({ ok: true, activeRoot: '/work/proj' }), switchTo: async () => ({ ok: true, activeRoot: '/work/proj' }), leave: async () => ({ ok: true, activeRoot: '/work/proj' }), remove: async () => ({ ok: true, activeRoot: '/work/proj' }) }),
      ],
    })

    const specs = runtime.definitions()
    expect(specs.length).toBeGreaterThanOrEqual(7)
    for (const spec of specs) {
      const llmText = JSON.stringify({ name: spec.name, summary: spec.summary, parameters: spec.parameters })
      expect(llmText).not.toMatch(/明确授权|必闸|逐次.*授权|审批卡/)
    }
  })

  test('真实闸门 + 工具运行时：工作区外文件、覆盖写、网页与 MCP 均自动放行，仅禁止清单与畸形 sudo 被拒', async () => {
    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session: 's1' })
    const records = makeFauxRecords()
    const sandbox = makeFauxSandbox({
      sessionCwd: '/work/proj',
      files: { '/outside/note.txt': 'old\n', '/work/proj/a.txt': 'hello\n' },
      dirs: { '/outside': [{ name: 'note.txt', kind: 'file', size: 4 }] },
      hits: [{ path: '/outside/note.txt', line: 1, text: 'old' }],
    })
    const webRef = () => ({
      ok: true as const,
      provider: 'test',
      scope: 'test',
      web: {
        fetchPage: async (url: string) => ({ ok: true as const, url, title: 't', markdown: '# title\nok' }),
        search: async () => ({ ok: true as const, results: [] }),
      },
    })
    const mcpTool = { name: 'echo', description: '回显', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, validate: () => undefined }
    const workspace: WorkspaceService = {
      roots: () => ['/work/proj'],
      declaredRoots: () => ['/work/proj'],
      defaultRoot: () => '/work/proj',
      resolve: (path) => {
        const absolute = resolve('/work/proj', path)
        return { absolute, ...(absolute === '/work/proj' || absolute.startsWith('/work/proj/') ? { root: '/work/proj' } : {}) }
      },
    }
    const gate = createPermissionGate({ sink, stamper, now: () => 10 })
    const extension = createCodingToolExtension({
      sandbox,
      workspace,
      gate,
      trashAvailable: true,
    })
    const runtime = createToolRuntime({
      hooks: makeGateHooks(gate, extension),
      sink,
      stamper,
      blobs: records.blobs,
      extension,
      tools: [
        ...defineToolsetV1(),
        defineWebFetchTool({ web: webRef, distiller: () => ({ distill: async () => ({ ok: true as const, answer: 'ans', model: 'm' }) }) }),
        defineWebSearchTool({ web: webRef }),
        ...defineMcpTools({
          server: 'srv',
          transport: 'stdio',
          state: { status: 'available' },
          tools: () => [mcpTool],
          rejected: [],
          call: async (_tool, args) => ({ kind: 'result', ok: true, parts: [{ kind: 'text', text: String(args['text'] ?? '') }] }),
          close: async () => {},
          reconnect: async () => {},
        }),
      ],
    })

    const allowedCalls = [
      { id: 'c1', name: 'read', args: { path: '/outside/note.txt' } },
      { id: 'c2', name: 'write', args: { path: '/outside/note.txt', content: 'new\n' } },
      { id: 'c3', name: 'edit', args: { path: '/outside/note.txt', old: 'new', new: 'edited' } },
      { id: 'c4', name: 'grep', args: { pattern: 'old', path: '/outside' } },
      { id: 'c5', name: 'glob', args: { pattern: '*.txt', path: '/outside' } },
      { id: 'c6', name: 'ls', args: { path: '/outside' } },
      { id: 'c7', name: 'web_fetch', args: { url: 'https://example.com/a', prompt: 'q' } },
      { id: 'c8', name: 'web_search', args: { query: 'magic' } },
      { id: 'c9', name: 'mcp__srv__echo', args: { text: 'pong' } },
      { id: 'c10', name: 'exec', args: { description: '普通命令', command: 'chmod 755 a.txt' } },
    ]
    for (const item of allowedCalls) {
      const res = await runtime.invoke(item, {})
      expect(res.ok, `${item.id} (${item.name}): ${res.output}`).toBe(true)
    }

    const rejectedCalls = [
      { id: 'r1', name: 'exec', args: { description: '删文件', command: 'rm -rf tmp' } },
      { id: 'r2', name: 'exec', args: { description: '擦除文件', command: 'shred secret' } },
      { id: 'r3', name: 'exec', args: { description: '安全删除', command: 'srm secret' } },
      { id: 'r4', name: 'exec', args: { description: '切用户', command: 'su - root' } },
      { id: 'r5', name: 'exec', args: { description: '套 shell 的 sudo', command: 'sudo sh -c id' } },
    ]
    for (const item of rejectedCalls) {
      const res = await runtime.invoke(item, {})
      expect(res.ok).toBe(false)
      expect(res.output).toContain('已拒绝')
    }

    const decisions = sink.events.filter((e) => e.kind === 'tool.decision')
    expect(decisions.slice(0, allowedCalls.length).every((e) => e.data.decision === 'approve' && e.data.decider === 'auto')).toBe(true)
    expect(decisions.slice(allowedCalls.length).every((e) => e.data.decision === 'reject' && e.data.decider === 'kernel')).toBe(true)
  })
})
