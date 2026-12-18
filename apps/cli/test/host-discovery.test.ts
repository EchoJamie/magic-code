import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { locateHost, readHostDiscovery, selectedHostMagic } from '@magic/tui'
import { connectApp } from '@magic/tui'
import { cliGround } from './resident-cli-fixture.ts'

describe('Engine 发现与显式打开', () => {

  test('发现是只读：缺席、坏 JSON、缺字段均不创建或修复文件', () => {
    const g = cliGround()
    try {
      const location = locateHost({ home: g.home })
      expect(readHostDiscovery(location)).toBeUndefined()
      g.publish({ ...g.discovery, base: 'relative' })
      expect(() => readHostDiscovery(location)).toThrow('服务信息不完整')
      writeFileSync(g.discoveryPath, '{broken')
      expect(() => readHostDiscovery(location)).toThrow('不是有效 JSON')
      expect(readFileSync(g.discoveryPath, 'utf8')).toBe('{broken')
    } finally { g.close() }
  })

  test('未设 MAGIC_HOME 采用 Engine 已选 base；不再追加 .magic，也不读默认家的坏配置', () => {
    const g = cliGround()
    try {
      mkdirSync(join(g.home, '.magic'))
      writeFileSync(join(g.home, '.magic/config.json'), 'bad default config')
      const selected = selectedHostMagic(g.discovery, { home: g.home, cwd: g.root, env: {} })
      expect(selected.base).toBe(g.base)
      for (const configured of ['selected', dirname(g.base), '  selected/  ']) {
        expect(selectedHostMagic(g.discovery, { home: g.home, cwd: g.root, env: { MAGIC_HOME: configured } }).base).toBe(g.base)
      }
      expect(() => selectedHostMagic(g.discovery, { home: g.home, cwd: g.root, env: { MAGIC_HOME: 'elsewhere' } })).toThrow('CLI 基础目录=')
      expect(() => selectedHostMagic(g.discovery, { home: g.home, cwd: g.root, env: { MAGIC_HOME: 'elsewhere' } })).toThrow('Engine 基础目录=')
    } finally { g.close() }
  })
  test('未发布发现记录时也先核终端显式实例，差异不启动 Engine', async () => {
    const g = cliGround(), actions: string[] = []
    try {
      await expect(connectApp({ home: g.home, intent: 'open', env: { MAGIC_HOME: join(g.root, 'other') }, control: async action => {
        actions.push(action); return { state: 'stopped', base: g.base }
      } })).rejects.toThrow('数据实例不匹配')
      expect(actions).toEqual(['status'])
      expect(() => locateHost({ home: g.home, standalone: true })).toThrow('Engine 未安装')
    } finally { g.close() }
  })
})
