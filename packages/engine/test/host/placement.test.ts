/** 放置层 bindEnvironment：替换工作环境时仅在无其他执行者引用且实例不同时关闭旧环境。 */
import { expect, test } from 'bun:test'
import { installPlacement } from '../../src/host/manager/placement.ts'
import type { ManagerContext } from '../../src/host/manager/context.ts'
import type { Executor } from '../../src/host/executor-control.ts'
import type { WorkEnvironment } from '../../src/state/work-environment.ts'

function fakeEnv(label: string): { readonly env: WorkEnvironment; readonly closes: () => number; resolve: () => void } {
  let count = 0
  let finish!: () => void
  const promise = new Promise<void>(resolve => { finish = resolve })
  return {
    env: {
      env: Object.freeze({ LABEL: label }),
      fetch: (() => { throw new Error('unused') }) as unknown as WorkEnvironment['fetch'],
      close: () => { count++; return promise },
    },
    closes: () => count,
    resolve: () => finish(),
  }
}

function fakeExecutor(executionId: string, network: WorkEnvironment): Executor {
  return {
    ledger: {} as never,
    network,
    gen: 1,
    executionId,
    run: { ended: undefined } as never,
    spawned: {} as never,
    exited: false,
    link: {} as never,
    diagnostic: () => {},
  }
}

test('bindEnvironment 关闭被替换且无其他执行者引用的旧 WorkEnvironment，并跟踪 closingEnvironments', async () => {
  const environments = new Map<string, WorkEnvironment>()
  const closingEnvironments = new Set<Promise<void>>()
  const executors = new Set<Executor>()
  const ctx = {
    options: {},
    now: () => 1,
    store: {},
    executors,
    lastRuns: new Map(),
    environments,
    closingEnvironments,
    connections: {},
    sessions: { workRoot: (s: string) => s === 'worker-1' ? 'root-1' : s, isArchived: () => false },
    diagnosticLog: { write: () => {} },
    identity: {},
  } as unknown as ManagerContext

  installPlacement(ctx)

  const oldEnv = fakeEnv('old')
  const sharedEnv = fakeEnv('shared')
  const nextEnv = fakeEnv('next')
  const exec1 = fakeExecutor('e1', nextEnv.env)
  environments.set('root-1', oldEnv.env)
  environments.set('e1', nextEnv.env)
  executors.add(exec1)

  // 不同实例且无其他执行者引用时关闭旧环境并清理临时 executionId 键
  ctx.bindEnvironment(exec1, 'root-1')
  expect(environments.has('e1')).toBe(false)
  expect(environments.get('root-1')).toBe(nextEnv.env)
  expect(oldEnv.closes()).toBe(1)
  expect(closingEnvironments.size).toBe(1)
  oldEnv.resolve()
  await Promise.all([...closingEnvironments])
  expect(closingEnvironments.size).toBe(0)

  // 仍被另一执行者引用时不关闭旧环境
  environments.set('root-2', sharedEnv.env)
  const holder = fakeExecutor('holder', sharedEnv.env)
  const replacer = fakeExecutor('replacer', nextEnv.env)
  executors.add(holder)
  executors.add(replacer)
  ctx.bindEnvironment(replacer, 'root-2')
  expect(environments.get('root-2')).toBe(nextEnv.env)
  expect(sharedEnv.closes()).toBe(0)

  // 再次绑定同一实例不触发关闭
  ctx.bindEnvironment(replacer, 'root-2')
  expect(nextEnv.closes()).toBe(0)
})
