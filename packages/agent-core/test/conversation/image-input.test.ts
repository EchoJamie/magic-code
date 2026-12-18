/**
 * 图片与模型能力 —— 判据：**明确不支持就整条不跑** · **不知道就照发**。
 *
 * 这一层咬的是**发出去之前那一道闸**（设计 · 文件与图片：「模型明确不支持图像时保留输入，
 * 提示换模型或移除图片，**不能静默丢图发文字**」；「未知能力的实际请求失败如实报错」）。
 *
 * 三态各考一条（探针的返回值就是这三态）：
 * - `false` —— **明确不支持** ⇒ `rejected`：不落 `user` 条目 · 不进请求 · 说得出为什么；
 * - `true` —— 支持 ⇒ 照常跑；
 * - `undefined`（不给探针）——**不知道** ⇒ 照常跑（未知**不冒充**「不支持」）。
 *
 * 「图到底进没进请求」在本文件只验到 `ModelRequest`（内核侧形态）；**出站请求体**那一层
 * 在 `packages/agent-core/test/model/` 的用例里（那边才有真 HTTP 体的形状），端到端在 `apps/cli/test/`。
 */

import { describe, expect, test } from 'bun:test'
import type { MaterialLoad } from '@magic/protocol'
import type { Materials } from '@magic/agent-core'
import { agentLoop } from '../../src/conversation/agent-loop.ts'
import type { InputOutcome, LoopRuntime } from '../../src/conversation/agent-loop.ts'
import { createRefDelivery } from '../../src/conversation/refs.ts'
import { materializeInputImages, readSessionImageExport } from '../../src/conversation/index.ts'
import { makeLoopRuntime, makeStage } from './support/harness.ts'
import type { Stage } from './support/harness.ts'

/** 1×1 真 PNG——这里当「用户选的那张图」（本文件不判完整性，那在执行域）。 */
const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)

/** 固定给一张图的材料面。 */
function imageMaterials(): Materials {
  return {
    load: async (requests): Promise<MaterialLoad> => ({
      ok: true,
      materials: requests.map((request) => ({
        kind: 'image' as const,
        path: request.source,
        label: 'shot.png',
        name: 'shot.png',
        mime: 'image/png',
        bytes: PNG,
      })),
    }),
    candidates: async () => ({ rows: [] }),
  }
}

const IMAGE_REF = { kind: 'file' as const, at: 2, marker: '@shot.png', source: '/ws/shot.png' }

/** 一条**带图**的交代——三态用例共用这一份开场白。 */
function runWithImage(
  stage: Stage,
  acceptsImages: (() => boolean | undefined) | undefined,
): Promise<InputOutcome> {
  const runtime: LoopRuntime = makeLoopRuntime(stage, {
    refs: createRefDelivery({ materials: imageMaterials(), blobs: stage.records.blobs }),
    ...(acceptsImages === undefined ? {} : { acceptsImages }),
  })

  return agentLoop(runtime, { text: '看 @shot.png', refs: [IMAGE_REF] }, new AbortController().signal)
}

describe('图片与当前模型对不对得上', () => {
  test('**明确不支持** ⇒ 整条不跑：不落用户条目 · 不进请求 · 说得清为什么、怎么办', async () => {
    const stage = makeStage({ turns: [{ text: '看图说话' }] })

    expect(await runWithImage(stage, () => false)).toBe('rejected')

    // ① 没进会话（那句话内核没接住——不落 `user` 条目）
    expect(stage.records.entries.filter((entry) => entry.kind === 'user')).toHaveLength(0)
    // ② 一个模型请求都没发
    expect(stage.gateway.requests).toHaveLength(0)

    // ③ 缘由说得出「哪几张、两条出路」
    const settled = stage.sink.events.find((event) => event.kind === 'input.settled')
    expect(settled?.kind).toBe('input.settled')
    if (settled?.kind !== 'input.settled') return
    expect(settled.data.ok).toBe(false)
    expect(settled.data.reason).toContain('shot.png')
    expect(settled.data.reason).toContain('不支持图片')
    expect(settled.data.reason).toContain('换一个支持看图的模型')
  })

  test('**支持** ⇒ 照常跑，图跟着进请求', async () => {
    const stage = makeStage({ turns: [{ text: '看图说话' }] })

    expect(await runWithImage(stage, () => true)).toBe('settled')
    expect(stage.gateway.requests).toHaveLength(1)

    const user = stage.gateway.requests[0]?.messages.find((message) => message.role === 'user')
    expect(Array.isArray(user?.content)).toBe(true)
    if (!Array.isArray(user?.content)) return

    const image = user.content.find((part) => part.type === 'image')
    expect(image?.type === 'image' && image.mime).toBe('image/png')
  })

  test('**不知道**（没有探针）⇒ 照发——未知不冒充「不支持」', async () => {
    const stage = makeStage({ turns: [{ text: '看图说话' }] })

    expect(await runWithImage(stage, undefined)).toBe('settled')
    expect(stage.gateway.requests).toHaveLength(1)
  })

  test('纯文字交代**不惊动**这道闸（探针说「不支持」也照跑）', async () => {
    const stage = makeStage({ turns: [{ text: '好' }] })
    const outcome = await agentLoop(
      makeLoopRuntime(stage, { acceptsImages: () => false }),
      { text: '就一句话' },
      new AbortController().signal,
    )

    expect(outcome).toBe('settled')
    expect(stage.gateway.requests).toHaveLength(1)
  })
})

describe('剪贴板 base64 原子落库与跨会话图片导出校验', () => {
  test('`materializeInputImages` 任一图非法（无效 base64 / 半截图 / 超 5 MiB）时零写入 blob 并拒绝', async () => {
    let puts = 0
    const blobs = {
      put: async () => {
        puts += 1
        return 'blob-never'
      },
      get: async () => new Uint8Array(),
    }
    const validBase64 = Buffer.from(PNG).toString('base64')
    const truncatedBase64 = Buffer.from(PNG.slice(0, 40)).toString('base64')

    const mixed = await materializeInputImages(
      {
        text: 'Image#1 Image#2',
        refs: [
          { kind: 'image', at: 0, marker: 'Image#1', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png', data: validBase64 },
          { kind: 'image', at: 8, marker: 'Image#2', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png', data: truncatedBase64 },
        ],
      },
      blobs,
    )
    expect(mixed.ok).toBe(false)
    expect(puts).toBe(0)

    const badBase64 = await materializeInputImages(
      {
        text: 'Image#1',
        refs: [
          { kind: 'image', at: 0, marker: 'Image#1', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png', data: 'not-base64!' },
        ],
      },
      blobs,
    )
    expect(badBase64.ok).toBe(false)
    expect(puts).toBe(0)

    const valid = await materializeInputImages(
      {
        text: 'Image#1',
        refs: [
          { kind: 'image', at: 0, marker: 'Image#1', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png', data: validBase64 },
        ],
      },
      blobs,
    )
    expect(valid.ok).toBe(true)
    expect(puts).toBe(1)
    if (valid.ok) {
      const ref = valid.input.refs?.[0]
      expect(ref?.kind === 'image' && ref.blob).toBe('blob-never')
      expect(ref?.kind === 'image' && 'data' in ref).toBe(false)
    }
  })

  test('`readSessionImageExport` 校验会话条目归属：拒绝对未引用 blob 或跨会话的读取', async () => {
    let gets = 0
    const records = {
      async *readEntries(session: string) {
        if (session === 's1') {
          yield {
            id: 1,
            kind: 'user' as const,
            at: 1,
            content: { text: 'Image#1' },
            payload: {
              refs: [{ kind: 'image' as const, at: 0, marker: 'Image#1', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png', blob: 'blob-s1' }],
            },
          }
        }
      },
      blobs: {
        put: async () => 'unused',
        get: async () => {
          gets += 1
          return PNG
        },
      },
    }

    // 跨会话指定 session !== activeSession → 直接拒且不读 blob
    const cross = await readSessionImageExport({
      records,
      session: 's2',
      activeSession: 's1',
      blob: 'blob-s2',
      name: 'secret.png',
      mime: 'image/png',
    })
    expect(cross.problem).toBeDefined()
    expect(cross.data).toBeUndefined()
    expect(gets).toBe(0)

    // 试图在当前会话 s1 下越权读取属于 s2 的 blob → 直接拒且不读 blob
    const foreignBlob = await readSessionImageExport({
      records,
      session: 's1',
      activeSession: 's1',
      blob: 'blob-s2',
      name: 'secret.png',
      mime: 'image/png',
    })
    expect(foreignBlob.problem).toBeDefined()
    expect(foreignBlob.data).toBeUndefined()
    expect(gets).toBe(0)

    // 合法读取当前会话引用过的 blob → 返回 base64 data
    const valid = await readSessionImageExport({
      records,
      session: 's1',
      activeSession: 's1',
      blob: 'blob-s1',
      name: 'shot.png',
      mime: 'image/png',
    })
    expect(valid.problem).toBeUndefined()
    expect(valid.data).toBe(Buffer.from(PNG).toString('base64'))
    expect(gets).toBe(1)
  })
})
