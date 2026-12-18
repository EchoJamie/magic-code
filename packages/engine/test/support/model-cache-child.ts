/**
 * 跨进程缓存隔离验证子进程：由 model-http.system.test.ts 启动，使用给定接入身份向共享缓存目录写入快照。
 */

import { createModelInfoService } from '@magic/agent-core'
import { createFileModelInfoCache } from '../../src/index.ts'

const dir = process.env['MC_DIR']
if (dir === undefined || dir.length === 0) {
  console.error('缺少 MC_DIR')
  process.exit(2)
}

const accessId = process.env['MC_ACCESS']
if (accessId === undefined || accessId.length === 0) {
  console.error('缺少 MC_ACCESS')
  process.exit(2)
}

const cache = createFileModelInfoCache(dir)
const service = createModelInfoService({
  connections: () => [
    {
      id: 'ds',
      config: { vendor: 'deepseek', baseURL: 'http://new.invalid' },
      baseURL: 'http://new.invalid',
      apiKey: 'fake-new',
      access: { id: accessId, persistent: true },
    },
  ],
  cache,
  fetch: async () => Response.json({ object: 'list', data: [{ id: 'NEW-ENDPOINT-ONLY', object: 'model' }] }),
  now: () => Date.now(),
})

const read = await service.refresh('ds')
if (read.snapshot === undefined) {
  console.error(`子进程没取到：${read.failure?.reason ?? '无失败缘由'}`)
  process.exit(3)
}

process.exit(0)
