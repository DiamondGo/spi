// Prepared host-side catalog/new-state coordination. No legacy config/path DTO or renderer locator parsing.
import type { AgentBootstrap } from '../config/agentBootstrap'
import type { AgentStateStore } from '../config/agentStateStore'
import type { AgentManager } from './agentManager'
import type { AgentCatalogApi } from './agentApi'
import type { AgentCatalogMutation } from './agentBackend'
import { requireAgentOperation } from './agentBackend'
import { AgentOperationError, type AgentPersistentReference } from '../../shared/agent/types'
import { AGENT_CATALOG_CHANGED, AGENT_PINS_CHANGED, type AgentCatalogChanged, type AgentPinsChanged } from '../../shared/agent/metadata'
import { runAgentOperation, type AgentOperationLease } from './agentOperationLease'

const same = (a: AgentPersistentReference, b: AgentPersistentReference) => a.agentBackendId === b.agentBackendId && a.profileId === b.profileId && a.locator === b.locator
export interface AgentCatalogStateDependencies {
  manager: AgentManager
  bootstrap: AgentBootstrap
  store: AgentStateStore
  hostEpoch: number
  id(): string
  /** Host/local metadata policy is the sole delivery authority; no raw Pi payload enters this port. */
  emit(channel: typeof AGENT_CATALOG_CHANGED | typeof AGENT_PINS_CHANGED, payload: AgentCatalogChanged | AgentPinsChanged): void
}
export function createAgentCatalogState(deps: AgentCatalogStateDependencies): AgentCatalogApi {
  let revision = 0
  const pending = new Map<string, { reference: AgentPersistentReference; references: AgentPersistentReference[] }>()
  function available() {
    if (!deps.bootstrap.availability().ok || deps.manager.isShuttingDown) throw new AgentOperationError('unavailable')
    const state = deps.store.read()
    if (state.status !== 'ready' || !state.state.legacyImport) throw new AgentOperationError('unavailable')
    return state.state.local
  }
  function pins(): readonly AgentPersistentReference[] { return structuredClone(available().pinned) }
  function emitCatalog(value: Omit<AgentCatalogChanged, 'hostEpoch' | 'revision'>): void {
    try { deps.emit(AGENT_CATALOG_CHANGED, { ...value, hostEpoch: deps.hostEpoch, revision: ++revision } as AgentCatalogChanged) } catch { /* Committed effects are not undone by a disconnected observer. */ }
  }
  function emitPins(): void { try { deps.emit(AGENT_PINS_CHANGED, { hostEpoch: deps.hostEpoch, revision: ++revision }) } catch {} }
  async function aliases(reference: AgentPersistentReference, requested: AgentPersistentReference) {
    const local = available(), result = [reference, requested]
    const candidates = [...local.pinned, ...(local.layout.sessions ?? []).flatMap(tab => tab.reference ? [tab.reference] : [])]
    if (candidates.length > 4096) throw new AgentOperationError('unavailable')
    for (const candidate of candidates) {
      if (candidate.agentBackendId !== reference.agentBackendId || candidate.profileId !== reference.profileId) continue
      try { if (same((await deps.manager.catalog.resolve({ host: { kind: 'local' }, reference: candidate })).reference, reference)) result.push(candidate) } catch { /* Unprovable/unrelated references remain untouched. */ }
    }
    return result.filter((value, index) => result.findIndex(other => same(value, other)) === index)
  }
  async function mutate<T>(reference: AgentPersistentReference, operation: 'historyRename' | 'historyDelete' | 'history', lease: AgentOperationLease, action: (port: AgentCatalogMutation) => Promise<T>): Promise<T> {
    available(); lease.assertCurrent()
    const canonical = (await deps.manager.catalog.resolve({ host: { kind: 'local' }, reference })).reference
    lease.assertCurrent(); available()
    const backend = deps.manager.listBackends().find(item => item.agentBackendId === canonical.agentBackendId)
    if (!backend?.catalog?.mutate) throw new AgentOperationError('unsupported')
    requireAgentOperation(backend.capabilities.optional[operation], true, backend.operationScopes?.[operation])
    return runAgentOperation(lease, () => backend.catalog!.mutate!(canonical, async port => {
      if (!same(port.reference, canonical)) throw new AgentOperationError('conflict')
      available(); lease.assertCurrent(); return action(port)
    }))
  }
  function cleanup(cleanupId: string, lease: AgentOperationLease) {
    lease.assertCurrent()
    const receipt = pending.get(cleanupId)
    if (!receipt) throw new AgentOperationError('invalid-request')
    const result = deps.bootstrap.removeReferences({ kind: 'local' }, receipt.references)
    if (result.status === 'pending') return { reference: receipt.reference, cleanup: 'pending' as const, cleanupId }
    pending.delete(cleanupId); if (result.pinsChanged) emitPins()
    return { reference: receipt.reference, cleanup: 'complete' as const }
  }
  return {
    pins,
    async togglePin(reference, lease) {
      lease.assertCurrent()
      // Removing an exact stale shortcut must remain possible without reopening its missing history.
      if (!deps.bootstrap.isLocalReady()) throw new AgentOperationError('unavailable')
      const existing = pins().find(value => same(value, reference))
      if (existing) { const result = deps.bootstrap.pins.toggle(existing); if (result.status !== 'ok') throw new AgentOperationError('unavailable'); emitPins(); return result.pinned }
      return mutate(reference, 'history', lease, async port => {
        const equivalent = await aliases(port.reference, reference), stored = pins().filter(pin => equivalent.some(value => same(pin, value)))
        lease.assertCurrent()
        if (stored.length) { const result = deps.bootstrap.pins.remove(stored); if (result.status !== 'ok') throw new AgentOperationError('unavailable') }
        else { const result = deps.bootstrap.pins.toggle(port.reference); if (result.status !== 'ok') throw new AgentOperationError('unavailable') }
        emitPins(); return pins()
      })
    },
    async liveRenamed(reference, name) {
      // The live write already committed; metadata publication must survive caller/state loss.
      let affectedReferences = [reference]
      try { affectedReferences = await aliases(reference, reference) } catch { /* Still publish the proven live identity. */ }
      emitCatalog({ kind: 'renamed', reference, displayName: name, affectedReferences } as Omit<AgentCatalogChanged, 'hostEpoch' | 'revision'>)
    },
    async rename(reference, name, lease) {
      if (!name.trim() || name.length > 1000 || name.includes('\0')) throw new AgentOperationError('invalid-request')
      name = name.trim() // Same normalization as the live manager rename, including the published display name.
      await mutate(reference, 'historyRename', lease, async port => {
        const affectedReferences = await aliases(port.reference, reference)
        available(); lease.assertCurrent(); await port.rename(name)
        emitCatalog({ kind: 'renamed', reference: port.reference, displayName: name, affectedReferences } as Omit<AgentCatalogChanged, 'hostEpoch' | 'revision'>)
      })
    },
    async delete(reference, lease) {
      return mutate(reference, 'historyDelete', lease, async port => {
        const affectedReferences = await aliases(port.reference, reference)
        available(); lease.assertCurrent(); await port.delete()
        const result = deps.bootstrap.removeReferences({ kind: 'local' }, affectedReferences)
        const value = { reference: port.reference, cleanup: result.status === 'complete' ? 'complete' as const : 'pending' as const }
        let cleanupId: string | undefined
        if (result.status === 'pending') {
          cleanupId = deps.id()
          if (pending.size >= 256) pending.delete(pending.keys().next().value!)
          pending.set(cleanupId, { reference: port.reference, references: affectedReferences })
        } else if (result.pinsChanged) emitPins()
        emitCatalog({ kind: 'deleted', reference: port.reference, affectedReferences, cleanup: value.cleanup } as Omit<AgentCatalogChanged, 'hostEpoch' | 'revision'>)
        return { ...value, ...(cleanupId ? { cleanupId } : {}) }
      })
    },
    cleanupDeleted: cleanup
  }
}
