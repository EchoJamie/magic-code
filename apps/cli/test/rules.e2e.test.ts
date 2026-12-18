/**
 * U32 · 项目规约 —— **真装配的端到端**。
 *
 * 判据落在四样真东西上（不是解析器的自证）：
 * - **真模型请求**——`lastModel(stage).requests[i].messages` 就是送去模型的那一份；
 * - **真文件副作用**——工具经真沙箱落盘，写没写、写了几次看盘上那份文件；
 * - **真配置**——`rules.sources` 走真的加载器进装配（漏接＝静默失效，这条用例咬住它）；
 * - **真 CLI 帧**——`--check` 那一行真是屏幕上的字。
 *
 * 沙地三块（数据目录 / 工作区 / 配置）都由 `makeStage` 落在唯一临时目录里，
 * 家目录与授权文件同样在沙地里——不碰任何真东西。
 */

import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { removeDir, tempDir, validConfig, writeConfig } from './tmp.ts'

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')

/** 在沙地的工作区里摆一份文件（中间目录自动建）。 */
function put(where: string, relative: string, text: string): string {
  const path = join(where, relative)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text, 'utf8')
  return path
}

describe('真 CLI 帧 · doctor 项目规约诊断', () => {
  test('报「有几份、有多少 error」；没进来的那几条一并列出来', async () => {
    const home = tempDir('magic-cli-rules-')
    mkdirSync(join(home, '.magic'), { recursive: true })
    writeConfig(join(home, '.magic'), validConfig({ dataDir: join(home, 'data') }))

    try {
      writeFileSync(join(home, 'AGENTS.md'), '根约定', 'utf8')
      put(home, '.magic/rules/one.md', '一条原生规则')
      put(home, '.magic/rules/bad.md', '---\npaths:\n  - "src/{a,}/**"\n---\n读不懂的')

      const proc = Bun.spawn([process.execPath, CLI, 'doctor'], {
        cwd: home,
        env: { ...process.env, HOME: home, FORCE_COLOR: '0' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])

      expect(exitCode).toBe(0)
      expect(stdout).toContain('项目规约：2 份文档，1 条 error')
      expect(stdout).toContain('大括号里有一项是空的')
    } finally {
      removeDir(home)
    }
  }), { timeout: 20_000 }

  test('目录读不动：**具体是哪一处、为什么**照说（不是「规约太多」那种含糊话）', async () => {
    const home = tempDir('magic-cli-rules-')
    mkdirSync(join(home, '.magic'), { recursive: true })
    writeConfig(join(home, '.magic'), validConfig({ dataDir: join(home, 'data') }))
    const locked = join(home, '.magic/rules/locked')

    try {
      put(home, '.magic/rules/locked/required.md', '读不动的那一份')
      chmodSync(locked, 0)

      const proc = Bun.spawn([process.execPath, CLI, 'doctor'], {
        cwd: home,
        env: { ...process.env, HOME: home, FORCE_COLOR: '0' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])

      expect(exitCode).toBe(0)
      expect(stdout).toContain('项目规约：0 份文档，1 条 error')
      expect(stdout).toContain('目录读不动')
      expect(stdout).toContain('locked')
    } finally {
      chmodSync(locked, 0o700)
      removeDir(home)
    }
  })

  test('一份规约都没有时如实报 0 份', async () => {
    const home = tempDir('magic-cli-rules-')
    mkdirSync(join(home, '.magic'), { recursive: true })
    writeConfig(join(home, '.magic'), validConfig({ dataDir: join(home, 'data') }))

    try {
      const proc = Bun.spawn([process.execPath, CLI, 'doctor'], {
        cwd: home,
        env: { ...process.env, HOME: home, FORCE_COLOR: '0' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])

      expect(exitCode).toBe(0)
      expect(stdout).toContain('项目规约：0 份文档')
    } finally {
      removeDir(home)
    }
  })
})
