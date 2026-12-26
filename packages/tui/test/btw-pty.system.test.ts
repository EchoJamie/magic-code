import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KernelEvent } from '@magic/protocol'
import { runTui } from '../src/run.ts'

if (process.env['MAGIC_BTW_PTY_CHILD'] === '1') {
  const listeners = new Set<(ev: KernelEvent) => void>()
  const magicDir = process.env['MAGIC_BTW_PTY_DIR']!
  const ui = await runTui({
    transport: {
      send() {},
      subscribe(fn) {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
    },
    magicBase: magicDir,
    workspaceRoots: [magicDir],
  })
  for (const fn of listeners) {
    fn({
      id: 1,
      turn: null,
      at: Date.now(),
      session: 'pty-sess-1',
      kind: 'session.state',
      data: {
        active: 'pty-sess-1',
        sessions: [{ id: 'pty-sess-1', title: 'PTY_READY_SESSION', archived: false, at: Date.now() }],
      },
    })
  }
  await ui.waitUntilExit()
  // 不调用 process.exit：让子进程依靠事件循环自然排空退出，确保无残留 raw stdin 监听器阻止退出
  await Bun.sleep(20)
} else {
  describe('/btw 备用屏真 PTY 信号拆卸与模式对称性（Layer 2）', () => {
  test('真 PTY 在 /btw 备用屏内收到 SIGTERM 时对称还原 ?1049l/?2004l/<u 且进程自然退出无泄漏', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'magic-tui-btw-pty-'))
    let rawOut = ''
    const decoder = new TextDecoder()
    const pty = new Bun.Terminal({
      cols: 80,
      rows: 24,
      data(_term, chunk) {
        rawOut += decoder.decode(chunk, { stream: true })
      },
    })
    const child = Bun.spawn([process.execPath, import.meta.path], {
      terminal: pty,
      env: {
        ...process.env,
        HOME: tmpRoot,
        MAGIC_BTW_PTY_CHILD: '1',
        MAGIC_BTW_PTY_DIR: join(tmpRoot, '.magic'),
        TERM: 'xterm-256color',
      },
    })

    try {
      const deadline = Date.now() + 6_000
      while (Date.now() < deadline && !rawOut.includes('PTY_READY_SESSION')) {
        await Bun.sleep(20)
      }
      expect(rawOut.includes('PTY_READY_SESSION')).toBe(true)

      pty.write('/btw 信号收尾校验')
      await Bun.sleep(25)
      pty.write('\r')
      while (Date.now() < deadline && !rawOut.includes('\u001b[?1049h')) {
        await Bun.sleep(20)
      }
      expect(rawOut.includes('\u001b[?1049h')).toBe(true)
      await Bun.sleep(40)

      process.kill(child.pid, 'SIGTERM')
      const exitedNaturally = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(1_500).then(() => false),
      ])
      expect(exitedNaturally).toBe(true)

      const enterAlt = (rawOut.match(/\u001b\[\?1049h/g) ?? []).length
      const exitAlt = (rawOut.match(/\u001b\[\?1049l/g) ?? []).length
      const kittyPush = (rawOut.match(/\u001b\[>1u/g) ?? []).length
      const kittyPop = (rawOut.match(/\u001b\[<u/g) ?? []).length
      const pasteEnable = (rawOut.match(/\u001b\[\?2004h/g) ?? []).length
      const pasteDisable = (rawOut.match(/\u001b\[\?2004l/g) ?? []).length
      const mouseEnable = (rawOut.match(/\u001b\[\?(?:1000|1002|1003|1006)h/g) ?? []).length

      expect(enterAlt).toBe(1)
      expect(exitAlt).toBe(1)
      expect(kittyPush).toBe(kittyPop)
      expect(pasteEnable).toBe(pasteDisable)
      expect(rawOut.lastIndexOf('\u001b[?2004l')).toBeGreaterThan(rawOut.lastIndexOf('\u001b[?2004h'))
      expect(mouseEnable).toBe(0)
    } finally {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already exited */
      }
      try {
        pty.close()
      } catch {
        /* already closed */
      }
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
}
