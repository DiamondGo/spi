import type { AgentSessionEvent, AgentSessionSnapshot, AgentSyncReason, AgentSynchronization } from './events'
import type { AgentSessionIdentity } from './types'
import { applyContent, contentSnapshot, cumulativeTool, replaceContent } from './reducer'
import { validateAgentInteraction } from './interactions'
import { AgentEventBuffer } from './eventBuffer'

const counter = (n: number) => Number.isSafeInteger(n) && n >= 0
/** Transitively immutable sharing; old content subtrees are visited once, not on each metadata delta. */
function freezeView<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value) || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value)) freezeView(child, seen)
  Object.freeze(value)
  return value
}
/** Coalesce ONLY adjacent cumulative running snapshots of the very same tool and owner. */
export function coalesceProgress(previous: AgentSessionEvent, next: AgentSessionEvent): AgentSessionEvent | undefined {
  if (previous.agentBackendId !== next.agentBackendId || previous.profileId !== next.profileId || previous.sessionId !== next.sessionId || previous.generation !== next.generation || previous.revision !== next.previousRevision) return
  if (previous.automation || previous.synchronization || next.automation || next.synchronization) return
  if (previous.change.type !== 'tool' || next.change.type !== 'tool' || !cumulativeTool(previous.change) || !cumulativeTool(next.change)) return
  if (previous.change.type !== 'tool' || next.change.type !== 'tool' || previous.change.tool.id !== next.change.tool.id || previous.change.tool.messageId !== next.change.tool.messageId || previous.change.tool.blockId !== next.change.tool.blockId) return
  return structuredClone({ ...next, previousRevision: previous.previousRevision, coalesced: 'tool-progress' as const })
}
/** Transport-neutral read replica. It has no write port and can never replay an operation. */
export class AgentSessionReplica {
  private view?: AgentSessionSnapshot
  private readonly pending: AgentEventBuffer<AgentSessionEvent>
  private lost = new Map<number, number>()
  private epoch = 0
  private flight?: { epoch: number; promise: Promise<boolean> }
  private sync: AgentSynchronization = { status: 'resync-required', reason: 'initializing' }
  constructor(private identity: AgentSessionIdentity, limits = { events: 256, bytes: 2 * 1024 * 1024 }) {
    if (!Number.isSafeInteger(limits.events) || limits.events < 1 || !Number.isSafeInteger(limits.bytes) || limits.bytes < 1) throw new Error('Invalid replica limits')
    this.pending = new AgentEventBuffer(limits.events, limits.bytes)
  }
  get synchronization(): AgentSynchronization { return structuredClone(this.sync) }
  snapshot(): AgentSessionSnapshot | undefined { return this.view ? structuredClone({ ...this.view, synchronization: this.sync, automation: { ...this.view.automation, effective: this.sync.status === 'ready' && this.view.automation.effective } }) : undefined }
  /** Read-only presentation path. snapshot() remains a defensive copy for mutable consumers. */
  current(): AgentSessionSnapshot | undefined {
    return this.view ? freezeView({ ...this.view, synchronization: this.sync, automation: { ...this.view.automation, effective: this.sync.status === 'ready' && this.view.automation.effective } }) : undefined
  }
  private invalidate(reason: AgentSyncReason): void { this.sync = { status: 'resync-required', reason } }
  disconnect(): void { this.epoch++; this.invalidate('disconnected') }
  beginSnapshot(): number { return ++this.epoch }
  private matches(value: AgentSessionIdentity): boolean { return value.sessionId === this.identity.sessionId && value.agentBackendId === this.identity.agentBackendId && value.profileId === this.identity.profileId }
  private validated(snapshot: AgentSessionSnapshot): AgentSessionSnapshot {
    if (!this.matches(snapshot.identity) || !counter(snapshot.generation) || snapshot.generation < 1 || !counter(snapshot.revision)) throw new Error('Invalid snapshot')
    const content = replaceContent(snapshot.messages, snapshot.tools)
    for (const interaction of snapshot.interactions) validateAgentInteraction(interaction)
    return structuredClone({ ...snapshot, ...contentSnapshot(content) })
  }
  private apply(event: AgentSessionEvent): boolean {
    const view = this.view!
    if (event.generation !== view.generation) { this.invalidate('conflict'); return false }
    if (event.revision <= view.revision) return true
    if (event.previousRevision !== view.revision || event.revision > view.revision + 1 && !(event.coalesced === 'tool-progress' && !event.automation && !event.synchronization && event.change.type === 'tool' && cumulativeTool(event.change))) { this.invalidate('gap'); return false }
    const change = event.change
    if (change.type === 'snapshot') {
      if (change.snapshot.generation !== event.generation || change.snapshot.revision !== event.revision) throw new Error('Invalid snapshot event')
      const next = this.validated(change.snapshot)
      if (event.automation) next.automation = event.automation
      if (event.synchronization) next.synchronization = event.synchronization
      this.view = next; this.sync = next.synchronization; return true
    }
    const next = { ...view }
    if (change.type === 'invalidated') next.synchronization = { status: 'resync-required', reason: 'history-changed' }
    else if (change.type === 'state') next.state = { ...change.state, lifecycle: next.state.lifecycle }
    else if (change.type === 'lifecycle') next.state = { ...next.state, lifecycle: change.lifecycle }
    else if (change.type === 'capabilities') next.capabilities = change.capabilities
    else if (change.type === 'identity') { if (!this.matches(change.identity)) throw new Error('Invalid identity'); next.identity = change.identity }
    else if (change.type === 'queue') next.queue = change.queue
    else if (change.type === 'automation') next.automation = change.automation
    else if (change.type === 'synchronization') next.synchronization = change.synchronization
    else if (change.type === 'interaction') { validateAgentInteraction(change.interaction); next.interactions = next.interactions.filter(item => item.id !== change.interaction.id); if (change.interaction.status === 'pending') next.interactions = [...next.interactions, change.interaction] }
    else if (change.type === 'notification') next.notifications = [...next.notifications.filter(item => item.id !== change.notification.id), change.notification].slice(-128)
    else if (change.type !== 'interaction-result') { const content = { messages: new Map(next.messages.map(item => [item.id, item])), tools: new Map(next.tools.map(item => [item.id, item])) }; if (applyContent(content, change)) Object.assign(next, { messages: [...content.messages.values()], tools: [...content.tools.values()] }) }
    if (event.automation) next.automation = event.automation
    if (event.synchronization) next.synchronization = event.synchronization
    next.revision = event.revision; this.view = next; this.sync = next.synchronization; return true
  }
  receive(event: AgentSessionEvent): void {
    if (event.agentBackendId !== this.identity.agentBackendId || event.profileId !== this.identity.profileId || event.sessionId !== this.identity.sessionId || this.view && event.generation < this.view.generation) return
    try {
      if (!counter(event.generation) || event.generation < 1 || !counter(event.revision) || !counter(event.previousRevision) || event.revision <= event.previousRevision) throw new Error('Invalid cursor')
      event = structuredClone(event)
      for (const dropped of this.pending.push(event)) this.lost.set(dropped.generation, Math.max(this.lost.get(dropped.generation) ?? 0, dropped.revision))
      if (this.lost.size > 2) { const generations = [...this.lost.keys()].sort((a, b) => a - b); while (generations.length > 2) this.lost.delete(generations.shift()!) }
      const disconnectedMetadata = this.sync.status === 'resync-required' && (this.sync.reason === 'disconnected' || this.sync.reason === 'conflict') &&
        ['state', 'queue', 'capabilities', 'identity', 'automation', 'synchronization', 'lifecycle', 'interaction-result', 'diagnostic'].includes(event.change.type)
      // Contiguous metadata may update health while transcript reads are unavailable. apply() still
      // enforces generation/revision and preserves resync-required; content never crosses this gate.
      if (this.view && (this.sync.status === 'ready' || disconnectedMetadata)) {
        const pendingSync = this.sync
        if (this.apply(event) && disconnectedMetadata && this.sync.status !== 'resync-required') {
          this.sync = pendingSync; this.view!.synchronization = pendingSync
        }
      }
    } catch { this.invalidate('malformed') }
  }
  install(snapshot: AgentSessionSnapshot, lease: number): boolean {
    if (lease !== this.epoch) return false
    try {
      if (this.view && snapshot.generation < this.view.generation) return false
      if (this.view && this.sync.status === 'ready' && snapshot.generation === this.view.generation && snapshot.revision < this.view.revision) return false
      this.view = this.validated(snapshot); this.sync = this.view.synchronization
      if (snapshot.revision < (this.lost.get(snapshot.generation) ?? 0)) { this.invalidate('overflow'); return false }
      const pending = this.pending.values().filter(event => event.generation >= snapshot.generation && (event.generation > snapshot.generation || event.revision > snapshot.revision))
      for (const event of pending) if (!this.apply(event)) return false
      this.pending.retain(event => event.generation >= snapshot.generation)
      return this.sync.status === 'ready'
    } catch { this.invalidate('conflict'); return false }
  }
  /** Gap repair from host-retained events. Only a chain contiguous from the current view (plus anything
   * buffered after it) restores readiness; anything else leaves the replica resync-required. */
  replay(events: readonly AgentSessionEvent[]): boolean {
    if (!this.view || this.sync.status !== 'resync-required' || this.sync.reason !== 'gap') return false
    try {
      const generation = this.view.generation, byRevision = new Map<number, AgentSessionEvent>()
      for (const event of [...events.map(event => structuredClone(event)), ...this.pending.values()]) {
        if (!this.matches(event) || event.generation !== generation || event.revision <= this.view.revision || !counter(event.previousRevision) || event.revision <= event.previousRevision) continue
        if (!byRevision.has(event.revision)) byRevision.set(event.revision, event)
      }
      const chain = [...byRevision.values()].sort((a, b) => a.revision - b.revision)
      if (!chain.length) return false
      for (const event of chain) if (event.revision > this.view.revision && !this.apply(event)) return false
      return this.synchronization.status === 'ready' // apply() replaced this.sync; avoid the guard's narrowing.
    } catch { this.invalidate('malformed'); return false }
  }
  /** Exactly one read attempt per explicit resync. Failed/invalidated reads never trigger writes or retries. */
  resync(readSnapshot: () => Promise<AgentSessionSnapshot>): Promise<boolean> {
    if (this.flight?.epoch === this.epoch) return this.flight.promise
    const epoch = this.beginSnapshot()
    const promise = Promise.resolve().then(readSnapshot).then(snapshot => this.install(snapshot, epoch), () => { if (epoch === this.epoch) this.invalidate('conflict'); return false }).finally(() => { if (this.flight?.epoch === epoch) this.flight = undefined })
    this.flight = { epoch, promise }; return promise
  }
}
