/**
 * **剪贴板取图与导出回执**（外壳纯客户端内存态 + 本地落盘端口）。
 *
 * - `ctrl+v` 直接调用客户端注入的 `pasteClipboardImage()`（绝不向内核发 `input.paste` 或 `session.new`）；
 * - 取图成功 ⇒ 在插入点放 `Image#N`（按指纹去重）、`data` 保存在草稿内存；
 * - 校验失败 ⇒ 立即落回执，不产生块、不触碰工作侧；
 * - 提交前取消 / 切会话 / 退出 ⇒ 释放内存、不触发 `session.new`；
 * - 提交带上 `data`，提交失败（`input.settled{ok:false}`）保留草稿与内存图片 `data`；
 * - 收到 `image.exported{data}` ⇒ 调用 `saveExportedImage` 落盘并在转录区显示本地路径或错误。
 */

import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { IMAGE_TOTAL_MAX_BYTES, validateImageBytes, type KernelEvent, type PreparedClipboardImage, type SavedImage } from '@magic/protocol'
import { prepareClipboardImage } from '../src/clipboard.ts'
import type { DraftRef } from '../src/components/inline.ts'
import { createStage } from './screen.ts'
import type { Stage } from './screen.ts'
import { event } from './events.ts'

const CTRL_V = { kind: 'ctrl+v' } as const

function prepared(fingerprint: string, dataBase64 = 'AQID', name = '剪贴板' as const): PreparedClipboardImage {
  return {
    ok: true,
    image: {
      fingerprint,
      mime: 'image/png',
      name,
      label: name,
      bytes: 67,
      dataBase64,
    },
  }
}

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let settle!: (value: T) => void
  const promise = new Promise<T>((resolve) => { settle = resolve })
  return { promise, resolve: settle }
}

function refs(stage: Stage): readonly DraftRef[] {
  return stage.shell.getView().refs
}

function receiptOf(stage: Stage, text: string): boolean {
  return stage.shell.getView().settled.some((row) => row.kind === 'receipt' && row.text === text)
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('剪贴板取图（客户端内存态）', () => {
  test('`ctrl+v` 直接调本地 `pasteClipboardImage`，不向内核发命令也不建会话', async () => {
    let calls = 0
    const stage = createStage({
      pasteClipboardImage: async () => {
        calls += 1
        return prepared('fp-1', 'AAAA')
      },
    })

    stage.press(CTRL_V)
    await flushMicrotasks()

    expect(calls).toBe(1)
    expect(stage.commands()).toEqual([])
    expect(stage.shell.getView().draft).toBe('Image#1')
    expect(refs(stage)).toEqual([
      {
        start: 0,
        end: 7,
        kind: 'image',
        marker: 'Image#1',
        source: '剪贴板',
        label: '剪贴板',
        name: '剪贴板',
        mime: 'image/png',
        fingerprint: 'fp-1',
        data: 'AAAA',
      },
    ])
  })

  test('位置是插入点，不是句尾——光标停在句中时贴，落在句中', async () => {
    const stage = createStage({
      pasteClipboardImage: async () => prepared('fp-1', 'BBBB'),
    })

    stage.type('看看这里')
    stage.press({ kind: 'left' })
    stage.press({ kind: 'left' })
    stage.press(CTRL_V)
    await flushMicrotasks()

    expect(stage.shell.getView().draft).toBe('看看Image#1这里')
  })

  test('同一张图（同指纹）同一个号；不同指纹不同号', async () => {
    const queue = [prepared('fp-1', 'A1'), prepared('fp-1', 'A1'), prepared('fp-2', 'B2')]
    const stage = createStage({
      pasteClipboardImage: async () => queue.shift()!,
    })

    stage.press(CTRL_V)
    await flushMicrotasks()
    stage.press(CTRL_V)
    await flushMicrotasks()
    stage.press(CTRL_V)
    await flushMicrotasks()

    expect(stage.shell.getView().draft).toBe('Image#1Image#1Image#2')
    expect(refs(stage).map((ref) => ref.marker)).toEqual(['Image#1', 'Image#1', 'Image#2'])
  })

  test('校验失败 ⇒ 不产生块、立刻落回执、零工作侧命令', async () => {
    const stage = createStage({
      pasteClipboardImage: async () => ({ ok: false, reason: '剪贴板是空的——先复制一张图，再按一次。' }),
    })

    stage.type('先打两个字')
    stage.press(CTRL_V)
    await flushMicrotasks()

    expect(stage.commands()).toEqual([])
    expect(stage.shell.getView().draft).toBe('先打两个字')
    expect(stage.shell.getView().refs).toEqual([])
    expect(receiptOf(stage, '剪贴板是空的——先复制一张图，再按一次。')).toBe(true)
  })

  test('只有文本那一档，回执说的是真事', async () => {
    const reason = '剪贴板里没有图（只有文字或文件那一类）——复制一张图，或直接用 @ 引用一个图片文件。'
    const stage = createStage({
      pasteClipboardImage: async () => ({ ok: false, reason }),
    })

    stage.press(CTRL_V)
    await flushMicrotasks()

    expect(stage.shell.getView().draft).toBe('')
    expect(stage.shell.getView().refs).toEqual([])
    expect(receiptOf(stage, reason)).toBe(true)
  })

  test('抽屉开着不收：`@` 栏开着时不调剪贴板、不改草稿', async () => {
    let calls = 0
    const stage = createStage({
      pasteClipboardImage: async () => {
        calls += 1
        return prepared('fp-1')
      },
    })

    stage.type('看 @')
    stage.press({ kind: 'char', char: 'a' })
    expect(stage.shell.getView().dock.kind).toBe('picker')

    stage.press(CTRL_V)
    await flushMicrotasks()

    expect(calls).toBe(0)
    expect(stage.shell.getView().draft).toBe('看 @a')
  })

  test('取图尚未返回时抽屉打开 ⇒ 不插脏草稿且明说', async () => {
    const pending = deferred<PreparedClipboardImage>()
    const stage = createStage({
      pasteClipboardImage: () => pending.promise,
    })

    stage.press(CTRL_V)
    stage.type('看 @')
    stage.press({ kind: 'char', char: 'a' })
    expect(stage.shell.getView().dock.kind).toBe('picker')

    pending.resolve(prepared('fp-1'))
    await flushMicrotasks()

    expect(stage.shell.getView().draft).toBe('看 @a')
    expect(stage.shell.getView().refs).toEqual([])
    expect(stage.shell.getView().toast).toMatchObject({
      message: '剪贴板里那一张取到了，但这一栏开着没收——收起之后再按一次 ctrl+v。',
    })
  })

  test('提交前取消 / 切会话 / 退出 ⇒ 释放内存且不发 `session.new`', async () => {
    const stage = createStage({
      pasteClipboardImage: async () => prepared('fp-1', 'MEMDATA'),
    })

    stage.press(CTRL_V)
    await flushMicrotasks()
    expect(refs(stage)).toHaveLength(1)

    // Ctrl+C 清空草稿
    stage.press({ kind: 'ctrl+c' })
    expect(stage.shell.getView().draft).toBe('')
    expect(stage.shell.getView().refs).toEqual([])
    expect(stage.commands()).toEqual([])

    // 再次粘贴并切换会话目标：未发送空白草稿被释放
    stage.press(CTRL_V)
    await flushMicrotasks()
    stage.feed([event('session.state', { active: 's-other', sessions: [] })] as readonly KernelEvent[])
    expect(stage.shell.getView().refs).toEqual([])
    expect(stage.commands().filter((c) => c.type === 'session.new')).toHaveLength(0)

    // 再粘贴后直接退出释放
    stage.press(CTRL_V)
    await flushMicrotasks()
    stage.shell.dispose()
    expect(stage.shell.getView().refs).toEqual([])
  })

  test('提交时带 `data`；提交失败（`input.settled{ok:false}`）保留草稿与内存图片 `data`', async () => {
    const stage = createStage({
      pasteClipboardImage: async () => prepared('fp-1', 'AQIDBA=='),
    })

    stage.type('看图 ')
    stage.press(CTRL_V)
    await flushMicrotasks()
    stage.press({ kind: 'enter' })

    const submits = stage.commands().filter((c) => c.type === 'input.submit')
    expect(submits).toHaveLength(1)
    const sent = submits[0]!
    expect(sent.type === 'input.submit' && sent.refs?.[0]).toEqual({
      kind: 'image',
      at: 3,
      marker: 'Image#1',
      source: '剪贴板',
      label: '剪贴板',
      name: '剪贴板',
      mime: 'image/png',
      data: 'AQIDBA==',
    })

    // 模拟提交失败
    const refKey = sent.type === 'input.submit' ? sent.ref : undefined
    stage.feed([event('input.settled', { ref: refKey, ok: false, reason: '模型不支持图片' })] as readonly KernelEvent[])

    expect(stage.shell.getView().draft).toBe('看图 Image#1')
    expect(stage.shell.getView().refs).toHaveLength(1)
    const restored = stage.shell.getView().refs[0]
    expect(restored?.kind === 'image' && restored.data).toBe('AQIDBA==')
  })

  test('收到 `image.exported` 带字节 ⇒ 客户端落本地文件并显示路径；失败显示原因', async () => {
    const savedCalls: { name: string; mime: string; bytes: Uint8Array }[] = []
    const stage = createStage({
      saveExportedImage: async (file): Promise<SavedImage> => {
        savedCalls.push(file)
        return { ok: true, path: '/tmp/magic-images/shot-123.png' }
      },
    })

    stage.feed([
      event('image.exported', {
        blob: 'b1',
        name: 'shot.png',
        mime: 'image/png',
        data: Buffer.from([1, 2, 3, 4]).toString('base64'),
      }),
    ] as readonly KernelEvent[])
    await flushMicrotasks()

    expect(savedCalls).toHaveLength(1)
    expect([...savedCalls[0]!.bytes]).toEqual([1, 2, 3, 4])
    expect(receiptOf(stage, '原图已导出 → /tmp/magic-images/shot-123.png')).toBe(true)

    stage.feed([
      event('image.exported', {
        blob: 'b2',
        problem: '当前会话记录里找不到这张原图，拒绝导出',
      }),
    ] as readonly KernelEvent[])
    expect(receiptOf(stage, '原图没能导出：当前会话记录里找不到这张原图，拒绝导出')).toBe(true)
  })

  test('草稿累计贴图超过 20 MiB（IMAGE_TOTAL_MAX_BYTES）⇒ 本地直接拦截并出回执，不改草稿也不发命令', async () => {
    const fourMiB = 4 * 1024 * 1024
    const twoMiB = 2 * 1024 * 1024
    let index = 0
    const makeImage = (bytes: number): PreparedClipboardImage => {
      index += 1
      return {
        ok: true,
        image: {
          fingerprint: `fp-big-${index}`,
          mime: 'image/png',
          name: '剪贴板',
          label: '剪贴板',
          bytes,
          dataBase64: Buffer.alloc(bytes, index).toString('base64'),
        },
      }
    }
    const stage = createStage({
      pasteClipboardImage: async () => makeImage(index < 5 ? fourMiB : twoMiB),
    })

    for (let i = 0; i < 5; i += 1) {
      stage.press(CTRL_V)
      await flushMicrotasks()
    }
    expect(refs(stage)).toHaveLength(5)
    const draftBefore = stage.shell.getView().draft

    // 第 6 张 2 MiB 会使总计达到 22 MiB > 20 MiB，须在入口本地拦截
    stage.press(CTRL_V)
    await flushMicrotasks()

    expect(refs(stage)).toHaveLength(5)
    expect(stage.shell.getView().draft).toBe(draftBefore)
    expect(stage.commands()).toEqual([])
    expect(
      receiptOf(
        stage,
        `这一条带的图片太多了（合计已过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB）——去掉几张再贴。`,
      ),
    ).toBe(true)
  })

  test('排队剪贴板图片受理物化、included 与 alt+up 撤回后仍保有 blob 并可重新提交', async () => {
    const stage = createStage({
      pasteClipboardImage: async () => prepared('fp-q', 'AQIDBA=='),
    })

    // 先进入繁忙态（上一轮尚未结束），再粘贴剪贴板图片并提交进队列
    stage.feed([event('model.call.start', { choice: 'cantrip', provider: 'p', model: 'm' })] as readonly KernelEvent[])
    stage.press(CTRL_V)
    await flushMicrotasks()
    stage.type(' 检查队列贴图')
    stage.press({ kind: 'enter' })

    const firstSubmit = stage.commands().findLast((one) => one.type === 'input.submit')
    expect(firstSubmit?.type).toBe('input.submit')
    if (firstSubmit?.type !== 'input.submit') return
    const qRef = firstSubmit.ref!
    expect(stage.shell.getView().queued).toHaveLength(1)

    const materializedRef = {
      at: 0,
      kind: 'image' as const,
      marker: 'Image#1',
      name: '剪贴板',
      mime: 'image/png',
      source: 'clipboard:fp-q',
      label: '剪贴板',
      blob: 'sha256-materialized-blob',
    }

    // 1) input.settled(accepted) 带回物化后的 blob refs -> 写入 blob 且在 included 前保留 data 以备拒收还稿
    stage.feed([
      event('input.settled', {
        ref: qRef,
        ok: true,
        stage: 'accepted',
        refs: [materializedRef],
      }),
    ] as readonly KernelEvent[])

    const afterAccepted = stage.shell.getView().queued[0]!
    expect(afterAccepted.refs?.[0]).toMatchObject({
      kind: 'image',
      blob: 'sha256-materialized-blob',
      data: 'AQIDBA==',
    })

    // 2) input.settled(included) 不带 refs -> 释放内存 data，同时完整保留已物化的 blob
    stage.feed([
      event('input.settled', {
        ref: qRef,
        ok: true,
        stage: 'included',
      }),
      event('input.pending', {
        inputs: [
          {
            ref: qRef,
            state: 'pending',
            revision: 1,
            purpose: 'next',
            at: 1_000,
            input: { text: firstSubmit.text, refs: [materializedRef] },
          },
        ],
      }),
    ] as readonly KernelEvent[])

    const afterIncluded = stage.shell.getView().queued[0]!
    expect(afterIncluded.refs?.[0]).toMatchObject({
      kind: 'image',
      blob: 'sha256-materialized-blob',
    })
    expect((afterIncluded.refs?.[0] as { data?: string }).data).toBeUndefined()

    // 3) Option+Up (alt+up) 发撤回，待服务端 input.pending(withdrawnRefs) 确认后回填草稿 -> 保留 blob 且可再次提交
    stage.press({ kind: 'alt+up' })
    expect(stage.commands().findLast((one) => one.type === 'input.manage')).toMatchObject({
      type: 'input.manage',
      action: 'withdraw',
      ref: qRef,
      revision: 1,
    })
    expect(stage.shell.getView().queued.map((one) => one.ref)).toEqual([qRef])
    expect(stage.shell.getView().draft).toBe('')

    stage.feed([event('input.pending', { inputs: [], withdrawnRefs: [qRef] })] as readonly KernelEvent[])
    expect(stage.shell.getView().queued).toEqual([])
    expect(stage.shell.getView().draft).toBe('Image#1 检查队列贴图')
    expect(stage.shell.getView().refs[0]).toMatchObject({
      kind: 'image',
      blob: 'sha256-materialized-blob',
    })
    expect((stage.shell.getView().refs[0] as { data?: string }).data).toBeUndefined()

    stage.press({ kind: 'enter' })
    const secondSubmit = stage.commands().findLast((one) => one.type === 'input.submit')
    expect(secondSubmit?.type).toBe('input.submit')
    if (secondSubmit?.type === 'input.submit') {
      expect(secondSubmit.refs?.[0]).toMatchObject({
        kind: 'image',
        blob: 'sha256-materialized-blob',
      })
      expect((secondSubmit.refs?.[0] as { data?: string }).data).toBeUndefined()
    }
  })
})

const VALID_PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)
const TRUNCATED_PNG = VALID_PNG.slice(0, 40)

describe('validateImageBytes 与 prepareClipboardImage（纯内存校验与指纹）', () => {
  test('真图通过并返回 MIME；超 5 MiB、半截与非法字节按语义拒绝且不泄文件名', () => {
    expect(validateImageBytes(VALID_PNG, '剪贴板里这一张')).toEqual({ ok: true, mime: 'image/png' })

    const huge = new Uint8Array(5 * 1024 * 1024 + 1)
    huge.set(VALID_PNG, 0)
    const checkedHuge = validateImageBytes(huge, '剪贴板里这一张')
    expect(checkedHuge.ok).toBe(false)
    if (!checkedHuge.ok) {
      expect(checkedHuge.reason).toContain('剪贴板里这一张')
      expect(checkedHuge.reason).toContain('超过单张图片的上限 5 MiB')
      expect(checkedHuge.reason).not.toContain('.png')
    }

    const checkedTruncated = validateImageBytes(TRUNCATED_PNG, '剪贴板里这一张')
    expect(checkedTruncated.ok).toBe(false)
    if (!checkedTruncated.ok) expect(checkedTruncated.reason).toContain('没传完的 PNG')

    expect(validateImageBytes(new Uint8Array([1, 2, 3, 4]), '剪贴板里这一张').ok).toBe(false)
  })

  test('prepareClipboardImage 合法图片返回指纹/MIME/base64，无效与空剪贴板返回原因', async () => {
    const got = await prepareClipboardImage(async () => ({ ok: true, bytes: VALID_PNG }))
    expect(got).toEqual({
      ok: true,
      image: {
        fingerprint: createHash('sha256').update(VALID_PNG).digest('hex'),
        mime: 'image/png',
        name: '剪贴板',
        label: '剪贴板',
        bytes: VALID_PNG.length,
        dataBase64: Buffer.from(VALID_PNG).toString('base64'),
      },
    })

    const truncated = await prepareClipboardImage(async () => ({ ok: true, bytes: TRUNCATED_PNG }))
    expect(truncated.ok).toBe(false)
    if (!truncated.ok) expect(truncated.reason).toContain('没传完的 PNG')

    const huge = new Uint8Array(5 * 1024 * 1024 + 1)
    huge.set(VALID_PNG, 0)
    const over = await prepareClipboardImage(async () => ({ ok: true, bytes: huge }))
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.reason).toContain('超过单张图片的上限 5 MiB')

    expect(await prepareClipboardImage(async () => ({ ok: false, reason: '剪贴板是空的' }))).toEqual({
      ok: false,
      reason: '剪贴板是空的',
    })
  })
})
