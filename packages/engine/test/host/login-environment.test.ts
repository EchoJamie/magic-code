import { expect, test } from 'bun:test'
import { createCachedLoginEnvironment, mergeLoginEnvironment, readLoginEnvironment } from '../../src/host/login-environment.ts'

test('采到登录 shell 的环境：source 标 login-shell，PATH 与 HOME 在', () => {
  const inherited = { SHELL: '/bin/sh', PATH: '/usr/bin:/bin', HOME: '/tmp/magic-home' }
  const read = readLoginEnvironment(inherited)
  expect(read.shell).toBe('/bin/sh')
  expect(read.source).toBe('login-shell')
  expect(read.env['PATH']).toBeString()
  expect(read.env['HOME']).toBeString()
})

test('采集失败回落传入环境，并标出它从哪来', () => {
  const inherited = { SHELL: '/no-such-shell-magic', PATH: '/usr/bin:/bin', HOME: '/tmp/magic-home' }
  const read = readLoginEnvironment(inherited)
  expect(read.source).toBe('inherited')
  expect(read.env).toBe(inherited)
})

test('显式关闭采集（测试/调试）——不读真实启动文件', () => {
  const inherited = { SHELL: '/bin/sh', PATH: '/usr/bin:/bin', HOME: '/tmp/magic-home', MAGIC_SHELL_ENV: 'inherited' }
  const read = readLoginEnvironment(inherited)
  expect(read.source).toBe('inherited')
  expect(read.env).toBe(inherited)
})

test('没有 $SHELL 时按系统账户的 shell 兜底，不拿空串去 spawn', () => {
  const read = readLoginEnvironment({ PATH: '/usr/bin:/bin', HOME: '/tmp/magic-home', MAGIC_SHELL_ENV: 'inherited' })
  expect(read.shell.startsWith('/')).toBe(true)
})

test('E-P1-7：createCachedLoginEnvironment 单次采集缓存且保留合并后的登录 PATH（不被最小 launchd PATH 覆盖）', () => {
  let captureCount = 0
  const cached = createCachedLoginEnvironment((inherited) => {
    captureCount += 1
    return {
      shell: '/bin/zsh',
      source: 'login-shell',
      env: mergeLoginEnvironment(inherited, {
        PATH: '/opt/homebrew/bin:/Users/dev/.nvm/bin:/usr/bin:/bin',
        HOME: '/Users/dev',
        LOGIN_ONLY: 'from-login',
      }),
    }
  })

  const first = cached({ SHELL: '/bin/zsh', PATH: '/usr/bin:/bin', OWN_KEY: 'v1' })
  const second = cached({ SHELL: '/bin/zsh', PATH: '/usr/bin:/bin', OWN_KEY: 'v2' })
  expect(captureCount).toBe(1)
  expect(first['PATH']).toBe('/opt/homebrew/bin:/Users/dev/.nvm/bin:/usr/bin:/bin')
  expect(second['PATH']).toBe('/opt/homebrew/bin:/Users/dev/.nvm/bin:/usr/bin:/bin')
  expect(first['LOGIN_ONLY']).toBe('from-login')
  expect(second['OWN_KEY']).toBe('v2')

  // MAGIC_SHELL_ENV=inherited 直接返回当前环境且不触发采集
  const inheritedOnly = cached({ SHELL: '/bin/bash', PATH: '/usr/bin', MAGIC_SHELL_ENV: 'inherited' })
  expect(captureCount).toBe(1)
  expect(inheritedOnly['PATH']).toBe('/usr/bin')
})
