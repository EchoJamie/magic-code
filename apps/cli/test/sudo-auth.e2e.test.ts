/** sudo 专用认证黄金链路：错密码可重试、密码不回显、认证通过后执行且不进模型与落盘。 */

import { beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createUiSession } from './ui/driver.ts'
import { sweepStaleTempDirs, tempDir } from './tmp.ts'

const PASSWORD = 'Zx9-q1-sudo-pass'

let artifacts: string
beforeEach(() => { sweepStaleTempDirs('magic-sudo-ui-'); artifacts = tempDir('magic-sudo-ui-') })

function fakeSudo(): string {
  const bin = join(artifacts, 'bin')
  mkdirSync(bin, { recursive: true })
  const script = join(bin, 'sudo')
  writeFileSync(script, [
    '#!/bin/sh',
    'if [ "$1" = "-S" ]; then',
    '  IFS= read -r password',
    `  [ "$password" = "${PASSWORD}" ] && exit 0`,
    '  echo "Sorry, try again." >&2',
    '  exit 1',
    'fi',
    'if [ "$1" = "-A" ]; then',
    '  [ -n "$SUDO_ASKPASS" ] && [ -x "$SUDO_ASKPASS" ] || { echo "missing SUDO_ASKPASS" >&2; exit 1; }',
    '  password="$("$SUDO_ASKPASS")"',
    `  [ "$password" = "${PASSWORD}" ] || { echo "Sorry, try again." >&2; exit 1; }`,
    '  if second="$("$SUDO_ASKPASS" 2>/dev/null)" || [ -n "$second" ]; then',
    '    echo "askpass secret was reusable" >&2',
    '    exit 3',
    '  fi',
    '  shift; exec "$@"',
    'fi',
    'if [ "$1" = "-n" ]; then shift; exec "$@" ; fi',
    'echo "unexpected sudo invocation: $*" >&2',
    'exit 2',
    '',
  ].join('\n'))
  chmodSync(script, 0o755)
  return bin
}

function filesUnder(root: string, found: string[] = []): string[] {
  for (const name of readdirSync(root)) {
    const path = join(root, name)
    if (statSync(path).isDirectory()) filesUnder(path, found)
    else found.push(path)
  }
  return found
}

describe('sudo 专用认证（真 PTY）', () => {
  test('密码错误阻断执行可重试；正确密码不回显且执行后不进模型、日志与数据目录', async () => {
    const bin = fakeSudo()
    const ui = await createUiSession({
      artifacts,
      label: 'sudo-auth',
      columns: 120,
      rows: 40,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}` },
      turns: [
        { kind: 'tool', name: 'exec', args: { description: '错密码命令', command: 'sudo touch should-not-exist.txt' } },
        { kind: 'text', text: '这次没成' },
        { kind: 'tool', name: 'exec', args: { description: '正确命令', command: 'sudo touch sudo-made.txt' } },
        { kind: 'text', text: '文件建好了' },
      ],
    })

    try {
      // 1. 错密码不执行并给出可重试回执
      await ui.send('建一个文件')
      await ui.key('enter')
      await ui.wait({ text: 'sudo auth' }, { timeoutMs: 10_000 })
      await ui.send('wrong-password')
      await ui.key('enter', { until: { text: 'sudo 认证没通过' }, timeoutMs: 10_000 })
      const failed = await ui.capture({ label: 'sudo-失败' })
      expect(failed.text).toContain('命令未执行')
      expect(failed.text).toContain('可以再发起一次重试')
      expect(existsSync(join(ui.facts().workspace, 'should-not-exist.txt'))).toBe(false)
      await ui.wait({ text: '这次没成' }, { timeoutMs: 10_000 })
      await ui.wait({ text: '● Ready' }, { timeoutMs: 10_000 })

      // 2. 正确密码掩码输入、执行落盘且全链路无密码泄漏
      await ui.send('再试一次')
      await ui.key('enter')
      await ui.wait({ text: 'sudo auth' }, { timeoutMs: 10_000 })
      await ui.send(PASSWORD, { until: { text: 'Password •' }, timeoutMs: 5_000 })
      const typed = await ui.capture({ label: 'sudo-已输入' })
      expect(typed.text).not.toContain(PASSWORD)
      expect(typed.text).toContain('Password •')

      await ui.key('enter', { until: { text: '文件建好了' }, timeoutMs: 10_000 })
      expect(existsSync(join(ui.facts().workspace, 'sudo-made.txt'))).toBe(true)
      expect(ui.rawText()).not.toContain(PASSWORD)

      for (const request of ui.requests()) {
        expect(JSON.stringify(request)).not.toContain(PASSWORD)
      }
      expect(filesUnder(ui.facts().dataDir).some((path) => readFileSync(path).includes(PASSWORD))).toBe(false)
    } finally {
      await ui.close()
    }
  }, 60_000)
})
