/**
 * stdio 连接 —— **客户端封在适配器后**。
 *
 * 本文件是「藏」的那一层：官方 SDK 的类型**一件都不出去**，外面只看得到契约里的
 * `McpConnection`。发现 / 调用 / 结果 / 状态与释放的规矩全在 `connection.ts`（两种传输
 * 共用的一条链），这里只有 stdio 自己的那三件：怎么拉一条自有进程组的传输、起不来的缘由
 * 怎么说、它自己没了怎么说。
 *
 * 四条与进程有关的规矩：
 * 1. **stderr 不外泄**——规范允许客户端忽略服务器的 stderr；而本进程正跑着全屏 TUI，
 *    子进程往 stderr 写一行就能把屏面搅乱。故固定 `stderr: 'ignore'`。
 * 2. **环境不外溢**——SDK 的默认环境只带 PATH / HOME 一类，配置里 `env` 的那些**追加**
 *    在它之上。用户自己的凭据不因为「起了一个 MCP 服务器」就跟着过去。
 * 3. **关闭照规范的次序，且按组收**——关 stdin → 等 → 组 TERM → 等 → 组 KILL；
 *    归属在启动那一刻定死（`stdio-transport.ts`）。
 * 4. **起手有界**——连不上 / 不应答的服务器不能把启动拖住（`MCP_CONNECT_TIMEOUT_MS`）。
 */

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { McpStdioConfig } from '@magic/protocol'
import type { McpConnection, ProcessLedger } from '../ports.ts'
import { createConnection, GuardError, type TimerDriver } from './connection.ts'
import type { OwnedTransport } from './connection.ts'
import { createOwnedStdioTransport } from './stdio-transport.ts'

/** 它自己走了的那句缘由（我们放了手是另一句，见 `connection.ts` 的 `RELEASED`）。 */
const SERVER_GONE = '服务器退出了'

export type StdioConnectionOptions = {
  readonly environment?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly signal?: AbortSignal
  /** 起进程的端口——由装配注入（见 `@magic/protocol` 的 `ProcessPort`）。 */
  readonly process: import('../ports.ts').ProcessPort

  readonly server: string
  readonly config: McpStdioConfig
  readonly connectTimeoutMs?: number
  readonly callTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly catalogTtlMs?: number
  readonly backoffBaseMs?: number
  readonly backoffMaxMs?: number
  readonly now?: () => number
  readonly timers?: TimerDriver
  readonly onChange?: () => void
  /** **归属账**——这一条连接起来的进程组记它一笔（见 `OwnedStdioOptions.ledger`）。 */
  readonly ledger?: ProcessLedger | undefined
}

/** stdio 连接——端口 ＋ 起手与保鲜（启动那一步归编排者调）。 */
export interface StdioConnection extends McpConnection {
  start(): Promise<void>
  refreshIfStale(): void
}

/** 造一条 stdio 连接——**造了不等于连了**（`start()` 才拉进程）。 */
export function createStdioConnection(options: StdioConnectionOptions): StdioConnection {
  const config = options.config

  return createConnection({
    server: options.server,
    ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.catalogTtlMs === undefined ? {} : { catalogTtlMs: options.catalogTtlMs }),
    ...(options.backoffBaseMs === undefined ? {} : { backoffBaseMs: options.backoffBaseMs }),
    ...(options.backoffMaxMs === undefined ? {} : { backoffMaxMs: options.backoffMaxMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
    driver: {
      kind: 'stdio',
      // 自己 spawn、自成进程组：归属在启动那一刻定死，收尾按组收（见 `stdio-transport.ts`）
      open: (): OwnedTransport =>
        createOwnedStdioTransport({
          process: options.process,
          command: config.command,
          environment: options.environment, cwd: options.cwd, signal: options.signal,
          ...(config.args === undefined ? {} : { args: [...config.args] }),
          ...(config.env === undefined ? {} : { env: { ...config.env } }),
          ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
        }),
      startupReason: (error) => startupReason(error, config.command),
      goneReason: SERVER_GONE,
      isHardStartupError: (error) => isHardStartupError(error),
    },
  })
}

/** 无执行权限、非可执行文件、协议版本不兼容或协议级硬拒视作硬错；ENOENT、启动期崩溃及内部超时允许随退避自动恢复。 */
function isHardStartupError(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code
  if (code === 'EACCES' || code === 'EISDIR' || code === 'ENOEXEC') return true
  if (error instanceof McpError) {
    return error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout
  }
  return error instanceof Error && error.message.includes('protocol version is not supported:')
}

/**
 * 起不来那句缘由——说人话（会上屏：开屏回执与 `/mcp` 都读它）。
 *
 * 拉不起进程时把 errno 译成可操作中文提示；协议硬拒与守门错误保留原文；
 * 其余解析/校验内部错误不透传对端原话，以免泄出收到的原始载荷。
 */
function startupReason(error: unknown, command: string): string {
  const code = (error as { readonly code?: unknown } | null)?.code

  if (code === 'ENOENT') return `找不到可执行文件「${command}」（命令写错了，还是没装？）`
  if (code === 'EACCES') return `没有执行权限「${command}」`
  if (code === 'EISDIR' || code === 'ENOEXEC') return `无法作为可执行程序启动「${command}」`

  if (error instanceof Error && error.message.includes('protocol version is not supported:')) {
    return '服务器用的 MCP 协议版本本版不支持'
  }

  if (error instanceof McpError || error instanceof GuardError) {
    return error instanceof Error ? error.message : String(error)
  }

  return '没连上——服务器答的内容本版不认'
}
