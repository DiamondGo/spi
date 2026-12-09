import type { AgentBackendChange, AgentBackendEvent, AgentBackendSnapshot, AgentSessionSnapshot, AgentSessionEvent, AgentSessionChange, AgentSynchronization, AgentSyncReason } from '../../shared/agent/events'
import type { AgentCapabilities, AgentGateDecision, AgentLifecycle, AgentQueueSnapshot, AgentSessionIdentity } from '../../shared/agent/types'
import { AgentOperationError } from '../../shared/agent/types'
import { validateAgentInteraction } from '../../shared/agent/interactions'
import { applyContent, contentSnapshot, cumulativeTool, replaceContent } from '../../shared/agent/reducer'
import { coalesceProgress } from '../../shared/agent/synchronization'
import { AgentEventBuffer } from '../../shared/agent/eventBuffer'

export interface ProjectionLimits { events?: number; bytes?: number }
export type AutomationEligibility = (capabilities: AgentCapabilities) => AgentGateDecision
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
/** Main-process materialized owner view. No transport, filesystem, native queue writer or timers. */
export class SessionProjection {
  private view: AgentSessionSnapshot
  private backendSequence = 0
  private backendFloor = 0
  private readonly backendEvents: AgentEventBuffer<AgentBackendEvent>
  private readonly replay: AgentEventBuffer<AgentSessionEvent>
  private replayFloor = 0
  private listeners = new Set<(event: AgentSessionEvent) => void>()
  private dispatch: AgentSessionEvent[] = []
  private notifying = false
  constructor(identity: AgentSessionIdentity, cwd: string, generation: number, capabilities: AgentCapabilities, private eligibility?: AutomationEligibility, limits: ProjectionLimits = {}) {
    const count = limits.events ?? 256, bytes = limits.bytes ?? 2 * 1024 * 1024
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(bytes) || bytes < 1 || !counter(generation) || generation < 1) throw new AgentOperationError('invalid-request')
    this.backendEvents = new AgentEventBuffer(count, bytes)
    this.replay = new AgentEventBuffer(count, bytes, coalesceProgress)
    this.view = { identity: structuredClone(identity), cwd, generation, revision: 0,
      state: { lifecycle: 'opening', ready: false, execution: 'idle', compaction: { status: 'unknown' }, transport: { status: 'connecting' }, options: [] },
      capabilities: structuredClone(capabilities), messages: [], tools: [], interactions: [], notifications: [], queue: { version: 0, paused: false, items: [] },
      automation: { enabled: false, available: false, effective: false }, synchronization: { status: 'resync-required', reason: 'initializing' } }
    this.automation()
  }
  binding(): import('../../shared/agent/api').AgentSessionBinding { return { sessionId: this.view.identity.sessionId, generation: this.view.generation, identity: structuredClone(this.view.identity), cwd: this.view.cwd } }
  interaction(id: string) { const request = this.view.interactions.find(item => item.id === id); return request ? structuredClone(request) : undefined }
  snapshot(): AgentSessionSnapshot { return structuredClone(this.view) }
  subscribe(listener: (event: AgentSessionEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private automation(): void {
    let decision: AgentGateDecision = { allowed: false, reason: 'unsupported' }
    try { decision = this.eligibility?.(structuredClone(this.view.capabilities)) ?? decision } catch { decision = { allowed: false, reason: 'unknown-safety' } }
    this.view.automation = { enabled: this.view.automation.enabled, available: decision.allowed,
      effective: this.view.automation.enabled && decision.allowed && this.view.synchronization.status === 'ready' && this.view.state.lifecycle === 'open' && this.view.state.ready && this.view.state.transport.status === 'healthy',
      ...(!decision.allowed ? { reason: decision.reason === 'unsupported' ? 'unsupported' as const : 'unknown-safety' as const } : {}) }
  }
  private emit(change: AgentSessionChange, metadata: Pick<AgentSessionEvent, 'automation' | 'synchronization'> = {}): void {
    const previousRevision = this.view.revision++
    const event: AgentSessionEvent = { agentBackendId: this.view.identity.agentBackendId, profileId: this.view.identity.profileId, sessionId: this.view.identity.sessionId, generation: this.view.generation, previousRevision, revision: this.view.revision, change: structuredClone(change), ...structuredClone(metadata) }
    if (event.change.type === 'snapshot') event.change.snapshot.revision = event.revision
    for (const dropped of this.replay.push(event)) this.replayFloor = dropped.revision
    this.dispatch.push(event)
    if (this.notifying) return
    this.notifying = true
    try { while (this.dispatch.length) { const next = this.dispatch.shift()!; for (const listener of [...this.listeners]) { try { listener(structuredClone(next)) } catch { /* Isolated consumer. */ } } } }
    finally { this.notifying = false }
  }
  /** Complete views are reserved for authoritative history replacement/resynchronization. */
  private publishSnapshot(): void { this.automation(); this.emit({ type: 'snapshot', snapshot: this.snapshot() }) }
  private publishMetadata(change: AgentSessionChange, synchronization?: AgentSynchronization): void {
    this.automation()
    this.emit(change, { automation: this.view.automation, ...(synchronization ? { synchronization } : {}) })
  }
  invalidate(reason: AgentSyncReason): void {
    const synchronization: AgentSynchronization = { status: 'resync-required', reason }
    if (same(synchronization, this.view.synchronization)) return
    this.view.synchronization = synchronization; this.publishMetadata({ type: 'synchronization', synchronization })
  }
  lifecycle(lifecycle: AgentLifecycle): void { if (lifecycle !== this.view.state.lifecycle) { this.view.state = { ...this.view.state, lifecycle }; this.publishMetadata({ type: 'lifecycle', lifecycle }) } }
  setAutomation(enabled: boolean): void {
    if (this.view.automation.enabled !== enabled) { this.view.automation.enabled = enabled; this.automation(); this.emit({ type: 'automation', automation: this.view.automation }) }
  }
  queue(queue: AgentQueueSnapshot): void {
    if (!counter(queue.version) || queue.version < this.view.queue.version) return
    if (queue.version === this.view.queue.version && !same(queue, this.view.queue)) { this.invalidate('conflict'); return }
    if (same(queue, this.view.queue)) return
    this.view.queue = structuredClone(queue); this.emit({ type: 'queue', queue: this.view.queue })
  }
  private identity(identity: AgentSessionIdentity): void {
    const current = this.view.identity
    if (identity.sessionId !== current.sessionId || identity.agentBackendId !== current.agentBackendId || identity.profileId !== current.profileId || identity.reference && (identity.reference.agentBackendId !== current.agentBackendId || identity.reference.profileId !== current.profileId)) throw new AgentOperationError('conflict')
  }
  private apply(view: AgentSessionSnapshot, change: AgentBackendChange): void {
    if (change.type === 'context') {
      const snapshot = change.snapshot
      this.identity(snapshot.identity)
      const content = replaceContent(snapshot.messages, snapshot.tools), ids = new Set<string>()
      for (const interaction of snapshot.interactions) { validateAgentInteraction(interaction); if (interaction.status !== 'pending' || ids.has(interaction.id)) throw new AgentOperationError('conflict'); ids.add(interaction.id) }
      Object.assign(view, contentSnapshot(content), { identity: structuredClone(snapshot.identity), capabilities: structuredClone(snapshot.capabilities),
        state: { ...structuredClone(snapshot.state), lifecycle: view.state.lifecycle }, interactions: structuredClone(snapshot.interactions),
        ...(snapshot.cwd !== undefined ? { cwd: snapshot.cwd } : {}), synchronization: { status: 'ready' } })
    }
    else if (change.type === 'invalidated') view.synchronization = { status: 'resync-required', reason: 'history-changed' }
    else if (change.type === 'identity') { this.identity(change.identity); view.identity = structuredClone(change.identity) }
    else if (change.type === 'state') view.state = { ...structuredClone(change.state), lifecycle: view.state.lifecycle }
    else if (change.type === 'capabilities') view.capabilities = structuredClone(change.capabilities)
    else if (change.type === 'interaction') {
      validateAgentInteraction(change.interaction)
      view.interactions = view.interactions.filter(item => item.id !== change.interaction.id)
      if (change.interaction.status === 'pending') view.interactions = [...view.interactions, structuredClone(change.interaction)]
    } else if (change.type === 'notification') {
      view.notifications = [...view.notifications.filter(item => item.id !== change.notification.id), structuredClone(change.notification)].slice(-128)
    } else if (change.type === 'interaction-result' || change.type === 'diagnostic') {
      return
    } else {
      const content = { messages: new Map(view.messages.map(item => [item.id, item])), tools: new Map(view.tools.map(item => [item.id, item])) }
      if (applyContent(content, change)) {
        Object.assign(view, { messages: [...content.messages.values()], tools: [...content.tools.values()] })
        if (change.type === 'history' && view.synchronization.status === 'resync-required' && view.synchronization.reason === 'history-changed') view.synchronization = { status: 'ready' }
      }
    }
  }
  receive(event: AgentBackendEvent): void {
    try {
      if (!counter(event.sequence) || event.sequence < 1) { this.invalidate('malformed'); return }
      if (event.sequence <= this.backendSequence) return
      const covered = event.change.type === 'context' || event.sequence === this.backendSequence + 1 || event.previousSequence === this.backendSequence && event.coalesced === 'tool-progress' && cumulativeTool(event.change)
      this.backendSequence = event.sequence
      for (const dropped of this.backendEvents.push(structuredClone(event))) this.backendFloor = dropped.sequence
      if (!covered) { this.invalidate('gap'); return }
      const healthReturned = this.view.synchronization.status === 'resync-required' && this.view.synchronization.reason === 'disconnected' && event.change.type === 'state'
      // Keep current owner health (including unresponsive -> exited) observable while disconnected.
      // Never accept history/progress here; only a proven snapshot repairs synchronization.
      if (event.change.type !== 'context' && this.view.synchronization.status !== 'ready' && this.view.synchronization.reason !== 'initializing' && !(this.view.synchronization.reason === 'history-changed' && event.change.type === 'history') && !healthReturned) return
      const candidate = { ...this.view }; this.apply(candidate, event.change); this.view = candidate
      if (event.change.type === 'diagnostic' && event.change.category === 'malformed-event') { this.invalidate('malformed'); return }
      if (event.change.type === 'state' && ['recovering', 'exited', 'unresponsive'].includes(event.change.state.transport.status)) {
        this.view.synchronization = { status: 'resync-required', reason: 'disconnected' }
        this.publishMetadata(event.change, this.view.synchronization); return
      }
      // Small metadata events carry dependent automation in the SAME revision. Never
      // retransmit history on state/model/retry/queue/lifecycle or capability updates.
      if (event.change.type === 'history' || event.change.type === 'context') this.publishSnapshot()
      else if (event.change.type === 'invalidated') this.publishMetadata({ type: 'synchronization', synchronization: this.view.synchronization })
      else if (event.change.type === 'state' || event.change.type === 'capabilities' || event.change.type === 'identity') this.publishMetadata(event.change, this.view.synchronization.status === 'resync-required' ? this.view.synchronization : undefined)
      else {
        const change = event.change
        if (change.type === 'message') this.emit({ type: 'message', operation: 'replace', message: candidate.messages.find(item => item.id === change.message.id)! })
        else if (change.type === 'tool') this.emit({ type: 'tool', operation: 'replace', tool: candidate.tools.find(item => item.id === change.tool.id)! })
        else this.emit(change)
      }
    } catch { this.invalidate('malformed') }
  }
  synchronize(snapshot: AgentBackendSnapshot): AgentSessionSnapshot {
    try {
      this.identity(snapshot.identity)
      if (!counter(snapshot.sequence) || snapshot.sequence < this.backendFloor) throw new AgentOperationError('conflict')
      const candidate = this.snapshot(), content = replaceContent(snapshot.messages, snapshot.tools)
      Object.assign(candidate, contentSnapshot(content), { identity: structuredClone(snapshot.identity), capabilities: structuredClone(snapshot.capabilities),
        ...(snapshot.cwd !== undefined ? { cwd: snapshot.cwd } : {}), state: { ...structuredClone(snapshot.state), lifecycle: candidate.state.lifecycle }, interactions: structuredClone(snapshot.interactions), synchronization: { status: 'ready' } })
      const ids = new Set<string>()
      for (const interaction of candidate.interactions) { validateAgentInteraction(interaction); if (interaction.status !== 'pending' || ids.has(interaction.id)) throw new AgentOperationError('conflict'); ids.add(interaction.id) }
      let sequence = snapshot.sequence
      for (const event of this.backendEvents.values().filter(item => item.sequence > sequence)) {
        if (event.change.type !== 'context' && event.sequence !== sequence + 1 && !(event.previousSequence === sequence && event.coalesced === 'tool-progress' && cumulativeTool(event.change))) throw new AgentOperationError('conflict')
        this.apply(candidate, event.change); sequence = event.sequence
      }
      if (sequence < this.backendSequence) throw new AgentOperationError('conflict')
      this.backendSequence = sequence
      if (['recovering', 'exited', 'unresponsive'].includes(candidate.state.transport.status)) candidate.synchronization = { status: 'resync-required', reason: 'disconnected' }
      const before = this.snapshot(); this.view = candidate; this.automation()
      if (!same(before, this.view)) this.publishSnapshot()
      return this.snapshot()
    } catch { this.invalidate(snapshot.sequence < this.backendFloor ? 'overflow' : 'conflict'); throw new AgentOperationError('conflict') }
  }
  eventsSince(generation: number, revision: number): { events: AgentSessionEvent[] } | { resync: AgentSyncReason } {
    if (generation !== this.view.generation || !counter(revision) || revision > this.view.revision) return { resync: 'conflict' }
    if (revision < this.replayFloor) return { resync: 'overflow' }
    return { events: structuredClone(this.replay.values().filter(event => event.revision > revision).map(event => event.previousRevision < revision && event.coalesced === 'tool-progress' ? { ...event, previousRevision: revision } : event)) }
  }
}
