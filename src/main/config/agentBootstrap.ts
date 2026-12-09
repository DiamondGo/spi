// Main-process coordinator for spi-agent-state.json: one initialization and one restore transaction per userData.
// Prepared module: no production entry imports it before the stage-7 cutover.
import { randomUUID } from 'crypto'
import type { AgentSessionTarget } from '../../shared/agent/api'
import type {
  AgentAutosaveLeaseResult, AgentBootstrapNotice, AgentBootstrapView, AgentLayoutSaveResult, AgentLayoutSnapshot, AgentLegacySourceProblem,
  AgentRestoreBeginResult, AgentRestoreClaimResult, AgentRestoreCompleteResult, AgentRestoreItem, AgentRestoreOutcome, AgentRestoreReportResult,
  AgentStateBlockReason, AgentStateDecisionResult, AgentStateProblem, AgentStateRejectReason
} from '../../shared/agent/bootstrap'
import type { AgentLayoutSession, AgentLayoutState } from '../../shared/agent/layout'
import { isAgentHostId, type LegacyAgentSource } from '../../shared/agent/persistence'
import { AgentOperationError, type AgentHost, type AgentOperationErrorCode, type AgentPersistentReference } from '../../shared/agent/types'
import { createAgentStateStore, parseAgentLayout, type AgentStateStore, type AgentStateView } from './agentStateStore'
import { createLegacyAgentImport } from './legacyAgentImport'

export interface AgentBootstrapDependencies {
  /** CURRENT pairing metadata. A forgotten host's late window must not read or recreate its layout. */
  isPairedHost(hostId: string): boolean
  id?(): string
  store?: AgentStateStore
  importer?: ReturnType<typeof createLegacyAgentImport>
}
export type AgentStateAvailability = { ok: true } | { ok: false; reason: AgentStateProblem }
export type AgentPinsResult = { status: 'ok'; pinned: AgentPersistentReference[] } | { status: 'unavailable'; reason: AgentStateProblem | 'not-ready' | 'write-failed' }
export type AgentReferenceCleanup =
  | { status: 'complete'; pinsChanged: boolean; layoutChanged: boolean }
  /** Nothing was retried or reset. Call again only on an explicit request. */
  | { status: 'pending'; reason: AgentStateProblem | 'write-failed' }

type Initialization =
  | { kind: 'unchecked' }
  | { kind: 'initialized' }
  | { kind: 'needs-decision'; decisionId: number; problems: AgentLegacySourceProblem[] }
  | { kind: 'blocked'; reason: AgentStateBlockReason }
interface Item {
  itemId: string
  entry: AgentLayoutSession
  status: 'pending' | 'restored' | 'unavailable'
  target?: AgentSessionTarget
  code?: AgentOperationErrorCode
  claim?: string
  /** This item has its own entry in the saved layout. */
  stored: boolean
}
interface Scope {
  key: string
  host: AgentHost
  version: number
  restore: 'idle' | 'restoring' | 'ready'
  /** A restore transaction has started in this app run. Only dropHost (explicit forget) clears this. */
  begun: boolean
  restorer?: { owner: string; lease: string }
  owners: Set<string>
  autosave: Map<string, string>
  items: Item[]
}
type Gate = { ok: true; scope: Scope; layout: AgentLayoutState } | { ok: false; reason: AgentStateRejectReason }

const invalid = (): never => { throw new AgentOperationError('invalid-request') }
export function agentScopeKey(host: AgentHost): string {
  if (host?.kind === 'local') return 'local'
  if (host?.kind !== 'remote' || !isAgentHostId(host.hostId)) return invalid()
  return 'remote:' + host.hostId
}
function sameReference(a: AgentPersistentReference | undefined, b: AgentPersistentReference | undefined): boolean {
  return !!a && !!b && a.agentBackendId === b.agentBackendId && a.profileId === b.profileId && a.locator === b.locator
}
function sameEntry(a: AgentLayoutSession, b: AgentLayoutSession): boolean {
  return a.agentBackendId === b.agentBackendId && a.profileId === b.profileId && a.cwd === b.cwd && (a.reference || b.reference ? sameReference(a.reference, b.reference) : true)
}
function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }
function publicItem(item: Item): AgentRestoreItem {
  const base = { itemId: item.itemId, entry: copy(item.entry), busy: item.claim !== undefined }
  if (item.status === 'unavailable') return { ...base, status: 'unavailable', code: item.code! }
  if (item.status === 'restored') return { ...base, status: 'restored', ...(item.target ? { target: { ...item.target } } : {}) }
  return { ...base, status: 'pending' }
}

/** Create exactly ONE per userData in the main process and share it between all windows.
 * Construction performs no I/O. Only prepare()/retry()/skipSources() can run the importer.
 */
export function createAgentBootstrap(userData: string, dependencies: AgentBootstrapDependencies) {
  const store = dependencies.store ?? createAgentStateStore(userData)
  const importer = dependencies.importer ?? createLegacyAgentImport(userData)
  const id = dependencies.id ?? randomUUID
  let initialization: Initialization = { kind: 'unchecked' }
  let checking: Promise<void> | null = null
  let sequence = 0
  let runNotices: Extract<AgentBootstrapNotice, { sources: readonly LegacyAgentSource[] }>[] = []
  const dismissed = new Set<LegacyAgentSource>()
  const scopes = new Map<string, Scope>()
  const listeners = new Set<(key: string | null) => void>()

  function changed(key: string | null): void {
    for (const listener of [...listeners]) { try { listener(key) } catch { /* A dead window cannot fail a committed transition. */ } }
  }
  function inspect(): { ok: true; state: AgentStateView } | { ok: false; reason: AgentStateProblem } {
    const current = store.read()
    if (current.status === 'invalid' || current.status === 'unreadable' || current.status === 'unsupported-version') return { ok: false, reason: `state-${current.status}` }
    // Positive guard: TypeScript cannot narrow to .state by excluding the multi-literal error statuses.
    if (current.status !== 'ready' || !current.state.legacyImport) return { ok: false, reason: 'state-initialization-required' }
    return { ok: true, state: current.state }
  }
  /** Every lease dies with a blocked document; recovery needs a new restore transaction before any autosave. */
  function block(reason: AgentStateBlockReason): void {
    initialization = { kind: 'blocked', reason }
    for (const scope of scopes.values()) suspend(scope)
    changed(null)
  }
  function suspend(scope: Scope): void {
    abandonClaims(scope)
    holdUnopened(scope)
    scope.restore = 'idle'; scope.restorer = undefined; scope.autosave.clear(); scope.version = ++sequence
  }
  function fail(item: Item, code: AgentOperationErrorCode): void { item.status = 'unavailable'; item.code = code; item.target = undefined }
  /** An abandoned open may still complete later. A saved reference can safely be opened-or-attached again;
   * without one nothing can match that session, so the entry is never opened automatically again.
   */
  function abandonClaims(scope: Scope, owner?: string): void {
    for (const item of scope.items) {
      if (item.claim === undefined || (owner !== undefined && item.claim !== owner)) continue
      item.claim = undefined
      if (!item.entry.reference) fail(item, 'delivery-uncertain')
    }
  }
  /** A remote view that ends mid-restore must not create writers when reopened, reconnected or promoted. */
  function holdUnopened(scope: Scope): void {
    if (scope.host.kind !== 'remote' || scope.restore !== 'restoring') return
    for (const item of scope.items) if (item.status === 'pending' && !item.entry.reference) fail(item, 'unavailable')
  }
  /** Re-reads the document on every use: it can be damaged after initialization. */
  function live(): AgentStateView | null {
    if (initialization.kind !== 'initialized') return null
    const current = inspect()
    if (current.ok) return current.state
    block(current.reason)
    return null
  }

  function run(skip?: readonly LegacyAgentSource[]): Promise<void> {
    if (checking) return checking
    const pending = Promise.resolve().then(() => {
      const notices: typeof runNotices = []
      let next: Initialization
      try {
        let result = importer.importOnce(skip ? { skip } : undefined)
        if (skip && (result.status === 'skip-not-applicable' || result.status === 'source-unavailable')) {
          if (result.status === 'skip-not-applicable') notices.push({ code: 'legacy-skip-not-applicable', sources: result.sources, blocking: false })
          // The choice did not complete initialization and is forgotten. Judge normally again: this recovers
          // sources and lists EVERY current problem (a refused skip run reports only the unskipped ones).
          result = importer.importOnce()
        }
        if (result.status === 'imported' || result.status === 'no-source' || result.status === 'initialized-with-skips') {
          if (result.status === 'initialized-with-skips') notices.push({ code: 'legacy-sources-skipped', sources: result.skipped, blocking: false })
          next = { kind: 'initialized' }
        } else if (result.status === 'existing-state') next = { kind: 'initialized' }
        else if (result.status === 'source-unavailable') next = { kind: 'needs-decision', decisionId: ++sequence, problems: result.problems.map(item => ({ ...item })) }
        else next = { kind: 'blocked', reason: result.status === 'state-unavailable' ? `state-${result.reason}` : 'initialization-failed' }
      } catch { next = { kind: 'blocked', reason: 'initialization-failed' } }
      // Restore outcomes survive even a re-created document: block() suspended the scopes without forgetting them.
      runNotices = notices; initialization = next; checking = null
      changed(null)
    })
    checking = pending
    return pending
  }
  /** Singleflight first check. A cached decision/blocked result is only re-evaluated on explicit request. */
  function prepare(): Promise<void> { return checking ?? (initialization.kind === 'unchecked' ? run() : Promise.resolve()) }
  function retry(): Promise<void> {
    if (checking) return checking
    if (initialization.kind === 'initialized') { live(); if (initialization.kind === 'initialized') return Promise.resolve() }
    return run()
  }

  function scopeFor(host: AgentHost): Scope {
    const key = agentScopeKey(host)
    let scope = scopes.get(key)
    if (!scope) {
      scope = { key, host: host.kind === 'local' ? { kind: 'local' } : { kind: 'remote', hostId: host.hostId }, version: ++sequence, restore: 'idle', begun: false, owners: new Set(), autosave: new Map(), items: [] }
      scopes.set(key, scope)
    }
    return scope
  }
  function attach(owner: string, host: AgentHost): Scope {
    const key = agentScopeKey(host)
    for (const other of [...scopes.values()]) if (other.key !== key && other.owners.has(owner)) release(owner)
    const scope = scopeFor(host)
    scope.owners.add(owner)
    return scope
  }
  function paired(host: AgentHost): boolean {
    if (host.kind === 'local') return true
    try { return dependencies.isPairedHost(host.hostId) === true } catch { return false }
  }
  function layoutOf(state: AgentStateView, host: AgentHost): AgentLayoutState {
    if (host.kind === 'local') return state.local.layout
    return Object.hasOwn(state.remote, host.hostId) ? state.remote[host.hostId].layout : {}
  }
  function gate(owner: string, host: AgentHost): Gate {
    const scope = attach(owner, host)
    if (!paired(scope.host)) return { ok: false, reason: 'host-not-paired' }
    if (checking || initialization.kind === 'unchecked' || initialization.kind === 'needs-decision') return { ok: false, reason: 'not-ready' }
    const state = live()
    return state ? { ok: true, scope, layout: layoutOf(state, scope.host) } : { ok: false, reason: 'state-unavailable' }
  }

  function notices(host: AgentHost): AgentBootstrapNotice[] {
    const visible = (source: LegacyAgentSource) => !dismissed.has(source) && (host.kind === 'local' || source === 'remote')
    const result: AgentBootstrapNotice[] = []
    for (const notice of runNotices) {
      const sources = notice.sources.filter(visible)
      if (sources.length) result.push({ ...notice, sources })
    }
    if (initialization.kind === 'initialized') {
      const check = importer.checkForChanges()
      if (check.status === 'ready') result.push(...check.notices.filter(notice => visible(notice.source)))
    }
    return result
  }
  function view(owner: string, host: AgentHost): AgentBootstrapView {
    const scope = attach(owner, host), kind = scope.host.kind
    if (!paired(scope.host)) return { scope: kind, notices: [], phase: 'blocked', reason: 'host-not-paired' }
    if (checking || initialization.kind === 'unchecked') return { scope: kind, notices: [], phase: 'checking' }
    const state = live()
    if (initialization.kind === 'needs-decision') return { scope: kind, notices: notices(scope.host), phase: 'needs-user-decision', decisionId: initialization.decisionId, canDecide: kind === 'local', problems: initialization.problems.map(item => ({ ...item })) }
    if (initialization.kind === 'blocked' || !state) return { scope: kind, notices: notices(scope.host), phase: 'blocked', reason: initialization.kind === 'blocked' ? initialization.reason : 'initialization-failed' }
    const base = { scope: kind, notices: notices(scope.host), version: scope.version, layout: copy(layoutOf(state, scope.host)) }
    if (scope.restore === 'idle') return { ...base, phase: 'initialized' }
    if (scope.restore === 'restoring') return { ...base, phase: 'restoring', held: scope.restorer?.owner === owner, items: scope.items.map(publicItem) }
    return { ...base, phase: 'ready', items: scope.items.map(publicItem) }
  }
  /** Only a local window, answering the decision it was shown, may authorize skipping currently bad sources. */
  async function skipSources(owner: string, host: AgentHost, decisionId: number, sources: readonly LegacyAgentSource[]): Promise<AgentStateDecisionResult> {
    attach(owner, host)
    if (host.kind !== 'local') return { status: 'rejected', reason: 'not-permitted' }
    if (checking || initialization.kind !== 'needs-decision' || initialization.decisionId !== decisionId) return { status: 'rejected', reason: 'stale-decision' }
    const problems = initialization.problems, selected = [...new Set(sources)]
    if (!selected.length || selected.some(source => !problems.some(problem => problem.source === source))) return { status: 'rejected', reason: 'invalid-selection' }
    await run(selected)
    return { status: 'applied', view: view(owner, host) }
  }
  /** Process lifetime only; no baseline update, re-import or authorization to skip. */
  function dismissNotice(owner: string, host: AgentHost, source: LegacyAgentSource): AgentBootstrapView {
    if (source !== 'gui' && source !== 'remote') invalid()
    if (host.kind !== 'local' && source !== 'remote') invalid()
    importer.dismiss(source); dismissed.add(source)
    changed(null)
    return view(owner, host)
  }

  /** Match saved entries to what this process already did, so a resumed transaction never opens a tab twice. */
  function plan(entries: readonly AgentLayoutSession[], previous: readonly Item[], resumed: boolean): Item[] {
    const unused = [...previous]
    return entries.map(entry => {
      const index = unused.findIndex(item => sameEntry(item.entry, entry))
      if (index < 0) {
        const added: Item = { itemId: id(), entry: copy(entry), status: 'pending', stored: true }
        // Only a scope's first transaction in this run may create a writer for an entry without a reference.
        if (resumed && !entry.reference) fail(added, 'unavailable')
        return added
      }
      const [item] = unused.splice(index, 1)
      return { ...item, claim: undefined, stored: true }
    })
  }
  function beginRestore(owner: string, host: AgentHost): AgentRestoreBeginResult {
    const open = gate(owner, host)
    if (!open.ok) return { status: 'refused', reason: open.reason }
    const { scope, layout } = open
    if (scope.restore === 'ready') return { status: 'ready' }
    if (scope.restorer && scope.restorer.owner !== owner) return { status: 'held' }
    if (!scope.restorer) {
      scope.items = plan(layout.sessions ?? [], scope.items, scope.begun)
      scope.begun = true
      scope.restorer = { owner, lease: id() }; scope.restore = 'restoring'; scope.version = ++sequence
      changed(scope.key)
    }
    return { status: 'granted', lease: scope.restorer.lease, layout: copy(layout), items: scope.items.map(publicItem) }
  }
  function holds(scope: Scope, owner: string, lease: string): boolean {
    if (scope.restore === 'restoring') return scope.restorer?.owner === owner && scope.restorer.lease === lease
    return scope.restore === 'ready' && scope.autosave.get(owner) === lease
  }
  /** Per-item singleflight, even between two loops in one renderer. In ready phase this is an explicit retry. */
  function claimRestore(owner: string, host: AgentHost, lease: string, itemId: string): AgentRestoreClaimResult {
    const open = gate(owner, host)
    if (!open.ok) return { status: 'refused', reason: open.reason }
    if (!holds(open.scope, owner, lease)) return { status: 'refused', reason: 'stale-lease' }
    const item = open.scope.items.find(value => value.itemId === itemId)
    if (!item || item.claim !== undefined || item.status === 'restored' || (open.scope.restore === 'ready' && item.status !== 'unavailable')) return { status: 'refused', reason: 'not-claimable' }
    item.claim = owner
    changed(open.scope.key)
    return { status: 'claimed', item: publicItem(item) }
  }
  function reportRestore(owner: string, host: AgentHost, lease: string, itemId: string, outcome: AgentRestoreOutcome): AgentRestoreReportResult {
    const open = gate(owner, host)
    if (!open.ok) return { status: 'refused', reason: open.reason }
    if (!holds(open.scope, owner, lease)) return { status: 'refused', reason: 'stale-lease' }
    const item = open.scope.items.find(value => value.itemId === itemId)
    if (!item || item.claim !== owner) return { status: 'refused', reason: 'not-claimable' }
    item.claim = undefined; item.status = outcome.status
    item.target = outcome.status === 'restored' ? { sessionId: outcome.target.sessionId, generation: outcome.target.generation } : undefined
    item.code = outcome.status === 'unavailable' ? outcome.code : undefined
    // After a successful retry every older snapshot is stale, including ones holding this tab's placeholder.
    if (open.scope.restore === 'ready' && outcome.status === 'restored') open.scope.version = ++sequence
    changed(open.scope.key)
    return { status: 'recorded' }
  }
  function completeRestore(owner: string, host: AgentHost, lease: string): AgentRestoreCompleteResult {
    const open = gate(owner, host)
    if (!open.ok) return { status: 'refused', reason: open.reason }
    const { scope } = open
    if (scope.restore !== 'restoring' || !holds(scope, owner, lease)) return { status: 'refused', reason: 'stale-lease' }
    if (scope.items.some(item => item.status === 'pending' || item.claim !== undefined)) return { status: 'refused', reason: 'incomplete' }
    scope.restore = 'ready'; scope.restorer = undefined; scope.version = ++sequence
    changed(scope.key)
    return { status: 'ready' }
  }

  /** The caller states which version it has hydrated; only then can it save. */
  function acquireAutosave(owner: string, host: AgentHost, version: number): AgentAutosaveLeaseResult {
    const open = gate(owner, host)
    if (!open.ok) return { status: 'rejected', reason: open.reason }
    const { scope } = open
    if (scope.restore !== 'ready') return { status: 'rejected', reason: 'not-ready' }
    if (scope.version !== version) return { status: 'rejected', reason: 'stale-version' }
    const lease = scope.autosave.get(owner) ?? id()
    scope.autosave.set(owner, lease)
    return { status: 'granted', lease, version }
  }
  function writable(owner: string, host: AgentHost, lease: string, version: number): Gate {
    const open = gate(owner, host)
    if (!open.ok) return open
    if (open.scope.restore !== 'ready') return { ok: false, reason: 'not-ready' }
    if (open.scope.autosave.get(owner) !== lease) return { ok: false, reason: 'stale-lease' }
    if (open.scope.version !== version) { open.scope.autosave.delete(owner); return { ok: false, reason: 'stale-version' } }
    return open
  }
  function write(scope: Scope, layout: AgentLayoutState): AgentStateRejectReason | null {
    try { store.saveLayout(scope.host, layout); return null }
    catch {
      const current = inspect()
      if (current.ok) return 'write-failed'
      block(current.reason)
      return 'state-unavailable'
    }
  }
  /** Synchronous and never queued: a snapshot is either committed now or discarded. */
  function saveLayout(owner: string, host: AgentHost, lease: string, version: number, value: AgentLayoutSnapshot): AgentLayoutSaveResult {
    const open = writable(owner, host, lease, version)
    if (!open.ok) return { status: 'rejected', reason: open.reason }
    const { scope } = open
    let snapshot: AgentLayoutSnapshot
    try { snapshot = copy(value) } catch { return invalid() }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || (snapshot.sessions !== undefined && !Array.isArray(snapshot.sessions))) invalid()
    const { sessions, ...fields } = snapshot
    const unavailable = scope.items.filter(item => item.status === 'unavailable')
    const rows: { entry: AgentLayoutSession; item?: Item }[] = []
    for (const row of sessions ?? []) {
      if (row && typeof row === 'object' && 'unavailableItemId' in row) {
        const item = unavailable.find(candidate => candidate.itemId === row.unavailableItemId)
        if (!item || Object.keys(row).length !== 1 || rows.some(other => other.item === item)) invalid()
        rows.push({ entry: item!.entry, item })
      } else {
        const parsed = parseAgentLayout({ sessions: [row] })
        if (!parsed) invalid()
        rows.push({ entry: parsed!.sessions![0] })
      }
    }
    const hidden: Item[] = []
    for (const item of unavailable) {
      if (rows.some(row => row.item === item)) continue
      // The reference is already saved by a tab in this snapshot: do not duplicate it, but keep protecting it.
      if (rows.some(row => sameReference(row.entry.reference, item.entry.reference))) hidden.push(item)
      else rows.push({ entry: item.entry, item })
    }
    const next = parseAgentLayout({ ...fields, ...(sessions !== undefined || rows.length ? { sessions: rows.map(row => row.entry) } : {}) })
    if (!next) return invalid()
    const failed = write(scope, next)
    if (failed) return { status: 'rejected', reason: failed }
    const previous = scope.items.filter(item => item.status === 'restored')
    scope.items = [
      ...rows.map(row => {
        if (row.item) return { ...row.item, stored: true }
        const index = previous.findIndex(item => sameEntry(item.entry, row.entry))
        return index < 0 ? { itemId: id(), entry: copy(row.entry), status: 'restored' as const, stored: true } : { ...previous.splice(index, 1)[0], stored: true }
      }),
      ...hidden.map(item => ({ ...item, stored: false }))
    ]
    scope.version = ++sequence
    changed(scope.key)
    return { status: 'saved', version: scope.version }
  }
  /** The only way to delete a saved tab that could not be restored. */
  function discardUnavailable(owner: string, host: AgentHost, lease: string, version: number, itemId: string): AgentLayoutSaveResult {
    const open = writable(owner, host, lease, version)
    if (!open.ok) return { status: 'rejected', reason: open.reason }
    const { scope, layout } = open
    const item = scope.items.find(value => value.itemId === itemId)
    if (!item || item.status !== 'unavailable' || item.claim !== undefined) return { status: 'rejected', reason: 'not-claimable' }
    if (item.stored) {
      const sessions = [...layout.sessions ?? []], index = sessions.findIndex(entry => sameEntry(entry, item.entry))
      if (index >= 0) {
        sessions.splice(index, 1)
        const failed = write(scope, { ...layout, sessions })
        if (failed) return { status: 'rejected', reason: failed }
      }
    }
    scope.items = scope.items.filter(value => value !== item)
    scope.version = ++sequence
    changed(scope.key)
    return { status: 'saved', version: scope.version }
  }

  /** Window closed, crashed or reloading. Releases only its claims and leases. The scope, its outcomes and its
   * one restore transaction survive for this app run, also after the last window of a remote host closed.
   */
  function release(owner: string): void {
    for (const scope of [...scopes.values()]) {
      if (!scope.owners.delete(owner)) continue
      scope.autosave.delete(owner)
      abandonClaims(scope, owner)
      if (scope.restorer?.owner === owner) {
        holdUnopened(scope)
        scope.restorer = undefined; scope.restore = 'idle'; scope.version = ++sequence
      }
      changed(scope.key)
    }
  }
  /** Explicit forget: drops all in-memory authority and restore history for a host. Does not touch any file. */
  function dropHost(hostId: string): void {
    const key = 'remote:' + hostId
    if (scopes.delete(key)) changed(key)
  }

  /** Check before any destructive history operation. Observational: never initializes or repairs. */
  function availability(): AgentStateAvailability { const current = inspect(); return current.ok ? { ok: true } : { ok: false, reason: current.reason } }
  /** Pure readiness observation: never attaches a window, creates a scope, initializes or changes leases. */
  function isLocalReady(): boolean { return !checking && initialization.kind === 'initialized' && scopes.get('local')?.restore === 'ready' && inspect().ok }
  /** This computer's pins, also what a host serves to its remote windows. Main-only port. */
  const pins = {
    read(): AgentPinsResult { const current = inspect(); return current.ok ? { status: 'ok', pinned: copy(current.state.local.pinned) } : { status: 'unavailable', reason: current.reason } },
    toggle(reference: AgentPersistentReference): AgentPinsResult {
      const current = inspect()
      if (!current.ok) return { status: 'unavailable', reason: current.reason }
      if (!isLocalReady()) return { status: 'unavailable', reason: 'not-ready' }
      try { return { status: 'ok', pinned: store.togglePinned(reference) } }
      catch { const after = inspect(); return { status: 'unavailable', reason: after.ok ? 'write-failed' : after.reason } }
    },
    remove(references: readonly AgentPersistentReference[]): AgentPinsResult {
      const current = inspect()
      if (!current.ok) return { status: 'unavailable', reason: current.reason }
      if (!isLocalReady()) return { status: 'unavailable', reason: 'not-ready' }
      try { store.removePinnedReferences(references); return pins.read() }
      catch { const after = inspect(); return { status: 'unavailable', reason: after.ok ? 'write-failed' : after.reason } }
    }
  }
  /** After a committed history deletion. Pass every reference the owning backend proved equivalent. */
  function removeReferences(host: AgentHost, references: readonly AgentPersistentReference[]): AgentReferenceCleanup {
    const key = agentScopeKey(host)
    let result: { pinsChanged: boolean; layoutChanged: boolean }
    try { result = store.removeReferences(host, references) }
    catch { const current = inspect(); return { status: 'pending', reason: current.ok ? 'write-failed' : current.reason } }
    const scope = scopes.get(key)
    if (scope) {
      const kept = scope.items.filter(item => !references.some(reference => sameReference(reference, item.entry.reference)))
      if (result.layoutChanged || kept.length !== scope.items.length) {
        scope.items = kept; scope.version = ++sequence
        changed(key)
      }
    }
    return { status: 'complete', ...result }
  }
  function onChanged(listener: (key: string | null) => void): () => void { listeners.add(listener); return () => { listeners.delete(listener) } }

  return { prepare, retry, view, skipSources, dismissNotice, beginRestore, claimRestore, reportRestore, completeRestore, acquireAutosave, saveLayout, discardUnavailable, release, dropHost, availability, isLocalReady, pins, removeReferences, onChanged }
}
export type AgentBootstrap = ReturnType<typeof createAgentBootstrap>
