import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveTranscription, transcribe, type VoiceFetch } from '../src/voice-openai.ts'
import { startVoice } from '../src/voice.ts'

const service = { baseURL: 'http://localhost/v1/', model: 'test' }
const key = 'fake-secret'
const target = resolveTranscription(service, { MAGIC_VOICE_API_KEY: key })
const audio = new Blob([new Uint8Array(64)], { type: 'audio/wav' })
const upload = (response: Response) => transcribe(target, audio, new AbortController(), async () => response)

describe('独立语音转写', () => {
  test('开麦前检查地址和模型，服务是否可用由转写请求决定', () => {
    expect(() => resolveTranscription({ ...service, model: ' ' }, {})).toThrow('模型')
    expect(() => resolveTranscription({ ...service, baseURL: 'https://asr.invalid/v1?key=secret' }, {})).toThrow('地址')
    const target = resolveTranscription({ baseURL: 'https://asr.invalid/custom/', model: ' local ' }, {})
    expect(target.url.href).toBe('https://asr.invalid/custom/audio/transcriptions')
    expect(target.model).toBe('local')
  })

  test('配置凭据优先，其次读取终端环境，未配置时省略认证和语言', async () => {
    const configured = resolveTranscription({ ...service, apiKey: 'local' }, { MAGIC_VOICE_API_KEY: key })
    expect(configured.apiKey).toBe('local')
    expect(target.apiKey).toBe(key)
    expect(() => resolveTranscription(service, { MAGIC_VOICE_API_KEY: 'invalid\r\n' })).toThrow('API Key')
    await transcribe(resolveTranscription(service, {}), audio, new AbortController(), async (_, init) => {
      expect(new Headers(init.headers).has('Authorization')).toBeFalse()
      expect((init.body as FormData).has('language')).toBeFalse()
      expect(init.redirect).toBe('manual')
      return Response.json({ text: '' })
    })
  })

  test('仅接收 JSON 的 text 字符串或纯文本，保留空串、标点、空白及 emoji', async () => {
    const original = '  试一下 Magic! 🎧\n'
    expect(await upload(Response.json({ text: '' }))).toBe('')
    expect(await upload(Response.json({ text: original, extra: 1 }, { headers: { 'Content-Type': 'application/asr+json' } }))).toBe(original)
    expect(await upload(new Response(original, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }))).toBe(original)
    await expect(upload(Response.json({ text: null }))).rejects.toThrow('text')
    await expect(upload(new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }))).rejects.toThrow('JSON 或纯文本')
    await expect(upload(new Response('', { status: 307 }))).rejects.toThrow('拒绝重定向')
  })

  test('鉴权与服务端错误不泄露密钥、Bearer、控制字符或底层异常', async () => {
    const message = `\x1B[31m拒绝\x1B[0m ${key} Bearer other-secret\n`
    for (const response of [Response.json({ error: { message } }, { status: 401 }), new Response(message, { status: 500 })]) {
      await expect(upload(response)).rejects.toThrow(`HTTP ${response.status}）：拒绝 *** Bearer ***`)
    }
    const fail = async () => { throw new Error(key) }
    await expect(transcribe(target, audio, new AbortController(), fail)).rejects.toThrow('无法连接转写服务')
  })

  test('超限成功体拒收，超限错误体保留状态码并舍弃摘要，超时覆盖读取响应体', async () => {
    await expect(upload(new Response('a'.repeat(1048577)))).rejects.toThrow('1 MiB')
    await expect(upload(new Response('a'.repeat(4097), { status: 500 }))).rejects.toThrow(/HTTP 500）$/)
    const pending = new Response(new ReadableStream({ pull() {} }))
    await expect(transcribe({ ...target, timeoutMs: 1 }, audio, new AbortController(), async () => pending))
      .rejects.toThrow('超时')
  })
})

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function recording(send: VoiceFetch, initialFiles?: (tmp: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'magic-asr-'))
  directories.push(directory)
  const tmp = join(directory, 'tmp')
  mkdirSync(tmp)
  initialFiles?.(tmp)
  const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} })
  const child = Object.assign(new EventEmitter(), { stdout: stream(), stderr: stream(), stdin: stream(), kill() {} })
  const results: string[] = []
  const settled = Promise.withResolvers<string>()
  const done = (result: string) => { results.push(result); settled.resolve(result) }
  let path = ''
  const session = startVoice({ onFinal: done, onError: done }, {
    directory, config: { backend: 'openai', openai: { ...service, apiKey: key } }, fetch: send,
    ensureBinary: async () => ({ path: 'mock' }),
    spawn: ((_: string, args: string[]) => {
      expect(args[0]).toBe('--record')
      path = args[1]!
      writeFileSync(path, new Uint8Array(64))
      return child
    }) as never,
  })
  await Promise.resolve()
  const finish = (peakRms: number) => {
    child.stdout.emit('data', JSON.stringify({ type: 'recorded', peakRms, writtenFrames: 10, path, stopReason: 'manual' }))
    child.stdout.emit('end')
    child.emit('close', 0)
  }
  return { tmp, path, results, result: settled.promise, finish, session }
}

test('录音前清除遗留临时文件，低增益录音在上传之前删除，助手先退出也能正常收下结果', async () => {
  let orphan = ''
  let current = ''
  const pending = Promise.withResolvers<Response>()
  let removed = false
  const capture = await recording(async () => {
    removed = !existsSync(capture.path)
    return pending.promise
  }, (tmp) => {
    orphan = join(tmp, `voice-${process.pid}-${crypto.randomUUID()}.wav`)
    current = join(tmp, `voice-${process.pid}-${crypto.randomUUID()}.wav`)
    writeFileSync(orphan, '')
    utimesSync(orphan, 1, 1)
    writeFileSync(current, '')
  })
  expect(statSync(capture.tmp).mode & 0o777).toBe(0o700)
  expect(existsSync(orphan)).toBeFalse()
  expect(existsSync(current)).toBeTrue()
  capture.finish(0.001)
  expect(removed).toBeTrue()
  expect(capture.results).toEqual([])
  pending.resolve(Response.json({ text: '语音' }))
  expect(await capture.result).toBe('语音')
})

test('手动停止遇到纯静音时提示，接近静音时无内容收束，均不上传', async () => {
  let called = false
  for (const peak of [0, 0.0008]) {
    const capture = await recording(async () => { called = true; return Response.json({ text: '无效' }) })
    capture.finish(peak)
    expect(await capture.result).toBe(peak === 0 ? 'muted' : '')
    expect(existsSync(capture.path)).toBeFalse()
  }
  expect(called).toBeFalse()
})

test('取消中断在途请求，忽略晚到的助手退出和响应', async () => {
  let signal: AbortSignal | null | undefined
  const pending = Promise.withResolvers<Response>()
  const capture = await recording(async (_, init) => { signal = init.signal; return pending.promise })
  capture.finish(0.2)
  capture.session.cancel()
  expect(signal?.aborted).toBeTrue()
  pending.resolve(Response.json({ text: '迟到' }))
  await pending.promise
  expect(capture.results).toEqual([])
})
