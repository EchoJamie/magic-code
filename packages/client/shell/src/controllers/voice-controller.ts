import { NONE, type ShellEffect, type VoiceInput } from '../shell-types.ts'
import type { ShellView } from '../view.ts'

export type VoiceControllerDeps = {
  readonly voice: VoiceInput | undefined
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly noteResult: (from: ShellView, text: string) => ShellView
}

function voiceProblem(code: string, message?: string): string {
  switch (code) {
    case 'denied':
      return '还没有麦克风／语音识别的授权：到「系统设置 › 隐私与安全性 › 麦克风（与语音识别）」里给这个终端打开，再轻点右 ⌥。'
    case 'restricted':
      return '这台机器不允许语音识别（受系统限制），语音这一路用不了。'
    case 'auth-timeout':
      return '系统没有回应授权请求（可能弹窗在别的桌面或没点）。授权完再轻点右 ⌥。'
    case 'locale-unavailable':
      return '系统里没有中文（zh-CN）的识别资源，语音这一路用不了。'
    case 'on-device-unavailable':
      return '端侧识别还没就绪：先在「系统设置 › 键盘 › 听写」里装上中文，再来一次。'
    case 'no-input-device':
      return '这台机器上没有可用的麦克风。'
    case 'audio-start':
      return `开不了麦克风：${message ?? '系统没给设备'}`
    default:
      return message === undefined ? `语音这一路没走通（${code}）。` : `语音这一路没走通（${code}）：${message}`
  }
}

/** 语音输入会话控制器：管理录音开关、取消与晚到回调丢弃。 */
export function createVoiceController(deps: VoiceControllerDeps) {
  let voiceSession: { readonly stop: () => void; readonly cancel: () => void } | null = null
  let voiceRun = 0

  const toggleVoice = (): ShellEffect => {
    const voice = deps.voice
    if (voice === undefined) return NONE
    const view = deps.getView()
    if (view.voice?.state === 'transcribing') return NONE
    if (view.voice?.state === 'recording') {
      voiceSession?.stop()
      deps.commit({ ...view, voice: { state: 'transcribing' } })
      return NONE
    }
    if (voiceSession !== null) return NONE
    const run = voiceRun + 1
    voiceRun = run
    const session = voice.start({
      onFinal: (text) => {
        if (voiceRun !== run) return
        voiceSession = null
        const latest = deps.getView()
        const at = latest.caret
        deps.commit({
          ...latest,
          draft: latest.draft.slice(0, at) + text + latest.draft.slice(at),
          caret: at + text.length,
          voice: null,
        })
      },
      onError: (code, message) => {
        if (voiceRun !== run) return
        voiceSession = null
        deps.commit(deps.noteResult({ ...deps.getView(), voice: null }, voiceProblem(code, message)))
      },
    })
    voiceSession = session
    deps.commit({ ...deps.getView(), voice: { state: 'recording' } })
    return NONE
  }

  const cancelIfRecording = (): boolean => {
    const view = deps.getView()
    if (view.voice?.state !== 'recording') return false
    voiceSession?.cancel()
    voiceSession = null
    voiceRun += 1
    deps.commit({ ...view, voice: null })
    return true
  }

  const dispose = (): void => {
    voiceRun += 1
    voiceSession?.cancel()
    voiceSession = null
  }

  return {
    toggleVoice,
    cancelIfRecording,
    dispose,
  }
}
