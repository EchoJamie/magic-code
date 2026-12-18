import { NATIVE_PROTOCOL, type HostDiscovery, type ServiceIdentity } from '../conversation/native.ts'

export type EngineResult = {
  state: HostDiscovery['state']
  base: string
  alive?: boolean
  record?: HostDiscovery
  error?: string
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[a-zA-Z]:[\\/]/u.test(path)
}

function defaultNormalizeBase(path: string): string {
  const trimmed = path.replace(/\/+$/u, '')
  return trimmed === '' ? (path.startsWith('/') ? '/' : '') : trimmed
}

/** 校验目标 Engine 身份：同协议、同软件来源、有效数据目录，且按需核对实例代次。 */
export function assertHostIdentity(
  identity: ServiceIdentity,
  expected: Pick<ServiceIdentity, 'source'> & Partial<ServiceIdentity>,
  normalizeBase: (base: string) => string = defaultNormalizeBase,
): void {
  if (!identity || identity.protocol !== NATIVE_PROTOCOL) {
    throw new Error('Magic Engine 协议不兼容；请升级组件后重试')
  }
  if (identity.source !== expected.source) {
    throw new Error(`Magic Code 软件来源不匹配：选定 Engine=${expected.source}，实际服务=${identity.source}`)
  }
  if (
    typeof identity.base !== 'string' ||
    !isAbsolutePath(identity.base) ||
    typeof identity.serviceInstance !== 'string' ||
    identity.serviceInstance === ''
  ) {
    throw new Error('Magic Code 服务信息不完整：缺少数据实例、Engine 实例标识')
  }
  if (expected.base !== undefined && normalizeBase(identity.base) !== normalizeBase(expected.base)) {
    throw new Error(`Magic Code 数据实例不匹配：请求=${expected.base}，Engine=${identity.base}；请明确切换基础路径`)
  }
  if (expected.serviceInstance !== undefined && identity.serviceInstance !== expected.serviceInstance) {
    throw new Error('Magic Code 发现记录与当前 Engine 实例不一致；请重新连接当前 Engine')
  }
}
