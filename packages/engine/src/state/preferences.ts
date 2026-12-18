import { mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type {
  MagicHome,
  PrefsSetRequest,
} from '@magic/protocol'
import {
  ConfigError,
  expandHome,
  parsePreferences,
  PREFERENCES_FILE_NAME,
  type LoadedPreferences,
} from '@magic/protocol'
import { acquireFileLock } from './file-lock.ts'
import { configStamp } from './fingerprint.ts'
import type { SaveOutcome } from './save.ts'

export { parsePreferences, type LoadedPreferences }

export type LoadPreferencesOptions = {
  /** 偏好文件路径（可含前导 `~`）——缺省 `<基础目录>/preferences.json`。 */
  readonly path?: string
  /** 入口已确定的系统家目录与 Magic 实际目录。 */
  readonly magic: MagicHome
}

type Edit =
  | { readonly ok: true; readonly raw: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string }

export type EditPreferencesInput = {
  /** 偏好文件路径（**已展开**的绝对路径）。 */
  readonly path: string
  readonly expectedStamp?: string | null
  readonly validate?: (raw: Record<string, unknown>) => void
  /** 读到的**盘上原文**交给他改——返回值即要写回去的内容。 */
  readonly update: (raw: Record<string, unknown>) => Edit
}

/** 读取并校验个人偏好；文件缺失按空默认 `{}` 处理，坏 JSON 或坏字段类型显式报错。 */
export function loadPreferences(options: LoadPreferencesOptions): LoadedPreferences {
  const magic = options.magic
  const path = expandHome(options.path ?? `${magic.base}/${PREFERENCES_FILE_NAME}`, magic.home)
  const stamp = configStamp(path)

  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      return { path, preferences: {}, stamp: null }
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new ConfigError(path, `读不到偏好文件（${reason}）`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ConfigError(path, '偏好文件不是合法 JSON，请修复文件后重新读取')
  }

  if (configStamp(path) !== stamp) throw new ConfigError(path, '偏好文件在读取期间已改变，请重新读取')
  return { ...parsePreferences(parsed, path), stamp }
}

function readRaw(path: string): Edit {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return { ok: true, raw: {} }
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `读不到偏好文件（${reason}）` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: '偏好文件不是合法 JSON——请先修好它再改' }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: '偏好配置根须是对象' }
  }
  return { ok: true, raw: parsed as Record<string, unknown> }
}

/**
 * 原子更新偏好文件（文件锁 + 0o600 临时文件 + renameSync）。
 *
 * **不触碰 `state-revision.json`**（该修订文件仅追踪 `config.json` 的 `lastKnownGood`）。
 */
export async function editPreferencesFile(input: EditPreferencesInput): Promise<SaveOutcome> {
  let lock: Awaited<ReturnType<typeof acquireFileLock>>
  try { lock = await acquireFileLock(input.path) } catch { return { ok: false, reason: '偏好文件正在写入或不可写，请稍后重试' } }
  try { return editLocked(input) } catch { return { ok: false, reason: '偏好文件无法读取或写入，请检查路径与权限后重试' } } finally { lock.release() }
}

function editLocked(input: EditPreferencesInput): SaveOutcome {
  const before = configStamp(input.path)
  if (input.expectedStamp !== undefined && input.expectedStamp !== before) {
    return { ok: false, reason: '配置已被修改，请重新读取后再保存；未提交输入已保留' }
  }
  const read = readRaw(input.path)
  if (!read.ok) return { ok: false, reason: read.reason }

  const edited = input.update(read.raw)
  if (!edited.ok) return { ok: false, reason: edited.reason }
  try { input.validate?.(edited.raw) } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : '偏好字段无效' } }

  try {
    mkdirSync(dirname(input.path), { recursive: true, mode: 0o700 })
    const temp = `${input.path}.tmp-${process.pid}-${crypto.randomUUID()}`
    try {
      writeFileSync(temp, `${JSON.stringify(edited.raw, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      if (configStamp(input.path) !== before) { rmSync(temp, { force: true }); return { ok: false, reason: '配置已被外部修改，请重新读取后再保存' } }
      renameSync(temp, input.path)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `写不进偏好文件（${reason}）` }
  }

  return { ok: true }
}

export async function setPreferences(input: {
  readonly path: string
  readonly expectedStamp?: string | null
  readonly validate?: (raw: Record<string, unknown>) => void
  readonly request: PrefsSetRequest
}): Promise<SaveOutcome> {
  const { statusLine, theme, motionStyle, turnDuration, voice, inputMode } = input.request

  return editPreferencesFile({
    path: input.path,
    ...(input.expectedStamp === undefined ? {} : { expectedStamp: input.expectedStamp }),
    validate(raw) {
      parsePreferences(raw, input.path)
      input.validate?.(raw)
    },
    update(raw) {
      const next: Record<string, unknown> = { ...raw }

      if (statusLine !== undefined) {
        next['statusLine'] = {
          cells: [...statusLine.cells],
          ...(statusLine.color === undefined ? {} : { color: statusLine.color }),
        }
      }

      if (theme !== undefined) {
        const section: Record<string, unknown> = {
          ...(typeof next['theme'] === 'object' && next['theme'] !== null && !Array.isArray(next['theme'])
            ? next['theme'] as Record<string, unknown>
            : {}),
        }
        if (theme.preset !== undefined) {
          if (theme.preset === 'crisp-obsidian') delete section['preset']
          else section['preset'] = theme.preset
        }
        if (theme.mode !== undefined) {
          if (theme.mode === 'auto') delete section['mode']
          else section['mode'] = theme.mode
        }
        if (Object.keys(section).length === 0) delete next['theme']
        else next['theme'] = section
      }

      if (turnDuration === 'active') next['turnDuration'] = turnDuration
      else if (turnDuration === 'elapsed') delete next['turnDuration']

      if (inputMode === 'insert') next['inputMode'] = inputMode
      else if (inputMode === 'queue') delete next['inputMode']

      if (motionStyle !== undefined) {
        const motion: Record<string, unknown> = {
          ...(typeof next['motion'] === 'object' && next['motion'] !== null && !Array.isArray(next['motion'])
            ? next['motion'] as Record<string, unknown>
            : {}),
        }
        if (motionStyle === 'starburst') delete motion['style']
        else motion['style'] = motionStyle
        if (Object.keys(motion).length === 0) delete next['motion']
        else next['motion'] = motion
      }

      if (voice !== undefined) {
        const experimental: Record<string, unknown> = {
          ...(typeof next['experimental'] === 'object' && next['experimental'] !== null && !Array.isArray(next['experimental'])
            ? next['experimental'] as Record<string, unknown>
            : {}),
        }
        if (voice) experimental['voice'] = true
        else delete experimental['voice']
        if (Object.keys(experimental).length === 0) delete next['experimental']
        else next['experimental'] = experimental
      }

      return { ok: true, raw: next }
    },
  })
}

/** 监听偏好文件父目录以覆盖原子替换。 */
export function watchPreferences(
  path: string,
  load: () => LoadedPreferences,
  apply: (preferences: LoadedPreferences) => Promise<void>,
  failed: (error: unknown) => void,
): () => Promise<void> {
  let closed = false, dirty = false, previous: string | null | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let flight: Promise<void> | undefined
  const changed = () => {
    dirty = true
    if (closed || flight) return
    flight = (async () => {
      while (dirty && !closed) {
        dirty = false
        const stamp = configStamp(path)
        if (stamp === previous) continue
        try {
          const loaded = load()
          await apply(loaded)
          previous = loaded.stamp ?? null
        } catch (error) { failed(error) }
      }
    })().finally(() => { flight = undefined })
  }
  const watcher = watch(dirname(path), (_event, file) => {
    if (file !== null && file.toString() !== basename(path)) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(changed, 30)
  })
  watcher.on('error', failed)
  changed()
  return async () => { closed = true; watcher.close(); if (timer) clearTimeout(timer); await flight }
}
