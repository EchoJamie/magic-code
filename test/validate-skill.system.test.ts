import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMMANDS } from '../packages/tui/src/index.ts'

const REPO_ROOT = join(import.meta.dir, '..')
const VALIDATOR = join(REPO_ROOT, 'skills', 'create-skills', 'scripts', 'validate-skill.sh')
const CLEAN_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C' } as const

interface ValidateResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

async function runValidator(skillDir: string, env: Readonly<Record<string, string>> = CLEAN_ENV): Promise<ValidateResult> {
  const child = Bun.spawn(['sh', VALIDATOR, skillDir], {
    cwd: REPO_ROOT,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

function withTempWorkspace(run: (root: string) => Promise<void> | void): Promise<void> {
  const root = realpathSync(mkdtempSync('/tmp/magic-validate-skill-'))
  return Promise.resolve(run(root)).finally(() => {
    rmSync(root, { recursive: true, force: true })
  })
}

function createSkillDir(
  root: string,
  dirName: string,
  skillMd: string,
  files: Readonly<Record<string, string>> = {},
): string {
  const dir = join(root, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), skillMd, 'utf8')
  for (const [rel, body] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, body, 'utf8')
  }
  return dir
}

describe('validate-skill.sh (`*.system.test.ts`)', () => {
  test('纯净 PATH 下全部随装技能零警告通过', async () => {
    for (const name of ['create-skills', 'insights', 'magic-docs', 'swarm']) {
      const res = await runValidator(join(REPO_ROOT, 'skills', name))
      expect(res.code, res.stderr || res.stdout).toBe(0)
      expect(res.stderr).toBe('')
    }
  })

  test('动态拒绝 @magic/tui COMMANDS 导出的全部 20 个保留斜杠命令冲突', async () => {
    expect(COMMANDS).toHaveLength(20)
    await withTempWorkspace(async (root) => {
      const results = await Promise.all(
        COMMANDS.map(async (cmd) => {
          const bare = cmd.name.startsWith('/') ? cmd.name.slice(1) : cmd.name
          const dir = createSkillDir(
            root,
            `cmd-${bare}`,
            `---\nname: ${bare}\ndescription: conflict test for ${cmd.name}\n---\n\nBody.\n`,
          )
          return { bare, res: await runValidator(dir) }
        }),
      )
      for (const { bare, res } of results) {
        expect(res.code, `${bare} should be rejected`).not.toBe(0)
        expect(res.stderr).toContain('conflicts with built-in slash command')
        expect(res.stderr).toContain(`/${bare}`)
      }
    })
  })

  test('LC_ALL=C 下 UTF-8 中文 description (1024/1025) 与正文 (20000/20001) 按字符数准确校验', async () => {
    await withTempWorkspace(async (root) => {
      const descPass = createSkillDir(
        root,
        'zh-desc-ok',
        `---\nname: zh-desc-ok\ndescription: ${'中'.repeat(1024)}\n---\n\n正文。\n`,
      )
      const descFail = createSkillDir(
        root,
        'zh-desc-too-long',
        `---\nname: zh-desc-too-long\ndescription: ${'中'.repeat(1025)}\n---\n\n正文。\n`,
      )
      const bodyPass = createSkillDir(
        root,
        'zh-body-ok',
        `---\nname: zh-body-ok\ndescription: 中文正文边界通过\n---\n${'字'.repeat(19_999)}\n`,
      )
      const bodyFail = createSkillDir(
        root,
        'zh-body-too-long',
        `---\nname: zh-body-too-long\ndescription: 中文正文超限拒绝\n---\n${'字'.repeat(20_000)}\n`,
      )

      const [r1, r2, r3, r4] = await Promise.all([
        runValidator(descPass),
        runValidator(descFail),
        runValidator(bodyPass),
        runValidator(bodyFail),
      ])
      expect(r1.code, r1.stderr).toBe(0)
      expect(r2.code).not.toBe(0)
      expect(r3.code, r3.stderr).toBe(0)
      expect(r4.code).not.toBe(0)
    })
  })

  test('支持 YAML > / | 多行标量与行尾 # 注释', async () => {
    await withTempWorkspace(async (root) => {
      const folded = createSkillDir(
        root,
        'yaml-folded',
        [
          '---',
          'name: yaml-folded # trailing comment',
          'description: > # folded scalar',
          '  第一行说明，',
          '  第二行说明。',
          'disable-model-invocation: false # unquoted boolean with comment',
          '---',
          '',
          'Valid body.',
          '',
        ].join('\n'),
      )
      const literal = createSkillDir(
        root,
        'yaml-literal',
        [
          '---',
          'name: yaml-literal',
          'description: |',
          '  line one',
          '  line two',
          'disable-model-invocation: true',
          '---',
          '',
          'Valid body.',
          '',
        ].join('\n'),
      )
      const [rFolded, rLiteral] = await Promise.all([runValidator(folded), runValidator(literal)])
      expect(rFolded.code, rFolded.stderr).toBe(0)
      expect(rFolded.stderr).toBe('')
      expect(rLiteral.code, rLiteral.stderr).toBe(0)
      expect(rLiteral.stderr).toBe('')
    })
  })

  test('name 与父目录名不一致时仅输出 Warning 到 stderr 且退出码为 0', async () => {
    await withTempWorkspace(async (root) => {
      const dir = createSkillDir(
        root,
        'folder-name-a',
        '---\nname: skill-name-b\ndescription: mismatch check\n---\n\nBody.\n',
      )
      const res = await runValidator(dir)
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('Warning:')
      expect(res.stderr).toContain('skill-name-b')
      expect(res.stderr).toContain('folder-name-a')
    })
  })

  test('disable-model-invocation 严格只接受未加引号的小写 true / false', async () => {
    await withTempWorkspace(async (root) => {
      for (const ok of ['true', 'false']) {
        const dir = createSkillDir(
          root,
          `dmi-ok-${ok}`,
          `---\nname: dmi-ok-${ok}\ndescription: ok\ndisable-model-invocation: ${ok}\n---\n\nBody.\n`,
        )
        const res = await runValidator(dir)
        expect(res.code, res.stderr).toBe(0)
      }
      for (const [idx, bad] of ['"true"', "'false'", 'True', 'False', 'yes', '1'].entries()) {
        const dir = createSkillDir(
          root,
          `dmi-bad-${idx}`,
          `---\nname: dmi-bad-${idx}\ndescription: bad\ndisable-model-invocation: ${bad}\n---\n\nBody.\n`,
        )
        const res = await runValidator(dir)
        expect(res.code, `expected rejection for ${bad}`).not.toBe(0)
        expect(res.stderr).toContain('disable-model-invocation')
      }
    })
  })

  test('软链接防目录前缀绕过与相对路径 / Markdown 链接防逃逸', async () => {
    await withTempWorkspace(async (root) => {
      const evilSibling = join(root, 'skill-evil')
      mkdirSync(evilSibling, { recursive: true })
      writeFileSync(join(evilSibling, 'secret.md'), 'secret\n', 'utf8')

      // 前缀相似目录软链接逃逸（skill vs skill-evil）
      const symlinkEscape = createSkillDir(
        root,
        'skill',
        '---\nname: skill\ndescription: symlink escape\n---\n\nSee [x](references/escape.md).\n',
        { 'references/.keep': '' },
      )
      symlinkSync(join(evilSibling, 'secret.md'), join(symlinkEscape, 'references', 'escape.md'))

      // Markdown 链接带 title 且内含 /..
      const mdLinkTitleEscape = createSkillDir(
        root,
        'md-title-escape',
        '---\nname: md-title-escape\ndescription: link escape\n---\n\nSee [x](references/sub/.. "title").\n',
        { 'references/sub/guide.md': 'ok\n' },
      )

      // 绝对路径 / 相对父目录逃逸 / skill relative 逃逸
      const absEscape = createSkillDir(
        root,
        'abs-escape',
        '---\nname: abs-escape\ndescription: abs escape\n---\n\nSee [x](/etc/passwd).\n',
      )
      const relCallEscape = createSkillDir(
        root,
        'rel-call-escape',
        '---\nname: rel-call-escape\ndescription: relative escape\n---\n\nUse `skill({ name: "rel-call-escape", relative: "../secret.md" })`.\n',
      )

      // 合法内部链接与外链
      const validLinks = createSkillDir(
        root,
        'valid-links',
        '---\nname: valid-links\ndescription: valid\n---\n\nSee [guide](references/guide.md "Guide"), [anchor](#top), and [site](https://example.com).\n',
        { 'references/guide.md': 'Guide text.\n' },
      )

      const [r1, r2, r3, r4, rValid] = await Promise.all([
        runValidator(symlinkEscape),
        runValidator(mdLinkTitleEscape),
        runValidator(absEscape),
        runValidator(relCallEscape),
        runValidator(validLinks),
      ])
      expect(r1.code).not.toBe(0)
      expect(r2.code).not.toBe(0)
      expect(r3.code).not.toBe(0)
      expect(r4.code).not.toBe(0)
      expect(rValid.code, rValid.stderr).toBe(0)
      expect(rValid.stderr).toBe('')
    })
  })

  test('回归边界：block scalar 内缩进 ---、指向技能根目录的软链、不存在的相对 Markdown 链接', () =>
    withTempWorkspace(async (root) => {
      const pipeWithDash = createSkillDir(
        root,
        'pipe-dash',
        '---\nname: pipe-dash\ndescription: |\n  第一行\n  ---\n  第二行\n---\n\n正文。\n',
      )
      const foldedWithDash = createSkillDir(
        root,
        'folded-dash',
        '---\nname: folded-dash\ndescription: >\n  第一句\n  ---\n  第二句\n---\n\n正文。\n',
      )

      const selfLink = createSkillDir(
        root,
        'self-link',
        '---\nname: self-link\ndescription: self symlink\n---\n\nSee [root](root-alias).\n',
      )
      symlinkSync('.', join(selfLink, 'root-alias'))

      const missingTarget = createSkillDir(
        root,
        'missing-link',
        '---\nname: missing-link\ndescription: missing ref\n---\n\nSee [missing](references/does-not-exist.md).\n',
      )

      const [rPipe, rFolded, rSelf, rMissing] = await Promise.all([
        runValidator(pipeWithDash),
        runValidator(foldedWithDash),
        runValidator(selfLink),
        runValidator(missingTarget),
      ])
      expect(rPipe.code, rPipe.stderr).toBe(0)
      expect(rFolded.code, rFolded.stderr).toBe(0)
      expect(rSelf.code, rSelf.stderr).toBe(0)
      expect(rMissing.code).not.toBe(0)
      expect(rMissing.stderr).toContain('missing reference target')

      // 多反引号行内代码跨度、未闭合反引号与大小写不敏感协议 URI
      const backticksAndSchemes = createSkillDir(
        root,
        'backticks-schemes',
        '---\nname: backticks-schemes\ndescription: backticks and URI case\n---\n\nSee ``[x](missing.md)``, ``[a](m1.md) `tick` [b](m2.md)``, [ok](references/guide.md#sec), [up](HTTPS://example.com), [m](Mailto:dev@example.com).\n',
        { 'references/guide.md': 'Guide.\n' },
      )
      const unclosedTickWithMissing = createSkillDir(
        root,
        'unclosed-tick',
        '---\nname: unclosed-tick\ndescription: unclosed tick should not swallow link\n---\n\nExample `unclosed backtick and [real](missing.md).\n',
      )
      const upperFileUri = createSkillDir(
        root,
        'upper-file-uri',
        '---\nname: upper-file-uri\ndescription: reject FILE://\n---\n\nSee [bad](FILE:///etc/passwd).\n',
      )

      const [rBtOk, rUnclosedMissing, rUpperFile] = await Promise.all([
        runValidator(backticksAndSchemes),
        runValidator(unclosedTickWithMissing),
        runValidator(upperFileUri),
      ])
      expect(rBtOk.code, rBtOk.stderr).toBe(0)
      expect(rUnclosedMissing.code).not.toBe(0)
      expect(rUnclosedMissing.stderr).toContain('missing reference target')
      expect(rUpperFile.code).not.toBe(0)
      expect(rUpperFile.stderr).toContain('absolute or home path')
    }))
})
