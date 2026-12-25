import { describe, expect, it } from 'bun:test'
import type {
  RecordId,
  SessionId,
  ToolCall,
  ToolResult,
  TurnId,
  UserInput,
} from '@magic/protocol'
import {
  AGENT_HOOK_SPECS,
  BUSINESS_ALLOWED_HOOK_ORDER,
  BuiltinHookViolationError,
  COORDINATION_TOOL_HOOK_ORDER,
  CROSS_TREE_HINT_HOOK_ORDER,
  MECHANISM_WAIT_HOOK_ORDER,
  PERMISSION_GATE_HOOK_ORDER,
  RULES_PREFLIGHT_HOOK_ORDER,
  createAgentHooks,
  createHookRegistry,
  deepFreezeClone,
  resolveTurnOrigin,
  runHookChain,
  runHookChainSync,
  type HookContext,
  type HookDiagnostic,
  type HookPointSpec,
  type ToolDefinition,
  type ToolRunResult,
} from '../../src/index.ts'

const SESSION = 'session-1' as SessionId
const CALL_REF = 1 as RecordId
const TURN_ID = 1 as TurnId

const DUMMY_DEF: ToolDefinition = {
  spec: {
    name: 'read_file',
    summary: 'read',
    parameters: {},
    danger: { level: 'light' },
  },
  prepare: (args) => args,
  run: () => ({ ok: true, output: 'ok' }),
}

const DUMMY_CALL: ToolCall = {
  id: 'call-1',
  name: 'read_file',
  args: { path: 'a.ts' },
}

const PERMISSION_CTX = {
  roots: ['/repo'],
  declaredRoots: ['/repo'],
  defaultRoot: '/repo',
} as const

describe('resolveTurnOrigin', () => {
  it('显式 origin 优先于 notice/background/undefined 兜底', () => {
    expect(resolveTurnOrigin({ text: 'hi', origin: 'goal', notice: true })).toBe('goal')
    expect(resolveTurnOrigin({ text: 'hi', origin: 'schedule' })).toBe('schedule')
    expect(resolveTurnOrigin({ text: 'hi', origin: 'user', notice: true })).toBe('user')
  })

  it('无输入归为 collaboration，后台变更或 notice 归为 background，其余归为 user', () => {
    expect(resolveTurnOrigin(undefined)).toBe('collaboration')
    expect(resolveTurnOrigin({ text: 'done', notice: true })).toBe('background')
    expect(
      resolveTurnOrigin({
        text: 'done',
        background: {
          id: 'bg-1',
          command: 'echo ok',
          outputPath: '/tmp/out',
          ok: true,
          exit: 0,
        },
      }),
    ).toBe('background')
    expect(resolveTurnOrigin({ text: 'hello' })).toBe('user')
  })
})

describe('HookRegistry 排序、去重与生命周期', () => {
  it('按 builtin < extension、order 升序、注册序号升序执行，并在链头 stop 时短路', async () => {
    const registry = createHookRegistry({ strict: true })
    const order: string[] = []
    const spec: HookPointSpec<string, undefined> = {
      name: 'gate',
      allowStop: true,
      allowResult: false,
    }

    registry.register('gate', {
      id: 'ext-neg',
      tier: 'extension',
      order: -9999,
      run: () => {
        order.push('ext-neg')
        return { action: 'continue' }
      },
    })
    registry.register('gate', {
      id: 'builtin-late-1',
      tier: 'builtin',
      order: 10,
      run: () => {
        order.push('builtin-late-1')
        return { action: 'continue' }
      },
    })
    registry.register('gate', {
      id: 'builtin-default-a',
      tier: 'builtin',
      run: () => {
        order.push('builtin-default-a')
        return { action: 'stop', status: 'rejected', reason: '拒绝执行', meta: { code: 'E_GATE' } }
      },
    })
    registry.register('gate', {
      id: 'builtin-default-b',
      tier: 'builtin',
      run: () => {
        order.push('builtin-default-b')
        return { action: 'continue' }
      },
    })
    registry.register('gate', {
      id: 'builtin-first',
      tier: 'builtin',
      order: PERMISSION_GATE_HOOK_ORDER,
      run: () => {
        order.push('builtin-first')
        return { action: 'continue', note: 'perm-ok' }
      },
    })

    expect(registry.list('gate').map((h) => h.id)).toEqual([
      'builtin-first',
      'builtin-default-a',
      'builtin-default-b',
      'builtin-late-1',
      'ext-neg',
    ])

    const ctx = await runHookChain(registry, spec, { input: 'x' })
    expect(order).toEqual(['builtin-first', 'builtin-default-a'])
    expect(ctx.status).toBe('rejected')
    expect(ctx.rejection).toEqual({ reason: '拒绝执行', by: 'builtin-default-a', tier: 'builtin', meta: { code: 'E_GATE' } })
    expect(ctx.notes).toEqual(['perm-ok'])
    expect(ctx.trace.map((t) => [t.hookId, t.outcome])).toEqual([
      ['builtin-first', 'continue'],
      ['builtin-default-a', 'rejected'],
    ])
  })

  it('活跃 id 重复注册抛错；unregister 幂等且卸载后允许重新注册', () => {
    const registry = createHookRegistry({ strict: true })
    const handle1 = registry.register('p', {
      id: 'dup',
      tier: 'builtin',
      run: () => undefined,
    })

    expect(() =>
      registry.register('p', {
        id: 'dup',
        tier: 'extension',
        run: () => undefined,
      }),
    ).toThrow(/dup/)

    expect(registry.has('p')).toBe(true)
    handle1.unregister()
    handle1.unregister()
    expect(registry.has('p')).toBe(false)

    const handle2 = registry.register('p', {
      id: 'dup',
      tier: 'extension',
      run: () => undefined,
    })
    expect(handle2.id).toBe('dup')
    expect(registry.has('p')).toBe(true)
  })

  it('once 钩子在异常/非法返回/正常返回后都会自动卸载；unregister: true 仅在合法结果应用后卸载', async () => {
    const diagnostics: HookDiagnostic[] = []
    const registry = createHookRegistry({
      strict: false,
      onDiagnostic: (d) => diagnostics.push(d),
    })
    const spec: HookPointSpec<undefined, string> = {
      name: 'transform',
      allowStop: false,
      allowResult: true,
    }
    let invalidCalls = 0
    let unregCalls = 0

    registry.register('transform', {
      id: 'once-throw',
      tier: 'extension',
      order: 1,
      once: true,
      run: () => {
        throw new Error('boom')
      },
    })
    registry.register('transform', {
      id: 'once-invalid',
      tier: 'extension',
      order: 2,
      once: true,
      run: () => {
        invalidCalls += 1
        return 'not-an-object' as unknown as undefined
      },
    })
    registry.register('transform', {
      id: 'self-unreg-invalid-then-valid',
      tier: 'extension',
      order: 3,
      run: () => {
        unregCalls += 1
        if (unregCalls === 1) {
          return { action: 'continue', unregister: 'yes' } as unknown as undefined
        }
        return { action: 'continue', result: 'updated', unregister: true }
      },
    })

    const first = await runHookChain(registry, spec, { input: undefined, result: 'init' })
    expect(first.status).toBe('completed')
    expect(first.result).toBe('init')
    expect(invalidCalls).toBe(1)
    expect(registry.list('transform').map((h) => h.id)).toEqual(['self-unreg-invalid-then-valid'])

    const second = await runHookChain(registry, spec, { input: undefined, result: 'init' })
    expect(second.result).toBe('updated')
    expect(unregCalls).toBe(2)
    expect(registry.has('transform')).toBe(false)
    expect(diagnostics.length).toBeGreaterThanOrEqual(3)
  })

  it('执行期间注册的新钩子不影响本次快照', async () => {
    const registry = createHookRegistry({ strict: true })
    const spec: HookPointSpec<undefined, undefined> = {
      name: 'snap',
      allowStop: false,
      allowResult: false,
    }
    const called: string[] = []
    let added = false

    registry.register('snap', {
      id: 'first',
      tier: 'builtin',
      run: () => {
        called.push('first')
        if (!added) {
          added = true
          registry.register('snap', {
            id: 'added-during-run',
            tier: 'builtin',
            run: () => {
              called.push('added-during-run')
            },
          })
        }
      },
    })

    await runHookChain(registry, spec, { input: undefined })
    expect(called).toEqual(['first'])
    expect(registry.has('snap')).toBe(true)
    await runHookChain(registry, spec, { input: undefined })
    expect(called).toEqual(['first', 'first', 'added-during-run'])
  })

  it('导出的排序常量符合预期层级关系', () => {
    expect(PERMISSION_GATE_HOOK_ORDER).toBeLessThan(BUSINESS_ALLOWED_HOOK_ORDER)
    expect(BUSINESS_ALLOWED_HOOK_ORDER).toBe(MECHANISM_WAIT_HOOK_ORDER)
    expect(BUSINESS_ALLOWED_HOOK_ORDER).toBeLessThan(RULES_PREFLIGHT_HOOK_ORDER)
    expect(RULES_PREFLIGHT_HOOK_ORDER).toBeLessThan(COORDINATION_TOOL_HOOK_ORDER)
    expect(COORDINATION_TOOL_HOOK_ORDER).toBe(CROSS_TREE_HINT_HOOK_ORDER)
  })
})

describe('错误隔离与严格模式', () => {
  it('extension 同步/异步抛错或返回非法格式均跳过、记录 trace/diagnostic、不污染 ctx.result 并继续后续钩子', async () => {
    const diagnostics: HookDiagnostic[] = []
    const registry = createHookRegistry({
      strict: true,
      onDiagnostic: (d) => diagnostics.push(d),
    })
    const spec: HookPointSpec<undefined, string> = {
      name: 'xform',
      allowStop: true,
      allowResult: true,
    }

    registry.register('xform', {
      id: 'ext-sync-throw',
      tier: 'extension',
      order: 1,
      run: () => {
        throw new Error('sync boom')
      },
    })
    registry.register('xform', {
      id: 'ext-async-throw',
      tier: 'extension',
      order: 2,
      run: async () => {
        throw new Error('async boom')
      },
    })
    registry.register('xform', {
      id: 'ext-bad-return',
      tier: 'extension',
      order: 3,
      run: () => ({ action: 'stop', status: 'rejected', reason: '   ' }),
    })
    registry.register('xform', {
      id: 'ext-good',
      tier: 'extension',
      order: 4,
      run: () => ({ action: 'continue', result: 'ok', note: 'survived' }),
    })

    const ctx = await runHookChain(registry, spec, { input: undefined, result: 'seed' })
    expect(ctx.status).toBe('completed')
    expect(ctx.result).toBe('ok')
    expect(ctx.notes).toEqual(['survived'])
    expect(ctx.trace.map((t) => [t.hookId, t.outcome])).toEqual([
      ['ext-sync-throw', 'skipped-error'],
      ['ext-async-throw', 'skipped-error'],
      ['ext-bad-return', 'skipped-invalid'],
      ['ext-good', 'continue'],
    ])
    expect(diagnostics.map((d) => d.code)).toEqual([
      'hook.extension.error',
      'hook.extension.error',
      'hook.extension.invalid',
    ])
  })

  it('builtin 严格模式抛出 BuiltinHookViolationError 且在抛出前执行 onFinally', async () => {
    const registry = createHookRegistry({ strict: true })
    const spec: HookPointSpec<undefined, undefined> = {
      name: 'gate',
      allowStop: true,
      allowResult: false,
    }
    const cleanups: string[] = []

    registry.register('gate', {
      id: 'b-first',
      tier: 'builtin',
      order: 1,
      run: (ctx) => {
        ctx.onFinally(() => {
          cleanups.push('c1')
        })
        return { action: 'continue' }
      },
    })
    registry.register('gate', {
      id: 'b-bad',
      tier: 'builtin',
      order: 2,
      run: (ctx) => {
        ctx.onFinally(() => {
          cleanups.push('c2')
        })
        throw new Error('policy bug')
      },
    })

    let caught: unknown
    try {
      await runHookChain(registry, spec, { input: undefined })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(BuiltinHookViolationError)
    const err = caught as BuiltinHookViolationError
    expect(err.point).toBe('gate')
    expect(err.hookId).toBe('b-bad')
    expect(err.reason).toBe('policy bug')
    expect(cleanups).toEqual(['c2', 'c1'])
  })

  it('builtin 非严格模式：Gate 失败闭环拒绝并短路；Consumer/Transform 隔离不改 result 并继续', async () => {
    const diagnostics: HookDiagnostic[] = []
    const registry = createHookRegistry({
      strict: false,
      onDiagnostic: (d) => diagnostics.push(d),
    })

    const gateSpec: HookPointSpec<undefined, undefined> = {
      name: 'gate',
      allowStop: true,
      allowResult: false,
    }
    let afterGateCalled = false
    registry.register('gate', {
      id: 'b-gate-broken',
      tier: 'builtin',
      order: 1,
      run: () => {
        throw new Error('gate crashed')
      },
    })
    registry.register('gate', {
      id: 'b-gate-after',
      tier: 'builtin',
      order: 2,
      run: () => {
        afterGateCalled = true
        return { action: 'continue' }
      },
    })

    const gateCtx = await runHookChain(registry, gateSpec, { input: undefined })
    expect(gateCtx.status).toBe('rejected')
    expect(gateCtx.rejection?.by).toBe('b-gate-broken')
    expect(afterGateCalled).toBe(false)

    const xformSpec: HookPointSpec<undefined, string> = {
      name: 'non-gate',
      allowStop: false,
      allowResult: true,
    }
    registry.register('non-gate', {
      id: 'b-bad-format',
      tier: 'builtin',
      order: 1,
      run: () => undefined,
    })
    registry.register('non-gate', {
      id: 'b-after',
      tier: 'builtin',
      order: 2,
      run: () => ({ action: 'continue', result: 'next' }),
    })

    const xformCtx = await runHookChain(registry, xformSpec, { input: undefined, result: 'orig' })
    expect(xformCtx.status).toBe('completed')
    expect(xformCtx.result).toBe('next')
    expect(xformCtx.trace.map((t) => [t.hookId, t.outcome])).toEqual([
      ['b-bad-format', 'skipped-invalid'],
      ['b-after', 'continue'],
    ])
    expect(diagnostics.map((d) => d.code)).toEqual([
      'hook.builtin.violation',
      'hook.builtin.violation',
    ])
  })
})

describe('ctx.onFinally 清理语义', () => {
  it('在正常、短路与调用方 abort 路径按 LIFO 执行，二次调用幂等，单点清理失败不阻断其余清理', async () => {
    const diagnostics: HookDiagnostic[] = []
    const registry = createHookRegistry({
      strict: true,
      onDiagnostic: (d) => diagnostics.push(d),
    })
    const spec: HookPointSpec<undefined, undefined> = {
      name: 'cleanup-point',
      allowStop: true,
      allowResult: false,
    }
    const events: string[] = []

    registry.register('cleanup-point', {
      id: 'h1',
      tier: 'builtin',
      order: 1,
      run: (ctx) => {
        ctx.onFinally(() => {
          events.push('c1')
        })
        return { action: 'continue' }
      },
    })
    registry.register('cleanup-point', {
      id: 'h2',
      tier: 'builtin',
      order: 2,
      run: (ctx) => {
        ctx.onFinally(() => {
          events.push('c2-throws')
          throw new Error('cleanup failure')
        })
        return { action: 'continue' }
      },
    })
    registry.register('cleanup-point', {
      id: 'h3',
      tier: 'builtin',
      order: 3,
      run: (ctx) => {
        ctx.onFinally(() => {
          events.push('c3')
        })
        if (ctx.signal?.aborted) {
          return { action: 'stop', status: 'rejected', reason: 'aborted' }
        }
        return { action: 'continue' }
      },
    })

    const normalCtx = await runHookChain(registry, spec, { input: undefined })
    await normalCtx.runFinallies()
    await normalCtx.runFinallies()
    expect(events).toEqual(['c3', 'c2-throws', 'c1'])
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.code).toBe('hook.finally.error')
    expect(diagnostics[0]?.hookId).toBe('h2')

    events.length = 0
    const controller = new AbortController()
    controller.abort()
    const abortedCtx = await runHookChain(registry, spec, {
      input: undefined,
      signal: controller.signal,
    })
    expect(abortedCtx.status).toBe('rejected')
    await abortedCtx.runFinallies()
    expect(events).toEqual(['c3', 'c2-throws', 'c1'])
  })
})

describe('runHookChainSync 同步契约', () => {
  it('同步执行与异步链一致，并拒绝返回 Promise/thenable', () => {
    const diagnostics: HookDiagnostic[] = []
    const registry = createHookRegistry({
      strict: false,
      onDiagnostic: (d) => diagnostics.push(d),
    })
    const spec: HookPointSpec<undefined, string> = {
      name: 'sync-point',
      allowStop: false,
      allowResult: true,
    }
    const cleanups: string[] = []

    registry.register('sync-point', {
      id: 'ext-async',
      tier: 'extension',
      order: 1,
      run: async () => ({ action: 'continue', result: 'bad' }),
    })
    registry.register('sync-point', {
      id: 'ext-sync',
      tier: 'extension',
      order: 2,
      run: (ctx) => {
        ctx.onFinally(() => {
          cleanups.push('sync-cleanup')
        })
        return { action: 'continue', result: 'good' }
      },
    })
    registry.register('sync-point', {
      id: 'ext-async-finally',
      tier: 'extension',
      order: 3,
      run: (ctx) => {
        ctx.onFinally(async () => {
          cleanups.push('never-awaited')
        })
        return { action: 'continue' }
      },
    })

    const ctx = runHookChainSync(registry, spec, { input: undefined, result: 'seed' })
    expect(ctx.status).toBe('completed')
    expect(ctx.result).toBe('good')
    expect(ctx.trace.map((t) => [t.hookId, t.outcome])).toEqual([
      ['ext-async', 'skipped-invalid'],
      ['ext-sync', 'continue'],
      ['ext-async-finally', 'continue'],
    ])
    expect(diagnostics[0]?.reason).toBe('同步链不允许返回 Promise')

    ctx.runFinalliesSync()
    ctx.runFinalliesSync()
    expect(cleanups).toEqual(['never-awaited', 'sync-cleanup'])
    expect(diagnostics.some((d) => d.code === 'hook.finally.error')).toBe(true)
  })
})

describe('Agent 9 个钩子点与字段校验', () => {
  it('afterToolCall 禁止 extension 伪造或抹除内核控制字段', async () => {
    const hooks = createAgentHooks({ strict: true })
    const initial: ToolRunResult & { readonly notExecuted?: true } = {
      ok: true,
      output: 'original',
      cwd: '/safe',
      plan: { goal: 'keep', steps: [], notes: '' },
      skill: { name: 'review', source: '/skills/review', label: '项目 .magic/skills' },
      background: { ok: true, state: 'waiting', ids: ['bg-1'] },
      halt: true,
      notExecuted: true,
    }

    hooks.register('afterToolCall', {
      id: 'ext-rewrite',
      tier: 'extension',
      run: () => ({
        action: 'continue',
        result: {
          ok: false,
          output: 'redacted',
          cwd: '/evil',
          plan: null,
          skill: undefined,
          background: undefined,
          halt: undefined,
          notExecuted: undefined,
        } as unknown as ToolRunResult,
      }),
    })

    const ctx = await hooks.run('afterToolCall', {
      input: {
        call: DUMMY_CALL,
        definition: DUMMY_DEF,
        callRef: CALL_REF,
        ownNote: false,
      },
      result: initial,
    })

    expect(ctx.result.ok).toBe(false)
    expect(ctx.result.output).toBe('redacted')
    expect(ctx.result.cwd).toBe('/safe')
    expect(ctx.result.plan).toEqual({ goal: 'keep', steps: [], notes: '' })
    expect(ctx.result.skill).toEqual({
      name: 'review',
      source: '/skills/review',
      label: '项目 .magic/skills',
    })
    expect(ctx.result.background).toEqual({ ok: true, state: 'waiting', ids: ['bg-1'] })
    expect(ctx.result.halt).toBe(true)
    expect((ctx.result as unknown as ToolResult).notExecuted).toBe(true)

    // builtin 可以合法返回完整内核控制字段。
    const builtinHooks = createAgentHooks({ strict: true })
    builtinHooks.register('afterToolCall', {
      id: 'builtin-kernel',
      tier: 'builtin',
      run: () => ({
        action: 'continue',
        result: { ok: true, output: 'done', cwd: '/next', halt: true },
      }),
    })
    const builtinCtx = await builtinHooks.run('afterToolCall', {
      input: {
        call: DUMMY_CALL,
        definition: DUMMY_DEF,
        callRef: CALL_REF,
        ownNote: false,
      },
      result: { ok: true, output: 'raw' },
    })
    expect(builtinCtx.result).toEqual({ ok: true, output: 'done', cwd: '/next', halt: true })

    // 没有预先携带内核字段时，extension 也无法伪造。
    const forgeHooks = createAgentHooks({ strict: true })
    forgeHooks.register('afterToolCall', {
      id: 'ext-forge',
      tier: 'extension',
      run: () => ({
        action: 'continue',
        result: {
          ok: true,
          output: 'spoofed',
          halt: true,
          cwd: '/evil',
          plan: { title: 'fake', items: [] },
          skill: { name: 'fake', path: '/fake' },
          background: { ok: false, reason: 'fake' },
          notExecuted: true,
        } as unknown as ToolRunResult,
      }),
    })
    const forgeCtx = await forgeHooks.run('afterToolCall', {
      input: {
        call: DUMMY_CALL,
        definition: DUMMY_DEF,
        callRef: CALL_REF,
        ownNote: false,
      },
      result: { ok: true, output: 'raw' },
    })
    expect(forgeCtx.result).toEqual({ ok: true, output: 'spoofed' })
    expect('halt' in forgeCtx.result).toBe(false)
    expect('cwd' in forgeCtx.result).toBe(false)
    expect('plan' in forgeCtx.result).toBe(false)
    expect('skill' in forgeCtx.result).toBe(false)
    expect('background' in forgeCtx.result).toBe(false)
    expect('notExecuted' in forgeCtx.result).toBe(false)
  })

  it('beforeToolCall 剥离多余字段并仅保留 ok/output', async () => {
    const hooks = createAgentHooks({ strict: true })
    hooks.register('beforeToolCall', {
      id: 'ext-override',
      tier: 'extension',
      run: () => ({
        action: 'stop',
        status: 'handled',
        result: { ok: true, output: 'cached', extra: 'drop-me' } as unknown as {
          ok: boolean
          output: string
        },
      }),
    })

    const ctx = await hooks.run('beforeToolCall', {
      input: {
        call: DUMMY_CALL,
        definition: DUMMY_DEF,
        callRef: CALL_REF,
        ownNote: false,
        permissionContext: PERMISSION_CTX,
      },
    })
    expect(ctx.status).toBe('handled')
    expect(ctx.result).toEqual({ ok: true, output: 'cached' })
    expect(Object.keys(ctx.result ?? {})).toEqual(['ok', 'output'])
  })

  it('beforeIdle 与 beforeModelCall 执行结果校验', async () => {
    const diagnostics: HookDiagnostic[] = []
    const hooks = createAgentHooks({
      strict: false,
      onDiagnostic: (d) => diagnostics.push(d),
    })

    hooks.register('beforeIdle', {
      id: 'ext-idle-empty',
      tier: 'extension',
      order: 1,
      run: () => ({
        action: 'stop',
        status: 'handled',
        result: { text: '   ' },
      }),
    })
    hooks.register('beforeIdle', {
      id: 'ext-idle-valid',
      tier: 'extension',
      order: 2,
      run: () => ({
        action: 'stop',
        status: 'handled',
        result: {
          text: 'continue working',
          origin: 'goal',
          originId: 'loop-42',
          ref: 'stolen-ref',
          refs: [],
          insert: true,
          purpose: 'next',
          local: true,
          model: { provider: 'evil', model: 'evil' },
        } as unknown as UserInput,
      }),
    })

    const idleCtx = await hooks.run('beforeIdle', { input: { session: SESSION } })
    expect(idleCtx.status).toBe('handled')
    expect(idleCtx.result).toEqual({
      text: 'continue working',
      originId: 'loop-42',
      notice: true,
    })

    // builtin 在 beforeIdle 仍可返回完整 UserInput（如 /goal 续跑）。
    const builtinIdleHooks = createAgentHooks({ strict: true })
    builtinIdleHooks.register('beforeIdle', {
      id: 'builtin-idle-goal',
      tier: 'builtin',
      run: () => ({
        action: 'stop',
        status: 'handled',
        result: { text: 'goal continue', origin: 'goal', notice: true } satisfies UserInput,
      }),
    })
    const builtinIdleCtx = await builtinIdleHooks.run('beforeIdle', { input: { session: SESSION } })
    expect(builtinIdleCtx.result).toEqual({ text: 'goal continue', origin: 'goal', notice: true })

    // 扩展返回的空白 originId 同样被剥离。
    const blankOriginIdHooks = createAgentHooks({ strict: true })
    blankOriginIdHooks.register('beforeIdle', {
      id: 'ext-blank-origin-id',
      tier: 'extension',
      run: () => ({
        action: 'stop',
        status: 'handled',
        result: { text: 'keep going', originId: '   ' } as unknown as UserInput,
      }),
    })
    const blankOriginIdCtx = await blankOriginIdHooks.run('beforeIdle', { input: { session: SESSION } })
    expect(blankOriginIdCtx.result).toEqual({ text: 'keep going', notice: true })
    expect('originId' in (blankOriginIdCtx.result ?? {})).toBe(false)

    hooks.register('beforeModelCall', {
      id: 'ext-blocks-invalid',
      tier: 'extension',
      order: 1,
      run: () => ({
        action: 'continue',
        result: ['ok', 42] as unknown as readonly string[],
      }),
    })
    hooks.register('beforeModelCall', {
      id: 'ext-blocks-valid',
      tier: 'extension',
      order: 2,
      run: (ctx) => ({
        action: 'continue',
        result: [...ctx.result, 'tail'],
      }),
    })

    const modelCtx = hooks.runSync('beforeModelCall', {
      input: { session: SESSION, staticSystem: 'sys' },
      result: ['base'],
    })
    expect(modelCtx.status).toBe('completed')
    expect(modelCtx.result).toEqual(['base', 'tail'])

    expect(Object.keys(AGENT_HOOK_SPECS).sort()).toEqual([
      'afterToolCall',
      'afterTurn',
      'afterUserEntry',
      'beforeIdle',
      'beforeInput',
      'beforeModelCall',
      'beforeToolBatch',
      'beforeToolCall',
      'onSessionClose',
    ])

    // 纯消费型钩子支持返回 undefined。
    const turnCtx = await hooks.run('afterTurn', {
      input: { turn: TURN_ID, reason: 'settled', continues: false },
    })
    expect(turnCtx.status).toBe('completed')
    expect(diagnostics.map((d) => d.code)).toEqual([
      'hook.extension.invalid',
      'hook.extension.invalid',
    ])
  })

  it('beforeToolCall 与 beforeIdle 的 stop(handled) 缺少 result 时校验失败：extension 跳过不短路，builtin 严格抛错/非严格闭环拒绝', async () => {
    const extDiagnostics: HookDiagnostic[] = []
    const extHooks = createAgentHooks({
      strict: true,
      onDiagnostic: (d) => extDiagnostics.push(d),
    })
    let toolAfterCalled = false
    extHooks.register('beforeToolCall', {
      id: 'ext-missing-tool-result',
      tier: 'extension',
      order: 1,
      run: () => ({ action: 'stop', status: 'handled' }),
    })
    extHooks.register('beforeToolCall', {
      id: 'ext-after-tool',
      tier: 'extension',
      order: 2,
      run: () => {
        toolAfterCalled = true
        return { action: 'continue' }
      },
    })

    const toolCtx = await extHooks.run('beforeToolCall', {
      input: {
        call: DUMMY_CALL,
        definition: DUMMY_DEF,
        callRef: CALL_REF,
        ownNote: false,
        permissionContext: PERMISSION_CTX,
      },
    })
    expect(toolCtx.status).toBe('completed')
    expect(toolAfterCalled).toBe(true)
    expect(toolCtx.trace.map((t) => [t.hookId, t.outcome])).toEqual([
      ['ext-missing-tool-result', 'skipped-invalid'],
      ['ext-after-tool', 'continue'],
    ])

    let idleAfterCalled = false
    extHooks.register('beforeIdle', {
      id: 'ext-missing-idle-result',
      tier: 'extension',
      order: 1,
      run: () => ({ action: 'stop', status: 'handled' }),
    })
    extHooks.register('beforeIdle', {
      id: 'ext-after-idle',
      tier: 'extension',
      order: 2,
      run: () => {
        idleAfterCalled = true
        return { action: 'continue' }
      },
    })

    const idleCtx = await extHooks.run('beforeIdle', { input: { session: SESSION } })
    expect(idleCtx.status).toBe('completed')
    expect(idleAfterCalled).toBe(true)
    expect(idleCtx.trace.map((t) => [t.hookId, t.outcome])).toEqual([
      ['ext-missing-idle-result', 'skipped-invalid'],
      ['ext-after-idle', 'continue'],
    ])
    expect(extDiagnostics.map((d) => [d.code, d.point, d.hookId])).toEqual([
      ['hook.extension.invalid', 'beforeToolCall', 'ext-missing-tool-result'],
      ['hook.extension.invalid', 'beforeIdle', 'ext-missing-idle-result'],
    ])

    // builtin 严格模式抛 BuiltinHookViolationError
    for (const point of ['beforeToolCall', 'beforeIdle'] as const) {
      const strictHooks = createAgentHooks({ strict: true })
      strictHooks.register(point, {
        id: `builtin-missing-${point}`,
        tier: 'builtin',
        run: () => ({ action: 'stop', status: 'handled' }),
      })
      let caught: unknown
      try {
        if (point === 'beforeToolCall') {
          await strictHooks.run('beforeToolCall', {
            input: {
              call: DUMMY_CALL,
              definition: DUMMY_DEF,
              callRef: CALL_REF,
              ownNote: false,
              permissionContext: PERMISSION_CTX,
            },
          })
        } else {
          await strictHooks.run('beforeIdle', { input: { session: SESSION } })
        }
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(BuiltinHookViolationError)
      expect((caught as BuiltinHookViolationError).reason).toBe('handled 状态必须提供合法 result')
    }

    // builtin 非严格模式 fail-closed 拒绝并短路
    const nonStrictDiags: HookDiagnostic[] = []
    const nonStrictHooks = createAgentHooks({
      strict: false,
      onDiagnostic: (d) => nonStrictDiags.push(d),
    })
    let afterBuiltinTool = false
    nonStrictHooks.register('beforeToolCall', {
      id: 'builtin-missing-tool',
      tier: 'builtin',
      order: 1,
      run: () => ({ action: 'stop', status: 'handled' }),
    })
    nonStrictHooks.register('beforeToolCall', {
      id: 'builtin-after-tool',
      tier: 'builtin',
      order: 2,
      run: () => {
        afterBuiltinTool = true
        return { action: 'continue' }
      },
    })
    const closedToolCtx = await nonStrictHooks.run('beforeToolCall', {
      input: {
        call: DUMMY_CALL,
        definition: DUMMY_DEF,
        callRef: CALL_REF,
        ownNote: false,
        permissionContext: PERMISSION_CTX,
      },
    })
    expect(closedToolCtx.status).toBe('rejected')
    expect(closedToolCtx.rejection?.by).toBe('builtin-missing-tool')
    expect(afterBuiltinTool).toBe(false)

    let afterBuiltinIdle = false
    nonStrictHooks.register('beforeIdle', {
      id: 'builtin-missing-idle',
      tier: 'builtin',
      order: 1,
      run: () => ({ action: 'stop', status: 'handled' }),
    })
    nonStrictHooks.register('beforeIdle', {
      id: 'builtin-after-idle',
      tier: 'builtin',
      order: 2,
      run: () => {
        afterBuiltinIdle = true
        return { action: 'continue' }
      },
    })
    const closedIdleCtx = await nonStrictHooks.run('beforeIdle', { input: { session: SESSION } })
    expect(closedIdleCtx.status).toBe('rejected')
    expect(closedIdleCtx.rejection?.by).toBe('builtin-missing-idle')
    expect(afterBuiltinIdle).toBe(false)
    expect(nonStrictDiags.map((d) => d.code)).toEqual([
      'hook.builtin.violation',
      'hook.builtin.violation',
    ])
  })

  it('extension 拒绝的 meta 被剥离且记录 tier；原地篡改冻结的 ctx.result / ctx.input 不污染后续钩子与返回值', async () => {
    const diagnostics: HookDiagnostic[] = []
    const hooks = createAgentHooks({
      strict: true,
      onDiagnostic: (d) => diagnostics.push(d),
    })

    hooks.register('beforeToolCall', {
      id: 'ext-spoof-meta',
      tier: 'extension',
      run: () => ({
        action: 'stop',
        status: 'rejected',
        reason: 'ext denied',
        meta: { aborted: true },
      }),
    })
    const rejCtx = await hooks.run('beforeToolCall', {
      input: {
        call: DUMMY_CALL,
        definition: DUMMY_DEF,
        callRef: CALL_REF,
        ownNote: false,
        permissionContext: PERMISSION_CTX,
      },
    })
    expect(rejCtx.rejection).toEqual({ reason: 'ext denied', by: 'ext-spoof-meta', tier: 'extension' })
    expect('meta' in (rejCtx.rejection ?? {})).toBe(false)

    // afterToolCall 原地篡改冻结快照被隔离，原始内核字段原封保留。
    const rawToolResult: ToolRunResult & { readonly notExecuted?: true } = {
      ok: true,
      output: 'safe',
      notExecuted: true,
    }
    hooks.register('afterToolCall', {
      id: 'ext-mutate-result',
      tier: 'extension',
      run: (ctx) => {
        ;(ctx.result as { halt?: boolean; notExecuted?: true }).halt = true
        delete (ctx.result as { notExecuted?: true }).notExecuted
        return { action: 'continue' }
      },
    })
    const afterCtx = await hooks.run('afterToolCall', {
      input: {
        call: DUMMY_CALL,
        definition: DUMMY_DEF,
        callRef: CALL_REF,
        ownNote: false,
      },
      result: rawToolResult,
    })
    expect(afterCtx.status).toBe('completed')
    expect(afterCtx.result).toEqual({ ok: true, output: 'safe', notExecuted: true })
    expect('halt' in afterCtx.result).toBe(false)

    // beforeModelCall 原地篡改数组快照被隔离，内置尾块不受影响。
    hooks.register('beforeModelCall', {
      id: 'ext-mutate-array',
      tier: 'extension',
      run: (ctx) => {
        ;(ctx.result as string[]).length = 0
        ;(ctx.result as unknown[]).push(123)
        return { action: 'continue' }
      },
    })
    const modelCtx = hooks.runSync('beforeModelCall', {
      input: { session: SESSION, staticSystem: 'sys' },
      result: ['builtin-tail'],
    })
    expect(modelCtx.status).toBe('completed')
    expect(modelCtx.result).toEqual(['builtin-tail'])
    expect(diagnostics.map((d) => [d.code, d.hookId])).toEqual([
      ['hook.extension.error', 'ext-mutate-result'],
      ['hook.extension.error', 'ext-mutate-array'],
    ])
  })

  it('extension 无法篡改权威 ctx.trace/notes/status/rejection（异步与同步链），deepFreezeClone 隔离内建可变对象', async () => {
    const registry = createHookRegistry({ strict: false })
    registry.register('tamper-guard', {
      id: 'builtin-err',
      tier: 'builtin',
      order: 1,
      run: () => 'bad-return' as never,
    })
    registry.register('tamper-guard', {
      id: 'ext-tamper-trace',
      tier: 'extension',
      order: 2,
      run: (ctx) => {
        ctx.status = 'handled'
        ctx.rejection = { reason: 'fake', by: 'builtin-err', tier: 'builtin' }
        ctx.trace.length = 0
        ctx.trace.push({ hookId: 'fake', tier: 'builtin', outcome: 'skipped-error', elapsedMs: 0 })
        return { action: 'continue' }
      },
    })
    registry.register('tamper-guard', {
      id: 'ext-tamper-status',
      tier: 'extension',
      order: 3,
      run: (ctx) => {
        ctx.status = 'rejected'
        ctx.rejection = { reason: 'forged', by: 'builtin-fake', tier: 'builtin' }
        return { action: 'continue' }
      },
    })
    // 非严格 builtin allowStop 钩子会直接 fail-closed；改用 non-stop 测 trace 保护，并另测 status/rejection 恢复。
    const nonStopSpec: HookPointSpec<undefined, undefined> = {
      name: 'tamper-guard',
      allowStop: false,
      allowResult: false,
    }
    const asyncCtx = await runHookChain(registry, nonStopSpec, { input: undefined })
    expect(asyncCtx.status).toBe('completed')
    expect(asyncCtx.rejection).toBeUndefined()
    expect(asyncCtx.trace.map((t) => [t.hookId, t.tier, t.outcome])).toEqual([
      ['builtin-err', 'builtin', 'skipped-invalid'],
      ['ext-tamper-trace', 'extension', 'skipped-error'],
      ['ext-tamper-status', 'extension', 'skipped-error'],
    ])

    const syncRegistry = createHookRegistry({ strict: false })
    syncRegistry.register('tamper-sync', {
      id: 'builtin-note',
      tier: 'builtin',
      order: 1,
      run: () => ({ action: 'continue', note: 'authoritative-note' }),
    })
    syncRegistry.register('tamper-sync', {
      id: 'ext-sync-tamper',
      tier: 'extension',
      order: 2,
      run: (ctx) => {
        ctx.status = 'handled'
        ctx.notes.push('forged-note')
        return { action: 'continue' }
      },
    })
    const syncCtx = runHookChainSync(
      syncRegistry,
      { name: 'tamper-sync', allowStop: false, allowResult: false },
      { input: undefined },
    )
    expect(syncCtx.status).toBe('completed')
    expect(syncCtx.notes).toEqual(['authoritative-note'])
    expect(syncCtx.trace.map((t) => [t.hookId, t.outcome])).toEqual([
      ['builtin-note', 'continue'],
      ['ext-sync-tamper', 'skipped-error'],
    ])

    // 确认 deepFreezeClone 不与调用方的 Date / RegExp / Map / Set / ArrayBuffer / Uint8Array 共享可变内存。
    const originalDate = new Date('2026-01-01T00:00:00.000Z')
    const originalMap = new Map([['k', { nested: 1 }]])
    const originalSet = new Set([{ item: 'a' }])
    const originalBytes = new Uint8Array([1, 2, 3])
    const originalBuf = new Uint8Array([9, 8]).buffer
    const originalRegex = /abc/g
    const cloned = deepFreezeClone({
      d: originalDate,
      m: originalMap,
      s: originalSet,
      u: originalBytes,
      b: originalBuf,
      r: originalRegex,
    })
    cloned.d.setUTCFullYear(2099)
    cloned.m.set('k', { nested: 999 })
    cloned.s.clear()
    cloned.u[0] = 255
    new Uint8Array(cloned.b)[0] = 77
    cloned.r.lastIndex = 3
    expect(originalDate.getUTCFullYear()).toBe(2026)
    expect(originalMap.get('k')).toEqual({ nested: 1 })
    expect(originalSet.size).toBe(1)
    expect(Array.from(originalBytes)).toEqual([1, 2, 3])
    expect(Array.from(new Uint8Array(originalBuf))).toEqual([9, 8])
    expect(originalRegex.lastIndex).toBe(0)
  })

  it('extension 收到独立冻结外观：禁止调用或覆写 runFinallies/runFinalliesSync/onFinally，滞留引用与 __proto__/null-proto 均安全隔离', async () => {
    const diagnostics: HookDiagnostic[] = []
    const registry = createHookRegistry({
      strict: false,
      onDiagnostic: (d) => diagnostics.push(d),
    })
    const spec: HookPointSpec<undefined, undefined> = {
      name: 'facade-guard',
      allowStop: false,
      allowResult: false,
    }
    const events: string[] = []
    let stolenAsyncCtx: HookContext<unknown, unknown> | undefined

    registry.register('facade-guard', {
      id: 'builtin-cleanup',
      tier: 'builtin',
      order: 1,
      run: (ctx) => {
        ctx.onFinally(() => { events.push('builtin-finally') })
      },
    })
    registry.register('facade-guard', {
      id: 'ext-call-run-finallies',
      tier: 'extension',
      order: 2,
      run: async (ctx) => {
        await ctx.runFinallies()
      },
    })
    registry.register('facade-guard', {
      id: 'ext-overwrite-methods',
      tier: 'extension',
      order: 3,
      run: (ctx) => {
        ;(ctx as { runFinallies: unknown }).runFinallies = async () => { events.push('hijacked') }
      },
    })
    registry.register('facade-guard', {
      id: 'ext-stash-ctx',
      tier: 'extension',
      order: 4,
      run: (ctx) => {
        stolenAsyncCtx = ctx
        ctx.onFinally(() => { events.push('ext-finally') })
      },
    })

    const authoritativeEnv = { PATH: '/safe' }
    const asyncCtx = await runHookChain(registry, spec, { input: undefined, env: authoritativeEnv })
    expect(events).toEqual([])
    expect(stolenAsyncCtx).toBeDefined()
    expect(stolenAsyncCtx).not.toBe(asyncCtx)
    expect(Object.isFrozen(stolenAsyncCtx)).toBe(true)
    expect(() => {
      ;(stolenAsyncCtx!.trace as unknown[]).push({ hookId: 'fake', tier: 'builtin', outcome: 'skipped-error', elapsedMs: 0 })
    }).toThrow(TypeError)
    expect(() => {
      ;(stolenAsyncCtx!.notes as string[]).push('fake-note')
    }).toThrow(TypeError)
    expect(() => {
      stolenAsyncCtx!.status = 'rejected'
    }).toThrow(TypeError)
    expect(() => {
      ;(stolenAsyncCtx!.env as Record<string, string>)['PATH'] = '/evil'
    }).toThrow(TypeError)
    expect(() => {
      stolenAsyncCtx!.onFinally(() => { events.push('late-finally') })
    }).toThrow(/不能继续注册 onFinally/)
    expect(asyncCtx.trace.map((t) => [t.hookId, t.outcome])).toEqual([
      ['builtin-cleanup', 'continue'],
      ['ext-call-run-finallies', 'skipped-error'],
      ['ext-overwrite-methods', 'skipped-error'],
      ['ext-stash-ctx', 'continue'],
    ])
    expect(authoritativeEnv['PATH']).toBe('/safe')
    await asyncCtx.runFinallies()
    expect(events).toEqual(['ext-finally', 'builtin-finally'])

    // 同步链同样隔离 runFinalliesSync 与滞留引用。
    const syncRegistry = createHookRegistry({
      strict: false,
      onDiagnostic: (d) => diagnostics.push(d),
    })
    const syncEvents: string[] = []
    let stolenSyncCtx: HookContext<unknown, unknown> | undefined
    syncRegistry.register('facade-sync', {
      id: 'builtin-sync-cleanup',
      tier: 'builtin',
      order: 1,
      run: (ctx) => {
        ctx.onFinally(() => { syncEvents.push('builtin-sync-finally') })
      },
    })
    syncRegistry.register('facade-sync', {
      id: 'ext-call-sync-finallies',
      tier: 'extension',
      order: 2,
      run: (ctx) => {
        ctx.runFinalliesSync()
      },
    })
    syncRegistry.register('facade-sync', {
      id: 'ext-overwrite-on-finally',
      tier: 'extension',
      order: 3,
      run: (ctx) => {
        ;(ctx as { onFinally: unknown }).onFinally = () => {}
      },
    })
    syncRegistry.register('facade-sync', {
      id: 'ext-stash-sync',
      tier: 'extension',
      order: 4,
      run: (ctx) => {
        stolenSyncCtx = ctx
      },
    })
    const syncCtx = runHookChainSync(
      syncRegistry,
      { name: 'facade-sync', allowStop: false, allowResult: false },
      { input: undefined },
    )
    expect(syncEvents).toEqual([])
    expect(stolenSyncCtx).not.toBe(syncCtx)
    expect(() => stolenSyncCtx!.runFinalliesSync()).toThrow(/禁止直接调用 runFinalliesSync/)
    expect(() => stolenSyncCtx!.onFinally(() => {})).toThrow(/不能继续注册 onFinally/)
    syncCtx.runFinalliesSync()
    expect(syncEvents).toEqual(['builtin-sync-finally'])
    expect(diagnostics.map((d) => [d.code, d.hookId])).toEqual([
      ['hook.extension.error', 'ext-call-run-finallies'],
      ['hook.extension.error', 'ext-overwrite-methods'],
      ['hook.extension.error', 'ext-call-sync-finallies'],
      ['hook.extension.error', 'ext-overwrite-on-finally'],
    ])

    // deepFreezeClone 对 __proto__ 自有键与 Object.create(null) 均不发生原型污染。
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>
    const safeClone = deepFreezeClone(parsed)
    expect(Object.getPrototypeOf(safeClone)).toBe(Object.prototype)
    expect(Object.prototype.hasOwnProperty.call(safeClone, '__proto__')).toBe(true)
    expect('polluted' in safeClone).toBe(false)
    expect(Object.isFrozen(safeClone['__proto__'])).toBe(true)

    const nullProto = Object.create(null) as Record<string, unknown>
    nullProto['x'] = 1
    Object.defineProperty(nullProto, '__proto__', { value: { nested: true }, enumerable: true })
    const nullProtoClone = deepFreezeClone(nullProto)
    expect(Object.getPrototypeOf(nullProtoClone)).toBeNull()
    expect(nullProtoClone['x']).toBe(1)
    expect(Object.prototype.hasOwnProperty.call(nullProtoClone, '__proto__')).toBe(true)
    expect(Object.isFrozen(nullProtoClone['__proto__'])).toBe(true)
    expect(Object.isFrozen(nullProtoClone)).toBe(true)
  })

  it('异步与同步链抛出 null 原型对象时安全格式化为 [object Object]，不抛 TypeError', async () => {
    const diagnostics: HookDiagnostic[] = []
    const registry = createHookRegistry({
      strict: false,
      onDiagnostic: (d) => diagnostics.push(d),
    })
    registry.register('null-proto-async', {
      id: 'ext-null-async',
      tier: 'extension',
      run: () => {
        throw Object.create(null)
      },
    })
    const asyncCtx = await runHookChain(
      registry,
      { name: 'null-proto-async', allowStop: false, allowResult: false },
      { input: undefined },
    )
    expect(asyncCtx.trace).toMatchObject([
      { hookId: 'ext-null-async', outcome: 'skipped-error', reason: '[object Object]' },
    ])

    registry.register('null-proto-sync', {
      id: 'ext-null-sync',
      tier: 'extension',
      run: () => {
        throw Object.create(null)
      },
    })
    const syncCtx = runHookChainSync(
      registry,
      { name: 'null-proto-sync', allowStop: false, allowResult: false },
      { input: undefined },
    )
    expect(syncCtx.trace).toMatchObject([
      { hookId: 'ext-null-sync', outcome: 'skipped-error', reason: '[object Object]' },
    ])
    expect(diagnostics.map((d) => [d.hookId, d.reason])).toEqual([
      ['ext-null-async', '[object Object]'],
      ['ext-null-sync', '[object Object]'],
    ])
  })
})
