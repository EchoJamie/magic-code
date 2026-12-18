/**
 * 自有进程组的身份快照。
 *
 * `startedAt` 缺省表示尚未读到组长启动时刻；核对时缺席则不发送信号，避免误杀无关进程。
 */
export type OwnedProcess = {
  /** 进程组 id（与组长 pid 相同）。 */
  readonly pgid: number
  /** 组长进程自身的启动时刻（毫秒）；读不到时为 undefined。 */
  readonly startedAt: number | undefined
  /** 起进程的那一路类别。 */
  readonly kind: 'exec' | 'background' | 'mcp'
  /** 用于诊断与回执的简要描述。 */
  readonly what: string
}
