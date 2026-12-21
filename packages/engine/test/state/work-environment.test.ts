/** WorkEnvironment 代理地址校验与归一化回归（纯进程内，无真实网络或子进程）。 */
import { afterEach, expect, test } from 'bun:test'
import { createWorkEnvironment, type WorkEnvironment } from '../../src/state/work-environment.ts'

const created: WorkEnvironment[] = []

afterEach(async () => {
  while (created.length > 0) {
    await created.pop()!.close()
  }
})

function envWith(vars: Readonly<Record<string, string | undefined>>): WorkEnvironment {
  const work = createWorkEnvironment(vars)
  created.push(work)
  return work
}

test('createWorkEnvironment 对空白、socks5h、不支持协议和无效代理不同步抛错，且告警不泄露凭据', async () => {
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  try {
    const cases: ReadonlyArray<Readonly<Record<string, string>>> = [
      { HTTP_PROXY: '   \t\n  ', HTTPS_PROXY: '   ' },
      { ALL_PROXY: 'socks5h://127.0.0.1:1080' },
      { ALL_PROXY: 'SOCKS5H://user:pass@127.0.0.1:1080' },
      { ALL_PROXY: 'socks5://127.0.0.1:1080' },
      { ALL_PROXY: 'socks://127.0.0.1:1080' },
      { HTTP_PROXY: 'socks4://user:topsecret@127.0.0.1:1080' },
      { HTTPS_PROXY: 'socks4a://127.0.0.1:1080' },
      { HTTP_PROXY: '127.0.0.1:7890' },
      { HTTPS_PROXY: 'localhost:7890' },
      { HTTP_PROXY: 'http://[::1' },
      { HTTPS_PROXY: 'http://' },
      { ALL_PROXY: 'socks5h://' },
      { http_proxy: 'http://127.0.0.1:7890', https_proxy: 'https://127.0.0.1:8443', no_proxy: ' 127.0.0.1,localhost ' },
    ]
    for (const vars of cases) {
      const work = envWith(vars)
      expect(Object.isFrozen(work.env)).toBe(true)
    }
    expect(warnings.some(line => line.includes('topsecret'))).toBe(false)
    expect(warnings.some(line => line.includes('socks4:'))).toBe(true)
    expect(warnings.some(line => line.includes('socks4a:'))).toBe(true)
  } finally {
    console.warn = origWarn
  }
})
