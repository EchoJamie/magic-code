import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveTranscription, transcribe } from '../src/voice-openai.ts'

test('向本地转写服务上传 WAV 与模型参数，原样返回文本', async () => {
  let received: unknown
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      // Bun 的 formData() 会按扩展名重算 MIME，按原始 multipart 验证发送值。
      const raw = await request.clone().text()
      const form = await request.formData()
      const file = form.get('file') as File
      received = {
        path: new URL(request.url).pathname, method: request.method,
        auth: request.headers.get('authorization'), name: file.name, wav: raw.includes('Content-Type: audio/wav\r\n'),
        model: form.get('model'), language: form.get('language'), format: form.get('response_format'),
        content: await file.text(),
      }
      return Response.json({ text: ' 语音 👋 ' })
    },
  })
  try {
    const target = resolveTranscription({
      baseURL: new URL('/asr/v1/', server.url).href, model: 'whisper-1', language: 'en', apiKey: 'test-key',
    }, {})
    const data = new Blob(['test data'], { type: 'audio/wav' })
    expect(await transcribe(target, data, new AbortController())).toBe(' 语音 👋 ')
    expect(received).toEqual({
      path: '/asr/v1/audio/transcriptions', method: 'POST', auth: 'Bearer test-key',
      name: 'voice.wav', wav: true, model: 'whisper-1', language: 'en', format: 'json', content: 'test data',
    })
  } finally {
    await server.stop(true)
  }
})

test.skipIf(process.platform !== 'darwin')('Swift 助手在申请任何权限之前拒绝录音参数缺值、冲突与未知选项', () => {
  const home = mkdtempSync(join(tmpdir(), 'magic-voice-'))
  try {
    const env = { HOME: home, PATH: process.env.PATH, TMPDIR: home }
    const helper = join(home, 'magic-voice')
    const source = join(import.meta.dir, '..', 'voice')
    const compiled = Bun.spawnSync(['swiftc', join(source, 'main.swift'), join(source, 'Hotkey.swift'), '-o', helper], { env })
    expect(compiled.exitCode, compiled.stderr.toString()).toBe(0)
    const file = join(home, 'sample.wav')
    for (const args of [['--record'], ['--record', file, '--unknown'], ['--record', file, '--listen'], ['--record', file, '--max', '0']]) {
      const run = Bun.spawnSync([helper, ...args], { env })
      expect(run.exitCode).toBe(1)
      expect(JSON.parse(run.stdout.toString())).toMatchObject({ type: 'error', code: 'invalid-args' })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 60_000)
