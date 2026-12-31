import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MODELS_DEV_TTL_MS, MODELS_DEV_URL, parseModelsDev } from '@magic/agent-core'
import type { FetchLike, ModelsDevResource } from '@magic/agent-core'
import { normalizeDataDir } from './paths.ts'

export const MODELS_DEV_CACHE_FILE = join('cache', 'models.dev.json')
/** `ModelsDevResource['read']` 的返回——类型未出模型包公开面，就地推导。 */
type ModelsDevRead = ReturnType<ModelsDevResource['read']>
const inflight = new Map<string, Promise<boolean>>()
const failures = new Map<string, { at: number; reason: string }>()
/**
 * **解析结果按规范化文件路径与文件指纹在模块级记忆**——`work-context`、
 * `commands-admission`、`observation`、`agent-models`、`settings`、`doctor`
 * 每次查询都会新建 resource 实例，若放在闭包里则每次握手与查询都会重付整份
 * `JSON.parse` + `parseModelsDev`。
 *
 * 有效性用 `mtimeMs + size` 判：文件被任何一方原子替换后指纹必变，自动重读重解析；
 * 本进程 `refresh()` 原子替换后也会主动剔除该键，避免同毫秒同尺寸覆盖漏失效。
 *
 * ⚠️ 命中时交回**同一份** snapshot 对象（不逐次克隆）——消费方都是只读用法。
 */
const memo = new Map<string, { stamp: string; value: ModelsDevRead }>()

/** 一份公共资源，按需从文件解析。无常驻轮询；成功原子替换，失败保留原文件。 */
export function createModelsDevResource(base: string, fetch: FetchLike, now: () => number = Date.now): ModelsDevResource {
  const file = join(normalizeDataDir(base), MODELS_DEV_CACHE_FILE)
  const read = (): ModelsDevRead => {
    const failure = failures.get(file)?.reason
    const withFailure = (value: ModelsDevRead): ModelsDevRead =>
      failure === undefined ? value : { ...value, failure }
    try {
      const stat = statSync(file)
      const stamp = `${stat.mtimeMs}:${stat.size}`
      const cachedMemo = memo.get(file)
      if (cachedMemo?.stamp === stamp) return withFailure(cachedMemo.value)
      const cached = JSON.parse(readFileSync(file, 'utf8'))
      if (Number.isFinite(cached.fetchedAt) && cached.fetchedAt > 0) {
        const value: ModelsDevRead = { snapshot: { fetchedAt: cached.fetchedAt, providers: parseModelsDev(cached.data) } }
        memo.set(file, { stamp, value })
        return withFailure(value)
      }
      memo.delete(file)
    } catch { /* 无文件或损坏时等待下一次按需刷新。 */ memo.delete(file) }
    return failure === undefined ? {} : { failure }
  }
  return {
    read,
    async refresh(force = false) {
      const running = inflight.get(file)
      if (running) return running
      if (!force) {
        const snapshot = read().snapshot
        if (snapshot && now() - snapshot.fetchedAt < MODELS_DEV_TTL_MS) return false
        const failure = failures.get(file)
        if (failure && now() - failure.at < 60_000) return false
      }
      const task = (async () => {
        const temp = `${file}.${crypto.randomUUID()}.tmp`
        try {
          const response = await fetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(10_000) })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data: unknown = await response.json()
          parseModelsDev(data)
          mkdirSync(dirname(file), { recursive: true })
          writeFileSync(temp, JSON.stringify({ fetchedAt: now(), data }), { mode: 0o600 })
          renameSync(temp, file)
          memo.delete(file)
          failures.delete(file)
        } catch (error) {
          failures.set(file, { at: now(), reason: `Models.dev 刷新失败：${error instanceof Error ? error.message : '无法读取目录'}` })
        } finally { rmSync(temp, { force: true }) }
        return true
      })().finally(() => inflight.delete(file))
      inflight.set(file, task)
      return task
    },
  }
}
