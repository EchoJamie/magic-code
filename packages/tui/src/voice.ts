/** 语音助手只在本机启动。默认端侧识别，选择独立服务时助手只录音，由本进程转写。 */
import { ConfigError, type VoiceConfig } from '@magic/protocol'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, chmodSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { resolveTranscription, transcribe, type VoiceFetch } from './voice-openai.ts'

/** 助手按行发送 JSON，见 voice/main.swift。 */
type VoiceEvent =
  | { readonly type: 'started' }
  | { readonly type: 'silence' }
  | { readonly type: 'recorded'; readonly writtenFrames: number; readonly peakRms: number; readonly stopReason: 'silence' | 'manual' | 'max' }
  | { readonly type: 'final'; readonly text: string }
  | { readonly type: 'error'; readonly code: string; readonly message?: string }

export type VoiceHandlers = {
  readonly onTranscribing?: () => void
  /** 拿到最终文字——**只来一次**。 */
  readonly onFinal: (text: string) => void
  /** 失败：`code` 是助手给的那几个，`message` 是它带的原因（可能没有）。 */
  readonly onError: (code: string, message?: string) => void
}

export type VoiceRuntimeOptions = {
  readonly directory: string
  readonly config?: VoiceConfig
  readonly fetch?: VoiceFetch
  readonly ensureBinary?: (directory: string) => Promise<{ path: string } | { reason: string }>
  readonly spawn?: typeof spawn
}

/** 一次录音的把手：`stop` 收尾转写，`cancel` 直接丢掉（不产生文字）。 */
export type VoiceSession = {
  readonly stop: () => void
  readonly cancel: () => void
}

const sources = ['main.swift', 'Hotkey.swift'].map((name) => join(import.meta.dir, '..', 'voice', name))
const plist = join(import.meta.dir, '..', 'voice', 'Info.plist')

/** Bun 的虚拟路径不能直接 spawn，按内容指纹释放已签名的助手。 */
async function materializeEmbedded(directory: string, newest: number): Promise<{ path: string } | null> {
  let bytes: Buffer
  try {
    const module = (await import('../voice/build/magic-voice.bin', { with: { type: 'file' } })) as { default: string }
    const embedded = module.default
    // 源码态可能留有上次打包的旧助手，不能让它忽略新的录音参数。
    if (!embedded.startsWith('/$bunfs/') && statSync(embedded).mtimeMs < newest) return null
    bytes = readFileSync(embedded)
  } catch { return null }
  // 空文件是**占位**（仓库里没有编好的那份）：当没有。
  if (bytes.length === 0) return null

  const path = join(directory, `magic-voice-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}`)
  if (!existsSync(path)) {
    mkdirSync(directory, { recursive: true })
    const temp = join(directory, `.magic-voice-${process.pid}-${randomUUID()}.tmp`)
    try {
      writeFileSync(temp, bytes)
      chmodSync(temp, 0o755)
      renameSync(temp, path)
    } catch (error) {
      removeFile(temp)
      throw error
    }
  }
  return { path }
}

type Binary = { path: string } | { reason: string }

async function prepareBinary(directory: string): Promise<Binary> {
  const mtime = (file: string) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0
  const plistTime = mtime(plist)
  const newest = Math.max(...sources.map(mtime), plistTime)
  const embedded = await materializeEmbedded(directory, newest)
  if (embedded) return embedded
  const cached = join(directory, 'magic-voice')
  if (newest === 0) return { reason: '本机没有可用的语音助手（既没有嵌在 CLI 里的，也找不到源码）。' }
  if (mtime(cached) >= newest) return { path: cached }

  mkdirSync(directory, { recursive: true })
  const temp = join(directory, `.magic-voice-${randomUUID()}.tmp`)
  const built = await new Promise<{ ok: true } | { ok: false; reason: string }>((resolve) => {
    const child = spawn('swiftc', ['-O', ...sources, '-o', temp, ...(plistTime ? ['-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', plist] : [])], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => resolve({ ok: false, reason: error.message }))
    child.on('close', (code) => { resolve(code === 0 ? { ok: true } : { ok: false, reason: stderr.trim() || `swiftc 退出码 ${String(code)}` }) })
  })
  try {
    if (!built.ok) return { reason: `编不出语音助手：${built.reason}` }
    renameSync(temp, cached)
    return { path: cached }
  } finally {
    removeFile(temp)
  }
}

const preparing = new Map<string, Promise<Binary>>()

function ensureBinary(directory: string): Promise<Binary> {
  const active = preparing.get(directory)
  if (active) return active
  const prepared = prepareBinary(directory).finally(() => { preparing.delete(directory) })
  preparing.set(directory, prepared)
  return prepared
}

function removeFile(path: string): void {
  try { unlinkSync(path) } catch { /* 已移除或等待下次录音清理。 */ }
}

function newRecording(directory: string): string {
  const tmp = join(directory, 'tmp')
  mkdirSync(tmp, { recursive: true, mode: 0o700 })
  chmodSync(tmp, 0o700)
  const cutoff = Date.now() - 3_600_000
  for (const name of readdirSync(tmp)) {
    const match = /^voice-([1-9]\d*)-[0-9a-f-]{36}\.wav$/.exec(name)
    if (!match) continue
    const path = join(tmp, name)
    try {
      if (statSync(path).mtimeMs < cutoff) removeFile(path)
      else process.kill(Number(match[1]), 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') removeFile(path)
    }
  }
  return join(tmp, `voice-${process.pid}-${randomUUID()}.wav`)
}

function readLines(child: ChildProcessWithoutNullStreams, receive: (line: string) => void) {
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()!
    for (const line of lines) receive(line)
  })
  child.stdout.on('end', () => { if (buffer) receive(buffer) })
}

/** 监听只上报按下与松开。焦点判断归外壳，同一轻点只能触发一个 Magic 窗口。 */
export function startVoiceHotkey(onTap: (phase: 'down' | 'up') => void, options: VoiceRuntimeOptions): () => void {
  const resolveBinary = options.ensureBinary ?? ensureBinary
  const spawnProcess = options.spawn ?? spawn
  let child: ChildProcessWithoutNullStreams | null = null
  let stopped = false

  void (async () => {
    const binary = await resolveBinary(options.directory)
    if ('reason' in binary) return
    if (stopped) return
    const started = spawnProcess(binary.path, ['--listen'], { stdio: ['pipe', 'pipe', 'pipe'] })
    child = started
    started.stdin.on('error', () => {})
    started.on('error', () => {
      // Spawn failures (e.g. ENOENT / EACCES) must not emit an unhandled 'error' crashing the TUI.
      if (child === started) child = null
    })
    readLines(started, (line) => {
      if (line.includes('"hotkey"')) onTap(/"phase"\s*:\s*"down"/.test(line) ? 'down' : 'up')
    })
    started.stderr.resume()
  })().catch(() => { /* 监听不可用时不影响键盘输入。 */ })

  return () => {
    stopped = true
    try { child?.kill('SIGTERM') } catch { /* 已经退了 */ }
  }
}

/**
 * 开一次录音。返回时助手可能还没起完——**事件走回调**，调用方只管状态。
 *
 * 失败一律经 `onError` 报（不抛），也**不静默**：说不出来的时候用户要知道为什么。
 */
export function startVoice(handlers: VoiceHandlers, options: VoiceRuntimeOptions): VoiceSession {
  const resolveBinary = options.ensureBinary ?? ensureBinary
  const spawnProcess = options.spawn ?? spawn
  let child: ChildProcessWithoutNullStreams | null = null
  const controller = new AbortController()
  let wav: string | undefined
  let stopRequested = false
  let settled = false
  let recorded = false

  const cleanup = () => { if (wav) removeFile(wav) }
  const settle = (run: () => void): void => {
    if (settled) return
    settled = true
    cleanup()
    run()
  }

  void (async () => {
    const target = options.config?.backend === 'openai'
      ? resolveTranscription(options.config.openai, process.env)
      : undefined
    const binary = await resolveBinary(options.directory)
    if (settled) return
    if (stopRequested) return settle(() => handlers.onFinal(''))
    if ('reason' in binary) return settle(() => handlers.onError('unavailable', binary.reason))

    if (target) wav = newRecording(options.directory)
    const started = spawnProcess(binary.path, wav ? ['--record', wav] : [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child = started
    started.stdin.on('error', () => {}) // stop 与助手退出并发时可能 EPIPE。
    started.on('error', (error) => settle(() => handlers.onError('spawn', error.message)))

    const receive = (line: string) => {
      if (settled || recorded || !line) return
      let event: VoiceEvent
      try { event = JSON.parse(line) as VoiceEvent } catch { return }
      if (event?.type === 'error') return settle(() => handlers.onError(event.code, event.message))
      if (event?.type === 'silence') return handlers.onTranscribing?.()
      if (event?.type === 'final' && !target) return settle(() => handlers.onFinal(event.text))
      if (event?.type !== 'recorded' || !target || !wav) return
      recorded = true
      handlers.onTranscribing?.()
      if (settled) return
      // 低增益的轻声仍可手动送转写，数字静音不上传，以免模型凭空生成文字。
      if (event.writtenFrames <= 0 || event.peakRms < 0.001) {
        return settle(() => {
          if (event.stopReason === 'manual' && event.peakRms === 0) handlers.onError('muted')
          else handlers.onFinal('')
        })
      }

      let audio: Blob
      try {
        const size = statSync(wav).size
        if (size <= 44 || size > 25 * 1024 * 1024) return settle(() => handlers.onError('record'))
        audio = new Blob([readFileSync(wav)], { type: 'audio/wav' })
        unlinkSync(wav)
        wav = undefined
      } catch {
        return settle(() => handlers.onError('record'))
      }
      void transcribe(target, audio, controller, options.fetch).then(
        (text) => settle(() => handlers.onFinal(text)),
        (error: Error) => settle(() => handlers.onError('asr', error.message)),
      )
    }

    readLines(started, receive)
    let stderr = ''
    started.stderr.setEncoding('utf8')
    started.stderr.on('data', (chunk: string) => { stderr += chunk })
    started.on('close', () => {
      child = null
      // 助手录完即退出，此时 HTTP 请求可能仍在进行。
      if (settled) cleanup()
      else if (!recorded) settle(() => handlers.onError('exited', stderr.trim() || undefined))
    })
  })().catch((error) => {
    settle(() => {
      if (error instanceof ConfigError) handlers.onError('asr', error.message)
      else handlers.onError('unavailable', '无法准备语音助手或临时录音目录，请检查本机权限。')
    })
  })

  return {
    stop: () => {
      stopRequested = true
      try { child?.stdin.write('stop\n') } catch { /* 已经退了 */ }
    },
    cancel: () => {
      settled = true
      controller.abort()
      try { child?.kill('SIGTERM') } catch { /* 已经退了 */ }
      cleanup()
    },
  }
}
