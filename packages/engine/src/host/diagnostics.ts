import { diagnosticsOf, parseDiagnosticsArgs, type Diagnostics, type DiagnosticsChange, type MagicHome } from '@magic/protocol'
import { editConfigFile, loadConfig, parseConfig } from '../state/index.ts'

export { parseDiagnosticsArgs }

export async function saveDiagnostics(magic: MagicHome, change: DiagnosticsChange, stamp: string | null): Promise<Diagnostics> {
  const path = `${magic.base}/config.json`
  const outcome = await editConfigFile({ path, expectedStamp: stamp, validate: raw => { parseConfig(raw, path, magic) }, update: raw => ({ ok: true, raw: { ...raw, ...(change.debugMode === undefined ? {} : { debugMode: change.debugMode }), ...(change.logLevel === undefined ? {} : { logLevel: change.logLevel }) } }) })
  if (!outcome.ok) throw new Error(outcome.reason)
  return diagnosticsOf(loadConfig({ magic }).config)
}
