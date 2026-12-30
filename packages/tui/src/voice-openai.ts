import {
  ConfigError, DEFAULT_VOICE_TIMEOUT_MS, normalizeBaseURL, resolveVoiceApiKey,
  type VoiceOpenAIConfig,
} from '@magic/protocol'

/** 开麦前冻结本次转写的目标和凭据，避免录音过程中设置变更导致串发。 */
export function resolveTranscription(config: VoiceOpenAIConfig | undefined, env: Readonly<Record<string, string | undefined>>) {
  const model = config?.model?.trim()
  if (!config?.baseURL || !model) throw new ConfigError('', '请先填写语音服务地址和转写模型。')
  let url: URL
  try { url = new URL(normalizeBaseURL(config.baseURL) + '/audio/transcriptions') } catch {
    throw new ConfigError('', '语音服务地址无效，请检查服务基础地址。')
  }
  return {
    url, model, language: config.language?.trim(), timeoutMs: config.timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS,
    apiKey: resolveVoiceApiKey(config, env),
  }
}

class TranscriptionError extends Error {}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const cancel = () => { void reader.cancel().catch(() => {}) }
  const limit = response.ok ? 1024 * 1024 : 4096
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > limit) {
        cancel()
        // 截断的错误体可能只包含部分密钥，直接舍弃。
        if (!response.ok) return ''
        throw new TranscriptionError('转写响应超过 1 MiB，请检查服务地址。')
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function errorDetail(body: string, apiKey?: string): string {
  try {
    const message = JSON.parse(body)?.error?.message
    if (typeof message === 'string') body = message
  } catch { /* 代理也可能直接返回纯文本错误。 */ }
  const plain = Bun.stripANSI(body).replace(/[\p{Cc}\p{Cf}]/gu, ' ')
  const safe = apiKey ? plain.replaceAll(apiKey, '***') : plain
  return safe.replace(/Bearer\s+\S+/gi, 'Bearer ***').trim().slice(0, 200)
}

export type VoiceFetch = (url: URL, init: RequestInit) => Promise<Response>

export async function transcribe(
  target: ReturnType<typeof resolveTranscription>,
  audio: Blob,
  controller: AbortController,
  send: VoiceFetch = globalThis.fetch,
): Promise<string> {
  const { url, model, language, apiKey, timeoutMs } = target
  const form = new FormData()
  form.append('file', audio, 'voice.wav')
  form.append('model', model)
  form.append('response_format', 'json')
  if (language) form.append('language', language)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await send(url, {
      method: 'POST', body: form, redirect: 'manual', signal: controller.signal,
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    })
    const status = `HTTP ${response.status}`
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {})
      throw new TranscriptionError(`${status}，拒绝重定向，请填写转写服务的最终地址。`)
    }
    const body = await readBody(response, controller.signal)
    if (!response.ok) {
      const detail = errorDetail(body, apiKey)
      const hint = response.status === 401 || response.status === 403 ? '鉴权失败，请检查 API Key' : '转写服务请求失败'
      throw new TranscriptionError(`${hint}（${status}）${detail ? '：' + detail : ''}`)
    }
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (type === 'text/plain') return body
    if (type !== 'application/json' && !type?.endsWith('+json')) {
      throw new TranscriptionError('转写服务未返回 JSON 或纯文本，请检查服务地址及代理配置。')
    }
    let text: unknown
    try { text = JSON.parse(body)?.text } catch { /* 与缺失 text 一并报告。 */ }
    if (typeof text !== 'string') throw new TranscriptionError('转写服务未返回有效的 JSON text 字符串。')
    return text
  } catch (error) {
    if (controller.signal.aborted) throw new TranscriptionError(`转写超时（${timeoutMs} ms），请检查服务状态或调整超时。`)
    if (error instanceof TranscriptionError) throw error
    // 不回显底层错误，fetch 的异常可能包含 Authorization 等请求参数。
    throw new TranscriptionError('无法连接转写服务或连接中断，请检查服务地址、网络及服务是否已启动。')
  } finally {
    clearTimeout(timer)
  }
}
