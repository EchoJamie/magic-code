import { validDiagnosticsChange } from './diagnostics.ts'
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const strings = (v: unknown) => Array.isArray(v) && v.every(text)
const optional = (v: unknown, check: (v: unknown) => boolean) => v === undefined || check(v)
// 配置值由合并补丁后的偏好解析器统一校验，保留具体字段的错误信息。
function voicePatch(v: unknown): boolean {
  if (!object(v) || !optional(v.backend, x => x === 'system' || x === 'openai')) return false
  return optional(v.openai, service => object(service) &&
    ['baseURL', 'model', 'apiKey', 'language'].every(key => optional(service[key], x => x === null || typeof x === 'string')) &&
    optional(service.timeoutMs, x => x === null || typeof x === 'number'))
}
export function settingsAction(v: unknown): boolean {
  if (!object(v)) return false
  if (!optional(v.expectedStamp, x => x === null || typeof x === 'string')) return false
  switch (v.type) {
    case 'diagnostics.set': return optional(v.source, x => x === 'app' || x === 'cli') && validDiagnosticsChange(v)
    case 'provider.save': return optional(v.protocol, x => x === null || ['responses', 'messages', 'chat-completions'].includes(String(x))) && optional(v.auth, x => ['none', 'bearer', 'api-key'].includes(String(x))) && text(v.provider) && ['vendor', 'name', 'region', 'baseURL', 'apiKey'].every(k => optional(v[k], x => typeof x === 'string'))
    case 'provider.remove': case 'model.refresh': return text(v.provider)
    case 'model.configure': return ['cantrip', 'spell', 'arcane'].includes(String(v.choice)) && text(v.provider) && text(v.model) && optional(v.initialize, x => typeof x === 'boolean')
    case 'model.defaultTier': return ['cantrip', 'spell', 'arcane'].includes(String(v.tier))
    case 'web.configure': return v.provider === null || text(v.provider)
    case 'model.clear': return ['cantrip', 'spell', 'arcane'].includes(String(v.choice))
    case 'model.override': return text(v.provider) && text(v.model) && (v.override === null || object(v.override))
    case 'prefs.set': return optional(v.voiceConfig, voicePatch) && optional(v.turnDuration, x => x === 'elapsed' || x === 'active') && optional(v.inputMode, x => x === 'queue' || x === 'insert') && optional(v.voice, x => typeof x === 'boolean') && optional(v.statusLine, x => object(x) && Array.isArray(x.cells) && x.cells.every(c => typeof c === 'string' && ['session', 'model', 'reasoning', 'context', 'workspace', 'branch'].includes(c)) && new Set(x.cells).size === x.cells.length && optional(x.color, c => typeof c === 'boolean')) && optional(v.theme, x => object(x) && optional(x.preset, p => typeof p === 'string' && ['crisp-obsidian', 'warm-carbon', 'deep-ink'].includes(p)) && optional(x.mode, m => typeof m === 'string' && ['auto', 'light', 'dark'].includes(m))) && optional(v.motionStyle, s => typeof s === 'string' && ['starburst', 'dots', 'breathe', 'off'].includes(s))
    case 'mcp.save': return text(v.name) && object(v.server) && Object.keys(v.server).every(k => Object.hasOwn(v.server as object, 'url') ? k === 'url' : ['command', 'args'].includes(k)) && (Object.hasOwn(v.server, 'url') ? text(v.server.url) : text(v.server.command) && optional(v.server.args, x => Array.isArray(x) && x.every(a => typeof a === 'string'))) && object(v.secrets) && Object.values(v.secrets).every(x => x === null || typeof x === 'string')
    case 'mcp.remove': return text(v.name)
    case 'sources.set': return ['rules.sources', 'rules.linkSources', 'skills.sources'].includes(String(v.source)) && strings(v.paths)
    case 'role.save': return text(v.id) && object(v.role)
    case 'role.remove': return text(v.id)
    case 'workspace.set': return v.roots === null || strings(v.roots)
    default: return false
  }
}
