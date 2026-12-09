import { AgentOperationError, isAgentBackendId, isAgentProfileId, type AgentHost, type AgentPersistentReference } from '../../shared/agent/types'
import type { AgentBackendDefinition, AgentHistoryEntry, AgentHistoryQuery } from './agentBackend'

export interface AgentCatalogAddress { host: AgentHost; reference: AgentPersistentReference }
export interface AgentCatalogEntry extends AgentHistoryEntry { host: AgentHost }
export interface AgentCatalogQuery extends AgentHistoryQuery { agentBackendId?: string; profileId?: string }
function host(value: AgentHost): AgentHost {
  if (value?.kind === 'local') return { kind: 'local' }
  if (value?.kind === 'remote' && typeof value.hostId === 'string' && value.hostId) return { kind: 'remote', hostId: value.hostId }
  throw new AgentOperationError('invalid-request')
}
function equalHost(a: AgentHost, b: AgentHost): boolean { return a.kind === b.kind && (a.kind === 'local' || (b.kind === 'remote' && a.hostId === b.hostId)) }
function reference(value: AgentPersistentReference): AgentPersistentReference {
  if (!value || !isAgentBackendId(value.agentBackendId) || !isAgentProfileId(value.profileId) || typeof value.locator !== 'string' || !value.locator) throw new AgentOperationError('invalid-request')
  return { agentBackendId: value.agentBackendId, profileId: value.profileId, locator: value.locator }
}
/** Host-bound semantic catalog. No fs/path imports, locator interpretation, native RPC or backend loader.
 * A remote host uses its OWN registry/catalog; this class is not a client-side route around v2/v3 policy.
 */
export class AgentCatalog {
  private readonly owner: AgentHost
  constructor(owner: AgentHost, private readonly definitions: () => readonly AgentBackendDefinition[]) { this.owner = host(owner) }
  private async invoke<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() }
    catch (error) { throw error instanceof AgentOperationError ? error : new AgentOperationError('unavailable') }
  }
  async list(query: AgentCatalogQuery = {}): Promise<readonly AgentCatalogEntry[]> {
    if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['agentBackendId', 'profileId', 'cwd', 'limit'].includes(key)) ||
      (query.agentBackendId !== undefined && !isAgentBackendId(query.agentBackendId)) || (query.profileId !== undefined && !isAgentProfileId(query.profileId)) ||
      (query.cwd !== undefined && (typeof query.cwd !== 'string' || !query.cwd)) || (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 0 || query.limit > 1000))) throw new AgentOperationError('invalid-request')
    const definitions = this.definitions().filter(item => query.agentBackendId === undefined || item.agentBackendId === query.agentBackendId)
    if (query.agentBackendId !== undefined && !definitions.length) throw new AgentOperationError('invalid-request')
    const result: AgentCatalogEntry[] = []; let matchedProfile = query.profileId === undefined
    for (const definition of definitions) for (const profile of definition.profiles) {
      if (query.profileId !== undefined && query.profileId !== profile.id) continue
      matchedProfile = true
      if (!definition.catalog) continue
      const entries = await this.invoke(() => definition.catalog!.list(profile.id, { cwd: query.cwd, limit: query.limit ?? 50 }))
      if (!Array.isArray(entries)) throw new AgentOperationError('invalid-request')
      for (const value of entries) {
        const saved = reference(value?.reference)
        if (saved.agentBackendId !== definition.agentBackendId || saved.profileId !== profile.id) throw new AgentOperationError('invalid-request')
        if ((value.label !== undefined && typeof value.label !== 'string') || (value.cwd !== undefined && typeof value.cwd !== 'string') || (value.updatedAt !== undefined && (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)))) throw new AgentOperationError('invalid-request')
        result.push({ host: host(this.owner), reference: saved, ...(value.label !== undefined ? { label: value.label } : {}), ...(value.cwd !== undefined ? { cwd: value.cwd } : {}), ...(value.updatedAt !== undefined ? { updatedAt: value.updatedAt } : {}) })
      }
    }
    if (!matchedProfile) throw new AgentOperationError('invalid-request')
    this.definitions() // Revalidate the host/manager lifetime after all awaited reads.
    return result.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, query.limit ?? 50)
  }
  private target(address: AgentCatalogAddress) {
    if (!address || !equalHost(this.owner, host(address.host))) throw new AgentOperationError('invalid-request')
    const saved = reference(address.reference), definition = this.definitions().find(item => item.agentBackendId === saved.agentBackendId)
    if (!definition || !definition.profiles.some(profile => profile.id === saved.profileId)) throw new AgentOperationError('invalid-request')
    if (!definition.catalog) throw new AgentOperationError('unsupported')
    return { saved, catalog: definition.catalog }
  }
  async resolve(address: AgentCatalogAddress): Promise<AgentCatalogAddress> {
    const { saved, catalog } = this.target(address)
    if (!catalog.resolve) throw new AgentOperationError('unsupported')
    const normalized = reference(await this.invoke(() => catalog.resolve!(saved)))
    if (normalized.agentBackendId !== saved.agentBackendId || normalized.profileId !== saved.profileId) throw new AgentOperationError('invalid-request')
    return { host: host(this.owner), reference: normalized }
  }
  async rename(address: AgentCatalogAddress, name: string): Promise<void> {
    const { saved, catalog } = this.target(address)
    if (typeof name !== 'string') throw new AgentOperationError('invalid-request')
    if (!catalog.rename) throw new AgentOperationError('unsupported')
    await this.invoke(() => catalog.rename!(saved, name))
  }
  async delete(address: AgentCatalogAddress): Promise<void> {
    const { saved, catalog } = this.target(address)
    if (!catalog.delete) throw new AgentOperationError('unsupported')
    await this.invoke(() => catalog.delete!(saved))
  }
}
