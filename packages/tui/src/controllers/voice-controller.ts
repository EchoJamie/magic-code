import { insertText } from '../components/inline.ts'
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
    case 'mic-denied':
      return '请在「系统设置 › 隐私与安全性 › 麦克风」中允许这个终端使用麦克风。'
    case 'record':
      return '录音文件写入或读取失败，请检查本机磁盘空间和目录权限。'
    case 'muted':
      return '麦克风可能已静音或没有输入，请检查输入设备。'
    case 'asr':
      return message ?? '转写失败，请检查语音服务配置。'
    case 'invalid-args':
      return '语音助手参数错误，请检查助手版本。'
    case 'denied':
      return '还没有麦克风／语音识别的授权：到「系统设置 › 隐私与安全性 › 麦克风（与语音识别）」里给这个终端打开，再轻点右 ⌥。'
    case 'restricted':
      return '这台机器不允许语音输入（受系统限制），语音这一路用不了。'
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
  let active: ReturnType<VoiceInput['start']> | null = null
  let run = 0

  const toggleVoice = (): ShellEffect => {
    const view = deps.getView()
    if (!deps.voice || view.dock.kind !== 'input' || view.question?.kind === 'secret-auth') return NONE
    if (active) {
      if (view.voice?.state === 'recording') {
        deps.commit({ ...view, voice: { state: 'transcribing' } })
        active?.stop()
      }
      return NONE
    }

    // start / stop 均可能同步回调。完成或取消时先作废这一轮，再更新界面。
    const id = ++run
    const settle = () => {
      if (run !== id) return false
      run++
      active = null
      return true
    }
    deps.commit({ ...view, voice: { state: 'recording' } })
    const session = deps.voice.start({
      onTranscribing: () => {
        if (run === id && deps.getView().voice?.state === 'recording') {
          deps.commit({ ...deps.getView(), voice: { state: 'transcribing' } })
        }
      },
      onFinal: text => {
        if (!settle()) return
        const latest = deps.getView()
        const at = latest.caret
        deps.commit({
          ...latest,
          draft: latest.draft.slice(0, at) + text + latest.draft.slice(at),
          caret: at + text.length,
          refs: insertText(latest.refs, at, text.length),
          voice: null,
        })
      },
      onError: (code, message) => {
        if (settle()) deps.commit(deps.noteResult({ ...deps.getView(), voice: null }, voiceProblem(code, message)))
      },
    })
    if (run === id) active = session
    return NONE
  }

  const dispose = (): void => {
    run++
    active?.cancel()
    active = null
  }

  const cancelIfActive = (): boolean => {
    const view = deps.getView()
    if (!view.voice) return false
    dispose()
    deps.commit({ ...view, voice: null })
    return true
  }

  return { toggleVoice, cancelIfActive, dispose }
}
