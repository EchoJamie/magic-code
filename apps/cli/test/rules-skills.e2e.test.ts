import { expect, test } from 'bun:test'
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startResidentHost } from './resident-host-fixture.ts'
import { readDatabase } from './support.ts'
import { removeDir, tempDir } from './tmp.ts'
import { createSandbox, createUiSession, startFixture, type UiSession } from './ui/index.ts'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..')
const SHIPPED_SKILLS_DIR = join(REPO_ROOT, 'skills')

test('真实 CLI↔Engine 会话加载项目规约（AGENTS.md / .magic/rules）与自带/用户技能并在模型请求生效', async () => {
  const runs = tempDir('magic-rules-skills-e2e-')
  const fixture = startFixture({
    turns: [
      { kind: 'tool', name: 'read', args: { path: 'src/app.ts' } },
      { kind: 'tool', name: 'skill', args: { name: 'magic-docs', relative: 'references/tools-and-commands.md' } },
      { kind: 'text', text: '规约与技能均已加载并读取完毕。' },
    ],
  })
  const sandbox = createSandbox({ baseURL: fixture.baseURL })
  let host: Awaited<ReturnType<typeof startResidentHost>> | undefined
  let ui: UiSession | undefined

  try {
    // 1. 写入仓库根 AGENTS.md、常驻与路径限定 rules，以及源码文件
    mkdirSync(join(sandbox.workspace, '.magic/rules'), { recursive: true })
    mkdirSync(join(sandbox.workspace, 'src'), { recursive: true })
    writeFileSync(join(sandbox.workspace, 'AGENTS.md'), 'ROOT_RULE_SENTINEL_901\n', 'utf8')
    writeFileSync(join(sandbox.workspace, '.magic/rules/always.md'), 'ALWAYS_RULE_SENTINEL_902\n', 'utf8')
    writeFileSync(
      join(sandbox.workspace, '.magic/rules/scoped.md'),
      '---\npaths:\n  - "src/**"\n---\nSCOPED_RULE_SENTINEL_903\n',
      'utf8',
    )
    writeFileSync(join(sandbox.workspace, 'src/app.ts'), 'export const appSentinel = 1\n', 'utf8')

    // 2. 安装随装技能 + 用户自定义技能到沙箱 magicBase/skills
    const skillsBase = join(sandbox.home, '.magic', 'skills')
    mkdirSync(skillsBase, { recursive: true })
    for (const name of ['create-skills', 'magic-docs', 'swarm']) {
      cpSync(join(SHIPPED_SKILLS_DIR, name), join(skillsBase, name), { recursive: true })
    }
    mkdirSync(join(skillsBase, 'my-custom-guide'), { recursive: true })
    writeFileSync(
      join(skillsBase, 'my-custom-guide', 'SKILL.md'),
      '---\nname: my-custom-guide\ndescription: USER_CUSTOM_SKILL_SENTINEL_904\n---\n\nCustom guide body.\n',
      'utf8',
    )

    host = await startResidentHost(sandbox, join(runs, 'host'))
    ui = await createUiSession({ label: 'rules-skills', artifacts: runs, sandbox, fixture })

    await ui.send('读一下 src/app.ts 并查看内置手册工具列表', { until: { text: '读一下 src/app.ts' } })
    await ui.key('enter')
    await ui.wait({ text: '规约与技能均已加载并读取完毕。' }, { timeoutMs: 30_000 })
    await ui.wait({ text: '● Ready' }, { timeoutMs: 30_000 })

    const reqs = fixture.requests()
    expect(reqs).toHaveLength(3)

    // 首轮即带入根/常驻规约 + 全部自带与用户技能摘要，未激活目录限定规约
    const firstReq = JSON.stringify(reqs[0]!.body)
    expect(firstReq).toContain('ROOT_RULE_SENTINEL_901')
    expect(firstReq).toContain('ALWAYS_RULE_SENTINEL_902')
    expect(firstReq).not.toContain('SCOPED_RULE_SENTINEL_903')
    expect(firstReq).toContain('create-skills')
    expect(firstReq).toContain('magic-docs')
    expect(firstReq).toContain('swarm')
    expect(firstReq).toContain('USER_CUSTOM_SKILL_SENTINEL_904')

    // 读取 src/app.ts 后激活目录限定规约；调用 skill 后回填参考文档内容
    const thirdReq = JSON.stringify(reqs[2]!.body)
    expect(thirdReq).toContain('SCOPED_RULE_SENTINEL_903')
    expect(thirdReq).toContain('history_read')

    const db = readDatabase(join(sandbox.dataDir, 'records.db'))
    try {
      expect(db.entries.some((e) => e.kind === 'tool-call' && (e.payload ?? '').includes('magic-docs'))).toBe(true)
      expect(db.entries.some((e) => e.kind === 'tool-result')).toBe(true)
    } finally {
      db.close()
    }

    await ui.quit()
    await ui.close({ graceMs: 8_000 })
    ui = undefined
  } finally {
    await ui?.close().catch(() => {})
    await host?.close().catch(() => {})
    await fixture.stop()
    await sandbox.dispose()
    removeDir(runs)
  }
}, 90_000)
