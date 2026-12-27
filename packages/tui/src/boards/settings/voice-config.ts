import { DEFAULT_VOICE_TIMEOUT_MS, VOICE_API_KEY_ENV, type PreferencesPatch, type VoiceBackendMode } from '@magic/protocol'
import type { Ask } from '../../prompt.ts'
import type { Picker, PickerRow, ShellView } from '../../view.ts'

const fields = [
  { key: 'baseURL', label: '服务地址', placeholder: 'https://api.openai.com/v1' },
  { key: 'model', label: '模型', placeholder: '服务支持的模型 ID' },
  { key: 'apiKey', label: 'API Key', placeholder: '留空清除本机密钥' },
  { key: 'language', label: '语言', placeholder: '自动检测' },
  { key: 'timeoutMs', label: '超时（毫秒）', placeholder: `默认 ${DEFAULT_VOICE_TIMEOUT_MS}` },
] as const

type Field = typeof fields[number]['key']

/** 只保留用户改过的值。密钥仅存在于编辑器闭包和提交补丁中，不进入 Picker。 */
export function createVoiceEditor() {
  let enabled: boolean | undefined
  let backend: VoiceBackendMode | undefined
  const edits: Partial<Record<Field, string>> = {}

  function valueOf(view: ShellView, field: Field): string {
    if (field === 'apiKey') return ''
    return edits[field] ?? String(view.voiceConfig?.openai[field] ?? '')
  }

  function keyStatus(view: ShellView): string {
    if (edits.apiKey !== undefined) return edits.apiKey ? '已输入新密钥' : '将清除本机密钥'
    switch (view.voiceConfig?.openai.keySource) {
      case 'config': return edits.baseURL === undefined ? '已配置 · 本机' : '已配置 · 更换地址将清除密钥'
      case 'env': return `环境变量 ${VOICE_API_KEY_ENV}`
      default: return '免鉴权'
    }
  }

  function picker(view: ShellView, selected: number, error?: string): Picker {
    const row = (value: string, label: string, meta: string): PickerRow => ({ value, label, meta, current: false, oneLine: true })
    return {
      source: 'voice-config',
      selected,
      rows: [
        row('enabled', '语音输入', (enabled ?? view.voiceEnabled) ? '已开' : '已关'),
        row('backend', '转写后端', (backend ?? view.voiceConfig?.backend) === 'openai' ? 'OpenAI 规范接口' : '系统端侧'),
        ...fields.map(({ key, label, placeholder }) => {
          const empty = key === 'baseURL' || key === 'model' ? '未填写' : placeholder
          return row(key, label, key === 'apiKey' ? keyStatus(view) : valueOf(view, key) || empty)
        }),
        row('save', '保存', '应用到本机'),
      ],
      hint: error ?? '仅 Ghostty · 保存后生效，切回系统端侧保留服务设置',
    }
  }

  function edit(view: ShellView, key: string, back: () => void): Ask | undefined {
    if (key === 'enabled') enabled = !(enabled ?? view.voiceEnabled)
    if (key === 'backend') backend = (backend ?? view.voiceConfig?.backend) === 'openai' ? 'system' : 'openai'
    const field = fields.find(one => one.key === key)
    if (!field) return
    const value = valueOf(view, field.key)
    return {
      label: field.label,
      secret: field.key === 'apiKey',
      value,
      caret: value.length,
      placeholder: field.placeholder,
      ...(field.key === 'apiKey' ? { note: `留空确认将清除本机密钥，改用 ${VOICE_API_KEY_ENV} 或免鉴权。Esc 保留原值。` } : {}),
      ...(field.key === 'baseURL' ? { note: '变更地址时未填写新密钥会清除原密钥。' } : {}),
      submit: () => null,
      local: input => {
        edits[field.key] = field.key === 'apiKey' ? input : input.trim()
        // 密钥随输入时看到的服务地址一起提交，避免外部修改地址后错配。
        if (field.key === 'apiKey' && input) edits.baseURL = valueOf(view, 'baseURL')
        back()
      },
    }
  }

  function patch(): PreferencesPatch {
    const { baseURL, model, language, timeoutMs, apiKey } = edits
    return {
      ...(enabled === undefined ? {} : { voice: enabled }),
      voiceConfig: {
        ...(backend === undefined ? {} : { backend }),
        openai: {
          ...(baseURL === undefined ? {} : { baseURL: baseURL || null }),
          ...(model === undefined ? {} : { model: model || null }),
          ...(apiKey === undefined ? {} : { apiKey: apiKey || null }),
          ...(language === undefined ? {} : { language: language || null }),
          ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs ? Number(timeoutMs) : null }),
        },
      },
    }
  }

  return { picker, edit, patch, saving: false }
}
