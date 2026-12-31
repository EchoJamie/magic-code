import { describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Command, KernelEvent, StopScope } from '@magic/protocol'
import { runTui } from '../src/run.ts'

if (process.env['MAGIC_BTW_PTY_CHILD'] === '1') {
  const listeners = new Set<(ev: KernelEvent) => void>()
  const magicDir = process.env['MAGIC_BTW_PTY_DIR']!
  const logFile = process.env['MAGIC_BTW_PTY_LOG']
  const record = (entry: Record<string, unknown>): void => {
    if (logFile !== undefined) {
      appendFileSync(logFile, `${JSON.stringify(entry)}\n`, 'utf8')
    }
  }
  const ui = await runTui({
    transport: {
      send(cmd: Command) {
        record({ kind: 'cmd', cmd })
      },
      subscribe(fn) {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
    },
    stop(session: string, scope: StopScope) {
      record({ kind: 'stop', session, scope })
    },
    magicBase: magicDir,
    workspaceRoots: [magicDir],
  })
  const emit = (ev: KernelEvent): void => {
    for (const fn of listeners) fn(ev)
  }
  emit({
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
  if (process.env['MAGIC_BTW_PTY_BUSY'] === '1') {
    const now = Date.now()
    emit({ id: 2, turn: 1, at: now, session: 'pty-sess-1', kind: 'turn.start', data: {} })
    emit({
      id: 3,
      turn: 1,
      at: now,
      session: 'pty-sess-1',
      kind: 'tool.call',
      data: { name: 'bash', args: { command: 'bun test' } },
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
        await child.exited.catch(() => {})
        try {
          pty.close()
        } catch {
          /* already closed */
        }
        rmSync(tmpRoot, { recursive: true, force: true })
      }
    })

    test('第 4 轮盲测回归：单帧粘包 "/btw\\r\\x1b[27u" 与粘贴快问绝不泄漏至主会话或误停在途主任务', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'magic-tui-btw-burst-'))
      const logFile = join(tmpRoot, 'ipc.jsonl')
      let rawOut = ''
      const decoder = new TextDecoder()
      const pty = new Bun.Terminal({
        cols: 90,
        rows: 26,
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
          MAGIC_BTW_PTY_BUSY: '1',
          MAGIC_BTW_PTY_DIR: join(tmpRoot, '.magic'),
          MAGIC_BTW_PTY_LOG: logFile,
          TERM: 'xterm-256color',
        },
      })

      const readRecords = (): Array<{ kind: string; cmd?: Command }> => {
        if (!existsSync(logFile)) return []
        return readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { kind: string; cmd?: Command })
      }

      try {
        const deadline = Date.now() + 8_000
        while (Date.now() < deadline && !rawOut.includes('PTY_READY_SESSION')) {
          await Bun.sleep(20)
        }
        expect(rawOut.includes('PTY_READY_SESSION')).toBe(true)

        // 1) 单次 write 粘包发送 `/btw\r\x1b[27u`（打开 /btw 后同一 chunk 紧跟 Kitty Esc）：
        //    Esc 必须路由给 /btw 关闭备用屏，绝不可落入主界面误触发在途主任务 stop()！
        pty.write('/btw\r\u001b[27u')
        while (
          Date.now() < deadline &&
          ((rawOut.match(/\u001b\[\?1049l/g) ?? []).length < 1 ||
            rawOut.lastIndexOf('\u001b[?2004h') < rawOut.lastIndexOf('\u001b[?1049l'))
        ) {
          await Bun.sleep(20)
        }
        expect((rawOut.match(/\u001b\[\?1049h/g) ?? []).length).toBe(1)
        expect((rawOut.match(/\u001b\[\?1049l/g) ?? []).length).toBe(1)
        expect(readRecords().some((r) => r.kind === 'stop')).toBe(false)
        expect(readRecords().some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.close')).toBe(true)

        // 2) 单次 write 粘包发送 `/btw\r\x1b[200~BTW_ONLY_BURST\x1b[201~\r`：
        //    粘贴正文与回车必须作为 btw.ask 提交给旁路视窗，绝不向主会话发送 input.submit！
        pty.write('/btw\r\u001b[200~BTW_ONLY_BURST\u001b[201~\r')
        while (
          Date.now() < deadline &&
          !readRecords().some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.ask' && r.cmd.text === 'BTW_ONLY_BURST')
        ) {
          await Bun.sleep(20)
        }
        const records = readRecords()
        expect(
          records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.ask' && r.cmd.text === 'BTW_ONLY_BURST'),
        ).toBe(true)
        expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'input.submit')).toBe(false)
        expect(records.some((r) => r.kind === 'stop')).toBe(false)

        process.kill(child.pid, 'SIGTERM')
        await Promise.race([child.exited, Bun.sleep(1_500)])
      } finally {
        try {
          child.kill('SIGKILL')
        } catch {
          /* already exited */
        }
        await child.exited.catch(() => {})
        try {
          pty.close()
        } catch {
          /* already closed */
        }
        rmSync(tmpRoot, { recursive: true, force: true })
      }
    })

    test('第 5 轮盲测回归：/btw 备用屏内 SIGINT 对称还原自然退出，且非 ESC 粘包与同块开闭不误停主任务不吞后续输入', async () => {
      // 1) SIGINT 信号退出对称性与无挂死
      {
        const tmpRoot = mkdtempSync(join(tmpdir(), 'magic-tui-btw-sigint-'))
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
          while (Date.now() < deadline && !rawOut.includes('PTY_READY_SESSION')) await Bun.sleep(20)
          pty.write('/btw SIGINT 校验\r')
          while (Date.now() < deadline && !rawOut.includes('\u001b[?1049h')) await Bun.sleep(20)
          await Bun.sleep(40)
          process.kill(child.pid, 'SIGINT')
          const exitedNaturally = await Promise.race([
            child.exited.then(() => true),
            Bun.sleep(1_500).then(() => false),
          ])
          expect(exitedNaturally).toBe(true)
          expect((rawOut.match(/\u001b\[\?1049h/g) ?? []).length).toBe(1)
          expect((rawOut.match(/\u001b\[\?1049l/g) ?? []).length).toBe(1)
          expect((rawOut.match(/\u001b\[>1u/g) ?? []).length).toBe((rawOut.match(/\u001b\[<u/g) ?? []).length)
          expect((rawOut.match(/\u001b\[\?2004h/g) ?? []).length).toBe((rawOut.match(/\u001b\[\?2004l/g) ?? []).length)
        } finally {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already exited */
          }
          await child.exited.catch(() => {})
          try {
            pty.close()
          } catch {
            /* already closed */
          }
          rmSync(tmpRoot, { recursive: true, force: true })
        }
      }

      // 2) 四类真 PTY 单块粘包回归
      const burstCases: Array<{
        readonly label: string
        readonly busy: boolean
        readonly payload: string
        readonly check: (rawOut: string, records: Array<{ kind: string; cmd?: Command }>) => void
      }> = [
        {
          label: '"/btw\\rq\\x1b[27u" 不误停主任务',
          busy: true,
          payload: '/btw\rq\u001b[27u',
          check: (rawOut, records) => {
            expect((rawOut.match(/\u001b\[\?1049h/g) ?? []).length).toBe(1)
            expect(records.some((r) => r.kind === 'stop')).toBe(false)
          },
        },
        {
          label: '"/btw\\rBTW_FOLLOW_1\\r" 精确提交 btw.ask 且零 input.submit',
          busy: true,
          payload: '/btw\rBTW_FOLLOW_1\r',
          check: (rawOut, records) => {
            expect((rawOut.match(/\u001b\[\?1049h/g) ?? []).length).toBe(1)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.ask' && r.cmd.text === 'BTW_FOLLOW_1')).toBe(true)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'input.submit')).toBe(false)
          },
        },
        {
          label: '"/btw 问题\\rq" 发出 btw.ask + btw.close 并对称进出 ?1049',
          busy: true,
          payload: '/btw 问题\rq',
          check: (rawOut, records) => {
            expect((rawOut.match(/\u001b\[\?1049h/g) ?? []).length).toBe(1)
            expect((rawOut.match(/\u001b\[\?1049l/g) ?? []).length).toBe(1)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.ask' && r.cmd.text === '问题')).toBe(true)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.close')).toBe(true)
          },
        },
        {
          label: '"/btw\\r\\x1b[27uMAIN_AFTER_CLOSE\\r" 关闭后归还主界面输入',
          busy: false,
          payload: '/btw\r\u001b[27uMAIN_AFTER_CLOSE\r',
          check: (_rawOut, records) => {
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.close')).toBe(true)
            expect(
              records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'input.submit' && r.cmd.text === 'MAIN_AFTER_CLOSE'),
            ).toBe(true)
          },
        },
      ]

      for (const item of burstCases) {
        const tmpRoot = mkdtempSync(join(tmpdir(), 'magic-tui-btw-r5burst-'))
        const logFile = join(tmpRoot, 'ipc.jsonl')
        let rawOut = ''
        const decoder = new TextDecoder()
        const pty = new Bun.Terminal({
          cols: 90,
          rows: 26,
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
            ...(item.busy ? { MAGIC_BTW_PTY_BUSY: '1' } : {}),
            MAGIC_BTW_PTY_DIR: join(tmpRoot, '.magic'),
            MAGIC_BTW_PTY_LOG: logFile,
            TERM: 'xterm-256color',
          },
        })
        try {
          const deadline = Date.now() + 6_000
          while (Date.now() < deadline && !rawOut.includes('PTY_READY_SESSION')) await Bun.sleep(20)
          pty.write(item.payload)
          await Bun.sleep(260)
          const records = existsSync(logFile)
            ? readFileSync(logFile, 'utf8')
                .trim()
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line) as { kind: string; cmd?: Command })
            : []
          item.check(rawOut, records)
          process.kill(child.pid, 'SIGTERM')
          await Promise.race([child.exited, Bun.sleep(1_500)])
        } finally {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already exited */
          }
          await child.exited.catch(() => {})
          try {
            pty.close()
          } catch {
            /* already closed */
          }
          rmSync(tmpRoot, { recursive: true, force: true })
        }
      }
    }, 20_000)

    test('同块关开重入 /btw 不销毁新分叉且不漏发 stop/input.submit，带 @路径 单块直入不触发主选择器', async () => {
      const cases: Array<{
        readonly label: string
        readonly busy: boolean
        readonly payload: string
        readonly followup?: { readonly delayMs: number; readonly text: string }
        readonly check: (rawOut: string, records: Array<{ kind: string; cmd?: Command }>) => void
      }> = [
        {
          label: '同块关开后追加 REAL_BTW_Q 路由到新 btw.ask',
          busy: true,
          payload: '/btw\r\u001b[27u/btw\r',
          followup: { delayMs: 100, text: 'REAL_BTW_Q\r' },
          check: (rawOut, records) => {
            expect((rawOut.match(/\u001b\[\?1049h/g) ?? []).length).toBe(2)
            expect(records.some((r) => r.kind === 'stop')).toBe(false)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'input.submit')).toBe(false)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.ask' && r.cmd.text === 'REAL_BTW_Q')).toBe(true)
          },
        },
        {
          label: '忙态同块关开再按 Esc 不误停主任务',
          busy: true,
          payload: '/btw\r\u001b[27u/btw\r\u001b[27u',
          check: (_rawOut, records) => {
            expect(records.some((r) => r.kind === 'stop')).toBe(false)
            expect(records.filter((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.close').length).toBe(2)
          },
        },
        {
          label: '单块 /btw @src/a.ts 直入旁路不触发主 @选择器',
          busy: true,
          payload: '/btw @src/a.ts\r',
          check: (rawOut, records) => {
            expect((rawOut.match(/\u001b\[\?1049h/g) ?? []).length).toBe(1)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.ask' && r.cmd.text === '@src/a.ts')).toBe(true)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'input.submit')).toBe(false)
          },
        },
        {
          label: '单块 /btw hi\\rq/btw second\\r 关闭旧分叉并重开提交 second',
          busy: true,
          payload: '/btw hi\rq/btw second\r',
          check: (_rawOut, records) => {
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.ask' && r.cmd.text === 'hi')).toBe(true)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.close')).toBe(true)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.ask' && r.cmd.text === 'second')).toBe(true)
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'input.submit')).toBe(false)
          },
        },
        {
          label: '单块关闭 /btw 后紧接 Ctrl+O 延迟切屏不崩不报 already suspended',
          busy: true,
          payload: '/btw\r\u001b[27u\x0f',
          check: (rawOut, records) => {
            expect(records.some((r) => r.kind === 'cmd' && r.cmd?.type === 'btw.close')).toBe(true)
            expect((rawOut.match(/\u001b\[\?1049h/g) ?? []).length).toBeGreaterThanOrEqual(2)
            expect(rawOut).not.toContain('already suspended')
          },
        },
      ]

      for (const item of cases) {
        const tmpRoot = mkdtempSync(join(tmpdir(), 'magic-tui-btw-r6burst-'))
        const logFile = join(tmpRoot, 'ipc.jsonl')
        let rawOut = ''
        const decoder = new TextDecoder()
        const pty = new Bun.Terminal({
          cols: 90,
          rows: 26,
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
            ...(item.busy ? { MAGIC_BTW_PTY_BUSY: '1' } : {}),
            MAGIC_BTW_PTY_DIR: join(tmpRoot, '.magic'),
            MAGIC_BTW_PTY_LOG: logFile,
            TERM: 'xterm-256color',
          },
        })
        try {
          const deadline = Date.now() + 6_000
          while (Date.now() < deadline && !rawOut.includes('PTY_READY_SESSION')) await Bun.sleep(20)
          pty.write(item.payload)
          if (item.followup !== undefined) {
            await Bun.sleep(item.followup.delayMs)
            pty.write(item.followup.text)
          }
          await Bun.sleep(280)
          const records = existsSync(logFile)
            ? readFileSync(logFile, 'utf8')
                .trim()
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line) as { kind: string; cmd?: Command })
            : []
          item.check(rawOut, records)
          process.kill(child.pid, 'SIGTERM')
          await Promise.race([child.exited, Bun.sleep(1_500)])
        } finally {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already exited */
          }
          await child.exited.catch(() => {})
          try {
            pty.close()
          } catch {
            /* already closed */
          }
          rmSync(tmpRoot, { recursive: true, force: true })
        }
      }
    }, 20_000)
  })
}
