import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createFauxGateway,
  type FauxGateway,
  type FauxTurn,
} from '@magic/faux'
import type { KernelEvent, MagicHome } from '@magic/protocol'
import { resolveMagicHome } from '@magic/protocol'
import {
  assemble,
  loadConfig,
  type AssembleOptions,
  type Assembly,
} from '../../src/index.ts'

export const tempDir = (prefix = 'magic-engine-test-'): string => mkdtempSync(join(tmpdir(), prefix))
export const removeDir = (dir: string): void => rmSync(dir, { recursive: true, force: true })
export const magicAt = (home: string): MagicHome => resolveMagicHome({}, home)

export function writeConfig(dir: string, body: unknown): string {
  const path = join(dir, 'config.json')
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8')
  return path
}

export function validConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    models: Object.fromEntries(
      ['default', 'cantrip', 'spell', 'arcane'].map(choice => [choice, { provider: 'minimax', model: 'MiniMax-M3' }]),
    ),
    providers: {
      minimax: {
        baseURL: 'https://api.minimaxi.com/v1',
        apiKey: 'sk-test-not-a-real-key',
        vendor: 'minimax',
        protocol: 'chat-completions',
      },
    },
    ...overrides,
  }
}

export function createEngineSandbox(options: { readonly provider?: 'local' | 'none' } = {}) {
  const root = tempDir('magic-sandbox-')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const dataDir = join(home, '.magic')
  const configPath = join(dataDir, 'config.json')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  if (options.provider !== 'none') {
    writeFileSync(configPath, JSON.stringify({
      models: Object.fromEntries(['default', 'cantrip', 'spell', 'arcane'].map(c => [c, { provider: 'local', model: 'MiniMax-M3' }])),
      providers: {
        local: { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-test-not-a-real-key', protocol: 'chat-completions' },
      },
    }, null, 2))
  }
  return {
    root,
    home,
    workspace,
    dataDir,
    configPath,
    dispose: () => removeDir(root),
  }
}

export type StageAssembleOptions = Omit<AssembleOptions, 'cwd' | 'config' | 'magic'> & {
  readonly turns?: readonly FauxTurn[]
  readonly stepDelayMs?: number
}

export type EngineStage = {
  readonly root: string
  readonly dataDir: string
  readonly workspace: string
  readonly configPath: string
  readonly models: readonly FauxGateway[]
  assemble(options?: StageAssembleOptions): Assembly
  dispose(): void
}

const DEFAULT_TURNS: readonly FauxTurn[] = [{ text: '收到', usage: { inputTokens: 11, outputTokens: 3 } }]

export function makeEngineStage(options: { readonly config?: Record<string, unknown> } = {}): EngineStage {
  const root = tempDir()
  const dataDir = magicAt(root).base
  const workspace = join(root, 'ws')
  mkdirSync(dataDir, { recursive: true })
  const configPath = writeConfig(dataDir, validConfig(options.config))
  const models: FauxGateway[] = []
  mkdirSync(workspace, { recursive: true })

  return {
    root,
    dataDir,
    workspace,
    configPath,
    models,
    assemble(opts: StageAssembleOptions = {}) {
      const { turns = DEFAULT_TURNS, stepDelayMs, ...rest } = opts
      return assemble({
        cwd: workspace,
        magic: magicAt(root),
        config: loadConfig({ path: configPath, magic: magicAt(root) }),
        modelGateway: stamper => {
          const gateway = createFauxGateway({ stamper, turns, stepDelayMs })
          models.push(gateway)
          return gateway
        },
        prompt: { platform: 'darwin', date: '2026-09-18' },
        ...rest,
      })
    },
    dispose() { removeDir(root) },
  }
}

export function lastModel(stage: EngineStage): FauxGateway {
  const gateway = stage.models.at(-1)
  if (gateway === undefined) throw new Error('还没装配过')
  return gateway
}

export function eventsOfKind<K extends KernelEvent['kind']>(
  events: readonly KernelEvent[],
  kind: K,
): Extract<KernelEvent, { kind: K }>[] {
  return events.filter((event): event is Extract<KernelEvent, { kind: K }> => event.kind === kind)
}

export function kindTrail(events: readonly KernelEvent[]): string[] {
  return events.map(event => event.kind)
}

export function readDatabase(databasePath: string) {
  const db = new Database(databasePath, { readonly: true })
  return {
    sessions: db.query<{ id: string; at: number; title: string | null; workspace: string | null }, []>(
      'SELECT id, at, title, workspace FROM sessions ORDER BY at',
    ).all(),
    entries: db.query<{ id: number; session: string; kind: string; content_kind: string; content_text: string | null; content_blob: string | null; payload: string | null; at: number }, []>(
      'SELECT id, session, kind, content_kind, content_text, content_blob, payload, at FROM entries ORDER BY id',
    ).all(),
    events: db.query<{ id: number; session: string; turn: number | null; at: number; kind: string; data: string }, []>(
      'SELECT id, session, turn_id AS turn, at, kind, data FROM events ORDER BY id',
    ).all(),
    meta: db.query<{ key: string; value: string }, []>('SELECT key, value FROM records_meta ORDER BY key').all(),
    close: () => db.close(),
  }
}
