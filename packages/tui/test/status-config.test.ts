/**
 * 规格即测试 · **状态行与客户端本机偏好**——入口走 `/config`，直接经 `PreferencesPort` 本地原子写盘与热同步，
 * 不向 Engine 发送 `prefs.set`。
 */

import { describe, expect, test } from 'bun:test'
import { createElement as h } from 'react'
import { renderToString } from 'ink'
import {
  applyPreferencesPatch,
  formatPreferencesPatchSummary,
  type PreferencesPatch,
  type SpinnerStyle,
  type UserPreferences,
} from '@magic/protocol'
import type { PreferencesPort } from '../src/preferences-store.ts'
import { createShell } from '../src/shell.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import { ConfigOverlay } from '../src/ui/overlays/panels/ConfigOverlay.tsx'
import type { PickerRow } from '../src/view.ts'
import { event } from './events.ts'
import { createSpyTransport } from './fakes.ts'
import { createStage, plain } from './screen.ts'
import type { Stage } from './screen.ts'

const ROOT = '/home/echo/ns/proj'

type FakePrefs = {
  readonly port: PreferencesPort
  readonly patches: PreferencesPatch[]
  setDisk(next: UserPreferences): void
  failNext(reason: string): void
  throwNext(reason: string): void
  idle(): Promise<void>
  emitWatch(next: UserPreferences): void
  emitWatchError(error: string): void
}

function createFakePrefs(initial: UserPreferences = {}): FakePrefs {
  let disk: UserPreferences = initial
  let raw: Record<string, unknown> = structuredClone(initial) as Record<string, unknown>
  let failure: string | undefined
  let syncThrow: string | undefined
  let pending = new Set<Promise<unknown>>()
  let onChange: ((prefs: UserPreferences, stamp: string | null) => void) | undefined
  let onError: ((error: string) => void) | undefined
  const patches: PreferencesPatch[] = []

  const port: PreferencesPort = {
    path: '/test/.magic/preferences.json',
    read: () => ({ ok: true, path: '/test/.magic/preferences.json', preferences: disk, stamp: 's1' }),
    update(patch) {
      if (syncThrow !== undefined) {
        const message = syncThrow
        syncThrow = undefined
        throw new Error(message)
      }
      const task = (async () => {
        patches.push(patch)
        if (failure !== undefined) {
          const reason = failure
          failure = undefined
          const summary = formatPreferencesPatchSummary(patch) || '偏好'
          return {
            ok: false as const,
            preferences: disk,
            reason,
            note: `${summary}没改成——${reason}`,
          }
        }
        const applied = applyPreferencesPatch(raw, patch, '/test/.magic/preferences.json')
        if (!applied.ok) {
          const summary = formatPreferencesPatchSummary(patch) || '偏好'
          return {
            ok: false as const,
            preferences: disk,
            reason: applied.reason,
            note: `${summary}没改成——${applied.reason}`,
          }
        }
        raw = applied.raw
        disk = applied.preferences
        const summary = formatPreferencesPatchSummary(patch) || '偏好'
        return { ok: true as const, preferences: disk, stamp: 's2', note: `已更新：${summary}` }
      })()
      pending.add(task)
      void task.finally(() => pending.delete(task))
      return task
    },
    watch(handleChange, handleError) {
      onChange = handleChange
      onError = handleError
      return () => {
        onChange = undefined
        onError = undefined
      }
    },
  }

  return {
    port,
    patches,
    setDisk(next) {
      disk = next
      raw = structuredClone(next) as Record<string, unknown>
    },
    failNext(reason) {
      failure = reason
    },
    throwNext(reason) {
      syncThrow = reason
    },
    async idle() {
      for (let i = 0; i < 6; i += 1) {
        if (pending.size > 0) await Promise.all([...pending])
        await new Promise<void>((resolve) => queueMicrotask(resolve))
      }
    },
    emitWatch(next) {
      disk = next
      raw = structuredClone(next) as Record<string, unknown>
      onChange?.(next, 'watch-1')
    },
    emitWatchError(error) {
      onError?.(error)
    },
  }
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve))

function openConfig(
  over: { readonly statusLine?: { cells: readonly string[]; color?: boolean }; readonly prefs?: FakePrefs } = {},
): { readonly stage: Stage; readonly prefs: FakePrefs } {
  const prefs = over.prefs ?? createFakePrefs(over.statusLine ? { statusLine: over.statusLine as never } : {})
  const stage = createStage({
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    statusLine: over.statusLine as never,
    preferences: prefs.port,
  })
  stage.type('/config ')
  stage.press({ kind: 'enter' })
  stage.feed([
    event('model.catalog', {
      entries: [
        {
          provider: 'minimax',
          name: '个人版',
          cache: { snapshot: { provider: 'minimax', scope: 'fixture', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } },
        },
      ],
      current: {
        protocol: 'chat-completions',
        endpoint: 'https://fixture.invalid/v1',
        choice: 'cantrip' as const,
        provider: 'minimax',
        model: 'MiniMax-M3',
      },
    }),
    event('mcp.catalog', { servers: [] }),
    event('web.state', { provider: 'deepseek-web' }),
  ])

  return { stage, prefs }
}

function rowsOf(stage: Stage): readonly PickerRow[] {
  const dock = stage.shell.getView().dock
  return dock.kind === 'picker' ? dock.picker.rows : []
}

function atOf(stage: Stage): number {
  const dock = stage.shell.getView().dock
  return dock.kind === 'picker' ? dock.picker.selected : -1
}

function enter(stage: Stage, name: string): void {
  const rows = rowsOf(stage)
  const at = rows.findIndex((row) => row.label.trim() === name)
  expect(at, `这一屏上没有「${name}」这一行`).toBeGreaterThan(-1)
  while (atOf(stage) !== at) stage.press({ kind: 'down' })
  stage.press({ kind: 'enter' })
}

function hasPrefsSetCommand(stage: Stage): boolean {
  return stage.commands().some((one) => (one as { type: string }).type === 'prefs.set')
}

function prefsOf(stage: Stage): { readonly cells: readonly string[]; readonly color: boolean; readonly style: SpinnerStyle } {
  const view = stage.shell.getView()
  return {
    cells: view.statusLine?.cells ?? [],
    color: view.statusLine?.color !== false,
    style: view.spinnerStyle,
  }
}

describe('状态行与本机偏好 · 入口走 /config', () => {
  test('`/config` 包含「输入方式」，主题与明暗拆开、动效图标四档——没配过时状态行明写「默认」', () => {
    const { stage } = openConfig()

    expect(rowsOf(stage).map((row) => row.label.trim())).toEqual([
      '模型与连接',
      '外部工具',
      '网页查询与搜索',
      '状态行',
      '动效图标',
      '本轮耗时',
      '输入方式',
      '数据目录与工作区根',
      '主题',
      '明暗',
      '语音输入',
    ])
    expect(rowsOf(stage).find((row) => row.label.trim() === '状态行')?.meta).toBe('默认 · 会话名 · 分支 · 模型 · 上下文占用 · Enter 进入')
    expect(rowsOf(stage).find((row) => row.label.trim() === '动效图标')?.meta).toBe('星芒 · Enter 切换')
    expect(rowsOf(stage).find((row) => row.label.trim() === '输入方式')?.meta).toBe('排队（Alt+Enter 插队） · Enter 切换')
    expect(rowsOf(stage).find((row) => row.label.trim() === '主题')?.meta).toBe('Crisp Obsidian · Enter 切换')
    expect(rowsOf(stage).find((row) => row.label.trim() === '明暗')?.meta).toBe('Auto · Enter 切换')
  })

  test('「语音输入」空筛选 Space 直接修改本机开关，显示后端', async () => {
    const { stage, prefs } = openConfig()

    expect(stage.shell.getView().voiceEnabled).toBe(false)
    expect(rowsOf(stage).find((row) => row.value === 'voice')?.meta).toBe('已关 · 仅 Ghostty · Enter 配置')

    stage.press({ kind: 'up' })
    stage.press({ kind: 'char', char: ' ' })
    expect(prefs.patches.at(-1)).toEqual({ voice: true })
    expect(hasPrefsSetCommand(stage)).toBe(false)
    await flush()

    expect(stage.shell.getView().voiceEnabled).toBe(true)
    expect(rowsOf(stage).find((row) => row.value === 'voice')?.meta).toBe('已开 · 系统端侧 · Enter 配置')
    expect(stage.shell.getView().dock.kind).toBe('picker')

    stage.press({ kind: 'char', char: ' ' })
    await flush()
    expect(prefs.patches.at(-1)).toEqual({ voice: false })
    expect(stage.shell.getView().voiceEnabled).toBe(false)
    expect(hasPrefsSetCommand(stage)).toBe(false)
  })

  test('语音表单编辑后确认保存，密钥只入本机补丁，返回时刷新筛选结果和服务摘要', async () => {
    const { stage, prefs } = openConfig()
    const before = stage.commands().length
    stage.type('语音')
    enter(stage, '语音输入')
    expect(stage.shell.getView().dock).toMatchObject({ kind: 'picker', picker: { source: 'voice-config' } })
    enter(stage, '语音输入')
    enter(stage, '转写后端')
    const fill = (name: string, text: string) => {
      enter(stage, name)
      stage.press({ kind: 'paste', text })
      stage.press({ kind: 'enter' })
    }
    fill('服务地址', 'https://asr.invalid:8000/v1/')
    fill('模型', 'private-whisper')
    fill('语言', 'zh')
    fill('超时（毫秒）', '20000')
    enter(stage, 'API Key')
    const key = 'fake-voice-key'
    stage.press({ kind: 'paste', text: key })
    expect(stage.shell.getView().dock).toMatchObject({ kind: 'prompt', prompt: { display: '•'.repeat(key.length) } })
    stage.press({ kind: 'enter' })
    expect(JSON.stringify(stage.shell.getView())).not.toContain(key)
    expect(rowsOf(stage).find(row => row.value === 'apiKey')?.meta).toBe('已输入新密钥')
    expect(prefs.patches).toHaveLength(0)
    enter(stage, '保存')
    await prefs.idle()
    expect(prefs.patches).toEqual([{
      voice: true,
      voiceConfig: {
        backend: 'openai',
        openai: { baseURL: 'https://asr.invalid:8000/v1/', model: 'private-whisper', language: 'zh', timeoutMs: 20000, apiKey: key },
      },
    }])
    expect(rowsOf(stage)).toHaveLength(1)
    expect(rowsOf(stage)[0]?.meta).toBe('已开 · OpenAI (asr.invalid:8000) · Enter 配置')
    expect(JSON.stringify(stage.shell.getView())).not.toContain(key)
    enter(stage, '语音输入')
    expect(rowsOf(stage).find(row => row.value === 'apiKey')?.meta).toBe('已配置 · 本机')
    enter(stage, '转写后端')
    enter(stage, '保存')
    await prefs.idle()
    expect(stage.shell.getView().voiceConfig).toMatchObject({ backend: 'system', openai: { model: 'private-whisper', keySource: 'config' } })
    expect(rowsOf(stage)[0]?.meta).toContain('已开 · 系统端侧')
    expect(stage.commands().length).toBe(before)
  })

  test('语音保存失败保留输入和错误提示，修正后用实际保存结果返回上层', async () => {
    const { stage, prefs } = openConfig()
    enter(stage, '语音输入')
    enter(stage, '转写后端')
    enter(stage, '模型')
    stage.type('local')
    stage.press({ kind: 'enter' })
    enter(stage, '保存')
    await prefs.idle()
    expect(prefs.patches).toHaveLength(1)
    expect(stage.shell.getView().dock).toMatchObject({ picker: { source: 'voice-config', hint: expect.stringContaining('baseURL') } })
    expect(rowsOf(stage).find(row => row.value === 'model')?.meta).toBe('local')
    enter(stage, '服务地址')
    stage.type('https://asr.invalid/v1')
    stage.press({ kind: 'enter' })
    prefs.failNext('写入失败')
    enter(stage, '保存')
    await prefs.idle()
    expect(stage.shell.getView().dock).toMatchObject({ picker: { source: 'voice-config', hint: expect.stringContaining('写入失败') } })
    enter(stage, '保存')
    await prefs.idle()
    expect(stage.shell.getView().dock).toMatchObject({ picker: { source: 'config' } })
    expect(stage.shell.getView().voiceConfig?.openai).toMatchObject({ baseURL: 'https://asr.invalid/v1', model: 'local' })
  })

  test('等待保存时退出并重开语音设置，旧回执不关闭新表单', async () => {
    const { stage, prefs } = openConfig()
    enter(stage, '语音输入')
    enter(stage, '语音输入')
    enter(stage, '保存')
    stage.press({ kind: 'enter' })
    stage.press({ kind: 'escape' })
    enter(stage, '语音输入')
    await prefs.idle()
    expect(prefs.patches).toHaveLength(1)
    expect(stage.shell.getView().dock).toMatchObject({ picker: { source: 'voice-config' } })
    expect(stage.shell.getView().voiceEnabled).toBe(true)
  })

  test('语音面板热更新未编辑字段，保留用户草稿，保存后不覆盖外部修改', async () => {
    const { stage, prefs } = openConfig()
    enter(stage, '语音输入')
    enter(stage, '语言')
    stage.type('zh')
    stage.press({ kind: 'enter' })
    prefs.emitWatch({ voice: { backend: 'openai', openai: {
      baseURL: 'https://asr.invalid/v1', model: 'updated', apiKey: 'mock-external-secret',
    } } })
    expect(rowsOf(stage).find(row => row.value === 'language')?.meta).toBe('zh')
    expect(rowsOf(stage).find(row => row.value === 'model')?.meta).toBe('updated')
    expect(JSON.stringify(stage.shell.getView())).not.toContain('mock-external-secret')
    enter(stage, '保存')
    await prefs.idle()
    expect(prefs.patches).toEqual([{ voiceConfig: { openai: { language: 'zh' } } }])
    expect(stage.shell.getView().voiceConfig?.openai).toMatchObject({ language: 'zh', model: 'updated', keySource: 'config' })
  })

  test('语音表单 Esc 不保存，重新打开不保留密钥草稿，空密钥确认明确清除', async () => {
    const { stage, prefs } = openConfig()
    enter(stage, '语音输入')
    enter(stage, 'API Key')
    stage.type('draft-secret')
    stage.press({ kind: 'enter' })
    stage.press({ kind: 'escape' })
    expect(prefs.patches).toHaveLength(0)
    enter(stage, '语音输入')
    expect(rowsOf(stage).find(row => row.value === 'apiKey')?.meta).not.toBe('已输入新密钥')
    enter(stage, 'API Key')
    stage.press({ kind: 'enter' })
    enter(stage, '保存')
    await prefs.idle()
    expect(prefs.patches).toEqual([{ voiceConfig: { openai: { apiKey: null } } }])
  })

  test('选定「状态行」⇒ 进它自己那一屏：六格 ＋ 上色开关；锚不在这张表里', () => {
    const { stage } = openConfig()
    enter(stage, '状态行')

    const rows = rowsOf(stage)
    expect(rows.map((row) => row.label.trim())).toEqual(['会话名', '分支', '模型', '思考档', '上下文占用', '工作区', '颜色'])
    expect(rows.some((row) => row.label.includes('工作中'))).toBe(false)
    expect(rows.some((row) => row.label.includes('全放行'))).toBe(false)
    expect(rows.find((row) => row.label.trim() === '会话名')?.meta).toBe('已放上 · 第 1 格')
    expect(rows.find((row) => row.label.trim() === '分支')?.meta).toBe('已放上 · 第 2 格')
    expect(rows.find((row) => row.label.trim() === '模型')?.meta).toBe('已放上 · 第 3 格')
    expect(rows.find((row) => row.label.trim() === '上下文占用')?.meta).toBe('已放上 · 第 4 格')
    expect(rows.find((row) => row.label.trim() === '思考档')?.meta).toBe('未放上')
  })

  test('回车＝放上／拿下；顺序＝放上的先后；本地更新不发 `prefs.set`', async () => {
    const { stage, prefs } = openConfig()
    enter(stage, '状态行')

    enter(stage, '工作区')
    await flush()
    expect(prefs.patches.at(-1)?.statusLine?.cells).toEqual(['session', 'branch', 'model', 'context', 'workspace'])
    expect(rowsOf(stage).find((row) => row.label.trim() === '工作区')?.meta).toBe('已放上 · 第 5 格')

    enter(stage, '上下文占用')
    await flush()
    expect(prefs.patches.at(-1)?.statusLine?.cells).toEqual(['session', 'branch', 'model', 'workspace'])
    expect(rowsOf(stage).find((row) => row.label.trim() === '工作区')?.meta).toBe('已放上 · 第 4 格')
    expect(stage.shell.getView().dock.kind).toBe('picker')
    expect(hasPrefsSetCommand(stage)).toBe(false)
  })

  test('上色开关（末行常驻）：回车即切，只改 `color` 那一位', async () => {
    const { stage, prefs } = openConfig()
    enter(stage, '状态行')

    enter(stage, '颜色')
    await flush()
    expect(prefs.patches.at(-1)?.statusLine?.color).toBe(false)
    expect(rowsOf(stage).find((row) => row.label.trim() === '颜色')?.meta).toBe('已关')
    expect(hasPrefsSetCommand(stage)).toBe(false)
  })

  test('「动效图标」回车循环四档（星芒 → 点阵 → 呼吸 → 无）', async () => {
    const { stage, prefs } = openConfig()
    enter(stage, '动效图标')
    await flush()

    expect(prefs.patches.at(-1)).toEqual({ motionStyle: 'dots' })
    expect(prefsOf(stage).style).toBe('dots')
    expect(rowsOf(stage).find((row) => row.label.trim() === '动效图标')?.meta).toBe('点阵 · Enter 切换')

    enter(stage, '动效图标')
    await flush()
    expect(prefs.patches.at(-1)).toEqual({ motionStyle: 'breathe' })
    enter(stage, '动效图标')
    await flush()
    expect(prefs.patches.at(-1)).toEqual({ motionStyle: 'off' })
    expect(rowsOf(stage).find((row) => row.label.trim() === '动效图标')?.meta).toBe('无动效 · Enter 切换')
    expect(hasPrefsSetCommand(stage)).toBe(false)
  })

  test('本地写盘失败时保留盘上真值并落一行回执', async () => {
    const { stage, prefs } = openConfig()
    prefs.failNext('偏好文件不是合法 JSON——请先修好它再改')
    enter(stage, '动效图标')
    let commits = 0
    const unsub = stage.shell.subscribe(() => { commits += 1 })
    await flush()
    unsub()

    expect(commits).toBe(1)
    expect(prefsOf(stage).style).toBe('starburst')
    expect(rowsOf(stage).find((row) => row.label.trim() === '动效图标')?.meta).toBe('星芒 · Enter 切换')
    expect(stage.shell.getView().settled.at(-1)).toMatchObject({ kind: 'receipt' })
  })

  test('外部 `watch()` 推送实时刷新全部偏好与已打开的 `/config` / `/statusline` 面板', async () => {
    const { stage, prefs } = openConfig()
    prefs.emitWatch({
      statusLine: { cells: ['model', 'session'], color: false },
      theme: { preset: 'deep-ink', mode: 'light' },
      motion: { style: 'breathe' },
      turnDuration: 'active',
      inputMode: 'insert',
      experimental: { voice: true },
    })

    const view = stage.shell.getView()
    expect(view.statusLine).toEqual({ cells: ['model', 'session'], color: false })
    expect(view.themePreset).toBe('deep-ink')
    expect(view.themeMode).toBe('light')
    expect(view.spinnerStyle).toBe('breathe')
    expect(view.turnDuration).toBe('active')
    expect(view.inputMode).toBe('insert')
    expect(view.voiceEnabled).toBe(true)
    expect(rowsOf(stage).find((row) => row.value === 'inputMode')?.meta).toBe('插队（Alt+Enter 排队） · Enter 切换')

    enter(stage, '状态行')
    prefs.emitWatch({ statusLine: { cells: ['workspace'], color: true } })
    expect(rowsOf(stage).find((row) => row.value === 'workspace')?.meta).toBe('已放上 · 第 1 格')
    expect(rowsOf(stage).find((row) => row.value === 'color')?.meta).toBe('已开')

    prefs.emitWatchError('坏 JSON')
    expect(stage.shell.getView().toast?.message).toContain('偏好文件热加载失败')
  })

  test('断连态下 `/config` 修改本机偏好仍直接落盘生效', async () => {
    const { stage, prefs } = openConfig()
    stage.shell.disconnected('Engine 已离线')
    enter(stage, '输入方式')
    await flush()

    expect(prefs.patches.at(-1)).toEqual({ inputMode: 'insert' })
    expect(stage.shell.getView().inputMode).toBe('insert')
    expect(hasPrefsSetCommand(stage)).toBe(false)
  })

  test('配过之后再开 `/config`：那一行报的是配的那一份（不再写「默认」）', () => {
    const { stage } = openConfig({ statusLine: { cells: ['model', 'session'] } })
    expect(rowsOf(stage).find((row) => row.label.trim() === '状态行')?.meta).toBe('模型 · 会话名 · Enter 进入')
  })
})

test('本轮耗时与输入方式本地切换，保存失败保持原口径', async () => {
  const { stage, prefs } = openConfig()
  enter(stage, '本轮耗时')
  await flush()
  expect(prefs.patches.at(-1)).toEqual({ turnDuration: 'active' })
  expect(stage.shell.getView().turnDuration).toBe('active')
  expect(rowsOf(stage).find((row) => row.value === 'turnDuration')?.meta).toBe('扣除等待用户 · Enter 切换')

  prefs.failNext('保存失败')
  enter(stage, '本轮耗时')
  await flush()
  expect(stage.shell.getView().turnDuration).toBe('active')

  enter(stage, '本轮耗时')
  await flush()
  expect(prefs.patches.at(-1)).toEqual({ turnDuration: 'elapsed' })
  expect(stage.shell.getView().turnDuration).toBe('elapsed')

  enter(stage, '输入方式')
  await flush()
  expect(prefs.patches.at(-1)).toEqual({ inputMode: 'insert' })
  expect(stage.shell.getView().inputMode).toBe('insert')
  expect(hasPrefsSetCommand(stage)).toBe(false)
  stage.shell.dispose()
})

test('配置读数按种类到齐，重复回话不提前开屏、不关闭配置', () => {
  const stage = createStage()
  stage.type('/config ')
  stage.press({ kind: 'enter' })
  const mcp = event('mcp.catalog', { servers: [] })
  stage.feed([event('model.catalog', { entries: [] }), mcp, mcp])
  expect(stage.shell.getView().dock.kind).toBe('input')
  stage.feed([event('web.state', {})])
  expect(stage.shell.getView().dock.kind).toBe('picker')
  expect(rowsOf(stage).some((row) => row.value === 'turnDuration')).toBe(true)
  expect(rowsOf(stage).some((row) => row.value === 'inputMode')).toBe(true)
  stage.feed([mcp])
  expect(rowsOf(stage).some((row) => row.value === 'turnDuration')).toBe(true)
  stage.shell.dispose()
})

test('断连后与集群管理模式（settingsOnly）均可直接打开 `/config` 修改本机偏好，远端项拒入且不泄露草稿', async () => {
  // 1) 断连后（含已有回执）再打开 /config
  const prefsOffline = createFakePrefs()
  const stage = createStage({
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    preferences: prefsOffline.port,
  })
  stage.shell.disconnected('Engine 已离线')
  stage.type('/config')
  stage.press({ kind: 'enter' })
  expect(stage.shell.getView().draft).toBe('')
  expect(stage.shell.getView().loading).toBeNull()
  const dock1 = stage.shell.getView().dock
  expect(dock1.kind).toBe('picker')
  if (dock1.kind === 'picker') {
    expect(dock1.picker.source).toBe('config')
    for (const key of ['model', 'mcp', 'web']) {
      const meta = dock1.picker.rows.find((r) => r.value === key)?.meta ?? ''
      expect(meta).toContain('Engine 未连接')
      expect(meta).not.toContain('还没接入')
      expect(meta).not.toContain('Enter 进入')
      expect(meta.startsWith(' · ')).toBe(false)
    }
  }
  expect(stage.commands()).toEqual([])
  for (const label of ['模型与连接', '外部工具', '网页查询与搜索']) {
    enter(stage, label)
    expect(stage.shell.getView().toast?.tone).toBe('warn')
    expect(stage.shell.getView().toast?.message).toContain('Engine 未连接')
    const afterDock = stage.shell.getView().dock
    expect(afterDock.kind).toBe('picker')
    if (afterDock.kind === 'picker') {
      expect(afterDock.picker.source).toBe('config')
    }
    expect(stage.commands()).toEqual([])
  }
  enter(stage, '输入方式')
  await flush()
  expect(stage.shell.getView().inputMode).toBe('insert')
  stage.shell.dispose()

  // 2) settingsOnly（magic cluster）模式（含 startupNotes 与 receipts）
  const prefsCluster = createFakePrefs()
  const spy = createSpyTransport()
  const shell = createShell(spy.transport, {
    settingsOnly: true,
    magicBase: '/home/echo/.magic',
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    preferences: prefsCluster.port,
    startupNotes: [{ tone: 'warn', text: '偏好文件读取失败，已按默认偏好启动' }],
    receipts: ['集群管理（离线模式）：未启动 Magic Engine。'],
  })
  for (const ch of '/config') shell.key({ kind: 'char', char: ch })
  shell.key({ kind: 'enter' })
  expect(shell.getView().draft).toBe('')
  expect(shell.getView().loading).toBeNull()
  const clusterDock = shell.getView().dock
  expect(clusterDock.kind).toBe('picker')
  if (clusterDock.kind === 'picker') {
    expect(clusterDock.picker.source).toBe('config')
    for (const key of ['model', 'mcp', 'web']) {
      const meta = clusterDock.picker.rows.find((r) => r.value === key)?.meta ?? ''
      expect(meta).toBe('未连接会话')
      expect(meta).not.toContain('还没接入')
      expect(meta).not.toContain('Enter 进入')
      expect(meta.startsWith(' · ')).toBe(false)
    }
    const moveClusterRow = (value: string) => {
      const idx = clusterDock.picker.rows.findIndex((r) => r.value === value)
      expect(idx).toBeGreaterThan(-1)
      for (;;) {
        const cur = shell.getView().dock
        if (cur.kind !== 'picker' || cur.picker.selected === idx) break
        shell.key({ kind: 'down' })
      }
    }
    moveClusterRow('model')
    shell.key({ kind: 'enter' })
    expect(shell.getView().toast?.tone).toBe('warn')
    expect(shell.getView().toast?.message).toContain('集群管理界面')
    expect(shell.getView().dock.kind).toBe('picker')
    moveClusterRow('inputMode')
    shell.key({ kind: 'enter' })
    await prefsCluster.idle()
    expect(shell.getView().inputMode).toBe('insert')
  }
  expect(spy.commands).toEqual([])
  shell.dispose()
})

test('连续快速按键修改 `/config` 与 `/statusline` 串行基于最新视图计算，不丢切换或状态行格', async () => {
  const { stage, prefs } = openConfig()
  // 连续两次切换主题（不 await）
  const themeAt = rowsOf(stage).findIndex((row) => row.value === 'theme')
  while (atOf(stage) !== themeAt) stage.press({ kind: 'down' })
  stage.press({ kind: 'enter' })
  stage.press({ kind: 'enter' })
  await prefs.idle()
  expect(prefs.patches).toEqual([
    { theme: { preset: 'warm-carbon' } },
    { theme: { preset: 'deep-ink' } },
  ])
  expect(stage.shell.getView().themePreset).toBe('deep-ink')

  // 进入状态行连续切换两个相邻项（不 await）
  enter(stage, '状态行')
  const reasoningAt = rowsOf(stage).findIndex((row) => row.value === 'reasoning')
  while (atOf(stage) !== reasoningAt) stage.press({ kind: 'down' })
  stage.press({ kind: 'enter' })
  stage.press({ kind: 'down' })
  stage.press({ kind: 'down' })
  stage.press({ kind: 'enter' })
  await prefs.idle()
  expect(stage.shell.getView().statusLine?.cells).toEqual([
    'session',
    'branch',
    'model',
    'context',
    'reasoning',
    'workspace',
  ])
  stage.shell.dispose()
})

test('PreferencesPort.update 同步抛错时落回执且不卡死后续偏好队列', async () => {
  const { stage, prefs } = openConfig()
  prefs.throwNext('sync-boom')
  enter(stage, '输入方式')
  enter(stage, '本轮耗时')
  await prefs.idle()
  expect(stage.shell.getView().settled.some((r) => r.kind === 'receipt' && r.text.includes('sync-boom'))).toBe(true)
  expect(stage.shell.getView().inputMode).toBe('queue')
  expect(stage.shell.getView().turnDuration).toBe('active')
  stage.shell.dispose()
})

test('归档只读会话下 `/config` 在远端离线时本地直开、在线时拉齐读数打开', async () => {
  // 1) 在线归档会话：发送三份读数并打开 /config
  const onlinePrefs = createFakePrefs()
  const online = createStage({
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    preferences: onlinePrefs.port,
  })
  online.feed([event('session.state', { active: 'arch-1', sessions: [{ id: 'arch-1', at: 1, archived: true }] })])
  expect(online.shell.getView().archived).toBe(true)
  const beforeConfig = online.commands().length
  online.press({ kind: 'char', char: '/' })
  online.type('config')
  online.press({ kind: 'enter' })
  expect(online.commands().slice(beforeConfig).map((c) => c.type)).toEqual(['model.list', 'mcp.list', 'web.list'])
  online.feed([
    event('model.catalog', { entries: [] }),
    event('mcp.catalog', { servers: [] }),
    event('web.state', {}),
  ])
  const onlineDock = online.shell.getView().dock
  expect(onlineDock.kind).toBe('picker')
  if (onlineDock.kind === 'picker') expect(onlineDock.picker.source).toBe('config')
  online.shell.dispose()

  // 2) 远端离线归档会话：直接本地打开 /config 不报离线拒绝
  const offlinePrefs = createFakePrefs()
  const spy = createSpyTransport()
  const shell = createShell(spy.transport, {
    magicBase: '/home/echo/.magic',
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    preferences: offlinePrefs.port,
    targetContext: {
      origin: { nodeId: 'node-b', nodeName: 'mac-mini', isRemote: true, dataLocation: '/remote/.magic', serviceInstance: 'svc-b' },
      workspace: [ROOT],
      projectRules: [],
    },
    targetStatus: { nodeId: 'node-b', nodeName: 'mac-mini', state: 'offline', message: '心跳超时' },
  })
  spy.emit(event('session.state', { active: 'arch-2', sessions: [{ id: 'arch-2', at: 1, archived: true }] }))
  expect(shell.getView().archived).toBe(true)
  const beforeOfflineConfig = spy.commands.length
  shell.key({ kind: 'char', char: '/' })
  for (const ch of 'config') shell.key({ kind: 'char', char: ch })
  shell.key({ kind: 'enter' })
  const offlineDock = shell.getView().dock
  expect(offlineDock.kind).toBe('picker')
  if (offlineDock.kind === 'picker') expect(offlineDock.picker.source).toBe('config')
  expect(shell.getView().toast?.tone).not.toBe('warn')
  expect(spy.commands.slice(beforeOfflineConfig)).toEqual([])
  shell.dispose()

  // 3) 归档会话非 ASCII 空格参数（/config　foo）同样提示用法，不静默关闭
  const tabStage = createStage({
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    preferences: createFakePrefs().port,
  })
  tabStage.feed([event('session.state', { active: 'arch-3', sessions: [{ id: 'arch-3', at: 1, archived: true }] })])
  tabStage.press({ kind: 'char', char: '/' })
  tabStage.type('config\u3000foo')
  tabStage.press({ kind: 'enter' })
  expect(tabStage.shell.getView().toast?.tone).toBe('warn')
  expect(tabStage.shell.getView().toast?.message).toContain('/config')
  expect(tabStage.shell.getView().dock.kind).toBe('input')
  tabStage.shell.dispose()
})

test('延迟 `update()` 在途期间收到外部 `watch()` 更新时，不回滚到旧快照', async () => {
  let resolveWrite: (() => void) | undefined
  let disk: UserPreferences = { inputMode: 'queue', motion: { style: 'starburst' } }
  let onChange: ((prefs: UserPreferences, stamp: string | null) => void) | undefined
  const deferredPort: PreferencesPort = {
    path: '/test/.magic/preferences.json',
    read: () => ({ ok: true, path: '/test/.magic/preferences.json', preferences: disk, stamp: 's-new' }),
    update: () =>
      new Promise((resolve) => {
        resolveWrite = () => {
          resolve({
            ok: true,
            preferences: { inputMode: 'queue', motion: { style: 'dots' } },
            stamp: 's-old',
            note: '已更新：动效图标',
          })
        }
      }),
    watch(cb) {
      onChange = cb
      return () => {
        onChange = undefined
      }
    },
  }
  const stage = createStage({
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    preferences: deferredPort,
  })
  stage.type('/config ')
  stage.press({ kind: 'enter' })
  stage.feed([
    event('model.catalog', { entries: [] }),
    event('mcp.catalog', { servers: [] }),
    event('web.state', {}),
  ])
  enter(stage, '动效图标')
  // 模拟外部写入在 update() 完成前触发 watch()
  disk = { inputMode: 'insert', motion: { style: 'breathe' } }
  onChange?.(disk, 's-new')
  expect(stage.shell.getView().inputMode).toBe('insert')
  expect(stage.shell.getView().spinnerStyle).toBe('breathe')

  resolveWrite?.()
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  expect(stage.shell.getView().inputMode).toBe('insert')
  expect(stage.shell.getView().spinnerStyle).toBe('breathe')
  stage.shell.dispose()
})

test('从 `/statusline` 按 `Esc` 或 `←` 返回时立即刷新 `/config` 行，且刷新保留 `filterCaret`', async () => {
  const { stage, prefs } = openConfig()
  enter(stage, '状态行')
  enter(stage, '思考档')
  await flush()
  stage.press({ kind: 'escape' })
  expect(rowsOf(stage).find((row) => row.value === 'statusLine')?.meta).toContain('思考档')

  enter(stage, '状态行')
  enter(stage, '颜色')
  await flush()
  stage.press({ kind: 'left' })
  expect(rowsOf(stage).find((row) => row.value === 'statusLine')?.meta).toContain('思考档')

  // 筛选并移动光标到中间，外部 watch 刷新不应重置 filterCaret
  stage.type('模式')
  stage.press({ kind: 'backspace' })
  stage.press({ kind: 'backspace' })
  stage.type('入')
  stage.press({ kind: 'left' })
  const dockBefore = stage.shell.getView().dock
  const caretBefore = dockBefore.kind === 'picker' ? dockBefore.picker.filterCaret : -1
  expect(caretBefore).toBe(0)
  prefs.emitWatch({ inputMode: 'insert', statusLine: { cells: ['workspace'], color: true } })
  const dockAfter = stage.shell.getView().dock
  const caretAfter = dockAfter.kind === 'picker' ? dockAfter.picker.filterCaret : -1
  expect(caretAfter).toBe(0)
  stage.shell.dispose()
})

test('`ConfigOverlay` 在空筛选时显示 `Space` 提示，非空筛选时隐藏', () => {
  const { stage } = openConfig()
  const dock = stage.shell.getView().dock
  expect(dock.kind).toBe('picker')
  if (dock.kind === 'picker') {
    const inputIdx = dock.picker.rows.findIndex((row) => row.value === 'inputMode')
    const unfiltered = renderToString(
      h(ThemeProvider, {
        theme: resolveTheme({ mode: 'dark' }),
        children: h(ConfigOverlay, {
          picker: { ...dock.picker, selected: inputIdx, filter: '' },
          columns: 100,
          rows: 20,
        }),
      }),
    )
    expect(unfiltered).toContain('输入方式')
    expect(unfiltered).toContain('Space')

    const filtered = renderToString(
      h(ThemeProvider, {
        theme: resolveTheme({ mode: 'dark' }),
        children: h(ConfigOverlay, {
          picker: { ...dock.picker, selected: inputIdx, filter: '入' },
          columns: 100,
          rows: 20,
        }),
      }),
    )
    expect(plain(filtered)).toContain('输入方式')
    expect(plain(filtered)).not.toContain('Space')
  }
  stage.shell.dispose()
})

test('在途 `update()` 完成后 `store.read()` 抛错不阻塞后续偏好队列', async () => {
  const resolvers: Array<() => void> = []
  let onChange: ((prefs: UserPreferences, stamp: string | null) => void) | undefined
  let shouldThrowRead = true
  const port: PreferencesPort = {
    path: '/test/.magic/preferences.json',
    read: () => {
      if (shouldThrowRead) {
        shouldThrowRead = false
        throw new Error('read-boom')
      }
      return { ok: true, path: '/test/.magic/preferences.json', preferences: { inputMode: 'insert', motion: { style: 'dots' } }, stamp: 's2' }
    },
    update: (patch) =>
      new Promise((resolve) => {
        resolvers.push(() => {
          resolve({
            ok: true,
            preferences: patch.inputMode === 'insert' ? { inputMode: 'insert' } : { inputMode: 'insert', motion: { style: 'dots' } },
            stamp: 's1',
            note: `已更新：${formatPreferencesPatchSummary(patch) || '偏好'}`,
          })
        })
      }),
    watch(cb) {
      onChange = cb
      return () => {
        onChange = undefined
      }
    },
  }
  const stage = createStage({
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    preferences: port,
  })
  stage.type('/config ')
  stage.press({ kind: 'enter' })
  stage.feed([
    event('model.catalog', { entries: [] }),
    event('mcp.catalog', { servers: [] }),
    event('web.state', {}),
  ])
  enter(stage, '输入方式')
  enter(stage, '动效图标')
  // 在第一条 update 在途时触发 watch，使 onFulfilled 走 store.read() 并抛错
  onChange?.({ inputMode: 'queue' }, 'watch-1')
  resolvers.shift()?.()
  await flush()
  await flush()
  await flush()

  expect(stage.shell.getView().settled.some((row) => row.kind === 'receipt' && row.text.includes('read-boom'))).toBe(true)
  expect(resolvers.length).toBe(1)
  resolvers.shift()?.()
  await flush()
  await flush()
  expect(stage.shell.getView().spinnerStyle).toBe('dots')
  stage.shell.dispose()
})

test('常规模式 `/config\\u3000foo` 被识别为斜杠命令并提示用法，不当作普通对话发送', () => {
  const stage = createStage({
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
  })
  stage.type('/config\u3000foo')
  stage.press({ kind: 'enter' })
  const submits = stage.commands().filter((cmd) => cmd.type === 'input.submit')
  expect(submits.filter((cmd) => cmd.local !== true)).toEqual([])
  expect(submits.length).toBeLessThanOrEqual(1)
  expect(stage.shell.getView().toast?.tone).toBe('warn')
  expect(stage.shell.getView().toast?.message).toContain('/config')
  stage.shell.dispose()
})

test('内存兜底与本地存储在修改无关偏好时保留 `ansi` / `no-color` 明暗模式，显式切换明暗模式可退出降级态', async () => {
  const openShellConfig = (shell: ReturnType<typeof createShell>, spy: ReturnType<typeof createSpyTransport>) => {
    for (const ch of '/config') shell.key({ kind: 'char', char: ch })
    shell.key({ kind: 'enter' })
    spy.emit(event('model.catalog', { entries: [] }))
    spy.emit(event('mcp.catalog', { servers: [] }))
    spy.emit(event('web.state', {}))
  }
  const enterRow = (shell: ReturnType<typeof createShell>, value: string) => {
    const dock = shell.getView().dock
    expect(dock.kind).toBe('picker')
    if (dock.kind !== 'picker') return
    const idx = dock.picker.rows.findIndex((row) => row.value === value)
    expect(idx).toBeGreaterThanOrEqual(0)
    const delta = idx - dock.picker.selected
    const key = delta >= 0 ? 'down' : 'up'
    for (let i = 0; i < Math.abs(delta); i += 1) shell.key({ kind: key })
    shell.key({ kind: 'enter' })
  }

  for (const mode of ['ansi', 'no-color'] as const) {
    const fallbackSpy = createSpyTransport()
    const fallbackShell = createShell(fallbackSpy.transport, {
      dataDir: '/home/echo/.magic',
      magicBase: '/home/echo/.magic',
      home: '/home/echo',
      workspaceRoots: [ROOT],
      themeMode: mode as never,
    })
    openShellConfig(fallbackShell, fallbackSpy)
    enterRow(fallbackShell, 'inputMode')
    expect(fallbackShell.getView().inputMode).toBe('insert')
    expect(fallbackShell.getView().themeMode).toBe(mode)
    enterRow(fallbackShell, 'mode')
    expect(fallbackShell.getView().themeMode).toBe('light')
    fallbackShell.dispose()

    const prefs = createFakePrefs({})
    const storeSpy = createSpyTransport()
    const storeShell = createShell(storeSpy.transport, {
      dataDir: '/home/echo/.magic',
      magicBase: '/home/echo/.magic',
      home: '/home/echo',
      workspaceRoots: [ROOT],
      themeMode: mode as never,
      preferences: prefs.port,
    })
    openShellConfig(storeShell, storeSpy)
    enterRow(storeShell, 'inputMode')
    await prefs.idle()
    expect(storeShell.getView().inputMode).toBe('insert')
    expect(storeShell.getView().themeMode).toBe(mode)
    enterRow(storeShell, 'mode')
    await prefs.idle()
    expect(storeShell.getView().themeMode).toBe('light')
    storeShell.dispose()
  }
})

test('`/config` 空筛选时在非切换行按 `Space` 不写入空格，不隐藏 `Space` 提示，切到切换行后 `Space` 正常切换', async () => {
  const { stage, prefs } = openConfig()
  const initialDock = stage.shell.getView().dock
  expect(initialDock.kind).toBe('picker')
  if (initialDock.kind !== 'picker') return
  expect(initialDock.picker.rows[0]?.value).toBe('model')
  stage.press({ kind: 'char', char: ' ' })

  const afterSpace = stage.shell.getView().dock
  expect(afterSpace.kind).toBe('picker')
  if (afterSpace.kind !== 'picker') return
  expect(afterSpace.picker.filter).toBe('')
  expect(afterSpace.picker.hint).not.toContain('筛选')

  const inputIdx = afterSpace.picker.rows.findIndex((row) => row.value === 'inputMode')
  for (let i = 0; i < inputIdx; i += 1) stage.press({ kind: 'down' })
  stage.press({ kind: 'char', char: ' ' })
  await prefs.idle()
  expect(stage.shell.getView().inputMode).toBe('insert')
  stage.shell.dispose()
})

test('已打开的 `/config` 在本机断连重连及远端状态切换时实时刷新三项引擎行状态', async () => {
  const metaOf = (shell: ReturnType<typeof createShell>, key: string): string => {
    const dock = shell.getView().dock
    return dock.kind === 'picker' ? dock.picker.rows.find((row) => row.value === key)?.meta ?? '' : ''
  }

  // 1) 本机断连 → Ctrl+R 重连
  const localSpy = createSpyTransport()
  const localShell = createShell(localSpy.transport, {
    magicBase: '/home/echo/.magic',
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    reopen: async () => {},
  })
  for (const ch of '/config') localShell.key({ kind: 'char', char: ch })
  localShell.key({ kind: 'enter' })
  localSpy.emit(event('model.catalog', { entries: [] }))
  localSpy.emit(event('mcp.catalog', { servers: [] }))
  localSpy.emit(event('web.state', {}))
  expect(metaOf(localShell, 'model')).toContain('Enter 进入')
  expect(metaOf(localShell, 'mcp')).toContain('Enter 进入')
  expect(metaOf(localShell, 'web')).toContain('Enter 进入')

  localShell.disconnected('EOF')
  expect(localShell.getView().dock.kind).toBe('picker')
  expect(metaOf(localShell, 'model')).toBe('Engine 未连接 · Ctrl+R 重连')
  expect(metaOf(localShell, 'mcp')).toBe('还没配 · Engine 未连接 · Ctrl+R 重连')
  expect(metaOf(localShell, 'web')).toBe('还没配置 · Fetch 提炼 未配置 · Engine 未连接 · Ctrl+R 重连')
  for (const key of ['model', 'mcp', 'web']) expect(metaOf(localShell, key)).not.toContain('Enter 进入')

  localShell.key({ kind: 'ctrl+r' })
  await flush()
  await flush()
  expect(metaOf(localShell, 'model')).toContain('Enter 进入')
  expect(metaOf(localShell, 'mcp')).toContain('Enter 进入')
  expect(metaOf(localShell, 'web')).toContain('Enter 进入')
  localShell.dispose()

  // 2) 远端 online → reconnecting → offline → online
  const remoteNodeId = 'b'.repeat(64) as import('@magic/protocol').ClusterNodeId
  const remoteContext: import('@magic/protocol').WorkContextSnapshot = {
    origin: {
      nodeId: remoteNodeId,
      nodeName: 'mac-mini',
      dataLocation: '/Users/mini/.magic',
      serviceInstance: 'inst-remote',
      isRemote: true,
    },
    workspace: ['/Users/mini/proj'],
    projectRules: [],
    brokenProjectRules: 0,
  }
  let statusListener: ((status: import('../src/view.ts').TargetStatusView) => void) | undefined
  let currentStatus: import('../src/view.ts').TargetStatusView = {
    nodeId: remoteNodeId,
    nodeName: 'mac-mini',
    state: 'online',
  }
  const remoteTarget: import('../src/view.ts').TargetPort = {
    currentContext: () => remoteContext,
    currentStatus: () => currentStatus,
    subscribeContext: () => () => {},
    subscribeStatus: (listener) => {
      statusListener = listener
      return () => { statusListener = undefined }
    },
    listWorkspaces: async () => ({ ok: true, workspaces: [] }),
    validateWorkspace: async (path) => ({ ok: true, resolvedPath: path }),
    switchTarget: async () => ({ ok: true, context: remoteContext }),
  }
  const remoteSpy = createSpyTransport()
  const remoteShell = createShell(remoteSpy.transport, {
    magicBase: '/home/echo/.magic',
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    target: remoteTarget,
    targetContext: remoteContext,
    targetStatus: currentStatus,
  })
  for (const ch of '/config') remoteShell.key({ kind: 'char', char: ch })
  remoteShell.key({ kind: 'enter' })
  remoteSpy.emit(event('model.catalog', { entries: [] }))
  remoteSpy.emit(event('mcp.catalog', { servers: [] }))
  remoteSpy.emit(event('web.state', {}))
  expect(metaOf(remoteShell, 'model')).toContain('Enter 进入')

  currentStatus = { nodeId: remoteNodeId, nodeName: 'mac-mini', state: 'reconnecting' }
  statusListener?.(currentStatus)
  expect(metaOf(remoteShell, 'model')).toBe('远端重连中')
  expect(metaOf(remoteShell, 'mcp')).toBe('还没配 · 远端重连中')
  expect(metaOf(remoteShell, 'web')).toBe('还没配置 · Fetch 提炼 未配置 · 远端重连中')
  for (const key of ['model', 'mcp', 'web']) expect(metaOf(remoteShell, key)).not.toContain('Enter 进入')

  currentStatus = { nodeId: remoteNodeId, nodeName: 'mac-mini', state: 'offline', message: '连接中断' }
  statusListener?.(currentStatus)
  expect(metaOf(remoteShell, 'model')).toBe('远端已离线 · Ctrl+R 重连')
  expect(metaOf(remoteShell, 'mcp')).toBe('还没配 · 远端已离线 · Ctrl+R 重连')
  expect(metaOf(remoteShell, 'web')).toBe('还没配置 · Fetch 提炼 未配置 · 远端已离线 · Ctrl+R 重连')
  for (const key of ['model', 'mcp', 'web']) expect(metaOf(remoteShell, key)).not.toContain('Enter 进入')

  currentStatus = { nodeId: remoteNodeId, nodeName: 'mac-mini', state: 'online' }
  statusListener?.(currentStatus)
  expect(metaOf(remoteShell, 'model')).toContain('Enter 进入')
  expect(metaOf(remoteShell, 'mcp')).toContain('Enter 进入')
  expect(metaOf(remoteShell, 'web')).toContain('Enter 进入')
  remoteShell.dispose()
})

test('断线或离线打开的 `/config` 在重连、远端恢复及子层返回时重拉三项引擎读数并重绘当前行', async () => {
  const metaOf = (shell: ReturnType<typeof createShell>, key: string): string => {
    const dock = shell.getView().dock
    return dock.kind === 'picker' ? dock.picker.rows.find((row) => row.value === key)?.meta ?? '' : ''
  }
  const freshModelCatalog = event('model.catalog', {
    entries: [
      {
        provider: 'minimax',
        name: '个人版',
        cache: { snapshot: { provider: 'minimax', scope: 'fixture', fetchedAt: 1, models: [{ id: 'MiniMax-M3' }] } },
      },
    ],
    current: {
      protocol: 'chat-completions',
      endpoint: 'https://fixture.invalid/v1',
      choice: 'cantrip' as const,
      provider: 'minimax',
      model: 'MiniMax-M3',
    },
  })
  const freshMcpCatalog = event('mcp.catalog', {
    servers: [
      {
        server: 'docs',
        transport: 'stdio' as const,
        state: { status: 'available' as const },
        tools: ['search'],
        rejected: [],
      },
    ],
  })
  const freshWebState = event('web.state', { provider: 'deepseek-web' })

  // 1) 本机先断连再打开 /config，随后 Ctrl+R 重连
  const localSpy = createSpyTransport()
  const localShell = createShell(localSpy.transport, {
    magicBase: '/home/echo/.magic',
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    reopen: async () => {},
  })
  localShell.disconnected('EOF')
  for (const ch of '/config') localShell.key({ kind: 'char', char: ch })
  localShell.key({ kind: 'enter' })
  expect(metaOf(localShell, 'model')).toBe('Engine 未连接 · Ctrl+R 重连')
  const localBase = localSpy.commands.length

  localShell.key({ kind: 'ctrl+r' })
  await flush()
  await flush()
  const localSent = localSpy.commands.slice(localBase).map((cmd) => cmd.type)
  expect(localSent.filter((t) => t === 'model.list')).toHaveLength(1)
  expect(localSent.filter((t) => t === 'mcp.list')).toHaveLength(1)
  expect(localSent.filter((t) => t === 'web.list')).toHaveLength(1)

  localSpy.emit(freshModelCatalog)
  localSpy.emit(freshMcpCatalog)
  localSpy.emit(freshWebState)
  expect(metaOf(localShell, 'model')).toContain('MiniMax-M3')
  expect(metaOf(localShell, 'mcp')).toContain('1 台')
  expect(metaOf(localShell, 'web')).toContain('deepseek-web')
  localShell.dispose()

  // 2) 远端离线时打开 /config，随后恢复在线（model.list 只发一次）
  const remoteNodeId = 'c'.repeat(64) as import('@magic/protocol').ClusterNodeId
  const remoteContext: import('@magic/protocol').WorkContextSnapshot = {
    origin: {
      nodeId: remoteNodeId,
      nodeName: 'mac-studio',
      dataLocation: '/Users/studio/.magic',
      serviceInstance: 'inst-studio',
      isRemote: true,
    },
    workspace: ['/Users/studio/proj'],
    projectRules: [],
    brokenProjectRules: 0,
  }
  let statusListener: ((status: import('../src/view.ts').TargetStatusView) => void) | undefined
  let currentStatus: import('../src/view.ts').TargetStatusView = {
    nodeId: remoteNodeId,
    nodeName: 'mac-studio',
    state: 'offline',
    message: '连接中断',
  }
  const remoteTarget: import('../src/view.ts').TargetPort = {
    currentContext: () => remoteContext,
    currentStatus: () => currentStatus,
    subscribeContext: () => () => {},
    subscribeStatus: (listener) => {
      statusListener = listener
      return () => { statusListener = undefined }
    },
    listWorkspaces: async () => ({ ok: true, workspaces: [] }),
    validateWorkspace: async (path) => ({ ok: true, resolvedPath: path }),
    switchTarget: async () => ({ ok: true, context: remoteContext }),
  }
  const remoteSpy = createSpyTransport()
  const remoteShell = createShell(remoteSpy.transport, {
    magicBase: '/home/echo/.magic',
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    target: remoteTarget,
    targetContext: remoteContext,
    targetStatus: currentStatus,
  })
  for (const ch of '/config') remoteShell.key({ kind: 'char', char: ch })
  remoteShell.key({ kind: 'enter' })
  expect(metaOf(remoteShell, 'model')).toBe('远端已离线 · Ctrl+R 重连')
  const remoteBase = remoteSpy.commands.length

  currentStatus = { nodeId: remoteNodeId, nodeName: 'mac-studio', state: 'online' }
  statusListener?.(currentStatus)
  const remoteSent = remoteSpy.commands.slice(remoteBase).map((cmd) => cmd.type)
  expect(remoteSent.filter((t) => t === 'model.list')).toHaveLength(1)
  expect(remoteSent.filter((t) => t === 'mcp.list')).toHaveLength(1)
  expect(remoteSent.filter((t) => t === 'web.list')).toHaveLength(1)

  remoteSpy.emit(freshModelCatalog)
  remoteSpy.emit(freshMcpCatalog)
  remoteSpy.emit(freshWebState)
  expect(metaOf(remoteShell, 'model')).toContain('MiniMax-M3')
  expect(metaOf(remoteShell, 'mcp')).toContain('1 台')
  expect(metaOf(remoteShell, 'web')).toContain('deepseek-web')
  remoteShell.dispose()

  // 3) 断线时打开 /config → 钻入 statusLine 子层 → Ctrl+R 重连 → Esc 返回 /config 时补拉三项读数
  const nestedSpy = createSpyTransport()
  const nestedShell = createShell(nestedSpy.transport, {
    magicBase: '/home/echo/.magic',
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    reopen: async () => {},
  })
  nestedShell.disconnected('EOF')
  for (const ch of '/config') nestedShell.key({ kind: 'char', char: ch })
  nestedShell.key({ kind: 'enter' })
  const openDock = nestedShell.getView().dock
  expect(openDock.kind).toBe('picker')
  if (openDock.kind === 'picker') {
    const slIdx = openDock.picker.rows.findIndex((row) => row.value === 'statusLine')
    for (let i = 0; i < slIdx; i += 1) nestedShell.key({ kind: 'down' })
    nestedShell.key({ kind: 'enter' })
  }
  const nestedBase = nestedSpy.commands.length
  nestedShell.key({ kind: 'ctrl+r' })
  await flush()
  await flush()
  expect(nestedSpy.commands.slice(nestedBase).filter((cmd) => cmd.type === 'mcp.list')).toHaveLength(0)
  expect(nestedSpy.commands.slice(nestedBase).filter((cmd) => cmd.type === 'web.list')).toHaveLength(0)

  nestedShell.key({ kind: 'escape' })
  const restoredSent = nestedSpy.commands.slice(nestedBase).map((cmd) => cmd.type)
  expect(restoredSent.filter((t) => t === 'model.list')).toHaveLength(1)
  expect(restoredSent.filter((t) => t === 'mcp.list')).toHaveLength(1)
  expect(restoredSent.filter((t) => t === 'web.list')).toHaveLength(1)

  nestedSpy.emit(freshModelCatalog)
  nestedSpy.emit(freshMcpCatalog)
  nestedSpy.emit(freshWebState)
  expect(metaOf(nestedShell, 'model')).toContain('MiniMax-M3')
  expect(metaOf(nestedShell, 'mcp')).toContain('1 台')
  expect(metaOf(nestedShell, 'web')).toContain('deepseek-web')
  nestedShell.dispose()

  // 4) 远端离线时打开 /config → 钻入 statusLine → 远端恢复在线 → Esc 返回 /config（model.list 只发一次）
  let nestedStatusListener: ((status: import('../src/view.ts').TargetStatusView) => void) | undefined
  let nestedStatus: import('../src/view.ts').TargetStatusView = {
    nodeId: remoteNodeId,
    nodeName: 'mac-studio',
    state: 'offline',
    message: '连接中断',
  }
  const nestedRemoteTarget: import('../src/view.ts').TargetPort = {
    currentContext: () => remoteContext,
    currentStatus: () => nestedStatus,
    subscribeContext: () => () => {},
    subscribeStatus: (listener) => {
      nestedStatusListener = listener
      return () => { nestedStatusListener = undefined }
    },
    listWorkspaces: async () => ({ ok: true, workspaces: [] }),
    validateWorkspace: async (path) => ({ ok: true, resolvedPath: path }),
    switchTarget: async () => ({ ok: true, context: remoteContext }),
  }
  const nestedRemoteSpy = createSpyTransport()
  const nestedRemoteShell = createShell(nestedRemoteSpy.transport, {
    magicBase: '/home/echo/.magic',
    dataDir: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    target: nestedRemoteTarget,
    targetContext: remoteContext,
    targetStatus: nestedStatus,
  })
  for (const ch of '/config') nestedRemoteShell.key({ kind: 'char', char: ch })
  nestedRemoteShell.key({ kind: 'enter' })
  const nestedRemoteDock = nestedRemoteShell.getView().dock
  expect(nestedRemoteDock.kind).toBe('picker')
  if (nestedRemoteDock.kind === 'picker') {
    const slIdx = nestedRemoteDock.picker.rows.findIndex((row) => row.value === 'statusLine')
    for (let i = 0; i < slIdx; i += 1) nestedRemoteShell.key({ kind: 'down' })
    nestedRemoteShell.key({ kind: 'enter' })
  }
  const nestedRemoteBase = nestedRemoteSpy.commands.length
  nestedStatus = { nodeId: remoteNodeId, nodeName: 'mac-studio', state: 'online' }
  nestedStatusListener?.(nestedStatus)
  expect(nestedRemoteSpy.commands.slice(nestedRemoteBase).filter((cmd) => cmd.type === 'model.list')).toHaveLength(1)
  expect(nestedRemoteSpy.commands.slice(nestedRemoteBase).filter((cmd) => cmd.type === 'mcp.list')).toHaveLength(0)
  expect(nestedRemoteSpy.commands.slice(nestedRemoteBase).filter((cmd) => cmd.type === 'web.list')).toHaveLength(0)

  nestedRemoteShell.key({ kind: 'escape' })
  const nestedRemoteSent = nestedRemoteSpy.commands.slice(nestedRemoteBase).map((cmd) => cmd.type)
  expect(nestedRemoteSent.filter((t) => t === 'model.list')).toHaveLength(1)
  expect(nestedRemoteSent.filter((t) => t === 'mcp.list')).toHaveLength(1)
  expect(nestedRemoteSent.filter((t) => t === 'web.list')).toHaveLength(1)

  nestedRemoteSpy.emit(freshModelCatalog)
  nestedRemoteSpy.emit(freshMcpCatalog)
  nestedRemoteSpy.emit(freshWebState)
  expect(metaOf(nestedRemoteShell, 'model')).toContain('MiniMax-M3')
  expect(metaOf(nestedRemoteShell, 'mcp')).toContain('1 台')
  expect(metaOf(nestedRemoteShell, 'web')).toContain('deepseek-web')
  nestedRemoteShell.dispose()
})

test('并发 watch 触发重读时，显式写入 theme.mode=auto 仍退出 ansi 降级态', async () => {
  let watchChange: ((prefs: UserPreferences, stamp: string | null) => void) | undefined
  let resolveUpdate!: () => void
  let stored: UserPreferences = {}
  const port: PreferencesPort = {
    path: '/home/echo/.magic/preferences.json',
    read: () => ({ ok: true, path: '/home/echo/.magic/preferences.json', preferences: stored, stamp: 's1' }),
    update: (patch) =>
      new Promise((resolve) => {
        resolveUpdate = () => {
          stored = { ...stored, inputMode: patch.inputMode ?? stored.inputMode }
          resolve({ ok: true, preferences: stored, stamp: 's2', note: '已更新：明暗' })
        }
      }),
    watch: (onChange) => {
      watchChange = onChange
      return () => {}
    },
  }
  const spy = createSpyTransport()
  const shell = createShell(spy.transport, {
    dataDir: '/home/echo/.magic',
    magicBase: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    themeMode: 'ansi' as never,
    preferences: port,
  })
  for (const ch of '/config') shell.key({ kind: 'char', char: ch })
  shell.key({ kind: 'enter' })
  spy.emit(event('model.catalog', { entries: [] }))
  spy.emit(event('mcp.catalog', { servers: [] }))
  spy.emit(event('web.state', {}))
  expect(shell.getView().themeMode).toBe('ansi')

  // cycleThemeMode: ansi -> light -> dark -> auto（共三次 Enter）
  const selectMode = () => {
    const dock = shell.getView().dock
    expect(dock.kind).toBe('picker')
    if (dock.kind !== 'picker') return
    const idx = dock.picker.rows.findIndex((row) => row.value === 'mode')
    const delta = idx - dock.picker.selected
    const key = delta >= 0 ? 'down' : 'up'
    for (let i = 0; i < Math.abs(delta); i += 1) shell.key({ kind: key })
    shell.key({ kind: 'enter' })
  }
  selectMode() // light
  resolveUpdate()
  await Promise.resolve()
  await Promise.resolve()
  selectMode() // dark
  resolveUpdate()
  await Promise.resolve()
  await Promise.resolve()
  selectMode() // auto (in flight)
  watchChange?.({ inputMode: 'insert' }, 's-ext')
  resolveUpdate()
  await Promise.resolve()
  await Promise.resolve()
  expect(shell.getView().themeMode).toBe('auto')
  shell.dispose()
})

test('嵌套返回 /config 与远端恢复在线均单帧原子更新，不发出陈旧中间帧', async () => {
  const spy = createSpyTransport()
  const remoteNodeId = 'node-remote'
  const remoteContext = {
    origin: {
      nodeId: remoteNodeId,
      nodeName: 'mac-studio',
      dataLocation: '/Users/studio/.magic',
      serviceInstance: 'inst-remote',
      isRemote: true,
    },
    workspace: ['/Users/studio/proj'],
    projectRules: [],
    brokenProjectRules: 0,
  }
  let statusListener: ((status: import('../src/view.ts').TargetStatusView) => void) | undefined
  let status: import('../src/view.ts').TargetStatusView = {
    nodeId: remoteNodeId,
    nodeName: 'mac-studio',
    state: 'offline',
    message: '连接中断',
  }
  const target: import('../src/view.ts').TargetPort = {
    currentContext: () => remoteContext,
    currentStatus: () => status,
    subscribeContext: () => () => {},
    subscribeStatus: (listener) => {
      statusListener = listener
      return () => { statusListener = undefined }
    },
    listWorkspaces: async () => ({ ok: true, workspaces: [] }),
    validateWorkspace: async (path) => ({ ok: true, resolvedPath: path }),
    switchTarget: async () => ({ ok: true, context: remoteContext }),
  }
  const prefs = createFakePrefs({})
  const shell = createShell(spy.transport, {
    dataDir: '/home/echo/.magic',
    magicBase: '/home/echo/.magic',
    home: '/home/echo',
    workspaceRoots: [ROOT],
    target,
    targetContext: remoteContext,
    targetStatus: status,
    preferences: prefs.port,
  })
  for (const ch of '/config') shell.key({ kind: 'char', char: ch })
  shell.key({ kind: 'enter' })
  // 进入状态行子层，然后按 Esc 返回 /config
  const configDock = shell.getView().dock
  expect(configDock.kind).toBe('picker')
  if (configDock.kind === 'picker') {
    const idx = configDock.picker.rows.findIndex((row) => row.value === 'statusLine')
    for (let i = 0; i < idx; i += 1) shell.key({ kind: 'down' })
    shell.key({ kind: 'enter' })
  }
  const framesAfterEsc: import('../src/view.ts').ShellView[] = []
  const unsub = shell.subscribe(() => { framesAfterEsc.push(shell.getView()) })
  shell.key({ kind: 'escape' })
  const configFrames = framesAfterEsc.filter((frame) => frame.dock.kind === 'picker' && frame.dock.picker.source === 'config')
  expect(configFrames).toHaveLength(1)

  const framesOnOnline: import('../src/view.ts').ShellView[] = []
  const unsubOnline = shell.subscribe(() => { framesOnOnline.push(shell.getView()) })
  status = { nodeId: remoteNodeId, nodeName: 'mac-studio', state: 'online' }
  statusListener?.(status)
  const staleOnlineFrames = framesOnOnline.filter(
    (frame) =>
      frame.targetStatus?.state === 'online' &&
      frame.dock.kind === 'picker' &&
      frame.dock.picker.source === 'config' &&
      frame.dock.picker.rows.some((row) => row.meta.includes('远端已离线')),
  )
  expect(staleOnlineFrames).toHaveLength(0)
  unsubOnline()
  unsub()
  shell.dispose()
})
