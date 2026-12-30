import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { syncShippedSkills } from '../apps/engine/src/component-install.ts'
import { createSkills, renderSkillsBlock } from '../packages/agent-core/src/index.ts'
import { COMMANDS } from '../packages/tui/src/index.ts'

const REPO_ROOT = join(import.meta.dir, '..')
const SHIPPED_SKILLS_DIR = join(REPO_ROOT, 'skills')
const EXPECTED_SHIPPED = ['create-skills', 'insights', 'magic-docs', 'swarm'] as const
const EXPECTED_DISABLE_MODEL_INVOCATION: Readonly<Record<(typeof EXPECTED_SHIPPED)[number], boolean>> = {
  'create-skills': false,
  insights: true,
  'magic-docs': false,
  swarm: false,
}

const EXPECTED_BUILTIN_TOOLS = [
  'exec',
  'read',
  'write',
  'edit',
  'grep',
  'glob',
  'ls',
  'web_fetch',
  'web_search',
  'skill',
  'plan',
  'history_read',
  'agent',
  'board',
  'background',
  'worktree',
  'schedule',
] as const

const RETIRED_IDENTIFIERS = [
  'knowledge_read',
  'knowledge_write',
  'knowledge_search',
  'knowledge_',
  'source_read',
  'work_graph',
  'deliver_work',
  'respond_task',
  'consult_arcane',
  'plan_read',
  'plan_update',
  'background_stop',
  'background_wait',
  'worktree_list',
  'worktree_create',
  'worktree_switch',
  'worktree_leave',
  'worktree_remove',
  '/goal clear',
  '/mcp reconnect',
  '--check',
  '--script',
  '--settings',
  '--open-request',
] as const

const INTERNAL_LEAKS = [
  'packages/',
  'apps/',
  'scripts/macos/',
  'scripts/test-',
  '.swift',
  'resolveAgentProfile',
  'createSkills',
  'syncShippedSkills',
  'loadConfig',
  'READONLY_WORKER_TOOL_NAMES',
  'COORDINATOR_ONLY_TOOL_NAMES',
] as const

function collectMarkdownFiles(dir: string, baseDir = dir): readonly string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(full, baseDir))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(relative(baseDir, full).replaceAll('\\', '/'))
    }
  }
  return files.sort()
}

describe('shipped skills (`skills/`)', () => {
  test('syncShippedSkills 同步全部随装技能并完整保留用户自定义技能', async () => {
    const shippedDirs = readdirSync(SHIPPED_SKILLS_DIR, { withFileTypes: true })
      .filter(entry => !entry.name.startsWith('.') && entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    expect(shippedDirs).toEqual([...EXPECTED_SHIPPED])

    const root = realpathSync(mkdtempSync('/tmp/magic-shipped-skills-'))
    try {
      const home = join(root, 'home')
      const magicBase = join(home, '.magic')
      const workspaceDir = join(root, 'workspace')
      const userCustomDir = join(magicBase, 'skills', 'my-custom-skill')
      const staleFile = join(magicBase, 'skills', 'magic-docs', 'references', 'stale-old-doc.md')

      mkdirSync(workspaceDir, { recursive: true })
      mkdirSync(userCustomDir, { recursive: true })
      mkdirSync(join(magicBase, 'skills', 'magic-docs', 'references'), { recursive: true })
      writeFileSync(
        join(userCustomDir, 'SKILL.md'),
        '---\nname: my-custom-skill\ndescription: user own skill\n---\n\nKeep me intact.\n',
        'utf8',
      )
      writeFileSync(staleFile, 'old doc', 'utf8')

      syncShippedSkills(SHIPPED_SKILLS_DIR, magicBase)

      // 保留用户自定义目录，同时清理随装目录内已废弃文件
      expect(existsSync(join(userCustomDir, 'SKILL.md'))).toBe(true)
      expect(existsSync(staleFile)).toBe(false)

      const skills = createSkills({
        roots: () => [workspaceDir],
        magicBase,
        home,
        sources: [],
      })

      const catalog = await skills.discover()
      expect(catalog.problems).toEqual([])

      const names = catalog.skills.map(s => s.name).sort()
      expect(names).toEqual(['create-skills', 'insights', 'magic-docs', 'my-custom-skill', 'swarm'])

      // insights 设置了 disable-model-invocation: true，不得出现在系统提示词「可用技能」目录块中
      const promptBlock = renderSkillsBlock(catalog)
      expect(promptBlock).toBeDefined()
      expect(promptBlock!.text).toContain('create-skills')
      expect(promptBlock!.text).toContain('magic-docs')
      expect(promptBlock!.text).toContain('swarm')
      expect(promptBlock!.text).not.toContain('insights')

      // 不与 TUI 22 个内置斜杠命令冲突
      expect(COMMANDS).toHaveLength(22)
      const reservedNames = new Set(COMMANDS.map(cmd => cmd.name.slice(1)))
      for (const name of EXPECTED_SHIPPED) {
        expect(reservedNames.has(name)).toBe(false)
      }

      // 逐个检验全部随装技能的主文与所有 references/*.md 均可读、不超限且 disable-model-invocation 与声明一致
      for (const name of EXPECTED_SHIPPED) {
        const expectedDmi = EXPECTED_DISABLE_MODEL_INVOCATION[name]
        const skill = catalog.skills.find(s => s.name === name)!
        expect(skill).toBeDefined()
        expect(skill.disableModelInvocation === true).toBe(expectedDmi)
        expect(skill.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        expect(skill.name.length).toBeLessThanOrEqual(64)
        expect(skill.description.length).toBeGreaterThan(0)
        expect(skill.description.length).toBeLessThanOrEqual(1024)

        // 验证 frontmatter 显式设置 disable-model-invocation 布尔值
        const rawMain = readFileSync(join(SHIPPED_SKILLS_DIR, name, 'SKILL.md'), 'utf8')
        expect(rawMain).toMatch(new RegExp(`^disable-model-invocation:\\s*${expectedDmi}$`, 'm'))

        const mainRead = await skills.readMain(skill.name, skill.path)
        expect(mainRead.ok).toBe(true)
        if (mainRead.ok) {
          expect(mainRead.material.text.length).toBeGreaterThan(0)
          expect(mainRead.material.text.length).toBeLessThanOrEqual(20_000)
          expect(mainRead.material.text.startsWith('---')).toBe(false)
        }

        const refsDir = join(SHIPPED_SKILLS_DIR, name, 'references')
        if (existsSync(refsDir)) {
          const refFiles = collectMarkdownFiles(refsDir, join(SHIPPED_SKILLS_DIR, name))
          expect(refFiles.length).toBeGreaterThan(0)
          for (const rel of refFiles) {
            const refRead = await skills.readReference(skill.name, skill.path, rel)
            expect(refRead.ok).toBe(true)
            if (refRead.ok) {
              expect(refRead.material.text.length).toBeGreaterThan(0)
              expect(refRead.material.text.length).toBeLessThanOrEqual(20_000)
            }
          }
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('全部随装技能（所有 .md）均不泄漏内部实现路径、源码文件名或已退役标识符', () => {
    for (const name of EXPECTED_SHIPPED) {
      const skillDir = join(SHIPPED_SKILLS_DIR, name)
      const mdFiles = collectMarkdownFiles(skillDir)
      expect(mdFiles.length).toBeGreaterThan(0)
      for (const rel of mdFiles) {
        const text = readFileSync(join(skillDir, rel), 'utf8')
        for (const leak of INTERNAL_LEAKS) {
          expect(text, `${name}/${rel} 不应包含 ${leak}`).not.toContain(leak)
        }
        expect(text, `${name}/${rel} 不应包含源码文件名`).not.toMatch(/(?<!\*)\b[a-zA-Z0-9_-]+\.(?:ts|tsx|swift)\b/)
        for (const retired of RETIRED_IDENTIFIERS) {
          expect(text, `${name}/${rel} 不应包含已退役标识符 ${retired}`).not.toContain(retired)
        }
      }
    }
  })

  test('magic-docs 覆盖 17 工具与 22 命令', () => {
    const docsDir = join(SHIPPED_SKILLS_DIR, 'magic-docs')
    const mdFiles = collectMarkdownFiles(docsDir)
    expect(mdFiles).toEqual([
      'SKILL.md',
      'references/mcp.md',
      'references/models-and-cluster.md',
      'references/roles-and-config.md',
      'references/skills.md',
      'references/tools-and-commands.md',
    ])

    const toolsAndCmds = readFileSync(join(docsDir, 'references', 'tools-and-commands.md'), 'utf8')
    for (const tool of EXPECTED_BUILTIN_TOOLS) {
      expect(toolsAndCmds).toContain(`\`${tool}\``)
    }
    for (const cmd of COMMANDS) {
      expect(toolsAndCmds).toContain(cmd.name)
    }
    expect(toolsAndCmds).toContain('magic insights')
  })

  test('create-skills 包含 2x2 存放决策、22 个冲突命令列表及规范校验要求', () => {
    const createSkillsText = readFileSync(join(SHIPPED_SKILLS_DIR, 'create-skills', 'SKILL.md'), 'utf8')

    for (const cmd of COMMANDS) {
      expect(createSkillsText).toContain(cmd.name)
    }
    expect(createSkillsText).toContain('AGENTS.md')
    expect(createSkillsText).toContain('agentRoles')
    expect(createSkillsText).toContain('.magic/skills')
    expect(createSkillsText).toContain('.agents/skills')
    expect(createSkillsText).toContain('disable-model-invocation')
    expect(createSkillsText).toContain('20,000')
    expect(createSkillsText).toContain('1024')
  })
})
