import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import type {
  MagicHome,
  PreferencesPatch,
} from '@magic/protocol'
import {
  applyPreferencesPatch,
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

const MAX_SYMLINK_HOPS = 40

/** 逐段 POSIX 符号链接展开（零 `mkdirSync` 副作用，不提前折叠 `..`），并归一化已存在前缀的大小写与 firmlink。 */
function resolveWriteTarget(inputPath: string): string {
  const abs = isAbsolute(inputPath) ? inputPath : `${process.cwd()}/${inputPath}`
  let requireDir = inputPath.endsWith('/') && abs !== '/'
  try {
    const real = realpathSync(inputPath)
    if (requireDir && !statSync(real).isDirectory()) {
      throw Object.assign(new Error(`路径节点不是目录：${real}`), { code: 'ENOTDIR' })
    }
    return real
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
    // 仅对缺失路径与悬空符号链接进入逐段展开
  }
  let queue = abs.split('/').filter(Boolean)
  let built = '/'
  let hops = 0
  let unresolved = false
  while (queue.length > 0) {
    const part = queue.shift()!
    if (part === '.') continue
    if (part === '..') {
      if (unresolved) {
        throw Object.assign(new Error(`路径父目录不存在或不可遍历：${inputPath}`), { code: 'ENOENT' })
      }
      if (built !== '/') {
        const idx = built.lastIndexOf('/')
        built = idx <= 0 ? '/' : built.slice(0, idx)
      }
      continue
    }
    const next = built === '/' ? `/${part}` : `${built}/${part}`
    if (unresolved) {
      built = next
      continue
    }
    let isLink = false
    let isDir = false
    let exists = false
    try {
      const stat = lstatSync(next)
      isLink = stat.isSymbolicLink()
      isDir = stat.isDirectory()
      exists = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
      isLink = false
    }
    if (isLink) {
      if (hops >= MAX_SYMLINK_HOPS) {
        throw Object.assign(new Error(`符号链接层数过多（可能存在循环引用）：${inputPath}`), { code: 'ELOOP' })
      }
      let linkTarget: string
      try {
        linkTarget = readlinkSync(next)
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
        unresolved = true
        built = next
        continue
      }
      hops += 1
      const targetParts = linkTarget.split('/').filter(Boolean)
      if (linkTarget.startsWith('/')) built = '/'
      if (queue.length === 0 && linkTarget.endsWith('/') && linkTarget !== '/') requireDir = true
      queue = [...targetParts, ...queue]
      continue
    }
    if (exists) {
      if ((queue.length > 0 || requireDir) && !isDir) {
        throw Object.assign(new Error(`路径节点不是目录：${next}`), { code: 'ENOTDIR' })
      }
      try {
        built = realpathSync(next)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          unresolved = true
          built = next
          continue
        }
        if (code !== 'EACCES') throw error
        built = next
      }
    } else {
      unresolved = true
      built = next
    }
  }
  return built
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
      if (stamp !== null) {
        let currentMissing = false
        try {
          statSync(path)
        } catch (statError) {
          if ((statError as { code?: string }).code === 'ENOENT') {
            currentMissing = true
          } else {
            const reason = statError instanceof Error ? statError.message : String(statError)
            throw new ConfigError(path, `读不到偏好文件（${reason}）`)
          }
        }
        if (!currentMissing) {
          throw new ConfigError(path, '偏好文件在读取期间已改变，请重新读取')
        }
      }
      return { path, preferences: {}, stamp: null }
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new ConfigError(path, `读不到偏好文件（${reason}）`)
  }

  if (stamp === null || configStamp(path) !== stamp) throw new ConfigError(path, '偏好文件在读取期间已改变，请重新读取')

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ConfigError(path, '偏好文件不是合法 JSON，请修复文件后重新读取')
  }

  return { ...parsePreferences(parsed, path), stamp }
}

type RawRead =
  | { readonly ok: true; readonly raw: Record<string, unknown>; readonly existed: boolean }
  | { readonly ok: false; readonly reason: string; readonly existed: boolean }

function readRaw(path: string): RawRead {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return { ok: true, raw: {}, existed: false }
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `读不到偏好文件（${reason}）`, existed: false }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: '偏好文件不是合法 JSON——请先修好它再改', existed: true }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: '偏好配置根须是对象', existed: true }
  }
  return { ok: true, raw: parsed as Record<string, unknown>, existed: true }
}

/**
 * 原子更新偏好文件（文件锁 + 0o600 临时文件 + renameSync）。
 *
 * **不触碰 `state-revision.json`**（该修订文件仅追踪 `config.json` 的 `lastKnownGood`）。
 */
export async function editPreferencesFile(input: EditPreferencesInput): Promise<SaveOutcome> {
  let lockedTarget: string
  try {
    lockedTarget = resolveWriteTarget(input.path)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `偏好文件无法读取或写入（${reason}）` }
  }
  let lock: Awaited<ReturnType<typeof acquireFileLock>>
  try { lock = await acquireFileLock(lockedTarget, { canonical: false }) } catch { return { ok: false, reason: '偏好文件正在写入或不可写，请稍后重试' } }
  try { return editLocked(input, lockedTarget) } catch { return { ok: false, reason: '偏好文件无法读取或写入，请检查路径与权限后重试' } } finally { lock.release() }
}

function editLocked(input: EditPreferencesInput, lockedTarget: string): SaveOutcome {
  const sameTarget = (): boolean => {
    try {
      return resolveWriteTarget(input.path) === lockedTarget
    } catch {
      return false
    }
  }
  if (!sameTarget()) {
    return { ok: false, reason: '偏好文件路径指向已改变，请重新读取后再保存；未提交输入已保留' }
  }
  const before = configStamp(lockedTarget)
  if (input.expectedStamp !== undefined && input.expectedStamp !== before) {
    return { ok: false, reason: '配置已被修改，请重新读取后再保存；未提交输入已保留' }
  }
  const read = readRaw(lockedTarget)
  if (!sameTarget() || configStamp(lockedTarget) !== before || (read.existed && before === null)) {
    return { ok: false, reason: '配置已被外部修改，请重新读取后再保存' }
  }
  if (!read.ok) return { ok: false, reason: read.reason }

  const edited = input.update(read.raw)
  if (!edited.ok) return { ok: false, reason: edited.reason }
  try { input.validate?.(edited.raw) } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : '偏好字段无效' } }

  try {
    mkdirSync(dirname(lockedTarget), { recursive: true, mode: 0o700 })
    const temp = `${lockedTarget}.tmp-${process.pid}-${crypto.randomUUID()}`
    try {
      writeFileSync(temp, `${JSON.stringify(edited.raw, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      if (!sameTarget() || configStamp(lockedTarget) !== before) {
        try { rmSync(temp, { force: true }) } catch {}
        return { ok: false, reason: '配置已被外部修改，请重新读取后再保存' }
      }
      renameSync(temp, lockedTarget)
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch {}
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
  readonly request: PreferencesPatch
}): Promise<SaveOutcome> {
  // 加锁前先做只读预检，避免无效补丁、过期指纹或损坏文件替悬空符号链接创建目标父目录。
  const patchCheck = applyPreferencesPatch({}, input.request, input.path)
  if (!patchCheck.ok) return { ok: false, reason: patchCheck.reason }
  if (input.expectedStamp !== undefined && configStamp(input.path) !== input.expectedStamp) {
    return { ok: false, reason: '配置已被修改，请重新读取后再保存；未提交输入已保留' }
  }
  const preRead = readRaw(input.path)
  if (!preRead.ok) return { ok: false, reason: preRead.reason }
  try {
    parsePreferences(preRead.raw, input.path)
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '偏好文件损坏，请先修复后再修改' }
  }
  const prePatched = applyPreferencesPatch(preRead.raw, input.request, input.path)
  if (!prePatched.ok) return { ok: false, reason: prePatched.reason }
  try {
    input.validate?.(prePatched.raw)
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '偏好字段无效' }
  }

  return editPreferencesFile({
    path: input.path,
    ...(input.expectedStamp === undefined ? {} : { expectedStamp: input.expectedStamp }),
    validate(raw) {
      parsePreferences(raw, input.path)
      input.validate?.(raw)
    },
    update(raw) {
      try {
        parsePreferences(raw, input.path)
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : '偏好文件损坏，请先修复后再修改' }
      }
      const patched = applyPreferencesPatch(raw, input.request, input.path)
      if (!patched.ok) return { ok: false, reason: patched.reason }
      return { ok: true, raw: patched.raw }
    },
  })
}
