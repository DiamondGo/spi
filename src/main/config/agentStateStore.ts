import { join } from 'path'
import { isAgentBackendId, isAgentProfileId, type AgentHost, type AgentPersistentReference } from '../../shared/agent/types'
import type { AgentLayoutSession, AgentLayoutState } from '../../shared/agent/layout'
import { isAgentHostId, type LegacyAgentImportRecord, type PiAgentMetadata } from '../../shared/agent/persistence'
import { inspectJsonObject, jsonObject, updateJsonObject } from './atomicJson'

export const AGENT_STATE_FILE = 'spi-agent-state.json'
export const AGENT_STATE_SCHEMA_VERSION = 1
const LAYOUT_KEYS: readonly string[] = ['viewMode', 'selectedDir', 'sidebarSplit', 'sessions']
const SESSION_KEYS: readonly string[] = ['agentBackendId', 'profileId', 'cwd', 'reference']
const REFERENCE_KEYS: readonly string[] = ['agentBackendId', 'profileId', 'locator']
const PI_METADATA_KEYS = ['profileId', 'source']
const IMPORT_KEYS = ['version', 'sources', 'backupFile', 'outcome']

export interface AgentStateView {
  local: { layout: AgentLayoutState; pinned: AgentPersistentReference[] }
  /** Client-side layouts per paired host. Remote windows use the host's own pins, so none are stored here. */
  remote: Record<string, { layout: AgentLayoutState }>
  agentBackends?: { pi?: PiAgentMetadata }
  legacyImport?: LegacyAgentImportRecord
}
export type AgentStateRead =
  | { status: 'missing' | 'ready'; state: AgentStateView }
  | { status: 'invalid' | 'unreadable' }
  | { status: 'unsupported-version'; schemaVersion: number }

function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && !value.includes('\0') }
function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean { return Object.keys(value).every(key => keys.includes(key)) }
function sameReference(a: AgentPersistentReference, b: AgentPersistentReference): boolean {
  return a.agentBackendId === b.agentBackendId && a.profileId === b.profileId && a.locator === b.locator
}

// strict: caller input must not carry unknown keys. Stored entries may carry keys from a newer sPi of the same schema.
function reference(value: unknown, strict: boolean): AgentPersistentReference | null {
  if (!jsonObject(value) || (strict && !onlyKeys(value, REFERENCE_KEYS))) return null
  // The locator is opaque to sPi: only the owning backend may judge its form.
  if (!isAgentBackendId(value.agentBackendId) || !isAgentProfileId(value.profileId) || typeof value.locator !== 'string' || !value.locator) return null
  return { agentBackendId: value.agentBackendId, profileId: value.profileId, locator: value.locator }
}
function session(value: unknown, strict: boolean): AgentLayoutSession | null {
  if (!jsonObject(value) || (strict && !onlyKeys(value, SESSION_KEYS))) return null
  if (!isAgentBackendId(value.agentBackendId) || !isAgentProfileId(value.profileId) || !text(value.cwd)) return null
  const result: AgentLayoutSession = { agentBackendId: value.agentBackendId, profileId: value.profileId, cwd: value.cwd }
  if (value.reference !== undefined) {
    const saved = reference(value.reference, strict)
    if (!saved || saved.agentBackendId !== result.agentBackendId || saved.profileId !== result.profileId) return null
    result.reference = saved
  }
  return result
}
function layout(value: unknown, strict: boolean): AgentLayoutState | null {
  if (!jsonObject(value) || (strict && !onlyKeys(value, LAYOUT_KEYS))) return null
  const result: AgentLayoutState = {}
  if (value.viewMode !== undefined) {
    if (!text(value.viewMode) || value.viewMode.length > 64) return null
    result.viewMode = value.viewMode
  }
  if (value.selectedDir !== undefined) {
    if (value.selectedDir !== null && !text(value.selectedDir)) return null
    result.selectedDir = value.selectedDir
  }
  if (value.sidebarSplit !== undefined) {
    if (typeof value.sidebarSplit !== 'number' || !Number.isFinite(value.sidebarSplit)) return null
    result.sidebarSplit = value.sidebarSplit
  }
  if (value.sessions !== undefined) {
    if (!Array.isArray(value.sessions)) return null
    const sessions: AgentLayoutSession[] = []
    for (const item of value.sessions) { const entry = session(item, strict); if (!entry) return null; sessions.push(entry) }
    result.sessions = sessions
  }
  return result
}

/** Pure validation for the explicit importer; never resolves paths or tests filesystem existence. */
export function parseAgentLayout(value: unknown): AgentLayoutState | null { return layout(value, true) }
function piMetadata(value: unknown): PiAgentMetadata | null {
  // Pi is not a generic launcher: no unknown keys, command/args/env, path or cached invocation fields.
  if (!jsonObject(value) || !onlyKeys(value, PI_METADATA_KEYS) || value.profileId !== 'default' || value.source !== 'legacy-gui-config') return null
  return { profileId: 'default', source: 'legacy-gui-config' }
}
function importRecord(value: unknown): LegacyAgentImportRecord | null {
  if (!jsonObject(value) || !onlyKeys(value, IMPORT_KEYS) || value.version !== 1 || !jsonObject(value.sources) || !onlyKeys(value.sources, ['gui', 'remote'])) return null
  const sources: LegacyAgentImportRecord['sources'] = {} as LegacyAgentImportRecord['sources']
  for (const name of ['gui', 'remote'] as const) {
    const stamp = value.sources[name]
    if (!jsonObject(stamp)) return null
    if (stamp.status === 'invalid' || stamp.status === 'unreadable') {
      if (!onlyKeys(stamp, ['status'])) return null
      sources[name] = { status: stamp.status }
    } else {
      if (!onlyKeys(stamp, ['status', 'sha256']) || (stamp.status !== 'ready' && stamp.status !== 'missing') || typeof stamp.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(stamp.sha256)) return null
      sources[name] = { status: stamp.status, sha256: stamp.sha256 }
    }
  }
  const skipped = Object.values(sources).some(stamp => stamp.status === 'invalid' || stamp.status === 'unreadable')
  const validBackup = typeof value.backupFile === 'string' && /^spi-agent-state\.legacy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/.test(value.backupFile)
  if (value.outcome === 'skipped-sources') {
    if (!skipped) return null
    const importedSource = Object.values(sources).some(stamp => stamp.status === 'ready')
    if (importedSource ? !validBackup : value.backupFile !== undefined) return null
    return { version: 1, sources, outcome: 'skipped-sources', ...(importedSource ? { backupFile: value.backupFile as string } : {}) }
  }
  if (skipped) return null
  if (value.outcome === 'no-source') {
    if (value.backupFile !== undefined || sources.gui.status !== 'missing' || sources.remote.status !== 'missing') return null
    return { version: 1, sources, outcome: 'no-source' }
  }
  // The first stage-5.4 records had no outcome; they are successful imports with a backup, not uninitialized files.
  if (value.outcome !== undefined && value.outcome !== 'imported') return null
  if (!validBackup) return null
  return { version: 1, sources, outcome: 'imported', backupFile: value.backupFile as string }
}
type Parsed = { kind: 'empty' } | { kind: 'ready'; state: AgentStateView } | { kind: 'invalid' } | { kind: 'unsupported'; schemaVersion: number }
function emptyView(): AgentStateView { return { local: { layout: {}, pinned: [] }, remote: {} } }
/** A malformed known field invalidates the whole document: it is never silently dropped or reset. */
export function parseAgentStateDocument(data: Record<string, unknown>): Parsed {
  // An existing {} holds no state; only the initialization coordinator may replace it, not ordinary writers.
  if (Object.keys(data).length === 0) return { kind: 'empty' }
  const version = data.schemaVersion
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return { kind: 'invalid' }
  if (version > AGENT_STATE_SCHEMA_VERSION) return { kind: 'unsupported', schemaVersion: version }
  const state = emptyView()
  if (data.local !== undefined) {
    if (!jsonObject(data.local)) return { kind: 'invalid' }
    if (data.local.layout !== undefined) {
      const saved = layout(data.local.layout, false)
      if (!saved) return { kind: 'invalid' }
      state.local.layout = saved
    }
    if (data.local.pinned !== undefined) {
      if (!Array.isArray(data.local.pinned)) return { kind: 'invalid' }
      for (const item of data.local.pinned) { const pin = reference(item, false); if (!pin) return { kind: 'invalid' }; state.local.pinned.push(pin) }
    }
  }
  if (data.remote !== undefined) {
    if (!jsonObject(data.remote)) return { kind: 'invalid' }
    for (const [hostId, entry] of Object.entries(data.remote)) {
      if (!isAgentHostId(hostId) || !jsonObject(entry)) return { kind: 'invalid' }
      const saved = entry.layout === undefined ? {} : layout(entry.layout, false)
      if (!saved) return { kind: 'invalid' }
      state.remote[hostId] = { layout: saved }
    }
  }
  if (data.agentBackends !== undefined) {
    if (!jsonObject(data.agentBackends)) return { kind: 'invalid' }
    state.agentBackends = {}
    if (data.agentBackends.pi !== undefined) {
      const pi = piMetadata(data.agentBackends.pi)
      if (!pi) return { kind: 'invalid' }
      state.agentBackends.pi = pi
    }
  }
  if (data.legacyImport !== undefined) {
    const record = importRecord(data.legacyImport)
    if (!record) return { kind: 'invalid' }
    state.legacyImport = record
  }
  return { kind: 'ready', state }
}
function child(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = parent[key]
  if (jsonObject(existing)) return existing
  const created: Record<string, unknown> = {}
  parent[key] = created
  return created
}
function snapshot(value: unknown): unknown {
  // Copy caller data before the transaction: accessors/toJSON may re-enter the store.
  try { return JSON.parse(JSON.stringify(value)) } catch { return undefined }
}

/** Instance-bound NEW format. Independent of spi-config.json / spi-remote-hosts.json: it never reads,
 * writes or mirrors legacy layout/pinned/remote layouts, and never stores Pi/Node executable paths.
 * Module import/construction performs no I/O; reads never create files. Ordinary writes require a completed
 * initialization record (including no-source); they cannot race startup import by creating their own document.
 */
export function createAgentStateStore(userData: string) {
  const file = join(userData, AGENT_STATE_FILE)
  function read(): AgentStateRead {
    let inspected: ReturnType<typeof inspectJsonObject>
    try { inspected = inspectJsonObject(file) } catch { return { status: 'unreadable' } }
    if (inspected.kind === 'missing') return { status: 'missing', state: emptyView() }
    if (inspected.kind === 'invalid') return { status: 'invalid' }
    const parsed = parseAgentStateDocument(inspected.value)
    if (parsed.kind === 'invalid') return { status: 'invalid' }
    if (parsed.kind === 'unsupported') return { status: 'unsupported-version', schemaVersion: parsed.schemaVersion }
    return { status: 'ready', state: parsed.kind === 'ready' ? parsed.state : emptyView() }
  }
  function initializationRequired(): never {
    throw new Error(`Agent state initialization required at ${file}; initialize through legacy import before writing; file was not changed`)
  }
  // Strict updater: damaged/newer-schema/uninitialized documents are refused, never silently initialized.
  function update<T>(change: (data: Record<string, unknown>) => T): T {
    return updateJsonObject(file, data => {
      const parsed = parseAgentStateDocument(data)
      if (parsed.kind === 'invalid') throw new Error(`Invalid agent state at ${file}; file was not changed`)
      if (parsed.kind === 'unsupported') throw new Error(`Agent state at ${file} uses schema ${parsed.schemaVersion} from a newer sPi; file was not changed`)
      if (parsed.kind === 'empty' || !parsed.state.legacyImport) initializationRequired()
      return change(data)
    })
  }
  function remoteHostId(host: AgentHost): string | null {
    if (!jsonObject(host)) throw new Error('Invalid agent host')
    if (host.kind === 'local') return null
    const hostId: unknown = host.kind === 'remote' ? host.hostId : undefined
    if (!isAgentHostId(hostId)) throw new Error('Invalid agent host')
    return hostId
  }
  /** Snapshot replace of known layout fields (omission deletes); unknown layout keys already stored are kept. */
  function saveLayout(host: AgentHost, value: AgentLayoutState): void {
    const hostId = remoteHostId(host), next = layout(snapshot(value), true)
    if (!next) throw new Error('Invalid agent layout')
    update(data => {
      const owner = hostId === null ? child(data, 'local') : child(child(data, 'remote'), hostId)
      const previous = jsonObject(owner.layout) ? { ...owner.layout } : {}
      for (const key of LAYOUT_KEYS) delete previous[key]
      owner.layout = { ...previous, ...next }
    })
  }
  function togglePinned(value: AgentPersistentReference): AgentPersistentReference[] {
    const pin = reference(snapshot(value), true)
    if (!pin) throw new Error('Invalid pinned reference')
    return update(data => {
      const local = child(data, 'local'), stored = Array.isArray(local.pinned) ? local.pinned : []
      // parseAgentStateDocument() already validated every stored pin.
      const kept = stored.filter(item => !sameReference(reference(item, false)!, pin))
      const next = kept.length === stored.length ? [...stored, pin] : kept
      local.pinned = next
      return next.map(item => reference(item, false)!)
    })
  }
  function savePiMetadata(value: PiAgentMetadata): void {
    const next = piMetadata(snapshot(value))
    if (!next) throw new Error('Invalid Pi Agent metadata')
    update(data => { child(data, 'agentBackends').pi = next })
  }
  function forgetRemoteHost(hostId: string): boolean {
    if (!isAgentHostId(hostId)) throw new Error('Invalid agent host')
    const current = read()
    if (current.status === 'missing' || (current.status === 'ready' && !current.state.legacyImport)) initializationRequired()
    if (current.status === 'ready' && !Object.hasOwn(current.state.remote, hostId)) return false
    // Damaged/newer/unreadable documents reach update() so the caller sees the same refusal as other writes.
    return update(data => {
      if (!jsonObject(data.remote) || !Object.hasOwn(data.remote, hostId)) return false
      delete data.remote[hostId]
      return true
    })
  }
  /** Atomic shortcut cleanup for exact references in ONE owner. local: this computer's pins and layout tabs.
   * remote: only the client layout kept for that host (its pins belong to the host). Other entries, owners and
   * unknown keys stay as stored. Nothing matching means no write.
   */
  function removeReferences(host: AgentHost, values: readonly AgentPersistentReference[]): { pinsChanged: boolean; layoutChanged: boolean } {
    const hostId = remoteHostId(host), copied = snapshot(values)
    if (!Array.isArray(copied)) throw new Error('Invalid session references')
    const targets = copied.map(item => {
      const target = reference(item, true)
      if (!target) throw new Error('Invalid session references')
      return target
    })
    const matches = (value: AgentPersistentReference | null | undefined): boolean => !!value && targets.some(target => sameReference(value, target))
    const unchanged = { pinsChanged: false, layoutChanged: false }
    const current = read()
    if (current.status === 'missing' || (current.status === 'ready' && !current.state.legacyImport)) initializationRequired()
    if (current.status === 'ready') {
      const state = current.state
      const saved = hostId === null ? state.local.layout : Object.hasOwn(state.remote, hostId) ? state.remote[hostId].layout : {}
      if (!(hostId === null && state.local.pinned.some(matches)) && !saved.sessions?.some(item => matches(item.reference))) return unchanged
    }
    // Damaged/newer/unreadable documents reach update() so the caller sees the same refusal as other writes.
    return update(data => {
      const result = { ...unchanged }
      const owner = hostId === null ? data.local : jsonObject(data.remote) && Object.hasOwn(data.remote, hostId) ? data.remote[hostId] : undefined
      if (!jsonObject(owner)) return result
      if (hostId === null && Array.isArray(owner.pinned)) {
        const kept = owner.pinned.filter(item => !matches(reference(item, false)))
        result.pinsChanged = kept.length !== owner.pinned.length
        owner.pinned = kept
      }
      if (jsonObject(owner.layout) && Array.isArray(owner.layout.sessions)) {
        const kept = owner.layout.sessions.filter(item => !matches(session(item, false)?.reference))
        result.layoutChanged = kept.length !== owner.layout.sessions.length
        owner.layout.sessions = kept
      }
      return result
    })
  }
  function removePinnedReferences(values: readonly AgentPersistentReference[]): void {
    const copied = snapshot(values)
    if (!Array.isArray(copied)) throw new Error('Invalid pinned references')
    const targets = copied.map(item => { const next = reference(item, true); if (!next) throw new Error('Invalid pinned reference'); return next })
    update(data => {
      const local = child(data, 'local')
      if (Array.isArray(local.pinned)) local.pinned = local.pinned.filter(item => {
        const saved = reference(item, false)
        return !saved || !targets.some(target => sameReference(saved, target))
      })
    })
  }
  return { file, read, saveLayout, togglePinned, savePiMetadata, forgetRemoteHost, removeReferences, removePinnedReferences }
}
export type AgentStateStore = ReturnType<typeof createAgentStateStore>
