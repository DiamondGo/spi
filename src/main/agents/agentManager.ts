import { AgentOperationError, type AgentImage, type AgentMessageSubmission, type AgentOptionValue, type AgentUnprotectedExecutionAcknowledgement } from '../../shared/agent/types'
import type { AgentInteraction } from '../../shared/agent/interactions'
import { AgentLifecycle } from './agentLifecycle'
import { AgentCompaction } from './agentCompaction'
import { InteractionManager, type InteractionDependencies, type InteractionFactory, type InteractionOwner } from './interactionManager'
import { autoToolAnswer, canEnableYolo, capabilityExecutionAdmission, inspectExecutionProtection, type AgentCapabilityContext, type AgentCapabilityPolicies, type AgentExecutionAdmission } from './executionCapabilities'
import type { AgentBackendDefinition, AgentBackendSession, AgentBackendSessionContext, AgentBackendManagement } from './agentBackend'
import type { AgentBindingReplaced, AgentHealth, AgentManagementMode, AgentOpenRequest, AgentSessionBinding, AgentSessionTarget } from '../../shared/agent/api'
import { runAgentOperation, runAgentBackground, type AgentOperationLease } from './agentOperationLease'
import type { AgentSessionEvent } from '../../shared/agent/events'
import { SessionProjection, type AutomationEligibility } from './sessionProjection'
import { AgentBackendRegistry } from './agentBackendRegistry'
import { AgentCatalog } from './agentCatalog'
import { agentSafetyDecisions, type AgentExecutionFactsReader, type AgentNativeExecutionRequest, type AgentSafetyDecisions } from './agentSafety'

import { MessageQueue, type AgentOutboxDependencies, type AgentOutboxFactory } from './messageQueue'
import { agentOperationPolicies, type AgentOperationPolicies, type AgentOperationFacts, type AgentUiOperationFacts, type AgentCompactionFacts } from './agentOperationPolicies'

export type AgentDeliveryMode = 'normal' | 'steer' | 'follow-up'
/** Transitional semantic write port, NOT the public IPC/backend session contract.
 * Native receipts remain opaque here; adapters retain their precise result types at binding time.
 * Policies, outbox, interaction arbitration and lifecycle/compaction coordination are manager-owned.
 * Native facts/transport/receipts stay in the adapter; this compatibility port is not public IPC.
 */
export interface AgentManagedOperations {
  open(cwd: string, locator?: string, requestedId?: string): Promise<{ sessionId: string }>
  close(id: string): Promise<void>
  closeAndWait(id: string): Promise<void>
  /** Freeze execution/replies synchronously before returning any asynchronous cleanup. */
  shutdown(): void | Promise<void>
  checkHealth(id: string): Promise<unknown>
  recover(id: string, committed?: () => void): Promise<unknown>
  /** Legacy immediate delivery has DIFFERENT admission rules from enqueue/direct backend delivery. */
  legacyPrompt(id: string, text: string, mode: AgentDeliveryMode, images?: AgentImage[]): Promise<void>
  deliver(id: string, text: string, mode: AgentDeliveryMode, images: AgentImage[]): Promise<unknown>
  stop(id: string): Promise<unknown>
  cancel(id: string): Promise<unknown>
  submitMessage(id: string, message: AgentMessageSubmission): Promise<{ id: string }>
  editPendingMessage(id: string, messageId: string, revision: number): void
  updatePendingMessage(id: string, messageId: string, revision: number, text: string, images: AgentImage[]): void
  finishEditingMessage(id: string, messageId: string, revision: number): void
  cancelPendingMessage(id: string, messageId: string, revision: number): void
  resumePendingMessages(id: string): void
  renameSession(id: string, name: string): Promise<void>
  deleteHistory(locator: string, remove: () => Promise<void>): Promise<void>
  suggestName(id: string, language: string): Promise<string>
  compact(id: string, instructions?: unknown): Promise<void>
  /** Private compatibility payload; interpreted/validated only by the adapter, never broadcast. */
  answerInteraction(id: string, interactionId: string, payload: unknown): Promise<void>
  /** Adapter-private native selection encoding, NOT AgentModelDescriptor.key.
   * Public descriptor keys must first be resolved by the owning backend session.
   */
  selectModel(id: string, nativeSelection: string): Promise<void>
  setOption(id: string, optionId: string, value: AgentOptionValue): Promise<void>
  setAutomationEnabled(id: string, enabled: boolean): void
}
// An explicit, exhaustive allowlist: registering extra methods cannot create a native RPC tunnel.
const operationNames = Object.freeze({
  open: true, close: true, closeAndWait: true, shutdown: true, checkHealth: true, recover: true,
  legacyPrompt: true, deliver: true, stop: true, cancel: true, submitMessage: true,
  editPendingMessage: true, updatePendingMessage: true, finishEditingMessage: true,
  cancelPendingMessage: true, resumePendingMessages: true, renameSession: true, deleteHistory: true,
  suggestName: true, compact: true, answerInteraction: true, selectModel: true, setOption: true,
  setAutomationEnabled: true
} satisfies Record<keyof AgentManagedOperations, true>)
export type ManagedAgentOperations<T extends AgentManagedOperations> = Pick<T, keyof AgentManagedOperations>
interface ProjectedSession {
  projection: SessionProjection
  backendId: string
  session?: AgentBackendSession
  management?: AgentBackendManagement
  mode: AgentManagementMode
  recovering?: Promise<AgentSessionBinding>
  recoveryWaiters?: Set<AgentOperationLease | undefined>
  candidate?: SessionProjection
  closing?: Promise<void>
  reading?: Promise<import('../../shared/agent/events').AgentSessionSnapshot>
}

/** Instance-owned composition only. No import/create I/O, ambient paths, global owner or loader. */
export class AgentManager implements AgentSafetyDecisions, AgentOperationPolicies, AgentOutboxFactory, AgentCapabilityPolicies, InteractionFactory {
  private readonly sessions = new Map<string, ProjectedSession>()
  // M2 standard bindings are local-only for the whole native ownership lifetime,
  // including startup, retained exit, recovery and uncertain failed cleanup.
  private readonly localOnlySessions = new Set<string>()
  isLocalOnlySession(id: string): boolean { return this.localOnlySessions.has(id) }
  isSessionManagedBlocked(id: string): boolean { const entry = this.sessions.get(id); return !!entry && entry.mode !== 'active' }
  private nextGeneration = 0
  private readonly automationPolicies = new Map<string, AutomationEligibility>()
  private readonly automationSelections = new Map<string, boolean>()
  /** Internal owner binding only; intentionally not an IPC or remote entry point. */
  async openSession(context: Omit<AgentBackendSessionContext, 'emit'>): Promise<import('../../shared/agent/types').AgentSessionIdentity> {
    context = structuredClone(context)
    if (this.shuttingDown || this.sessions.has(context.identity.sessionId)) throw new AgentOperationError('conflict')
    const backend = this.listBackends().find(item => item.agentBackendId === context.identity.agentBackendId)
    if (!backend || !backend.profiles.some(profile => profile.id === context.identity.profileId)) throw new AgentOperationError('invalid-request')
    if (!this.localOnlySessions.has(context.identity.sessionId) && backend.ownsSession?.(context.identity.sessionId)) throw new AgentOperationError('conflict')
    const projection = new SessionProjection(context.identity, context.cwd, ++this.nextGeneration, backend.capabilities, this.automationPolicies.get(backend.agentBackendId))
    const entry: ProjectedSession = { projection, backendId: backend.agentBackendId, mode: 'active' }
    this.sessions.set(context.identity.sessionId, entry)
    this.localOnlySessions.add(context.identity.sessionId) // Before backend code can emit or start a writer.
    projection.setAutomation(this.automationSelections.get(JSON.stringify([entry.backendId, context.identity.sessionId])) ?? false)
    try {
      const creation = { ...structuredClone(context), emit: (event: import('../../shared/agent/events').AgentBackendEvent) => { if (this.sessions.get(context.identity.sessionId) === entry && entry.projection === projection) {
        if (event.change.type === 'identity') {
          const before = projection.binding().identity.reference, after = event.change.identity.reference
          if (before && (!after || before.agentBackendId !== after.agentBackendId || before.profileId !== after.profileId || before.locator !== after.locator)) this.forgetExecutionAcknowledgement(entry.backendId, context.identity.sessionId)
        }
        projection.receive(event)
      } } }
      const pair = backend.createBinding ? await backend.createBinding(creation) : { session: await backend.createSession(creation), management: undefined }
      const { session } = pair
      if (this.shuttingDown || this.sessions.get(context.identity.sessionId) !== entry) { await runAgentBackground(() => session.dispose()); throw new AgentOperationError('unavailable') }
      entry.session = session
      entry.management = pair.management ?? {
        checkHealth: async () => projection.snapshot().state.transport,
        recover: async () => { throw new AgentOperationError('unsupported') },
        rename: name => this.getBackendOperations(entry.backendId).renameSession(context.identity.sessionId, name),
        close: () => session.dispose()
      }
      projection.lifecycle('open'); this.refreshProjectedQueue(context.identity.sessionId)
      return structuredClone(session.identity)
    } catch (error) {
      if (this.sessions.get(context.identity.sessionId) === entry) this.sessions.delete(context.identity.sessionId)
      // Release only proven absence. An adapter with uncertain cleanup must stay fail-closed.
      try { if (!this.sessions.has(context.identity.sessionId) && backend.ownsSession?.(context.identity.sessionId) === false) this.localOnlySessions.delete(context.identity.sessionId) } catch { /* Keep the restriction. */ }
      throw error instanceof AgentOperationError ? error : new AgentOperationError('unavailable')
    }
  }
  private projected(id: string) { const entry = this.sessions.get(id); if (!entry) throw new AgentOperationError('unavailable'); return entry }
  listSessionBindings() { return [...this.sessions.values()].filter(entry => !!entry.session).map(entry => entry.projection.binding()) }
  private targetSession(target: import('../../shared/agent/api').AgentSessionTarget): ProjectedSession {
    const entry = this.projected(target.sessionId)
    if (entry.projection.binding().generation !== target.generation) throw new AgentOperationError('conflict')
    if (this.shuttingDown || !entry.session) throw new AgentOperationError('unavailable')
    return entry
  }
  sessionBinding(target: AgentSessionTarget) { return this.targetSession(target).projection.binding() }
  sessionMode(target: AgentSessionTarget): AgentManagementMode { return this.targetSession(target).mode }
  sessionInteraction(target: import('../../shared/agent/api').AgentSessionTarget, id: string) { return this.targetSession(target).projection.interaction(id) }
  async withSession<T>(target: AgentSessionTarget, action: (session: AgentBackendSession, writes: AgentManagedOperations) => T | Promise<T>, uncertain = false, caller?: AgentOperationLease): Promise<T> {
    const entry = this.targetSession(target), projection = entry.projection
    const validate = () => {
      caller?.assertCurrent()
      if (this.shuttingDown || this.sessions.get(target.sessionId) !== entry || entry.projection !== projection || entry.mode !== 'active' || entry.closing) throw new AgentOperationError('conflict')
      entry.session!.validateOwner()
    }
    validate()
    const source = this.getBackendOperations(entry.backendId)
    // Only this public operation gets a lease-bound semantic port. The registered legacy
    // port and its original promise/receipt identities remain unchanged.
    const writes = Object.fromEntries((Object.keys(operationNames) as Array<keyof AgentManagedOperations>).map(name => [name, (...args: unknown[]) => {
      validate(); return Reflect.apply(source[name], source, args)
    }])) as unknown as AgentManagedOperations
    const result = await runAgentOperation({ assertCurrent: validate }, () => action(entry.session!, writes))
    try { validate() } catch { throw new AgentOperationError(uncertain ? 'delivery-uncertain' : 'conflict') }
    return result
  }
  private refreshProjectedQueue(id: string): void {
    const entry = this.projected(id), outbox = this.outboxes.get(entry.backendId)
    if (outbox?.hasSession(id)) { const { sessionId: _, ...queue } = outbox.snapshot(id); entry.projection.queue(queue) }
  }
  observeAutomation(backendId: string, id: string, enabled?: boolean): void {
    const key = JSON.stringify([backendId, id])
    if (enabled === undefined) this.automationSelections.delete(key); else this.automationSelections.set(key, enabled)
    const entry = this.sessions.get(id)
    if (entry?.backendId === backendId) entry.projection.setAutomation(enabled ?? false)
  }
  private retainOpening(id: string): void { for (const flight of this.opens.values()) if (flight.createdId === id) flight.claimed = true }
  subscribeSession(id: string, listener: (event: AgentSessionEvent) => void): () => void { this.retainOpening(id); return this.projected(id).projection.subscribe(listener) }
  currentSessionSnapshot(id: string) { return this.projected(id).projection.snapshot() }
  sessionEventsSince(id: string, generation: number, revision: number) { return this.projected(id).projection.eventsSince(generation, revision) }
  getSessionSnapshot(id: string): Promise<import('../../shared/agent/events').AgentSessionSnapshot> {
    const entry = this.projected(id)
    this.retainOpening(id)
    if (entry.reading) return entry.reading
    if (entry.mode === 'recovery-failed' || entry.mode === 'recovering') return Promise.resolve(entry.projection.snapshot())
    if (!entry.session || entry.closing || this.shuttingDown) return Promise.reject(new AgentOperationError('unavailable'))
    const projection = entry.projection, session = entry.session
    const read = async () => {
      try {
        const snapshot = await session.getSnapshot()
        if (this.shuttingDown || this.sessions.get(id) !== entry || entry.projection !== projection || entry.mode !== 'active') throw new AgentOperationError('unavailable')
        this.refreshProjectedQueue(id)
        return projection.synchronize(snapshot)
      } catch (error) { if (this.sessions.get(id) === entry && entry.projection === projection) { const sync = projection.snapshot().synchronization; if (!(error instanceof AgentOperationError && error.code === 'conflict' && sync.status === 'resync-required' && sync.reason !== 'initializing')) entry.projection.invalidate(error instanceof AgentOperationError && error.code === 'conflict' ? 'conflict' : 'disconnected') } throw error instanceof AgentOperationError ? error : new AgentOperationError('unavailable') }
    }
    const flight = runAgentBackground(read).finally(() => { if (entry.reading === flight) entry.reading = undefined }); entry.reading = flight; return flight
  }
  /** Trusted native-close notification, not an IPC operation or an implicit dispose/reopen. */
  closedSession(id: string): void {
    const entry = this.sessions.get(id)
    if (entry) { entry.projection.lifecycle('closed'); this.sessions.delete(id) }
    this.localOnlySessions.delete(id) // Trusted native-close notification, not projection disposal.
  }
  closeSession(id: string): Promise<void> {
    const entry = this.projected(id)
    if (entry.closing) return entry.closing
    if (!entry.management || entry.mode === 'recovering') return Promise.reject(new AgentOperationError('conflict'))
    let resolve!: () => void, reject!: (error: unknown) => void
    const closing = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    entry.closing = closing; entry.mode = 'closing'
    this.forgetExecutionAcknowledgement(entry.backendId, id)
    let work: Promise<void>
    try { work = runAgentBackground(() => entry.management!.close()) } catch { work = Promise.reject(new AgentOperationError('unavailable')) }
    // Backend freeze precedes callbacks; failure retains the owner for explicit retry.
    entry.projection.lifecycle('closing')
    void work.then(() => { if (this.sessions.get(id) === entry) { entry.projection.lifecycle('closed'); this.sessions.delete(id) }; resolve() }, () => {
      entry.closing = undefined
      if (this.sessions.get(id) === entry) this.projectFailedOwner(entry, entry.projection)
      reject(new AgentOperationError('unavailable'))
    })
    return closing
  }
  /** One failure projection for a retained owner after a failed close/recovery: mode, lifecycle and
   * synchronization must agree. A stale `closing`/`recovering` lifecycle would let any later snapshot
   * event override `recovery-failed` in clients and hide the retry/close actions.
   */
  private projectFailedOwner(entry: ProjectedSession, projection: SessionProjection): void {
    entry.mode = 'recovery-failed'
    projection.setAutomation(false)
    if (!this.shuttingDown) projection.lifecycle('open') // Shutdown keeps its own closing/closed projection.
    projection.invalidate('disconnected')
  }
  private readonly replacements = new Set<(event: AgentBindingReplaced) => void>()
  private readonly beforeReplacements = new Set<(event: AgentBindingReplaced) => void>()
  /** Synchronous sender retirement/flush only. New projection is still private; no business await. */
  onBeforeBindingReplaced(listener: (event: AgentBindingReplaced) => void): () => void { this.beforeReplacements.add(listener); return () => this.beforeReplacements.delete(listener) }
  private readonly beforeRecovery = new Set<(target: AgentSessionTarget) => void>()
  onBindingReplaced(listener: (event: AgentBindingReplaced) => void): () => void { this.replacements.add(listener); return () => this.replacements.delete(listener) }
  onBeforeRecovery(listener: (target: AgentSessionTarget) => void): () => void { this.beforeRecovery.add(listener); return () => this.beforeRecovery.delete(listener) }
  async checkHealth(target: AgentSessionTarget, caller?: AgentOperationLease): Promise<AgentHealth> {
    const entry = this.targetSession(target); caller?.assertCurrent()
    if (entry.mode === 'recovering' || entry.mode === 'closing') return { mode: entry.mode, transport: entry.projection.snapshot().state.transport }
    const projection = entry.projection
    const transport = await runAgentOperation({ assertCurrent: () => { caller?.assertCurrent(); if (this.targetSession(target) !== entry || entry.projection !== projection) throw new AgentOperationError('conflict') } }, () => entry.management!.checkHealth())
    caller?.assertCurrent(); this.targetSession(target)
    return { mode: entry.mode, transport }
  }
  rename(target: AgentSessionTarget, name: string, caller?: AgentOperationLease, renamed?: (binding: AgentSessionBinding) => void | Promise<void>): Promise<void> {
    if (!name.trim() || name.length > 1000 || name.includes('\0')) return Promise.reject(new AgentOperationError('invalid-request'))
    return this.withSession(target, async () => {
      await this.targetSession(target).management!.rename(name.trim())
      await runAgentBackground(() => renamed?.(this.sessionBinding(target)))
    }, true, caller)
  }
  recover(target: AgentSessionTarget, caller?: AgentOperationLease): Promise<AgentSessionBinding> {
    const entry = this.targetSession(target)
    caller?.assertCurrent()
    if (entry.recovering) { entry.recoveryWaiters!.add(caller); return entry.recovering }
    if (entry.closing || !entry.management) return Promise.reject(new AgentOperationError('conflict'))
    const old = entry.projection, previousMode = entry.mode, backend = this.listBackends().find(item => item.agentBackendId === entry.backendId)!
    const next = new SessionProjection(old.binding().identity, old.binding().cwd, ++this.nextGeneration, backend.capabilities, this.automationPolicies.get(entry.backendId))
    let resolve!: (binding: AgentSessionBinding) => void, reject!: (error: unknown) => void, committed = false
    const flight = new Promise<AgentSessionBinding>((yes, no) => { resolve = yes; reject = no })
    const waiters = new Set<AgentOperationLease | undefined>([caller])
    entry.recovering = flight; entry.recoveryWaiters = waiters; entry.mode = 'recovering'; entry.candidate = next
    const current = () => { if (this.shuttingDown || this.sessions.get(target.sessionId) !== entry || entry.projection !== old) throw new AgentOperationError('conflict') }
    const transaction: AgentOperationLease = { assertCurrent: () => {
      current()
      if (!committed && ![...waiters].some(lease => { try { lease?.assertCurrent(); return true } catch { return false } })) throw new AgentOperationError('unavailable')
    } }
    const commit = () => {
      if (committed) throw new AgentOperationError('conflict')
      // Native protective freeze has happened. From here cleanup/replacement is host-owned,
      // even if all invoking windows disappear; no prompt/answer/queue action is replayed.
      committed = true; current(); this.forgetExecutionAcknowledgement(entry.backendId, target.sessionId)
      for (const listener of this.beforeRecovery) listener(target)
      if (this.outboxes.get(entry.backendId)?.hasSession(target.sessionId)) this.outboxes.get(entry.backendId)!.freeze(target.sessionId)
      old.setAutomation(false); old.lifecycle('recovering')
    }
    const context = { identity: old.binding().identity, cwd: old.binding().cwd, emit: (event: import('../../shared/agent/events').AgentBackendEvent) => { if (this.sessions.get(target.sessionId) === entry && (entry.candidate === next || entry.projection === next)) next.receive(event) } }
    void runAgentBackground(async () => {
      const pair = await runAgentOperation(transaction, () => entry.management!.recover(context, commit))
      if (this.shuttingDown || this.sessions.get(target.sessionId) !== entry || entry.projection !== old) { await pair.management.close(); throw new AgentOperationError('conflict') }
      entry.session = pair.session; entry.management = pair.management
      if (!committed) { committed = true; throw new AgentOperationError('unavailable') } // Broken backend contract: retain cleanup, never publish a false success.
      next.synchronize(await pair.session.getSnapshot())
      const event = { ...next.binding().identity, oldGeneration: target.generation, binding: next.binding() }
      for (const listener of [...this.beforeReplacements]) { try { listener(event) } catch { /* A slow/lost peer cannot block committed recovery. */ } }
      entry.projection = next; entry.mode = 'active'; entry.reading = undefined; entry.candidate = undefined
      next.setAutomation(false); next.lifecycle('open'); this.refreshProjectedQueue(target.sessionId)
      for (const listener of [...this.replacements]) { try { listener(event) } catch { /* One window cannot block publication. */ } }
      resolve(next.binding())
    }).catch(error => {
      if (this.sessions.get(target.sessionId) === entry && entry.projection === old) {
        entry.candidate = undefined
        if (committed) this.projectFailedOwner(entry, old) // An admission rejection leaves the live owner and projection untouched.
        else entry.mode = previousMode
      }
      reject(error instanceof AgentOperationError ? error : new AgentOperationError('unavailable'))
    }).finally(() => { if (entry.recovering === flight) { entry.recovering = undefined; entry.recoveryWaiters = undefined } })
    return flight
  }
  get ownedSessionCount(): number {
    let count = 0
    for (const backend of this.listBackends()) { const ids = new Set(backend.ownedSessionIds?.() ?? []); for (const [id, entry] of this.sessions) if (entry.backendId === backend.agentBackendId) ids.add(id); count += ids.size }
    return count
  }
  private readonly opens = new Map<string, { createdId: string; waiters: Set<() => void>; claimed: boolean; promise: Promise<AgentSessionBinding> }>()
  private openSequence = 0
  private async joinOpen(flight: { waiters: Set<() => void>; claimed: boolean; promise: Promise<AgentSessionBinding> }, caller: AgentOperationLease): Promise<AgentSessionBinding> {
    const check = () => caller.assertCurrent(); flight.waiters.add(check)
    try { const binding = await flight.promise; caller.assertCurrent(); flight.claimed = true; return binding } finally { flight.waiters.delete(check) }
  }
  async openOrAttach(request: AgentOpenRequest, id: () => string, caller: AgentOperationLease): Promise<AgentSessionBinding> {
    caller.assertCurrent()
    const backend = this.listBackends().find(item => item.agentBackendId === request.agentBackendId)
    if (!backend || !backend.profiles.some(profile => profile.id === request.profileId) || request.reference && (request.reference.agentBackendId !== request.agentBackendId || request.reference.profileId !== request.profileId)) throw new AgentOperationError('invalid-request')
    const reference = request.reference ? backend.resolveOpenReference ? await backend.resolveOpenReference(request.reference, request.cwd) : (await this.catalog.resolve({ host: { kind: 'local' }, reference: request.reference })).reference : undefined
    caller.assertCurrent()
    if (reference && (reference.agentBackendId !== request.agentBackendId || reference.profileId !== request.profileId || typeof reference.locator !== 'string' || !reference.locator)) throw new AgentOperationError('invalid-request')
    const key = reference ? JSON.stringify([reference.agentBackendId, reference.profileId, reference.locator]) : JSON.stringify(['new', ++this.openSequence])
    let flight = this.opens.get(key)
    if (!flight) {
      const waiters = new Set<() => void>(), createdId = id()
      const valid = () => !this.shuttingDown && [...waiters].some(check => { try { check(); return true } catch { return false } })
      const qualify: AgentOperationLease = { assertCurrent() { if (!valid()) throw new AgentOperationError('unavailable') } }
      const owned = { createdId, waiters, claimed: false, promise: undefined as unknown as Promise<AgentSessionBinding> }
      owned.promise = Promise.resolve().then(async () => {
        qualify.assertCurrent()
        // The flight is registered BEFORE the exclusive native owner refresh. Every waiter,
        // including one arriving during get_state, shares this one lookup/reservation.
        if (reference) {
          const same = (value: import('../../shared/agent/types').AgentPersistentReference | undefined) => value && value.agentBackendId === reference.agentBackendId && value.profileId === reference.profileId && value.locator === reference.locator
          if (backend.ownerForReference) {
            const owner = await backend.ownerForReference(reference); qualify.assertCurrent()
            if (owner) {
              let entry = this.sessions.get(owner)
              if (entry && !entry.session) {
                const opening = [...this.opens.values()].find(value => value !== owned && value.createdId === owner)
                if (!opening) throw new AgentOperationError('conflict')
                await this.joinOpen(opening, qualify); entry = this.sessions.get(owner)
              }
              if (!entry?.session || !same(entry.projection.binding().identity.reference)) throw new AgentOperationError('conflict')
              this.retainOpening(owner); return entry.projection.binding()
            }
          } else {
            const existing = this.listSessionBindings().find(binding => same(binding.identity.reference))
            if (existing) { this.retainOpening(existing.sessionId); return existing }
          }
        }
        qualify.assertCurrent()
        await runAgentOperation(qualify, () => this.openSession({ identity: { sessionId: createdId, agentBackendId: request.agentBackendId, profileId: request.profileId, ...(reference ? { reference } : {}) }, cwd: request.cwd }))
        const binding = this.sessions.get(createdId)?.projection.binding()
        if (!binding) throw new AgentOperationError('unavailable')
        if (!valid() && !owned.claimed) { await runAgentBackground(() => this.closeSession(createdId)); throw new AgentOperationError('unavailable') }
        return binding
      }).finally(() => { if (this.opens.get(key) === owned) this.opens.delete(key) })
      flight = owned; this.opens.set(key, owned)
    }
    return this.joinOpen(flight, caller)
  }
  private shuttingDown = false
  get isShuttingDown(): boolean { return this.shuttingDown }
  readonly catalog = new AgentCatalog({ kind: 'local' }, () => {
    if (this.shuttingDown) throw new AgentOperationError('unavailable')
    return this.listBackends()
  })
  private shutdownPromise?: Promise<void>
  canSubmitMessage(facts: AgentUiOperationFacts) { return agentOperationPolicies.canSubmitMessage(facts) }
  canDeliverQueuedMessage(facts: AgentUiOperationFacts) { return agentOperationPolicies.canDeliverQueuedMessage(facts) }
  canStartCompaction(facts: AgentCompactionFacts) { return agentOperationPolicies.canStartCompaction(facts) }
  canSendLegacyPrompt(facts: AgentOperationFacts) { return agentOperationPolicies.canSendLegacyPrompt(facts) }
  canHandoffBackendMessage(facts: AgentUiOperationFacts) { return agentOperationPolicies.canHandoffBackendMessage(facts) }
  canSelectModel(facts: AgentOperationFacts) { return agentOperationPolicies.canSelectModel(facts) }
  canSetSessionOption(facts: AgentOperationFacts) { return agentOperationPolicies.canSetSessionOption(facts) }
  canRenameSession(facts: AgentOperationFacts) { return agentOperationPolicies.canRenameSession(facts) }
  canSuggestSessionName(facts: AgentOperationFacts) { return agentOperationPolicies.canSuggestSessionName(facts) }
  canGetContextUsage(facts: AgentOperationFacts) { return agentOperationPolicies.canGetContextUsage(facts) }
  canResumePendingMessages(facts: AgentOperationFacts) { return agentOperationPolicies.canResumePendingMessages(facts) }
  canExecuteNative(read: AgentExecutionFactsReader, request: AgentNativeExecutionRequest) { return this.shuttingDown ? { allowed: false as const, reason: 'stale-runtime' as const } : agentSafetyDecisions.canExecuteNative(read, request) }
  canAnswerInteraction(read: AgentExecutionFactsReader) { return this.shuttingDown ? { allowed: false as const, reason: 'stale-runtime' as const } : agentSafetyDecisions.canAnswerInteraction(read) }
  canAutoAnswerTool(read: AgentExecutionFactsReader, enabled: () => boolean) { return this.shuttingDown ? { allowed: false as const, reason: 'stale-runtime' as const } : agentSafetyDecisions.canAutoAnswerTool(read, enabled) }
  requireSessionExecution(target: AgentSessionTarget, phase: AgentExecutionAdmission): void {
    const entry = this.targetSession(target)
    if (entry.mode !== 'active') throw new AgentOperationError('unavailable')
    entry.session!.validateOwner()
    const backend = this.listBackends().find(value => value.agentBackendId === entry.backendId)!
    const source = backend.executionContext?.(target.sessionId)
    const context = source?.context ?? (backend.executionProtection ? { agentBackendId: entry.backendId, sessionId: target.sessionId, protection: backend.executionProtection, readCapabilities: () => entry.session!.capabilities } : undefined)
    if (!context) throw new AgentOperationError('unsupported')
    const decision = this.canAcceptExecution(source?.read ?? (() => undefined), context, phase)
    if (!decision.allowed) throw new AgentOperationError(['unknown-safety', 'unsupported'].includes(decision.reason) ? 'unsupported' : 'unavailable')
    entry.session!.validateOwner()
  }
  private readonly challenges = new Map<string, { principal: string; target: AgentSessionTarget; fingerprint: string; nativeGeneration: number; expiresAt: number }>()
  private challengeSequence = 0
  executionConsent(target: AgentSessionTarget, principal: string, id: string, caller: AgentOperationLease): { challengeId: string } {
    caller.assertCurrent()
    const entry = this.targetSession(target)
    if (entry.mode !== 'active') throw new AgentOperationError('unavailable')
    entry.session!.validateOwner()
    const source = this.listBackends().find(backend => backend.agentBackendId === entry.backendId)?.executionContext?.(target.sessionId)
    if (!source) throw new AgentOperationError('unsupported')
    const protection = inspectExecutionProtection(source.context), facts = source.read()
    if (protection.kind !== 'unprotected') throw new AgentOperationError('unsupported')
    if (!facts || !this.canAnswerInteraction(source.read).allowed || facts.retired || facts.exited || facts.stopping) throw new AgentOperationError('unavailable')
    caller.assertCurrent(); entry.session!.validateOwner()
    const challengeId = id + ':' + ++this.challengeSequence
    if (this.challenges.size >= 1024) this.challenges.delete(this.challenges.keys().next().value!)
    this.challenges.set(challengeId, { principal, target: { ...target }, fingerprint: protection.fingerprint, nativeGeneration: facts.generation, expiresAt: Date.now() + 60000 })
    return { challengeId }
  }
  confirmExecution(target: AgentSessionTarget, principal: string, challengeId: string, caller: AgentOperationLease): void {
    caller.assertCurrent()
    const challenge = this.challenges.get(challengeId)
    this.challenges.delete(challengeId)
    const entry = this.targetSession(target)
    if (!challenge || challenge.principal !== principal || challenge.target.sessionId !== target.sessionId || challenge.target.generation !== target.generation || entry.mode !== 'active' || challenge.expiresAt < Date.now()) throw new AgentOperationError('conflict')
    entry.session!.validateOwner()
    const source = this.listBackends().find(backend => backend.agentBackendId === entry.backendId)?.executionContext?.(target.sessionId)
    if (!source || inspectExecutionProtection(source.context).fingerprint !== challenge.fingerprint || source.read()?.generation !== challenge.nativeGeneration) throw new AgentOperationError('conflict')
    caller.assertCurrent()
    this.acknowledgeUnprotectedExecution(source.context, source.read, { sessionId: target.sessionId, generation: challenge.nativeGeneration, scope: 'unprotected-execution' })
  }
  private readonly executionConsents = new Map<string, { generation: number; fingerprint: string }>()
  private consentKey(context: Pick<AgentCapabilityContext, 'agentBackendId' | 'sessionId'>): string { return JSON.stringify([context.agentBackendId, context.sessionId]) }
  canAcceptExecution(read: AgentExecutionFactsReader, context: AgentCapabilityContext, phase: AgentExecutionAdmission) {
    if (this.shuttingDown) return { allowed: false as const, reason: 'stale-runtime' as const }
    const key = this.consentKey(context), protection = inspectExecutionProtection(context)
    if (protection.kind !== 'unprotected') this.executionConsents.delete(key)
    const decision = capabilityExecutionAdmission(read, context, phase, (generation, fingerprint) => {
      const consent = this.executionConsents.get(key)
      if (!consent || consent.generation !== generation || consent.fingerprint !== fingerprint) { this.executionConsents.delete(key); return false }
      return true
    }, protection)
    if (!decision.allowed && (decision.reason === 'unknown-safety' || decision.reason === 'stale-runtime')) this.executionConsents.delete(key)
    return decision
  }
  canEnableYolo(context: AgentCapabilityContext, scope: string) { return this.shuttingDown ? { allowed: false as const, reason: 'stale-runtime' as const } : canEnableYolo(context, scope) }
  getAutoToolAnswer(read: AgentExecutionFactsReader, enabled: () => boolean, context: AgentCapabilityContext, interaction: AgentInteraction) { return autoToolAnswer(read, enabled, context, interaction, this) }
  /** Trusted, informed host confirmation only. No IPC registration or permission/config mutation. */
  acknowledgeUnprotectedExecution(context: AgentCapabilityContext, read: AgentExecutionFactsReader, acknowledgement: AgentUnprotectedExecutionAcknowledgement): void {
    const protection = inspectExecutionProtection(context)
    if (protection.kind !== 'unprotected') throw new AgentOperationError('unsupported')
    const decision = this.canAnswerInteraction(read)
    let facts: ReturnType<AgentExecutionFactsReader>
    try { facts = read() } catch { throw new AgentOperationError('unavailable') }
    if (!decision.allowed || !facts || !this.canAnswerInteraction(() => facts).allowed || facts.stopping || facts.retired || facts.exited) throw new AgentOperationError('unavailable')
    if (!acknowledgement || acknowledgement.scope !== 'unprotected-execution' || acknowledgement.sessionId !== context.sessionId || acknowledgement.generation !== facts.generation || !Number.isSafeInteger(facts.generation)) throw new AgentOperationError('invalid-request')
    const final = inspectExecutionProtection(context)
    if (final.kind !== 'unprotected' || final.fingerprint !== protection.fingerprint) throw new AgentOperationError('unavailable')
    const key = this.consentKey(context)
    // Refresh only on a new explicit confirmation, never on ordinary task use.
    this.executionConsents.delete(key)
    if (this.executionConsents.size >= 1024) this.executionConsents.delete(this.executionConsents.keys().next().value!)
    this.executionConsents.set(key, { generation: facts.generation, fingerprint: protection.fingerprint })
  }
  forgetExecutionAcknowledgement(agentBackendId: string, sessionId: string): void {
    this.executionConsents.delete(this.consentKey({ agentBackendId, sessionId }))
    for (const [id, challenge] of this.challenges) if (challenge.target.sessionId === sessionId) this.challenges.delete(id)
  }
  private readonly registry = new AgentBackendRegistry()
  private readonly writes = new Map<string, AgentManagedOperations>()
  private readonly compactions = new Map<string, AgentCompaction>()
  createCompaction(backendId: string): AgentCompaction {
    if (this.shuttingDown || !/^[a-z][a-z0-9-]{0,63}$/.test(backendId) || this.compactions.has(backendId)) throw new Error('Invalid or duplicate Agent compaction owner')
    const compaction = new AgentCompaction(facts => this.canStartCompaction(facts)); this.compactions.set(backendId, compaction); return compaction
  }
  getCompaction(backendId: string): AgentCompaction {
    const compaction = this.compactions.get(backendId)
    if (!compaction) throw new Error('Unknown Agent compaction owner')
    return compaction
  }
  discardCompaction(backendId: string, expected: AgentCompaction): boolean {
    if (this.hasBackend(backendId) || this.compactions.get(backendId) !== expected) return false
    expected.close(); this.compactions.delete(backendId); return true
  }
  private readonly lifecycles = new Map<string, AgentLifecycle>()
  createLifecycle(backendId: string): AgentLifecycle {
    if (this.shuttingDown || !/^[a-z][a-z0-9-]{0,63}$/.test(backendId) || this.lifecycles.has(backendId)) throw new Error('Invalid or duplicate Agent lifecycle owner')
    const lifecycle = new AgentLifecycle(); this.lifecycles.set(backendId, lifecycle); return lifecycle
  }
  getLifecycle(backendId: string): AgentLifecycle {
    const lifecycle = this.lifecycles.get(backendId)
    if (!lifecycle) throw new Error('Unknown Agent lifecycle owner')
    return lifecycle
  }
  discardLifecycle(backendId: string, expected: AgentLifecycle): boolean {
    if (this.hasBackend(backendId) || this.lifecycles.get(backendId) !== expected) return false
    expected.close(); this.lifecycles.delete(backendId); return true
  }
  private readonly interactions = new Map<string, InteractionOwner>()
  createInteractions<R extends { id: string }, A>(backendId: string, deps: InteractionDependencies<R, A>): InteractionManager<R, A> {
    if (this.shuttingDown || !/^[a-z][a-z0-9-]{0,63}$/.test(backendId) || this.interactions.has(backendId)) throw new Error('Invalid or duplicate Agent interaction owner')
    const interactions = new InteractionManager({ ...deps, prepare: (id, request, answer, owner, automatic) => {
      const prepare = () => deps.prepare(id, request, answer, owner, automatic)
      if (!automatic) return prepare()
      const write = runAgentBackground(prepare)
      return write ? () => runAgentBackground(write) : null
    } }); this.interactions.set(backendId, interactions); return interactions
  }
  getInteractions(backendId: string): InteractionOwner {
    const owner = this.interactions.get(backendId)
    if (!owner) throw new Error('Unknown Agent interaction owner')
    return owner
  }
  discardInteractions(backendId: string, expected: InteractionOwner): boolean {
    if (this.hasBackend(backendId) || this.interactions.get(backendId) !== expected) return false
    expected.closeAll(); this.interactions.delete(backendId); return true
  }
  private readonly outboxes = new Map<string, MessageQueue>()
  createOutbox(agentBackendId: string, deps: AgentOutboxDependencies): MessageQueue {
    if (this.shuttingDown || !/^[a-z][a-z0-9-]{0,63}$/.test(agentBackendId) || this.outboxes.has(agentBackendId)) throw new Error('Invalid or duplicate Agent outbox owner')
    const outbox = new MessageQueue({ ...deps,
      failed: deps.failed ? id => runAgentBackground(() => deps.failed!(id)) : undefined,
      state: id => runAgentBackground(() => deps.state(id)),
      deliver: (id, message, handoff) => runAgentBackground(() => deps.deliver(id, message, handoff)),
      changed: snapshot => {
      const entry = this.sessions.get(snapshot.sessionId)
      if (entry?.backendId === agentBackendId) { const { sessionId: _, ...queue } = snapshot; entry.projection.queue(queue) }
      deps.changed(snapshot)
    } }); this.outboxes.set(agentBackendId, outbox); return outbox
  }
  /** Roll back only the caller's unregistered resource, never an adopted or foreign outbox. */
  discardOutbox(agentBackendId: string, expected: MessageQueue): boolean {
    if (this.hasBackend(agentBackendId) || this.outboxes.get(agentBackendId) !== expected) return false
    expected.closeAll(); this.outboxes.delete(agentBackendId); return true
  }
  getOutbox(agentBackendId: string): MessageQueue {
    const outbox = this.outboxes.get(agentBackendId)
    if (!outbox) throw new Error('Unknown Agent outbox owner')
    return outbox
  }
  get pendingMessageCount(): number { return [...this.outboxes.values()].reduce((count, outbox) => count + outbox.pendingCount, 0) }

  hasBackend(id: string): boolean { return this.writes.has(id) }
  listBackends(): readonly AgentBackendDefinition[] { return this.registry.list() }
  getBackendOperations(id: string): AgentManagedOperations {
    const operations = this.writes.get(id)
    if (!operations) throw new Error('Unknown Agent backend ID')
    return operations
  }
  closeAll(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.shuttingDown = true
    this.executionConsents.clear(); this.challenges.clear()
    for (const entry of this.sessions.values()) entry.projection.lifecycle('closing')
    for (const lifecycle of this.lifecycles.values()) lifecycle.close()
    for (const compaction of this.compactions.values()) compaction.close()
    let resolve!: () => void, reject!: (error: unknown) => void
    this.shutdownPromise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    const work: Promise<unknown>[] = []
    const attempt = (action: () => unknown) => { try { work.push(Promise.resolve(action())) } catch (error) { work.push(Promise.reject(error)) } }
    // All synchronous freeze prefixes run before any await. Even reentrant observers see denial.
    for (const operations of this.writes.values()) attempt(() => runAgentBackground(() => operations.shutdown()))
    for (const owner of this.interactions.values()) attempt(() => runAgentBackground(() => owner.closeAll()))
    for (const outbox of this.outboxes.values()) attempt(() => outbox.closeAll())
    void Promise.allSettled(work).then(results => {
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
      for (const entry of this.sessions.values()) entry.projection.lifecycle('closed')
      this.sessions.clear(); this.automationSelections.clear()
      if (failures.length) reject(new AggregateError(failures, 'Agent backend cleanup failed')); else resolve()
    })
    return this.shutdownPromise
  }
  registerBackend<T extends AgentManagedOperations>(definition: AgentBackendDefinition, operations: T, automation?: AutomationEligibility): ManagedAgentOperations<T> {
    if (this.shuttingDown) throw new Error('Agent manager is shutting down')
    if (this.hasBackend(definition.agentBackendId)) throw new Error('Duplicate Agent backend ID')
    const bound: Record<string, unknown> = Object.create(null)
    for (const name of Object.keys(operationNames) as Array<keyof AgentManagedOperations>) {
      const invoke = operations[name]
      if (typeof invoke !== 'function') throw new Error('Missing Agent management operation: ' + name)
      // Capture each function once. Never async-wrap, retry, serialize, clone receipts, or replace
      // promises: compaction/check/recovery coalescing and uncertain delivery must remain intact.
      bound[name] = (...args: unknown[]) => Reflect.apply(invoke, operations, args)
    }
    this.registry.register(definition)
    const result = Object.freeze(bound) as ManagedAgentOperations<T>
    this.writes.set(definition.agentBackendId, result)
    if (automation) this.automationPolicies.set(definition.agentBackendId, automation)
    return result
  }
}
