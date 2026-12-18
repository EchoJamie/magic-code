import { describe, expect, test } from 'bun:test'
import type { ModelMessage } from '@magic/protocol'
import { attachShell, type FauxTurn } from './support/faux.ts'
import { lastModel, makeStage } from './support/stage.ts'

const HEADING = '## 还在跑的后台命令'

describe('无后台任务时系统提示词不出现后台命令块', () => {
  test('普通两轮请求均无后台块与占位空话', async () => {
    const stage = makeStage()
    try {
      const turns: readonly FauxTurn[] = [{ text: '甲答第1句' }, { text: '甲答第2句' }]
      const assembly = stage.assemble({ turns })
      const shell = attachShell(assembly.shell)

      await shell.submit('第一件事')
      await shell.submit('第二件事')

      const systems = lastModel(stage).requests.map((request) => {
        const first: ModelMessage | undefined = request.messages[0]
        return first !== undefined && first.role === 'system' && typeof first.content === 'string' ? first.content : ''
      })
      expect(systems.length).toBe(2)
      for (const system of systems) {
        expect(system).not.toContain(HEADING)
        expect(system).not.toContain('当前没有后台任务')
      }

      shell.dispose()
      assembly.close()
    } finally {
      stage.dispose()
    }
  })
})
