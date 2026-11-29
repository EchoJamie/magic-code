import { describe, expect, test } from 'bun:test'
import { verifyDelivery } from '../src/delivery-verify.ts'
import type { KernelEvent, ModelGateway, ModelResult, WorkNode } from '@magic/contracts'

/** 环回夹具：合成的模型网关（零付费）——按脚本吐一行 JSON 回答。 */
function fakeGateway(answer: string, opts: { readonly fail?: boolean } = {}): ModelGateway {
  return {
    stream() {
      const events: KernelEvent[] = opts.fail === true
        ? [{ kind: 'model.error', data: { message: '合成失败' } } as KernelEvent]
        : [{ kind: 'model.delta', data: { channel: 'text', text: answer } } as KernelEvent]
      const result: ModelResult = opts.fail === true ? { finishReason: 'error', complete: false } : { finishReason: 'stop', complete: true }
      return { events: (async function* () { for (const event of events) yield event })(), result: Promise.resolve(result) }
    },
  }
}

const node: WorkNode = {
  nodeId: 'n1', collaborationId: 'c1', scope: '做 A', expects: 'A 完成且回归通过',
  state: 'working', dependsOn: [], at: 1, instantiateSpec: { tools: [] },
}

describe('A11 · 交付核验轻档（独立无上下文）', () => {
  test('解析满足/缺项/存疑三段；entry 形制产物机械核对', async () => {
    const seen: string[] = []
    const verification = await verifyDelivery({
      gateway: fakeGateway('{"satisfied":["A 完成"],"missing":["回归未跑"],"uncertain":["产物内容待人工对照"]}'),
      node,
      pack: { conclusion: 'A 完成', artifacts: ['origin#12', '报告.md'], verified: [], unresolved: [] },
      evidenceExists: async ref => { seen.push(ref); return ref === 'origin#12' },
      now: () => 100,
    })
    expect(verification.nodeId).toBe('n1')
    expect(verification.satisfied).toEqual(['A 完成'])
    expect(verification.missing).toEqual(['回归未跑'])
    // 路径形制产物没有可机械核对的引用——进存疑，不伪造判定
    expect(verification.uncertain).toEqual(['产物「报告.md」无可机械核对的引用形制（路径核对属阶段二重档）', '产物内容待人工对照'])
    expect(seen).toEqual(['origin#12'])
  })

  test('核验调用失败不伪造结论——全部归存疑并注明原因', async () => {
    const verification = await verifyDelivery({
      gateway: fakeGateway('', { fail: true }),
      node, pack: { conclusion: 'A', artifacts: [], verified: [], unresolved: [] },
      evidenceExists: async () => true,
      now: () => 100,
    })
    expect(verification.satisfied).toEqual([])
    expect(verification.missing).toEqual([])
    expect(verification.uncertain[0]).toContain('核验未完成')
  })

  test('回复带解释文字时提取 JSON 行', async () => {
    const verification = await verifyDelivery({
      gateway: fakeGateway('好的，核验如下：\n{"satisfied":["x"],"missing":[],"uncertain":[]}\n以上。'),
      node, pack: { conclusion: 'A', artifacts: [], verified: [], unresolved: [] },
      evidenceExists: async () => true,
      now: () => 100,
    })
    expect(verification.satisfied).toEqual(['x'])
  })
})
