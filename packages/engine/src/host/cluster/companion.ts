/**
 * 伴侣 WebSocket 到原生控制面 `Link` 的适配层。
 *
 * 伴侣仅接入原生控制面，不加入节点路由，也不接收本机管理权限或远程密码认证。
 */

import type { ServerWebSocket } from 'bun'
import { decodeNativeMessage, type MagicHome, type Wire } from '@magic/protocol'
import type { Link } from '../wire.ts'
import { registerPushToken } from '../../state/index.ts'
import type { InboundSocketData } from './types.ts'

export type CompanionSocketHandle = {
  readonly link: Link
  disconnected(): void
  receive(text: string): void
}

export function createCompanionSocket(
  magic: MagicHome,
  ws: ServerWebSocket<InboundSocketData>,
): CompanionSocketHandle {
  const receivers: Array<(message: Wire) => void> = []
  const onClose: Array<() => void> = []
  const link: Link = {
    get closed() {
      return ws.readyState !== WebSocket.OPEN
    },
    close() {
      ws.close()
    },
    send(message) {
      return !link.closed && ws.send(JSON.stringify(message)) !== 0
    },
    onMessage(listener) {
      receivers.push(listener)
    },
    onClose(listener) {
      onClose.push(listener)
    },
  }
  return {
    link,
    disconnected() {
      for (const listener of onClose) listener()
    },
    receive(text: string) {
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        ws.close(1007, 'invalid-json')
        return
      }
      const message = decodeNativeMessage(value)
      if (
        !message ||
        message.t === 'hello' ||
        message.t === 'native.cluster.action' ||
        message.t === 'native.engine.stop'
      ) {
        ws.close(1008, 'companion-only')
        return
      }
      if (message.t === 'companion.push.register') {
        void registerPushToken(magic, ws.data.deviceId!, message.token).then((result) => {
          link.send({
            t: 'companion.result',
            request: message.request,
            error: result.ok ? undefined : result.error,
          })
        })
        return
      }
      if (message.t === 'native.question.answer' && message.answer.kind === 'secret-auth') {
        link.send({
          t: 'native.action.result',
          request: message.request,
          serviceInstance: message.serviceInstance,
          ok: false,
          error: '请在引擎所在的 Mac 上完成认证',
        })
        return
      }
      for (const listener of receivers) listener(message)
    },
  }
}
