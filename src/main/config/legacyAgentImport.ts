import { createHash, randomUUID } from 'crypto'
import { join } from 'path'
import type { AgentLayoutState, AgentLayoutSession } from '../../shared/agent/layout'
import type { AgentPersistentReference } from '../../shared/agent/types'
import { isAgentHostId, type LegacyAgentImportRecord, type LegacyAgentNotice, type LegacyAgentSource, type LegacyAgentSourceStamp } from '../../shared/agent/persistence'
import { createJsonObject, initializeJsonObject, inspectJsonObject, jsonObject } from './atomicJson'
import { createAgentStateStore, parseAgentLayout, parseAgentStateDocument } from './agentStateStore'

const SOURCES: readonly LegacyAgentSource[] = ['gui', 'remote']
type SourceProblem = { source: LegacyAgentSource; status: 'invalid' | 'unreadable' }
type Source<T> =
  | { status: 'ready' | 'missing'; value: T; stamp: Extract<LegacyAgentSourceStamp, { sha256: string }> }
  | { status: 'invalid' | 'unreadable'; stamp: Extract<LegacyAgentSourceStamp, { status: 'invalid' | 'unreadable' }> }
interface LegacyLocal { layout: AgentLayoutState; pinned: AgentPersistentReference[] }
type LegacyRemote = Record<string, { layout: AgentLayoutState }>
type Snapshot = { gui: Source<LegacyLocal>; remote: Source<LegacyRemote> }
type StateProblem = 'invalid' | 'unreadable' | 'unsupported-version' | 'initialization-required'
export interface LegacyAgentImportOptions { skip?: readonly LegacyAgentSource[] }
export type LegacyAgentImportResult =
  | { status: 'imported'; backupFile: string }
  | { status: 'initialized-with-skips'; skipped: LegacyAgentSource[]; backupFile?: string }
  | { status: 'skip-not-applicable'; sources: LegacyAgentSource[] }
  | { status: 'existing-state' | 'no-source' }
  | { status: 'state-unavailable'; reason: StateProblem }
  | { status: 'source-unavailable'; problems: SourceProblem[] }
export type LegacyAgentImportCheck =
  | { status: 'ready'; notices: LegacyAgentNotice[] }
  | { status: 'state-unavailable'; reason: StateProblem }

function pathText(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && !value.includes('\0') }
function piReference(locator: string): AgentPersistentReference { return { agentBackendId: 'pi', profileId: 'default', locator } }
/** Pure legacy conversion. No exists/resolve/realpath: remote/Windows paths are not paths on this client.
 * Invalid saved references fail the import; they can never silently become newly-created sessions.
 */
function legacyLayout(value: unknown): AgentLayoutState | null {
  if (!jsonObject(value)) return null
  const picked: Record<string, unknown> = {}
  for (const key of ['viewMode', 'selectedDir', 'sidebarSplit']) if (value[key] !== undefined) picked[key] = value[key]
  if (value.sessions !== undefined) {
    if (!Array.isArray(value.sessions)) return null
    const sessions: AgentLayoutSession[] = []
    for (const entry of value.sessions) {
      if (!jsonObject(entry) || !pathText(entry.cwd)) return null
      const tab: AgentLayoutSession = { agentBackendId: 'pi', profileId: 'default', cwd: entry.cwd }
      if (entry.sessionPath !== undefined) {
        if (!pathText(entry.sessionPath)) return null
        tab.reference = piReference(entry.sessionPath)
      }
      sessions.push(tab)
    }
    picked.sessions = sessions
  }
  return parseAgentLayout(picked)
}
function legacyLocal(data: Record<string, unknown>): LegacyLocal | null {
  const layout = data.layout === undefined ? {} : legacyLayout(data.layout)
  if (!layout || (data.pinned !== undefined && !Array.isArray(data.pinned))) return null
  const locators: string[] = []
  for (const item of (data.pinned ?? []) as unknown[]) { if (!pathText(item)) return null; locators.push(item) }
  // Legacy pins are a set. Object key order, whitespace and duplicate/reordered pins do not cause warnings.
  return { layout, pinned: [...new Set(locators)].sort().map(piReference) }
}
function legacyRemote(data: Record<string, unknown>): LegacyRemote | null {
  // Do not interpret a future remote configuration schema as the legacy one.
  if (data.version !== undefined && data.version !== 1) return null
  if (data.layouts !== undefined && !jsonObject(data.layouts)) return null
  const remote: LegacyRemote = {}
  for (const [hostId, value] of Object.entries(data.layouts ?? {})) {
    if (!isAgentHostId(hostId)) return null
    const layout = legacyLayout(value)
    if (!layout) return null
    remote[hostId] = { layout }
  }
  return remote
}
function canonical(value: unknown): string {
  // Every value has already been normalized to plain JSON. Arrays preserve tab order; object order is irrelevant.
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (jsonObject(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  return JSON.stringify(value)
}
function source<T>(file: string, empty: T, normalize: (data: Record<string, unknown>) => T | null): Source<T> {
  let inspected: ReturnType<typeof inspectJsonObject>
  try { inspected = inspectJsonObject(file) } catch { return { status: 'unreadable', stamp: { status: 'unreadable' } } }
  if (inspected.kind === 'invalid') return { status: 'invalid', stamp: { status: 'invalid' } }
  const value = inspected.kind === 'missing' ? empty : normalize(inspected.value)
  if (value === null) return { status: 'invalid', stamp: { status: 'invalid' } }
  const status = inspected.kind === 'missing' ? 'missing' : 'ready'
  return { status, value, stamp: { status, sha256: createHash('sha256').update(canonical(value)).digest('hex') } }
}
function available<T>(value: Source<T>): value is Extract<Source<T>, { value: T }> { return value.status === 'ready' || value.status === 'missing' }
function problems(snapshot: Snapshot): SourceProblem[] {
  const result: SourceProblem[] = []
  for (const name of SOURCES) {
    const status = snapshot[name].status
    if (status === 'invalid' || status === 'unreadable') result.push({ source: name, status })
  }
  return result
}

/** Copy/validate explicit caller intent before I/O/transactions. No persisted setting can silently enable skipping. */
function skipSelection(options: unknown): Set<LegacyAgentSource> {
  if (options === undefined) return new Set()
  let value: unknown
  try { value = JSON.parse(JSON.stringify(options)) } catch { throw new Error('Invalid legacy Agent import options') }
  if (!jsonObject(value) || Object.keys(value).some(key => key !== 'skip')) throw new Error('Invalid legacy Agent import options')
  const skip: unknown = value.skip === undefined ? [] : value.skip
  if (!Array.isArray(skip) || skip.some(name => name !== 'gui' && name !== 'remote')) throw new Error('Invalid legacy Agent import options')
  return new Set(skip as LegacyAgentSource[])
}

/** Explicit, instance-bound migration and nonblocking notices, not a production startup hook.
 * Construction and module import have zero I/O. Legacy sources are always read-only; normal store operations never call this.
 * No timers, settings discovery, native Pi calls, path probing, IPC or remote publication.
 */
export function createLegacyAgentImport(userData: string) {
  const store = createAgentStateStore(userData)
  const guiFile = join(userData, 'spi-config.json'), remoteFile = join(userData, 'spi-remote-hosts.json')
  const dismissed = new Set<LegacyAgentSource>()
  function readSources(): Snapshot {
    return { gui: source(guiFile, { layout: {}, pinned: [] }, legacyLocal), remote: source(remoteFile, {}, legacyRemote) }
  }
  /** null means genuinely uninitialized and empty, not merely a schema-valid file with no baseline. */
  function initializationDecision(): LegacyAgentImportResult | null {
    let document: ReturnType<typeof inspectJsonObject>
    try { document = inspectJsonObject(store.file) } catch { return { status: 'state-unavailable', reason: 'unreadable' } }
    if (document.kind === 'missing') return null
    if (document.kind === 'invalid') return { status: 'state-unavailable', reason: 'invalid' }
    const parsed = parseAgentStateDocument(document.value)
    if (parsed.kind === 'empty') return null
    if (parsed.kind === 'unsupported') return { status: 'state-unavailable', reason: 'unsupported-version' }
    if (parsed.kind === 'invalid') return { status: 'state-unavailable', reason: 'invalid' }
    if (parsed.state.legacyImport) return { status: 'existing-state' }
    // Preserve nonempty, unmarked pre-initialization data, but never silently call it a successful migration.
    return { status: 'state-unavailable', reason: 'initialization-required' }
  }
  function importOnce(options?: LegacyAgentImportOptions): LegacyAgentImportResult {
    const requested = skipSelection(options), decision = initializationDecision()
    if (decision) return decision
    let refusal: LegacyAgentImportResult | undefined, backupFile: string | undefined, skipped: LegacyAgentSource[] = []
    const created = initializeJsonObject(store.file, () => {
      const before = readSources(), bad = problems(before)
      // Stale confirmation must not discard a source that has since recovered, or a merely missing source.
      const inapplicable = SOURCES.filter(name => requested.has(name) && !bad.some(problem => problem.source === name))
      if (inapplicable.length) { refusal = { status: 'skip-not-applicable', sources: inapplicable }; return null }
      const pending = bad.filter(problem => !requested.has(problem.source))
      if (pending.length) { refusal = { status: 'source-unavailable', problems: pending }; return null }
      skipped = bad.map(problem => problem.source)
      const sources = { gui: before.gui.stamp, remote: before.remote.stamp }
      const importedSource = before.gui.status === 'ready' || before.remote.status === 'ready'
      if (importedSource) backupFile = 'spi-agent-state.legacy-' + randomUUID() + '.json'
      const record: LegacyAgentImportRecord = skipped.length
        ? { version: 1, sources, outcome: 'skipped-sources', ...(backupFile ? { backupFile } : {}) }
        : backupFile ? { version: 1, sources, outcome: 'imported', backupFile } : { version: 1, sources, outcome: 'no-source' }
      const data = { schemaVersion: 1, agentBackends: { pi: { profileId: 'default', source: 'legacy-gui-config' } },
        // A skipped source contributes NOTHING, including any valid-looking prefix/individual field.
        local: available(before.gui) ? before.gui.value : { layout: {}, pinned: [] },
        remote: available(before.remote) ? before.remote.value : {}, legacyImport: record }
      if (parseAgentStateDocument(data).kind !== 'ready') throw new Error('Invalid legacy Agent import; state was not initialized')
      if (backupFile) {
        // A scoped, private backup: ONLY normalized migration data, not executable paths or credentials.
        const backup = { format: 'spi-legacy-agent-import', version: 1, local: data.local, remote: data.remote, sources }
        if (!createJsonObject(join(userData, backupFile), () => backup)) throw new Error('Legacy Agent import backup already exists; state was not initialized')
      }
      // No-source and explicit skips are completed atomic decisions, not a bypass of initialization.
      // Recheck good source hashes AND skipped-source classifications; a recovered source requires a fresh decision.
      const after = readSources()
      if (canonical(sources) !== canonical({ gui: after.gui.stamp, remote: after.remote.stamp })) {
        throw new Error('Legacy Agent import sources changed during backup; state was not initialized')
      }
      return data
    })
    if (created && skipped.length) return { status: 'initialized-with-skips', skipped, ...(backupFile ? { backupFile } : {}) }
    if (created) return backupFile ? { status: 'imported', backupFile } : { status: 'no-source' }
    return refusal ?? initializationDecision() ?? { status: 'state-unavailable', reason: 'initialization-required' }
  }
  function checkForChanges(): LegacyAgentImportCheck {
    const current = store.read()
    if (current.status === 'missing' || (current.status === 'ready' && !current.state.legacyImport)) return { status: 'state-unavailable', reason: 'initialization-required' }
    if (current.status !== 'ready') return { status: 'state-unavailable', reason: current.status }
    const baseline = current.state.legacyImport!.sources, latest = readSources(), notices: LegacyAgentNotice[] = []
    for (const name of SOURCES) {
      if (dismissed.has(name)) continue
      const entry = latest[name], saved = baseline[name]
      let code: LegacyAgentNotice['code'] | undefined
      if (entry.status === 'invalid') code = 'legacy-source-invalid'
      else if (entry.status === 'unreadable') code = 'legacy-source-unreadable'
      // A skipped source was never imported: its deletion is not lost data, and must not read as one.
      else if (saved.status === 'invalid' || saved.status === 'unreadable') code = entry.status === 'missing' ? 'legacy-source-skipped-missing' : 'legacy-source-not-imported'
      else if (entry.status === 'missing' && saved.status === 'ready') code = 'legacy-source-missing'
      else if ('sha256' in entry.stamp && 'sha256' in saved && entry.stamp.sha256 !== saved.sha256) code = 'legacy-source-changed'
      if (code) notices.push({ source: name, code, blocking: false, action: 'continue-new-state' })
    }
    return { status: 'ready', notices }
  }
  /** Instance/process-lifetime only. No config write, no baseline update; next process detects it again. */
  function dismiss(source: LegacyAgentSource): void {
    if (source !== 'gui' && source !== 'remote') throw new Error('Invalid legacy Agent source')
    dismissed.add(source)
  }
  return { importOnce, checkForChanges, dismiss }
}
