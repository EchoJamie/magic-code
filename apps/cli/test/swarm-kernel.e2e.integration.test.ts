/**
 * Built-in `swarm` Skill & A2 Coordinator/Board Kernel End-to-End Integration Test.
 *
 * Exercises real manager + socket IPC + multi-executor + controlled HTTP server:
 * 1) `syncShippedSkills` & skill discovery (`skills/swarm/SKILL.md` + `references/verifier.md`),
 *    `/swarm` invocation with zero TUI slash-command collision;
 * 2) Coordinator `board(tasks)` DAG + `agent(spawn)` with real git `worktree` isolation &
 *    configured `agentRoles` (`verifier`, `readonly: true`);
 * 3) Worker startup minimal board protocol, `#seq` citation + `@coordinator` wakeup,
 *    warm `waiting` reuse & in-place `agent(model)` switch preserving conversation context;
 * 4) `agent(stop)` preserving unmerged worktree files on disk;
 * 5) Strict Board purity: upstream worker 429 error updates `lastError` / collaboration alerts
 *    without injecting system errors into `board_messages`.
 */
import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMMANDS } from '@magic/shell'
import { syncShippedSkills } from '@magic/engine'
import { READONLY_WORKER_TOOL_NAMES } from '@magic/contracts'
import { createSkills, createWorkspaceService } from '@magic/resources'
import { collaborationRuntime, latch, requestText } from './run-work-coordination-fixture.ts'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..')
const SHIPPED_SKILLS_DIR = join(REPO_ROOT, 'skills')

async function gitCmd(cwd: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed (${code}): ${stderr || stdout}`)
  return stdout.trim()
}

async function initGitWorkspace(dir: string): Promise<void> {
  await gitCmd(dir, ['init', '-b', 'main'])
  await gitCmd(dir, ['config', 'user.email', 'swarm-e2e@magic.local'])
  await gitCmd(dir, ['config', 'user.name', 'Swarm E2E'])
  writeFileSync(join(dir, 'README.md'), 'root workspace\n', 'utf8')
  await gitCmd(dir, ['add', '-A'])
  await gitCmd(dir, ['commit', '-m', 'init workspace'])
}

function toolNamesOf(call: { readonly body: Record<string, unknown> }): readonly string[] {
  const tools = (call.body['tools'] as readonly { function?: { name?: string } }[] | undefined) ?? []
  return tools.map(t => t.function?.name ?? '')
}

test('内置 swarm 技能与 /swarm 入口、worktree 隔离、agentRoles、原位换模与安全停止端到端闭环', async () => {
  // 0. 校验 /swarm 不与 TUI 内置命令冲突，且随装 SKILL.md 尺寸符合规范
  expect(COMMANDS.some(cmd => cmd.name === '/swarm')).toBe(false)
  const rawSkill = readFileSync(join(SHIPPED_SKILLS_DIR, 'swarm', 'SKILL.md'), 'utf8')
  const parts = rawSkill.split(/^---\s*$/m)
  expect(parts.length).toBeGreaterThanOrEqual(3)
  const frontmatter = parts[1]!
  const body = parts.slice(2).join('---').trim()
  const descMatch = frontmatter.match(/^description:\s*(.+)$/m)
  expect(frontmatter).toContain('name: swarm')
  expect(frontmatter).toContain('disable-model-invocation: false')
  expect(descMatch?.[1]?.trim().length ?? 0).toBeLessThanOrEqual(1024)
  expect(body.length).toBeLessThanOrEqual(20_000)

  const coordinatorTurn = { value: 0 }
  const implTurn = { value: 0 }
  const verifierTurn = { value: 0 }
  const implSettledGate = latch()

  let f!: Awaited<ReturnType<typeof collaborationRuntime>>
  f = await collaborationRuntime('swarm-kernel-e2e', async call => {
    const reqText = requestText(call)

    if (reqText.includes('协作 Board 协议（worker: @impl-worker）')) {
      const turn = implTurn.value++
      if (turn === 0) {
        expect(reqText).toContain('隔离工作树：')
        expect(reqText).toContain('t-impl')
        expect(reqText).toContain('在隔离 worktree 新建 impl-result.txt')
        expect(reqText).not.toContain('USER_PRIVATE_SECRET_991')
        return { tool: 'write', args: { path: 'impl-result.txt', content: 'WT_ARTIFACT_CONTENT_V1' } }
      }
      if (turn === 1) {
        return { tool: 'board', args: { action: 'post', content: '@coordinator [done] 参见 #1 已在 worktree 产出 impl-result.txt (WT_ARTIFACT_CONTENT_V1)' } }
      }
      if (turn === 2) {
        return { text: 'impl-worker 第一阶段已收尾，进入 waiting。' }
      }
      if (turn === 3) {
        // 原位换模后再次被唤醒：模型已是 arcane (descendant-model)，完整保留上轮上下文！
        expect(call.model).toBe('descendant-model')
        expect(reqText).toContain('impl-result.txt')
        expect(reqText).toContain('WT_ARTIFACT_CONTENT_V1')
        expect(reqText).toContain('CONTEXT_CHECK_99')
        return { tool: 'board', args: { action: 'post', content: '@coordinator [done] 参见 #3 已按 arcane 上下文延续复核完成' } }
      }
      return { text: 'impl-worker 复核结束。' }
    }

    if (reqText.includes('协作 Board 协议（worker: @verifier）')) {
      const turn = verifierTurn.value++
      if (turn === 0) {
        // 消费用户配置 agentRoles.verifier：角色指令、arcane 模型、readonly 严格裁剪写入工具
        expect(call.model).toBe('descendant-model')
        expect(reqText).toContain('ROLE_VERIFIER_E2E_INSTR')
        expect(reqText).toContain('只读模式：')
        const names = toolNamesOf(call)
        expect(names).toContain('read')
        expect(names).toContain('grep')
        expect(names).toContain('board')
        for (const forbidden of ['write', 'edit', 'exec', 'agent', 'background', 'background_stop', 'background_wait']) {
          expect(names).not.toContain(forbidden)
        }
        expect(READONLY_WORKER_TOOL_NAMES).toContain('read')
        expect(READONLY_WORKER_TOOL_NAMES).toContain('worktree')
        return { tool: 'board', args: { action: 'read', since: 0 } }
      }
      if (turn === 1) {
        expect(reqText).toContain('WT_ARTIFACT_CONTENT_V1')
        return { tool: 'board', args: { action: 'post', content: '@coordinator [done] 参见 #2 verifier 只读核验通过' } }
      }
      return { text: 'verifier 已完成核验并进入 waiting。' }
    }

    // Coordinator 回合
    const turn = coordinatorTurn.value++
    if (turn === 0) {
      expect(call.model).toBe('entry-model')
      const coordTools = toolNamesOf(call)
      expect(coordTools).toHaveLength(16)
      expect(coordTools).toContain('background')
      expect(coordTools).toContain('worktree')
      expect(coordTools).toContain('web_fetch')
      expect(coordTools).toContain('web_search')
      // /swarm 入口真实注入了随装 swarm SKILL.md，且允许继续读取 references/verifier.md
      expect(reqText).toContain('多智能体协同编排（Swarm Coordinator）')
      return { tool: 'skill', args: { name: 'swarm', relative: 'references/verifier.md' } }
    }
    if (turn === 1) {
      expect(reqText).toContain('独立只读验证指南')
      return {
        tool: 'board',
        args: {
          action: 'tasks',
          op: 'create',
          tasks: [
            { id: 't-impl', title: 'worktree 实现产出', dependsOn: [] },
            { id: 't-verify', title: '独立只读核验', dependsOn: ['t-impl'] },
          ],
        },
      }
    }
    if (turn === 2) {
      return {
        tool: 'agent',
        args: {
          action: 'spawn',
          name: 'impl-worker',
          workspace: 'worktree',
          taskId: 't-impl',
          model: { choice: 'spell' },
          brief: '在隔离 worktree 新建 impl-result.txt 写入 WT_ARTIFACT_CONTENT_V1，完成后 @coordinator [done] 回报。',
        },
      }
    }
    if (turn === 3) {
      return { text: '已建看板并派发 @impl-worker（隔离 worktree），等待汇报。' }
    }
    if (turn === 4) {
      expect(reqText).toContain('WT_ARTIFACT_CONTENT_V1')
      return { tool: 'board', args: { action: 'tasks', op: 'update', task: { id: 't-impl', status: 'done' } } }
    }
    if (turn === 5) {
      return {
        tool: 'agent',
        args: {
          action: 'spawn',
          name: 'verifier',
          role: 'verifier',
          readonly: true,
          taskId: 't-verify',
          brief: '读取看板前序交付并只读核验实现结果，完成后 @coordinator [done] 回报。',
        },
      }
    }
    if (turn === 6) {
      return { text: '已将 t-impl 标记 done 并派发只读 @verifier，等待核验结果。' }
    }
    if (turn === 7) {
      expect(reqText).toContain('verifier 只读核验通过')
      await implSettledGate.promise
      await f.wait('等待 impl-worker 进入 waiting', () => f.members().find(m => m.name === 'impl-worker')?.state === 'waiting')
      return { tool: 'agent', args: { action: 'model', name: 'impl-worker', model: { choice: 'arcane' } } }
    }
    if (turn === 8) {
      return { tool: 'board', args: { action: 'post', content: '@impl-worker 参见 #3 已为你切换 arcane，请按既有上下文复核 CONTEXT_CHECK_99 后回报。' } }
    }
    if (turn === 9) {
      return { text: '已原位切换 @impl-worker 模型并唤醒复核。' }
    }
    if (turn === 10) {
      expect(reqText).toContain('arcane 上下文延续复核完成')
      return { tool: 'board', args: { action: 'tasks', op: 'update', task: { id: 't-verify', status: 'done' } } }
    }
    if (turn === 11) {
      return { tool: 'agent', args: { action: 'status' } }
    }
    if (turn === 12) {
      return { tool: 'agent', args: { action: 'stop' } }
    }
    return { text: '全流程协同已完成，已停止 worker 并完整保留 worktree 产物。' }
  })

  try {
    // 1. 准备真实 git 仓库、写入 agentRoles、同步随装 swarm 技能到沙箱 magicBase
    await initGitWorkspace(f.workspace)
    syncShippedSkills(SHIPPED_SKILLS_DIR, f.magic.base)
    const configPath = join(f.magic.base, 'config.json')
    const currentConfig = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
    writeFileSync(configPath, JSON.stringify({
      ...currentConfig,
      agentRoles: {
        verifier: {
          name: '独立核验者',
          instructions: 'ROLE_VERIFIER_E2E_INSTR：只读复核实现交付，不修改任何文件。',
          tools: ['read', 'grep', 'board'],
          model: { choice: 'arcane' },
        },
      },
    }))

    // 验证 skills 发现能直接检出随装 swarm 与 references/verifier.md
    const skillsApi = createSkills({
      magicBase: f.magic.base,
      home: f.root,
      workspace: createWorkspaceService({ roots: [f.workspace] }),
      sources: [],
    })
    const catalog = await skillsApi.discover()
    const discoveredSwarm = catalog.skills.find(s => s.name === 'swarm')
    expect(discoveredSwarm).toBeDefined()
    expect(discoveredSwarm?.disableModelInvocation).not.toBe(true)
    const refLoaded = await skillsApi.readReference('swarm', discoveredSwarm!.path, 'references/verifier.md')
    expect(refLoaded.ok).toBe(true)

    // 2. 通过 TUI 真实查询 skills 并触发 /swarm 提交
    f.client.send({ type: 'skills.list' })
    await f.wait('shell 收到包含 swarm 的技能目录', () => f.shell.getView().skills?.skills.some(s => s.name === 'swarm') === true)

    // 放开 impl-worker 结算门，使 coordinator 回合 7 可观察到 waiting 状态
    implSettledGate.release()

    f.shell.key({ kind: 'paste', text: '/swarm 请按规范调度实现并复核。USER_PRIVATE_SECRET_991' })
    f.shell.key({ kind: 'enter' })

    await f.wait('swarm 闭环跑完并已安全停止全部 worker', () => {
      const members = f.members()
      const impl = members.find(m => m.name === 'impl-worker')
      const verifier = members.find(m => m.name === 'verifier')
      return impl?.state === 'stopped' &&
        verifier?.state === 'stopped' &&
        coordinatorTurn.value >= 14 &&
        f.manager.runs().every(r => r.state === 'idle')
    }, 30_000)

    expect(JSON.stringify(f.events.filter(e => e.kind === 'tool.result'))).toContain('Board #1')

    const members = f.members()
    const impl = members.find(m => m.name === 'impl-worker')!
    const verifier = members.find(m => m.name === 'verifier')!
    expect(impl.workspaceMode).toBe('worktree')
    expect(impl.worktreePath).toBeDefined()
    expect(impl.worktreePath).not.toBe(f.workspace)
    expect(impl.model?.choice).toBe('arcane')
    expect(impl.model?.model).toBe('descendant-model')

    expect(verifier.role).toBe('verifier')
    expect(verifier.readonly).toBe(true)
    expect(verifier.model?.choice).toBe('arcane')
    expect(verifier.model?.model).toBe('descendant-model')

    // agent(stop) 绝不隐式删除未合入 worktree，且主工作区未被污染
    expect(existsSync(impl.worktreePath!)).toBe(true)
    expect(readFileSync(join(impl.worktreePath!, 'impl-result.txt'), 'utf8')).toBe('WT_ARTIFACT_CONTENT_V1')
    expect(existsSync(join(f.workspace, 'impl-result.txt'))).toBe(false)

    // 看板任务与消息流准确无系统错误污染
    const tasks = f.tasks()
    expect(tasks.find(t => t.id === 't-impl')?.status).toBe('done')
    expect(tasks.find(t => t.id === 't-verify')?.status).toBe('done')
    const msgs = f.messages()
    expect(msgs.length).toBeGreaterThanOrEqual(4)
    expect(msgs.every(m => !m.content.includes('429') && !m.content.includes('异常'))).toBe(true)
    expect(f.errors).toEqual([])
  } finally {
    implSettledGate.release()
    await f.close()
  }
}, 35_000)

test('Board 纯洁性端到端：worker 上游 429 仅落 lastError 与协作视图/通知，board_messages 零系统错误', async () => {
  const f = await collaborationRuntime('swarm-board-purity-429', call => {
    if (call.model === 'entry-model') {
      if (call.index === 0) {
        return {
          tool: 'agent',
          args: {
            action: 'spawn',
            name: 'scout',
            readonly: true,
            model: { choice: 'spell' },
            brief: '只读排查仓库状况后 @coordinator [done] 回报',
          },
        }
      }
      return { text: '已派生 @scout，等待结果或状态告警。' }
    }
    return { text: 'rate limited', httpStatus: 429 }
  })

  try {
    f.shell.key({ kind: 'paste', text: '启动只读侦察并验证异常不进看板' })
    f.shell.key({ kind: 'enter' })

    await f.wait('worker 429 错误写入 lastError 并推送到协作视图', () =>
      Boolean(f.member()?.lastError) &&
      f.events.some(e => e.kind === 'collaboration.view' && e.data.members.some(m => m.member.name === 'scout' && m.member.lastError !== undefined)),
    )

    const scout = f.member()!
    expect(scout.lastError).toBeDefined()
    expect(f.messages()).toHaveLength(1)
    expect(f.messages()[0]?.sender).toBe('coordinator')
  } finally {
    await f.close()
  }
}, 20_000)
