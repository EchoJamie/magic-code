/**
 * U141 · 剪贴板内存持图与图片导出双端写盘端到端闭环（Shell + Assembly + Records + Local Capabilities）。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import type { KernelEvent } from '@magic/contracts'
import { prepareClipboardImage, saveImageFile } from '@magic/client'
import { createShell } from '@magic/shell'
import { attachShell } from '../src/index.ts'
import { makeStage } from './support.ts'

const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)

async function waitFor(what: string, ok: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`超时未等到：${what}`)
    await Bun.sleep(10)
  }
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true }).map(String)
}

describe('U141 · 剪贴板内存持图与双端写盘分离', () => {
  test('未提交的剪贴板粘贴创建 0 会话、写 0 blobs；非法提交原子拒收且不建空会话', async () => {
    const stage = makeStage()
    const assembly = stage.assemble({ turns: [{ text: '收到' }] })
    const handle = attachShell(assembly.shell)
    const shell = createShell(assembly.shell, {
      magicBase: stage.dataDir,
      pasteClipboardImage: () => prepareClipboardImage(async () => ({ ok: true, bytes: PNG })),
      saveExportedImage: saveImageFile,
    })

    try {
      shell.key({ kind: 'ctrl+v' })
      await waitFor('剪贴板图片进入草稿', () => shell.getView().refs.length === 1)

      expect(await assembly.records.listSessions()).toHaveLength(0)
      expect(listFiles(assembly.paths.blobs)).toHaveLength(0)

      // 取消/清空并退出，仍零会话零 blob
      shell.key({ kind: 'ctrl+c' })
      expect(shell.getView().refs).toHaveLength(0)
      expect(await assembly.records.listSessions()).toHaveLength(0)
      expect(listFiles(assembly.paths.blobs)).toHaveLength(0)

      // 构造非法 base64 提交：应原子拒收，不建空会话、不写 blob
      const badRef = 'bad-submit-ref'
      assembly.shell.send({
        type: 'input.submit',
        ref: badRef,
        text: 'Image#1',
        refs: [{
          kind: 'image',
          at: 0,
          marker: 'Image#1',
          source: '剪贴板',
          label: '剪贴板',
          name: '剪贴板',
          mime: 'image/png',
          data: Buffer.from(PNG.slice(0, 30)).toString('base64'),
        }],
      })
      await waitFor('收到拒收回执', () =>
        handle.events.some((e) => e.kind === 'input.settled' && e.data.ref === badRef && e.data.ok === false),
      )

      expect(await assembly.records.listSessions()).toHaveLength(0)
      expect(listFiles(assembly.paths.blobs)).toHaveLength(0)
    } finally {
      shell.dispose()
      handle.dispose()
      await assembly.shutdown()
      assembly.close()
      stage.dispose()
    }
  })

  test('提交原子落库（不落 data），合法导出由客户端写本地临时目录；跨会话导出被拒绝', async () => {
    const stage = makeStage()
    const assembly = stage.assemble({ turns: [{ text: '看完了' }] })
    const handle = attachShell(assembly.shell)
    const exportedPaths: string[] = []
    const shell = createShell(assembly.shell, {
      magicBase: stage.dataDir,
      pasteClipboardImage: () => prepareClipboardImage(async () => ({ ok: true, bytes: PNG })),
      saveExportedImage: async (file) => {
        const saved = await saveImageFile(file)
        if (saved.ok) exportedPaths.push(saved.path)
        return saved
      },
    })

    try {
      shell.key({ kind: 'paste', text: '请看 ' })
      shell.key({ kind: 'ctrl+v' })
      await waitFor('草稿已挂剪贴板图片', () => shell.getView().refs.length === 1)

      shell.key({ kind: 'enter' })
      await waitFor('轮次完成', () =>
        handle.events.some((e) => e.kind === 'agent.state' && e.data.state === 'waiting'),
      )

      const sessions = await assembly.records.listSessions()
      expect(sessions).toHaveLength(1)
      const sessionId = sessions[0]!.id
      const expectedBlob = createHash('sha256').update(PNG).digest('hex')
      expect([...(await assembly.records.blobs.get(expectedBlob))]).toEqual([...PNG])

      // 落库条目持有真实 BlobRef 且不含 base64 data
      const entries = []
      for await (const entry of assembly.records.readEntries(sessionId)) entries.push(entry)
      const userEntry = entries.find((e) => e.kind === 'user')
      const storedRef = (userEntry?.payload as { refs?: unknown[] } | undefined)?.refs?.[0] as Record<string, unknown>
      expect(storedRef['kind']).toBe('image')
      expect(storedRef['blob']).toBe(expectedBlob)
      expect('data' in storedRef).toBe(false)

      // 跨会话导出：当前会话为 sessionId，恶意请求另一会话的图片或伪造 session 均被拒绝
      assembly.shell.send({
        type: 'image.export',
        blob: expectedBlob,
        name: 'shot.png',
        mime: 'image/png',
        session: 'other-session-id',
      })
      await waitFor('收到跨会话拒收事件', () =>
        handle.events.some((e) => e.kind === 'image.exported' && e.data.problem !== undefined),
      )
      const denied = handle.events.find((e): e is Extract<KernelEvent, { kind: 'image.exported' }> =>
        e.kind === 'image.exported' && e.data.problem !== undefined,
      )
      expect(denied?.data.data).toBeUndefined()
      expect(exportedPaths).toHaveLength(0)

      // 合法导出：工作侧回传 base64，客户端写盘并在回执给出本地路径
      shell.exportMaterial({
        marker: 'Image#1',
        name: '剪贴板',
        mime: 'image/png',
        blob: expectedBlob,
        source: '剪贴板',
        label: '剪贴板',
      })
      await waitFor('客户端完成本地导出并落地回执', () =>
        exportedPaths.length === 1 &&
        shell.getView().settled.some((row) => row.kind === 'receipt' && row.text.includes(exportedPaths[0]!)),
      )
      expect(new Uint8Array(readFileSync(exportedPaths[0]!))).toEqual(PNG)
    } finally {
      for (const p of exportedPaths) {
        try { rmSync(p) } catch {}
      }
      shell.dispose()
      handle.dispose()
      await assembly.shutdown()
      assembly.close()
      stage.dispose()
    }
  })

  test('提交失败（模型不支持图片）时保留草稿与内存图片 data，可修复重发', async () => {
    const stage = makeStage({
      config: {
        providers: {
          faux: {
            protocol: 'messages',
            baseURL: 'http://127.0.0.1:1',
            apiKey: 'fake',
            modelOverrides: { 'text-only': { capabilities: { image: false } } },
          },
        },
        models: Object.fromEntries(['default', 'cantrip', 'spell', 'arcane'].map((c) => [c, { provider: 'faux', model: 'text-only' }])),
      },
    })
    const assembly = stage.assemble({ modelGateway: undefined })
    const handle = attachShell(assembly.shell)
    const shell = createShell(assembly.shell, {
      magicBase: stage.dataDir,
      pasteClipboardImage: () => prepareClipboardImage(async () => ({ ok: true, bytes: PNG })),
    })

    try {
      shell.key({ kind: 'paste', text: '看图 ' })
      shell.key({ kind: 'ctrl+v' })
      await waitFor('草稿已挂图', () => shell.getView().refs.length === 1)

      shell.key({ kind: 'enter' })
      await waitFor('收到提交失败回执', () =>
        handle.events.some((e) => e.kind === 'input.settled' && e.data.ok === false),
      )
      const failed = handle.events.find((e) => e.kind === 'input.settled' && e.data.ok === false)
      expect(failed?.kind === 'input.settled' && !failed.data.ok ? failed.data.reason : '').toContain('不支持图片')

      expect(shell.getView().draft).toBe('看图 Image#1')
      expect(shell.getView().refs).toHaveLength(1)
      const restored = shell.getView().refs[0]
      expect(restored?.kind === 'image' && restored.data).toBe(Buffer.from(PNG).toString('base64'))
    } finally {
      shell.dispose()
      handle.dispose()
      await assembly.shutdown()
      assembly.close()
      stage.dispose()
    }
  })
})
