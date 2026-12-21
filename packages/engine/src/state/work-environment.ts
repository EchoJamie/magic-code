// 显式加载 npm 实现；Bun 的同名内置模块不执行 dispatcher。
// patches/undici@7.29.1.patch 移除对 Web Stream 无效的 isReadable 门槛，保证取消和断流均能结束读取。
import { EnvHttpProxyAgent, fetch as dispatchFetch } from 'undici/index.js'
import type { FetchLike } from '@magic/agent-core'

/** 一份工作的终端快照与连接池；协作成员共享，结束责任后由 Engine 释放。 */
export type WorkEnvironment = {
  readonly env: Readonly<Record<string, string>>
  readonly fetch: FetchLike
  close(): Promise<void>
}

const warnedProxyIssues = new Set<string>()

function warnProxyOnce(key: string, message: string): void {
  if (warnedProxyIssues.has(key)) return
  warnedProxyIssues.add(key)
  console.warn(message)
}

/** 校验并归一化代理地址：空白视作直连，socks5h 转为 undici 支持的 socks5（远端域名解析），无效或不支持协议告警一次后回退直连。 */
function normalizeProxyUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '') return ''
  const candidate = /^socks5h:\/\//i.test(trimmed)
    ? `socks5://${trimmed.slice('socks5h://'.length)}`
    : trimmed
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    warnProxyOnce('invalid-url', '忽略无效的代理地址，回退直连')
    return ''
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'http:' || protocol === 'https:' || protocol === 'socks5:' || protocol === 'socks:') {
    if (parsed.hostname === '') {
      warnProxyOnce('invalid-url', '忽略无效的代理地址，回退直连')
      return ''
    }
    return candidate
  }
  warnProxyOnce(`scheme:${protocol}`, `忽略不支持的代理协议「${protocol}」，回退直连`)
  return ''
}

export function createWorkEnvironment(inherited: Readonly<Record<string, string | undefined>>): WorkEnvironment {
  const env = Object.freeze(Object.fromEntries(Object.entries(inherited).filter((entry): entry is [string, string] => typeof entry[1] === 'string')))
  const all = env['all_proxy'] ?? env['ALL_PROXY'] ?? ''
  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: normalizeProxyUrl(env['http_proxy'] ?? env['HTTP_PROXY'] ?? all),
    httpsProxy: normalizeProxyUrl(env['https_proxy'] ?? env['HTTPS_PROXY'] ?? all),
    noProxy: (env['no_proxy'] ?? env['NO_PROXY'] ?? '').trim(),
  })
  return {
    env,
    fetch: ((input, init) => dispatchFetch(input as Parameters<typeof dispatchFetch>[0], {
      ...init as Parameters<typeof dispatchFetch>[1], dispatcher,
    })) as FetchLike,
    close: () => dispatcher.close(),
  }
}
