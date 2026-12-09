import { randomUUID } from 'crypto'
import { assertAgentOperation, runAgentBackground } from '../agents/agentOperationLease'
import type { PiLauncherSelection } from '../agents/backends/pi/launcher'
import { existsSync } from 'fs'
import { resolve } from 'path'
import type { ImageRef, MessageSubmission, PiEventPayload, PiQueue, PiRecord, PiState, SessionHealth, SessionRecoveryResult, SessionNameErrorCode } from '../../shared/types'
import { PiSession } from './piSession'
import { piContextProtocolPath, type PiRuntimeEnvironment } from '../agents/backends/pi/runtime'
import { nativePiPathContext, resolvePiPath, canonicalPiFileCandidate } from '../agents/backends/pi/sessionPaths'
import { PiFileOwnership, type PiFileEpoch } from '../agents/backends/pi/fileOwnership'
import { AgentOperationError, type AgentCapabilities, type AgentExecutionFacts } from '../../shared/agent/types'
import { AgentLifecycle } from '../agents/agentLifecycle'
import { AgentCompaction } from '../agents/agentCompaction'
import { agentCapabilityPolicies, type AgentCapabilityPolicies, type AgentCapabilityContext, type AgentExecutionAdmission } from '../agents/executionCapabilities'
import { piCapabilities, PI_APPROVAL_SCOPE, PI_EXECUTION_PROTECTION } from '../agents/backends/pi/capabilities'
import { piInteraction, piAnswer, piOperationFailure } from '../agents/backends/pi/conversion'
import { recognizeToolApproval } from '../agents/backends/pi/approvals'
import { agentSafetyDecisions, type AgentSafetyDecisions, type AgentNativeExecutionRequest } from '../agents/agentSafety'
import { agentOperationPolicies, type AgentOperationPolicies, type AgentOperationFacts, type AgentUiOperationFacts } from '../agents/agentOperationPolicies'
import { YoloPolicy } from './yolo'
import { ExtensionUi, type PiInteractionFactory } from './extensionUi'
import { MessageQueue, validateMessageContent, type AgentOutboxDependencies } from '../agents/messageQueue'
import { piOutboxAccepted, piOutboxSnapshot, piOutboxState, piOutboxEdit } from '../agents/backends/pi/outbox'
import { isSessionProgressEvent } from '../../shared/sessionHealth'
import { contextUsageFromStats, compactionFailure, type ContextUsage } from '../../shared/contextUsage'

const namingErrors: Record<SessionNameErrorCode, string> = {
  not_ready: 'The session UI is not ready. Reopen or recover the session.',
  no_model: 'Select a model in this session before suggesting a name.',
  unsupported: 'This Pi version lacks the model/history API required for AI naming. Update Pi and reopen the session.',
  busy: 'Wait for the session to finish before suggesting a name.',
  empty_history: 'There is no user/assistant text to summarize. Start a conversation first.',
  timeout: 'The naming request timed out (model calls are limited to 30 seconds). Try again later.',
  cancelled: 'The naming request was cancelled or the session was closed.',
  auth: 'The selected model provider rejected authentication/permission. Check its credentials in Pi.',
  rate_limit: 'The selected model provider reported a rate/quota limit. Try again later.',
  context_limit: 'The selected model rejected the transcript size/context limit.',
  request_options: 'The selected model rejected the naming request parameters (reasoning/output settings). Check its Pi model compatibility configuration.',
  model_unavailable: 'The selected model or API endpoint is unavailable. Check the provider/model configuration in Pi.',
  network: 'The model request could not reach the provider. Check the network/connection settings.',
  output_limit: 'The model exhausted its output budget without a title (possibly thinking-only output). Check the model output limit.',
  empty_response: 'The model returned no usable text title.',
  provider_error: 'The selected model provider failed the naming request. Check its status or try again later.'
}

function sessionFileKey(cwd: string, file: string): string {
  const absolute = resolve(cwd, file)
  try { return canonicalPiFileCandidate(absolute) } catch { return absolute }
}

interface PiInteractionLease { runtime: PiSession; generation: number }
interface PiOperationOwner { runtime: PiSession | undefined; generation: number | undefined }

export class PiManager {
  private sessions = new Map<string, PiSession>()
  private closing = new Set<string>()
  private sessionFiles = new Map<string, string>()
  private readonly fileOwners = new PiFileOwnership(this.sessionFiles)
  private readonly fileReservations = new Set<string>()
  private readonly fileSyncs = new Map<string, { epoch: PiFileEpoch; version: number; work: number; wanted: boolean; promise: Promise<PiState> }>()
  // Publication marker only, never an ownership/claim decision. Weak keys die with the native epoch.
  private readonly notifiedDurableFiles = new WeakMap<PiFileEpoch, string>()
  private readonly initializations = new Map<string, { runtime: PiSession; done: Promise<void> }>()
  private readonly legacyHistoryPending = new Set<string>()
  private opening = new Map<string, Promise<{ sessionId: string; state: PiState }>>()
  private extensionUi: ExtensionUi
  private messages: MessageQueue
  private readonly unsubscribeYolo: () => void
  private health = new Map<string, SessionHealth>()
  private healthRevision = 0
  private activity = new Map<string, { at: number; revision: number; progress: number }>()
  // Adapter-private typed receipts; lock ownership lives in the manager's generic coordinator.
  private get checking(): Map<string, Promise<SessionHealth>> { return this.lifecycle.checks as Map<string, Promise<SessionHealth>> }
  private get recovering(): Map<string, Promise<SessionRecoveryResult>> { return this.lifecycle.recoveries as Map<string, Promise<SessionRecoveryResult>> }
  private shuttingDown = false
  private shutdownPromise?: Promise<void>
  /** Native observations only; manual reservation/workflow belongs to AgentCompaction. */
  private observedCompactions = new Map<string, 'manual' | 'automatic' | 'unknown'>()
  private contextRequests = new Map<string, Promise<ContextUsage | null>>()
  private running = new Set<string>()
  private deleting = new Set<string>()
  /** Last authoritative native queue per session, from Pi `queue_update` events. */
  private queues = new Map<string, PiQueue>()
  private naming = new Map<string, Promise<string>>()
  private titleResults = new Map<string, { session: PiSession; resolve: (name: string) => void; reject: (error: Error) => void }>()
  private runtimeEnvironment?: PiRuntimeEnvironment

  constructor(
    private piPath: string | (() => Promise<PiLauncherSelection>),
    readonly yolo: YoloPolicy,
    private extensionPath: string,
    private emitEvent: (e: PiEventPayload) => void,
    private emitClosed: (sessionId: string) => void,
    private hasUi: (sessionId?: string) => boolean = () => false,
    private nodePath: () => string | null = () => null,
    runtimeEnvironment?: PiRuntimeEnvironment,
    private readonly policies: AgentSafetyDecisions & AgentOperationPolicies & AgentCapabilityPolicies & { observeAutomation?(backendId: string, id: string, enabled?: boolean): void; isSessionManagedBlocked?(id: string): boolean } = { ...agentSafetyDecisions, ...agentOperationPolicies, ...agentCapabilityPolicies },
    outboxFactory?: (deps: AgentOutboxDependencies) => MessageQueue,
    private readonly readCapabilities: () => AgentCapabilities = piCapabilities,
    interactionsFactory?: PiInteractionFactory,
    private readonly lifecycle: AgentLifecycle = new AgentLifecycle(),
    private readonly retireRuntime: (id: string, runtime: object) => void = () => {},
    private readonly compactions: AgentCompaction = new AgentCompaction(facts => policies.canStartCompaction(facts)),
    private readonly observeHistory: (cwd: string, file: string, fresh: boolean) => void = () => {},
    private readonly synchronizeContext: (id: string) => Promise<boolean> = async () => false,
    private readonly fileLocked: (file: string) => boolean = () => false
  ) {
    this.runtimeEnvironment = runtimeEnvironment ? { ...runtimeEnvironment } : undefined
    this.extensionUi = new ExtensionUi({
      canAnswer: (id, owner) => this.policies.canAnswerInteraction(() => this.executionFacts(id, owner as PiInteractionLease | undefined)).allowed,
      canAutoAllow: (id, owner, request) => this.autoToolResponse(id, owner as PiInteractionLease | undefined, request) !== null,
      prepareResponse: (id, response, owner, automatic, request) => {
        const lease = owner as PiInteractionLease | undefined
        if (!lease || !this.currentLease(id, lease) || !this.rpcWritable(lease.runtime)) throw new Error('pi UI response stream unavailable')
        try { assertAgentOperation() } catch { return null }
        const line = JSON.stringify(response) + '\n'
        if (!response.cancelled) {
          if (automatic) {
            const answer = request && request.id === response.id ? this.autoToolResponse(id, lease, request) : null
            if (!answer || answer.value !== response.value || !this.yolo.isEnabled(id)) return null
          } else {
            if (!this.policies.canAnswerInteraction(() => this.executionFacts(id, lease)).allowed) return null
            if (request && recognizeToolApproval(request) && !response.cancelled && response.value !== 'Block' &&
              !this.executionAdmission(id, lease, 'deliver').allowed) return null
          }
        }
        // No callback-based gate after pending consumption. Only the bound stream/owner check
        // and one write attempt remain; actual I/O failure is consumed and must never be replayed.
        return () => {
          const stream = lease.runtime.child.stdin
          if (!this.currentLease(id, lease) || !this.rpcWritable(lease.runtime) || !stream) throw new Error('pi UI response stream unavailable')
          assertAgentOperation(); stream.write(line)
        }
      },
      publish: (sessionId, event) => this.emitEvent({ sessionId, event })
    }, interactionsFactory)
    const selected = new Set<string>()
    this.unsubscribeYolo = this.yolo.subscribe(() => {
      const sessions = this.yolo.snapshot().sessions
      for (const id of selected) if (!sessions[id]) { this.policies.observeAutomation?.('pi', id); selected.delete(id) }
      for (const [id, state] of Object.entries(sessions)) { selected.add(id); this.policies.observeAutomation?.('pi', id, state.enabled) }
      this.extensionUi.refresh()
    })
    const outbox: AgentOutboxDependencies = {
      state: async id => piOutboxState(await this.getState(id)),
      deliver: async (id, message, handoff) => {
        const owner = this.operationOwner(id)
        const fields = { message: message.text, ...(message.images.length ? { images: message.images.map(image => ({ type: 'image', ...image })) } : {}) }
        if (!this.policies.canDeliverQueuedMessage(this.uiOperationFacts(id, owner)).allowed || this.compactions.has(id) || !owner.runtime || owner.runtime.hasExited || !this.rpcWritable(owner.runtime)) return { status: 'not-sent', reason: 'admission' }
        if (!this.executionAdmission(id, owner, 'deliver').allowed) return { status: 'not-sent', reason: 'admission' }
        if (!handoff.canHandoff() || !handoff.commit()) return { status: 'not-sent', reason: 'queue-state' }
        try { return piOutboxAccepted(await this.executionCommand(id, owner.runtime, 'prompt', fields)) }
        catch { return { status: 'uncertain' } }
      },
      changed: snapshot => this.emitEvent({ sessionId: snapshot.sessionId, event: { type: 'spi_pending_messages', ...piOutboxSnapshot(snapshot) } }),
      failed: id => { void this.checkSession(id).catch(() => {}) }
    }
    try { this.messages = outboxFactory ? outboxFactory(outbox) : new MessageQueue(outbox) }
    catch (error) { this.unsubscribeYolo(); this.extensionUi.closeAll(); throw error }
  }

  /** One canonical file authority, shared by legacy local opens and remote admission. */
  fileOwnership(file: string) { return this.fileOwners.access(sessionFileKey('.', file)) }
  private fileOwnerCurrent(id: string, epoch: PiFileEpoch): boolean {
    return this.fileOwners.current(id, epoch) && this.sessions.get(id) === epoch.runtime && this.yolo.executionState(id)?.generation === epoch.generation && !(epoch.runtime as PiSession).hasExited && !this.closing.has(id) && !this.deleting.has(id) && !this.shuttingDown
  }
  private observeFileState(id: string, epoch: PiFileEpoch | undefined, version: number | undefined, work: number | undefined, state: PiState): boolean {
    if (!epoch || version === undefined || work === undefined || !this.fileOwnerCurrent(id, epoch)) throw new Error('Session file ownership is unavailable')
    const file = typeof state.sessionFile === 'string' && state.sessionFile ? sessionFileKey(epoch.cwd, state.sessionFile) : undefined
    const { changed } = this.fileOwners.observe(id, epoch, version, work, file, state.sessionId)
    if (file) this.observeHistoryFile(epoch.cwd, file, epoch.fresh)
    if (changed && epoch.notifiedReset !== epoch.reset) {
      epoch.notifiedReset = epoch.reset
      this.emitEvent({ sessionId: id, event: { type: 'spi_session_ownership', status: 'reset' } })
    }
    return changed
  }
  private requestFileSync(id: string): void { runAgentBackground(() => this.requestFileSyncInBackground(id)) }
  private requestFileSyncInBackground(id: string): void {
    const epoch = this.fileOwners.get(id)
    if (!epoch || !this.fileOwnerCurrent(id, epoch) || this.fileOwners.isFenced(epoch) || this.recovering.has(id)) return
    const pending = this.fileSyncs.get(id)
    if (pending?.epoch === epoch) { pending.wanted = true; return }
    void this.syncFileOwner(id).catch(() => { /* Keep the fence; a later observation/explicit read may retry READ only. */ })
  }
  /** Shared by unrelated callers: the whole flight, including its publication, is host-owned. */
  private syncFileOwner(id: string): Promise<PiState> { return runAgentBackground(() => this.syncFileOwnerInBackground(id)) }
  private syncFileOwnerInBackground(id: string): Promise<PiState> {
    const epoch = this.fileOwners.get(id)
    if (!epoch || !this.fileOwnerCurrent(id, epoch) || this.fileOwners.isFenced(epoch) || this.recovering.has(id)) return Promise.reject(new Error('Session file ownership is changing'))
    const old = this.fileSyncs.get(id)
    if (old?.epoch === epoch) return old.promise
    const flight = { epoch, version: epoch.version, work: epoch.workVersion, wanted: false, promise: undefined as unknown as Promise<PiState> }
    flight.promise = Promise.resolve().then(async () => {
      if (this.fileOwners.isFenced(epoch)) throw new Error('Session file ownership is changing')
      const version = flight.version = epoch.version, work = flight.work = epoch.workVersion, runtime = epoch.runtime as PiSession
      const state = await runtime.sendCommand('get_state', {}, 5000) as PiState
      const changed = this.observeFileState(id, epoch, version, work, state)
      const replaced = changed || epoch.boundary
      // A new session first becomes durable at the SAME path. Notify once, without turning
      // ordinary health/rename syncs into extra metadata or whole-history publications.
      const file = this.sessionFiles.get(id), durable = file && existsSync(file) ? file : undefined
      const firstDurable = durable !== undefined && this.notifiedDurableFiles.get(epoch) !== durable
      if (replaced || this.legacyHistoryPending.has(id) || firstDurable) {
        if (durable) this.notifiedDurableFiles.set(epoch, durable)
        this.emitEvent({ sessionId: id, event: { type: 'spi_session_ownership', status: 'confirmed', state: this.presentState(id, state) } })
      }
      if (replaced || this.legacyHistoryPending.has(id)) {
        this.contextRequests.delete(id)
        const standard = await this.synchronizeContext(id)
        if (!standard) {
          let messages: unknown[] | undefined
          if (!state.isStreaming && !state.isCompacting) {
            const data = await runtime.sendCommand('get_messages', {}, 5000) as { messages: unknown[] }
            if (!this.fileOwnerCurrent(id, epoch) || epoch.version !== version || epoch.workVersion !== work) throw new Error('Session changed while refreshing history')
            messages = data.messages; this.legacyHistoryPending.delete(id)
          } else this.legacyHistoryPending.add(id)
          this.publishHealth(id, { status: 'healthy', checkedAt: Date.now() }, this.presentState(id, state), messages)
        }
      }
      this.fileOwners.published(id, epoch, version)
      if (replaced) this.emitEvent({ sessionId: id, event: { type: 'spi_session_ownership', status: 'released' } })
      return state
    }).finally(() => {
      if (this.fileSyncs.get(id) === flight) this.fileSyncs.delete(id)
      if (flight.wanted && this.fileOwners.current(id, epoch) && this.fileOwners.needsRefresh(epoch) && (flight.version !== epoch.version || flight.work !== epoch.workVersion)) this.requestFileSync(id)
    })
    this.fileSyncs.set(id, flight)
    return flight.promise
  }
  private async refreshFileOwners(): Promise<void> {
    // Peers are independent; one slow get_state must not serialize the others behind it.
    const results = await Promise.allSettled([...this.sessions].map(([id, runtime]) => this.refreshFileOwner(id, runtime)))
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failure) throw failure.reason
  }
  private async refreshFileOwner(id: string, runtime: PiSession): Promise<void> {
    const initial = this.initializations.get(id)
    if (initial?.runtime === runtime) await initial.done
    if (!this.sessions.has(id)) return // Failed bootstrap already proved exit/drain.
    // Every refusal names the peer, so the UI can say which session must finish or be checked.
    // The message stays host-internal; only the code and peer session ID cross the API.
    const blocked = (reason: string) => Object.assign(new AgentOperationError('unavailable', id), { message: reason })
    if (this.sessions.get(id) !== runtime) throw blocked('Session owner changed during initialization')
    const epoch = this.fileOwners.get(id)
    if (!epoch || epoch.runtime !== runtime || this.closing.has(id) || this.deleting.has(id) || this.recovering.has(id) || this.fileOwners.isFenced(epoch)) throw blocked('Session files are changing; try again when the operation finishes')
    if (!runtime.hasExited) { try { await this.syncFileOwner(id) } catch { throw blocked('Session file ownership is not confirmed') } }
    if (!this.fileOwners.current(id, epoch) || !this.fileOwners.stableForOpen(epoch)) throw blocked('Session file ownership is not confirmed')
  }
  async withFileOwner<T>(file: string, action: (id: string | undefined) => Promise<T>): Promise<T> {
    const key = sessionFileKey('.', file)
    if (this.fileReservations.has(key)) throw new Error('Session file operation in progress')
    this.fileReservations.add(key)
    try { await this.refreshFileOwners(); return await action(this.sessionForFile(key)) }
    finally { this.fileReservations.delete(key) }
  }
  private async executionCommand(id: string, runtime: PiSession, type: string, fields: Record<string, unknown>, timeout?: number): Promise<unknown> {
    if (this.sessions.get(id) !== runtime) throw new Error('Session changed before delivery')
    const done = this.fileOwners.work(id)
    try { return await runtime.sendCommand(type, fields, timeout) }
    finally { done(); this.requestFileSync(id) }
  }
  private async prepareFileSwitch(id: string, runtime: PiSession, requestId: string, operationId: string, target?: string): Promise<void> {
    const epoch = this.fileOwners.get(id)
    if (!epoch || epoch.runtime !== runtime) return
    // Admission BEFORE any mutation: an unrelated rejection cannot overwrite the active claim.
    if (!this.fileOwners.canEnterNative(id, operationId) || !this.fileOwners.before(id, target, operationId)) {
      if (this.fileOwnerCurrent(id, epoch) && this.rpcWritable(runtime)) runtime.child.stdin!.write(JSON.stringify({ type: 'extension_ui_response', id: requestId, value: 'deny' }) + '\n')
      return
    }
    // The context lifecycle fence already blocks tools. Do not introduce an irreversible
    // Stop-style hold for an attempt a later extension may cancel; preexisting holds stay.
    this.messages.pause(id); this.yolo.setEnabled(id, false); this.extensionUi.cancel(id)
    this.emitEvent({ sessionId: id, event: { type: 'spi_session_ownership', status: 'uncertain' } })
    let allowed = false
    try {
      if (!this.fileOwners.canEnterNative(id, operationId) || this.fileReservations.size || target !== undefined && this.fileLocked(target) || !this.fileOwnerCurrent(id, epoch) || this.recovering.has(id)) throw new Error('File operation in progress')
      if (target) {
        await Promise.all([...this.sessions].filter(([other, peer]) => other !== id && !peer.hasExited).map(([other]) => this.syncFileOwner(other)))
        if (this.fileOwners.competing(id, target)) throw new Error('Session file already belongs to another writer')
      }
      allowed = this.fileOwners.canEnterNative(id, operationId) && this.fileOwnerCurrent(id, epoch) && !this.fileReservations.size && !(target !== undefined && this.fileLocked(target)) && !this.recovering.has(id)
    } catch { /* Deny, do not replay the requested context mutation. */ }
    if (this.fileOwnerCurrent(id, epoch) && this.rpcWritable(runtime)) runtime.child.stdin!.write(JSON.stringify({ type: 'extension_ui_response', id: requestId, value: allowed ? 'allow' : 'deny' }) + '\n')
    if (!allowed) { this.fileOwners.denied(id, epoch, operationId); this.requestFileSync(id) }
  }

  private uiAvailable(id?: string): boolean { try { return this.hasUi(id) } catch { return false } }

  executionContext(id: string) {
    const runtime = this.sessions.get(id), generation = this.yolo.executionState(id)?.generation
    if (!runtime || generation === undefined) throw new AgentOperationError('unavailable')
    const lease = { runtime, generation }
    return { context: this.capabilityContext(id), read: () => this.executionFacts(id, lease) }
  }
  private capabilityContext(id: string): AgentCapabilityContext { return { agentBackendId: 'pi', sessionId: id, protection: PI_EXECUTION_PROTECTION, readCapabilities: this.readCapabilities } }
  private executionAdmission(id: string, owner: PiOperationOwner, phase: AgentExecutionAdmission, knownUi?: boolean) {
    const lease = owner.runtime && owner.generation !== undefined ? { runtime: owner.runtime, generation: owner.generation } : undefined
    return this.policies.canAcceptExecution(() => this.executionFacts(id, lease, knownUi), this.capabilityContext(id), phase)
  }
  private requireExecution(id: string, owner: PiOperationOwner, phase: AgentExecutionAdmission, knownUi?: boolean): void {
    const decision = this.executionAdmission(id, owner, phase, knownUi)
    if (!decision.allowed) throw new AgentOperationError(decision.reason === 'unknown-safety' || decision.reason === 'unsupported' ? 'unsupported' : 'unavailable')
  }
  private autoToolResponse(id: string, lease: PiInteractionLease | undefined, request: PiRecord): { value?: string; confirmed?: boolean; cancelled?: boolean } | null {
    try {
      const interaction = piInteraction(request, null)
      if (!interaction) return null
      const answer = this.policies.getAutoToolAnswer(() => this.executionFacts(id, lease), () => this.yolo.isEnabled(id), this.capabilityContext(id), interaction)
      return answer ? piAnswer(interaction, answer) : null
    } catch { return null }
  }
  setYoloEnabled(id: string, enabled: boolean): void {
    if (enabled === true && !this.policies.canEnableYolo(this.capabilityContext(id), PI_APPROVAL_SCOPE).allowed) throw new AgentOperationError('unsupported')
    this.yolo.setEnabled(id, enabled)
  }

  private operationOwner(id: string): PiOperationOwner { return { runtime: this.sessions.get(id), generation: this.yolo.executionState(id)?.generation } }
  private operationFacts(id: string, owner: PiOperationOwner): AgentOperationFacts {
    const session = this.sessions.get(id), execution = this.yolo.executionState(id)
    return {
      exists: !!session, current: session === owner.runtime && execution?.generation === owner.generation,
      closing: this.closing.has(id), deleting: this.deleting.has(id), recovering: this.policies.isSessionManagedBlocked?.(id) === true || this.recovering.has(id) || !!this.fileOwners.get(id)?.transitions.size || !!this.fileOwners.get(id)?.switching || !!this.fileOwners.get(id)?.boundary || (this.fileOwners.get(id)?.reset ?? 0) !== (this.fileOwners.get(id)?.publishedReset ?? 0), compacting: this.compactions.has(id),
      exited: !!session?.hasExited, shuttingDown: this.shuttingDown, ready: execution?.ready ?? false,
      stopping: execution?.stopping ?? false, running: this.running.has(id), naming: this.naming.has(id), health: this.health.get(id)?.status
    }
  }
  private uiOperationFacts(id: string, owner: PiOperationOwner): AgentUiOperationFacts {
    const liveUi = this.uiAvailable(id)
    return { ...this.operationFacts(id, owner), liveUi }
  }

  private currentLease(id: string, lease: PiInteractionLease): boolean {
    return this.sessions.get(id) === lease.runtime && this.yolo.executionState(id)?.generation === lease.generation && !lease.runtime.hasExited
  }
  private executionFacts(id: string, lease: PiInteractionLease | undefined, knownUi?: boolean): AgentExecutionFacts | undefined {
    if (!lease) return undefined
    // hasUi is an injected callback: capture every owner/guard fact AFTER it returns.
    const liveUi = knownUi ?? this.uiAvailable(id), state = this.yolo.executionState(id)
    return {
      generation: state?.generation ?? lease.generation,
      lifecycle: this.shuttingDown || this.closing.has(id) ? 'closing' : this.deleting.has(id) ? 'deleting' : this.policies.isSessionManagedBlocked?.(id) === true || this.recovering.has(id) || !!this.fileOwners.get(id)?.transitions.size || this.fileOwners.get(id)?.switching || this.fileOwners.get(id)?.boundary || (this.fileOwners.get(id)?.reset ?? 0) !== (this.fileOwners.get(id)?.publishedReset ?? 0) ? 'recovering' : 'open',
      health: this.health.get(id)?.status, ready: state?.ready ?? false, held: state?.held ?? true,
      liveUi, stopping: state?.stopping ?? false, retired: !this.currentLease(id, lease), exited: !!lease.runtime.hasExited
    }
  }

  async open(cwd: string, sessionPath?: string, requestedId?: string): Promise<{ sessionId: string; state: PiState }> {
    // requestedId is adapter-internal; legacy IPC still supplies only cwd/sessionPath.
    // Only existing session files have an identity. New sessions in the same cwd stay independent.
    if (!sessionPath) return this.startSession(cwd, undefined, undefined, requestedId)
    const key = sessionFileKey(cwd, sessionPath)
    const known = this.sessionForFile(key)
    if (known && this.closing.has(known)) throw new Error('session is closing')
    const pending = this.opening.get(key)
    if (pending) {
      const opened = await pending
      if (requestedId && opened.sessionId !== requestedId) throw new Error('Session already belongs to another runtime')
      return opened
    }
    // Reserve/coalesce before the first await, including cache misses. A switch cannot
    // claim this file while all living writers are being queried or a new writer starts.
    const request = Promise.resolve().then(() => this.withFileOwner(key, async id => {
      if (id) {
        if (requestedId && id !== requestedId) throw new Error('Session already belongs to another runtime')
        const state = await this.getState(id)
        if (this.sessionFiles.get(id) !== key) throw new Error('Session file changed while opening')
        return { sessionId: id, state }
      }
      return this.startSession(cwd, key, undefined, requestedId)
    }))
    this.opening.set(key, request)
    try { return await request }
    finally { if (this.opening.get(key) === request) this.opening.delete(key) }
  }

  private async startSession(cwd: string, sessionPath?: string, reuseId?: string, requestedId?: string): Promise<{ sessionId: string; state: PiState }> {
    if (this.shuttingDown) throw new Error('sPi is shutting down')
    const selection: PiLauncherSelection = typeof this.piPath === 'function' ? await this.piPath() : { piPath: this.piPath, nodePath: this.nodePath() }
    assertAgentOperation()
    if (this.shuttingDown) throw new Error('sPi is shutting down')
    // cwd 不存在时 spawn 会报 ENOENT（Node 行为），提前给出可读错误
    if (!existsSync(cwd)) throw new Error(`目录不存在: ${cwd}`)
    if (!existsSync(this.extensionPath)) throw new Error('sPi 会话扩展缺失，拒绝启动: ' + this.extensionPath)
    if (!existsSync(piContextProtocolPath(this.extensionPath))) throw new Error('sPi 上下文协议资源缺失，拒绝启动: ' + piContextProtocolPath(this.extensionPath))
    const id = reuseId || requestedId || randomUUID()
    if (!reuseId && this.sessions.has(id)) throw new Error('Session runtime ID is already open')
    this.contextRequests.delete(id)
    this.compactions.forget(id)
    const token = randomUUID()
    this.policies.forgetExecutionAcknowledgement('pi', id)
    const generation = this.yolo.open(id)
    if (!reuseId) this.messages.open(id)
    let started = false
    let retired = false
    let drained = false
    let s: PiSession
    try { selection.validate?.(); s = new PiSession(id, cwd, sessionPath, selection.piPath, this.extensionPath, token, selection.nodePath, this.runtimeEnvironment) }
    catch (error) { this.yolo.close(id); if (!reuseId) this.messages.close(id); throw error }
    const lease: PiInteractionLease = { runtime: s, generation }
    let resolveReady!: () => void
    let rejectReady!: (error: Error) => void
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    const timer = setTimeout(() => rejectReady(new Error('sPi 会话扩展未就绪，拒绝启动会话')), 15000)
    s.onEvent = (e) => {
      if (retired || drained || this.sessions.get(id) !== s) return
      // Read permission outlives write permission. Never run lifecycle/UI/queue logic on a tail.
      if (s.hasExited) { this.emitTail(id, e); return }
      if (!this.currentLease(id, lease)) return
      const prior = this.activity.get(id)
      const progress = isSessionProgressEvent(e)
      this.activity.set(id, { at: Date.now(), revision: (prior?.revision ?? 0) + 1, progress: (prior?.progress ?? 0) + (progress ? 1 : 0) })
      if (progress) this.markResponsive(id, s, true, e.type === 'agent_start')
      if (retired || !this.currentLease(id, lease)) return
      if (e.type === 'spi_context_transition') {
        // Child-only control frame. Never project/broadcast it, including malformed tokens.
        if (e.token !== token || e.protocol !== 1 || typeof e.operationId !== 'string' || !/^[a-f0-9-]{36}$/.test(e.operationId) || !['newSession', 'switchSession', 'fork', 'importFromJsonl'].includes(String(e.method))) return
        if (e.phase === 'begin') {
          if (this.fileOwners.beginNative(id, e.operationId, typeof e.parentId === 'string' ? e.parentId : undefined)) this.emitEvent({ sessionId: id, event: { type: 'spi_session_ownership', status: 'uncertain' } })
        } else if (e.phase === 'end' && ['completed', 'cancelled', 'failed'].includes(String(e.outcome)) && typeof e.nativeId === 'string' && e.nativeId && typeof e.cwd === 'string' && e.cwd) {
          const file = typeof e.file === 'string' && e.file ? sessionFileKey(e.cwd, e.file) : undefined
          if (this.fileOwners.endNative(id, e.operationId, file, e.nativeId)) this.requestFileSync(id)
        }
        return
      }
      if (e.type === 'extension_ui_request') {
        if (e.method === 'notify' && typeof e.message === 'string' && e.message.startsWith('spi-title-result:' + token + ':')) {
          try {
            const result = JSON.parse(e.message.slice(('spi-title-result:' + token + ':').length))
            const pending = this.titleResults.get(result.requestId)
            if (pending?.session === s) {
              if (typeof result.name === 'string' && result.name.trim() && result.name.length <= 120 && !/[\x00-\x1f\x7f]/.test(result.name)) pending.resolve(result.name.trim())
              else {
                const code = typeof result.errorCode === 'string' && Object.hasOwn(namingErrors, result.errorCode) ? result.errorCode as SessionNameErrorCode : undefined
                pending.reject(new Error(code ? `AI naming failed [${code}]: ${namingErrors[code]}` : 'AI naming failed; check the session model/network and try again'))
              }
            }
          } catch {}
          return
        }
        if (e.method === 'select' && typeof e.title === 'string' && e.title.startsWith('spi-session-boundary:' + token + ':')) {
          try {
            const data = JSON.parse(e.title.slice(('spi-session-boundary:' + token + ':').length))
            const target = typeof data.target === 'string' && data.target ? sessionFileKey(typeof data.cwd === 'string' ? data.cwd : s.cwd, resolvePiPath(data.target, { ...nativePiPathContext(this.runtimeEnvironment), cwd: typeof data.cwd === 'string' ? data.cwd : s.cwd })) : undefined
            void this.prepareFileSwitch(id, s, String(e.id), typeof data.operationId === 'string' ? data.operationId : '', target).catch(() => {})
          } catch { /* Never acknowledge malformed private mutations. */ }
          return
        }
        if (e.method === 'notify' && typeof e.message === 'string' && e.message.startsWith('spi-session-current:' + token + ':')) {
          try {
            const data = JSON.parse(e.message.slice(('spi-session-current:' + token + ':').length))
            if (typeof data.cwd !== 'string' || !data.cwd) throw new Error('Invalid private context')
            const epoch = this.fileOwners.get(id), replacement = epoch?.bridge === true
            this.fileOwners.ready(id, data.cwd, typeof data.file === 'string' && data.file ? sessionFileKey(data.cwd, data.file) : undefined, typeof data.reason === 'string' ? data.reason : undefined)
            if (replacement && epoch) { epoch.notifiedReset = epoch.reset; this.queues.delete(id); this.emitEvent({ sessionId: id, event: { type: 'spi_session_ownership', status: 'reset' } }) }
            if (started) this.requestFileSync(id)
          } catch { this.fileOwners.dirty(id) }
          return
        }
        if (e.method === 'notify' && e.message === 'spi-permission-ready:' + token) {
          this.yolo.ready(id)
          if (this.currentLease(id, lease)) resolveReady()
          return
        }
        if (e.method === 'select' && typeof e.title === 'string' && e.title.startsWith('spi-permission:' + token + ':')) {
          const reqId = String(e.id)
          const reply = (request?: AgentNativeExecutionRequest) => {
            const read = () => this.executionFacts(id, lease), context = this.capabilityContext(id)
            const allow = request !== undefined && this.policies.canAcceptExecution(read, context, 'deliver').allowed &&
              this.policies.canExecuteNative(read, request).allowed && this.policies.canAcceptExecution(read, context, 'deliver').allowed
            const stream = s.child.stdin
            if (!this.currentLease(id, lease) || !this.rpcWritable(s) || !stream) return
            stream.write(JSON.stringify({ type: 'extension_ui_response', id: reqId, value: allow ? 'allow' : 'deny' }) + '\n')
          }
          try { reply(JSON.parse(e.title.slice(('spi-permission:' + token + ':').length))) }
          catch {
            console.error('[sPi session bridge] Invalid execution request')
            try { reply() } catch { /* Best effort deny, never retry an Allow. */ }
          }
          return
        }
      }
      if (e.type === 'agent_start') { this.fileOwners.running(id, true); this.running.add(id); this.yolo.begin(id); this.messages.activity(id, true) }
      if (e.type === 'agent_settled') { this.fileOwners.running(id, false); this.running.delete(id); this.extensionUi.cancel(id); if (!this.compactions.has(id)) this.messages.activity(id, false); this.requestFileSync(id) }
      if (/^(session_|new_session|switch_session|fork_session)/.test(e.type)) { this.fileOwners.dirty(id); this.requestFileSync(id) }
      if (e.type === 'queue_update') this.queues.set(id, { steering: Array.isArray(e.steering) ? [...e.steering] : [], followUp: Array.isArray(e.followUp) ? [...e.followUp] : [] })
      if (['model_changed', 'compaction_start', 'compaction_end'].includes(e.type)) this.contextRequests.delete(id)
      if (e.type === 'compaction_start') {
        this.observedCompactions.set(id, e.reason === 'manual' ? 'manual' : e.reason === 'threshold' || e.reason === 'overflow' ? 'automatic' : 'unknown')
        this.messages.block(id)
      }
      if (e.type === 'compaction_end') { this.observedCompactions.delete(id); if (!this.compactions.has(id)) this.messages.wake(id) }
      // Internal approval results must never be forgeable through regular pi records.
      if (String(e.type).startsWith('spi_')) return
      if (this.extensionUi.receive(id, e, lease)) return
      this.emitEvent({ sessionId: id, event: e })
    }
    s.onStderr = (t) => console.error(`[pi:${id.slice(0, 8)}] stderr:`, t)
    s.onExit = () => {
      rejectReady(new Error(s.failureMessage || 'Pi exited before the session became ready'))
      if (this.sessions.get(id) !== s) return
      this.policies.forgetExecutionAcknowledgement('pi', id)
      this.observedCompactions.delete(id)
      this.extensionUi.cancel(id)
      this.extensionUi.forget(id)
      for (const pending of this.titleResults.values()) if (pending.session === s) pending.reject(new Error('Pi session exited during AI naming'))
      this.running.delete(id); this.queues.delete(id); this.fileOwners.exited(id)
      if (!this.recovering.has(id)) this.health.set(id, { status: 'exited', checkedAt: Date.now() })
      this.yolo.close(id)
      if ((started || reuseId) && !this.closing.has(id) && !this.shuttingDown) {
        // Keep the tab, file identity and outbox available for explicit recovery.
        if (this.messages.hasSession(id)) this.messages.freeze(id)
        if (!this.recovering.has(id)) this.publishHealth(id, { status: 'exited', checkedAt: Date.now() })
      } else if (!reuseId) this.messages.close(id)
    }
    s.onDrained = () => {
      drained = true
      if (this.sessions.get(id) !== s) return
      // Deliberate close is published only AFTER all permitted output, never ahead of the tail.
      if ((started || reuseId) && !this.closing.has(id) && !this.shuttingDown) return
      this.releaseSession(id, s, started || !!reuseId)
    }
    this.sessions.set(id, s)
    let finishInitialization!: () => void
    const initial = { runtime: s, done: new Promise<void>(resolve => { finishInitialization = resolve }) }
    this.initializations.set(id, initial)
    const fileEpoch = this.fileOwners.attach(id, { runtime: s, generation }, cwd)
    fileEpoch.fresh = !sessionPath
    fileEpoch.target = sessionPath ? sessionFileKey(cwd, sessionPath) : undefined
    try {
      const [state] = await Promise.all([s.sendCommand('get_state') as Promise<PiState>, ready])
      if (this.sessions.get(id) !== s || s.hasExited || !this.rpcWritable(s) || this.closing.has(id)) throw new Error('session closed while opening')
      const file = state.sessionFile || sessionPath
      this.observeFileState(id, fileEpoch, fileEpoch.version, fileEpoch.workVersion, { ...state, sessionFile: file })
      this.fileOwners.published(id, fileEpoch, fileEpoch.version)
      const durable = this.sessionFiles.get(id)
      if (durable && existsSync(durable)) this.notifiedDurableFiles.set(fileEpoch, durable)
      started = true
      this.activity.set(id, { at: Date.now(), revision: 0, progress: 0 })
      if (!reuseId) this.health.set(id, { status: 'healthy', checkedAt: Date.now(), revision: ++this.healthRevision })
      return { sessionId: id, state: this.presentState(id, state) }
    } catch (error) {
      retired = true
      this.closing.add(id)
      this.extensionUi.cancel(id)
      this.extensionUi.forget(id)
      if (!reuseId) this.messages.close(id)
      this.yolo.close(id)
      // A failed NEW startup cannot release its file reservation/visibility while a
      // child may still write. Failed recovery remains an explicit retryable tab.
      if (!reuseId) {
        try { await s.terminate(); this.releaseSession(id, s, false) }
        catch { /* Keep the child quarantined/tracked; later drain or shutdown owns cleanup. */ }
      } else { s.kill(); this.closing.delete(id) }
      if (this.sessions.get(id) !== s) this.closing.delete(id)
      throw error
    } finally {
      clearTimeout(timer)
      if (this.initializations.get(id) === initial) this.initializations.delete(id)
      finishInitialization()
    }
  }

  /** Call only after exit/output drain; late completions never remove a replacement owner. */
  private releaseSession(id: string, session: PiSession, notify = true): void {
    if (this.sessions.get(id) !== session) return
    this.sessions.delete(id); this.sessionFiles.delete(id); this.closing.delete(id); this.fileOwners.remove(id, session); this.legacyHistoryPending.delete(id)
    this.health.delete(id); this.activity.delete(id); this.running.delete(id); this.queues.delete(id)
    this.observedCompactions.delete(id); this.contextRequests.delete(id); this.compactions.forget(id)
    if (notify) this.emitClosed(id)
  }

  private emitTail(id: string, event: PiRecord): void {
    const output = ['message_start', 'message_update', 'message_end', 'tool_execution_start', 'tool_execution_update', 'tool_execution_end', 'turn_start', 'turn_end', 'agent_end', 'entry_appended', 'extension_error'].includes(event.type)
    const notify = event.type === 'extension_ui_request' && event.method === 'notify' && typeof event.message === 'string' && !/^(spi-permission-ready:|spi-title-result:|spi-session-current:|spi-session-boundary:)/.test(event.message)
    if (output || notify) this.emitEvent({ sessionId: id, event })
  }

  private publishHealth(id: string, health: SessionHealth, state?: PiState, messages?: unknown[]): SessionHealth {
    const snapshot = { ...health, revision: ++this.healthRevision }
    this.health.set(id, snapshot)
    this.emitEvent({ sessionId: id, event: { type: 'spi_session_health', health: snapshot, state, messages } })
    return snapshot
  }

  private rpcWritable(session: PiSession): boolean {
    const input = session.child.stdin
    return !!input && !input.destroyed && !input.writableEnded && input.writable !== false
  }

  private markResponsive(id: string, session: PiSession, progressed = false, replayHealthy = false): SessionHealth | undefined {
    if (this.sessions.get(id) !== session || session.hasExited || !this.rpcWritable(session) || this.closing.has(id) || this.recovering.has(id) || this.deleting.has(id) || this.shuttingDown) return
    const health = this.health.get(id)
    if (health?.status === 'unresponsive' || (health?.status === 'healthy' && (replayHealthy || (health.stalled && progressed)))) {
      // Task starts and already-requested state replies replay the live owner's status
      // so a missed healthy event cannot strand the renderer. No extra RPC, queue resume or hold release.
      return this.publishHealth(id, { status: 'healthy', checkedAt: Date.now() })
    }
  }

  /** On-demand only: explicit checks, send failures or user submissions blocked by a stale busy state.
   * Coalesced host observation: one starter's expiry is never transport failure. Public APIs validate callers.
   */
  checkSession(id: string): Promise<SessionHealth> { return runAgentBackground(() => this.checkSessionInBackground(id)) }
  private checkSessionInBackground(id: string): Promise<SessionHealth> {
    const pending = this.checking.get(id)
    if (pending) return pending
    const owner = this.operationOwner(id), session = owner.runtime
    if (!session || this.closing.has(id) || this.shuttingDown) return Promise.reject(new Error('session unavailable'))
    if (this.recovering.has(id) || this.compactions.has(id)) return Promise.resolve(this.health.get(id)!)
    if (session.hasExited) return Promise.resolve(this.publishHealth(id, { status: 'exited', checkedAt: Date.now() }))
    const fileEpoch = this.fileOwners.get(id), fileVersion = fileEpoch?.version, fileWork = fileEpoch?.workVersion
    const revision = this.activity.get(id)?.revision
    const progress = this.activity.get(id)?.progress ?? 0
    return this.lifecycle.check(id, async () => {
      try {
        const state = await session.sendCommand('get_state', {}, 5000) as PiState
        if (!this.operationFacts(id, owner).current || session.hasExited || !this.rpcWritable(session) || this.recovering.has(id) || this.closing.has(id) || this.shuttingDown) return this.health.get(id) || { status: 'exited' as const, checkedAt: Date.now() }
        if (fileEpoch && (fileEpoch.switching || fileEpoch.transitions.size || fileEpoch.version !== fileVersion)) {
          // A successful liveness read is not permission to apply an outgoing context.
          // Pending/changed ownership is NOT a dead RPC stream; never unseal or wake here.
          this.requestFileSync(id)
          return this.publishHealth(id, { status: 'healthy', checkedAt: Date.now() })
        }
        if (this.observeFileState(id, fileEpoch, fileVersion, fileWork, state) || fileEpoch && this.fileOwners.needsRefresh(fileEpoch)) this.requestFileSync(id)
        // Events occurring while the probe was in flight outrank its snapshot.
        if (this.activity.get(id)?.revision !== revision) return this.publishHealth(id, { status: 'healthy', checkedAt: Date.now() })
        let messages: unknown[] | undefined
        if (!state.isStreaming && !state.isCompacting && (this.running.has(id) || this.health.get(id)?.status !== 'healthy')) {
          const data = await session.sendCommand('get_messages', {}, 5000) as { messages: unknown[] }
          if (!this.operationFacts(id, owner).current || session.hasExited || !this.rpcWritable(session) || this.recovering.has(id) || this.closing.has(id) || this.shuttingDown || this.activity.get(id)?.revision !== revision) return this.health.get(id) || { status: 'healthy' as const, checkedAt: Date.now() }
          messages = data.messages
        }
        const stalled = (state.isStreaming || !!state.isCompacting) && Date.now() - (this.activity.get(id)?.at ?? Date.now()) > 120000
        // A missing field is unknown, not false. Clear before publishing so an observer's newer
        // compaction_start cannot be erased, and never calibrate a replacement owner/generation.
        if (state.isCompacting === false && !session.hasExited && this.rpcWritable(session) && this.activity.get(id)?.revision === revision) this.observedCompactions.delete(id)
        // Publish before a queue wake can produce new events, never after it.
        const health = this.publishHealth(id, { status: 'healthy', checkedAt: Date.now(), stalled }, this.presentState(id, state), messages)
        if (!this.operationFacts(id, owner).current || session.hasExited || this.recovering.has(id) || this.closing.has(id) || this.shuttingDown) return this.health.get(id) || health
        if (!state.isStreaming && !state.isCompacting) this.running.delete(id)
        if (!this.compactions.has(id)) this.messages.reconcile(id, piOutboxState(state))
        return health
      } catch {
        if (!this.operationFacts(id, owner).current || this.recovering.has(id) || this.closing.has(id) || this.shuttingDown) return this.health.get(id) || { status: 'exited' as const, checkedAt: Date.now() }
        // A probe issued before fresh work must not resurrect an old failure or stop a live task.
        if (!session.hasExited && this.rpcWritable(session) && (this.activity.get(id)?.progress ?? 0) !== progress) {
          return this.markResponsive(id, session, true) || this.health.get(id) || { status: 'healthy', checkedAt: Date.now() }
        }
        const failed: SessionHealth = { status: session.hasExited ? 'exited' : 'unresponsive', checkedAt: Date.now() }
        // Freeze manual replies too, BEFORE queue/audit observers can synchronously re-enter.
        this.health.set(id, failed)
        if (this.yolo.isReady(id)) this.yolo.hold(id)
        this.messages.freeze(id)
        this.extensionUi.cancel(id)
        return this.publishHealth(id, failed)
      }
    })
  }

  /** Explicit, destructive restart. No prompt or tool is replayed automatically.
   * onCommitted is host-internal: it runs synchronously, once, only for the call that starts the flight,
   * after native admission and fencing. Rejected or joining calls never invoke it.
   */
  recoverSession(id: string, onCommitted?: () => void): Promise<SessionRecoveryResult> {
    const pending = this.recovering.get(id)
    if (pending) return pending
    const old = this.sessions.get(id)
    let file = this.sessionFiles.get(id)
    if (!old || this.closing.has(id) || this.deleting.has(id) || this.shuttingDown) return Promise.reject(new Error('session unavailable'))
    if (this.fileOwners.get(id) && this.fileOwners.isFenced(this.fileOwners.get(id)!)) return Promise.reject(new Error('Session file ownership is changing'))
    if (!file || !existsSync(file)) return Promise.reject(new Error('会话文件尚未保存或已丢失，无法安全恢复；请保留草稿后新建会话'))
    return this.lifecycle.recover(id, {
      current: () => this.sessions.get(id) === old && !this.shuttingDown && !this.closing.has(id) && !this.deleting.has(id),
      freeze: () => {
        // The selection changes before notification; an observer failure cannot skip the fences below.
        if (this.yolo.executionState(id)) try { this.yolo.setEnabled(id, false) } catch { /* Already disabled. */ }
        this.policies.forgetExecutionAcknowledgement('pi', id)
        this.health.set(id, { status: 'recovering', checkedAt: Date.now() })
        if (this.yolo.isReady(id)) this.yolo.hold(id)
        this.messages.freeze(id)
        this.extensionUi.cancel(id)
        onCommitted?.()
        this.publishHealth(id, { status: 'recovering', checkedAt: Date.now() })
      },
      terminate: async () => {
        const epoch = this.fileOwners.get(id)
        if (!epoch || epoch.runtime !== old || this.fileOwners.isFenced(epoch)) throw new Error('Session file ownership is not confirmed; close or check the session first')
        const stableIdentity = epoch.bridge && !epoch.transitions.size && !epoch.boundary && epoch.confirmed === epoch.version && epoch.reset === epoch.publishedReset
        if (!old.hasExited && !stableIdentity) {
          const version = epoch.version, work = epoch.workVersion
          const state = await old.sendCommand('get_state', {}, 5000) as PiState
          this.observeFileState(id, epoch, version, work, state)
          file = this.sessionFiles.get(id)
        } else if (old.hasExited && !stableIdentity && !(epoch.confirmed < 0 && epoch.reset === 0 && !epoch.boundary && epoch.target === file)) throw new Error('Exited session file ownership is unknown')
        if (!file || !existsSync(file)) throw new Error('Session file is unavailable')
        await old.terminate()
      },
      retire: () => this.retireRuntime(id, old),
      replace: async () => {
        this.queues.delete(id); this.observedCompactions.delete(id)
        this.extensionUi.forget(id)
        const { state } = await this.startSession(this.fileOwners.get(id)?.cwd ?? old.cwd, file, id)
        const runtime = this.sessions.get(id)
        this.running.delete(id)
        const messages = await this.getMessages(id)
        if (this.shuttingDown || this.sessions.get(id) !== runtime || runtime?.hasExited || this.closing.has(id)) throw new Error('Session changed during recovery')
        const health = this.publishHealth(id, { status: 'healthy', checkedAt: Date.now() }, state, messages)
        return { state, messages, health }
      },
      failed: () => {
        if (this.shuttingDown) return
        // A failed replacement stays tracked and can be terminated on the next attempt.
        if (!this.sessions.has(id)) this.sessions.set(id, old)
        if (file) this.sessionFiles.set(id, file)
        this.publishHealth(id, { status: this.sessions.get(id)?.hasExited ? 'exited' : 'unresponsive', checkedAt: Date.now() })
      }
    })
  }

  async close(sessionId: string): Promise<void> {
    if (this.recovering.has(sessionId)) throw new Error('Session is recovering; please wait')
    const s = this.sessions.get(sessionId)
    if (!s) return
    this.closing.add(sessionId)
    this.policies.forgetExecutionAcknowledgement('pi', sessionId)
    if (s.hasExited) {
      this.observedCompactions.delete(sessionId)
      this.messages.close(sessionId); this.yolo.close(sessionId)
      // onDrained may already have run on an unexpected exit. Keep receiving any remaining tail.
      await s.terminate()
      this.releaseSession(sessionId, s)
      return
    }
    this.messages.close(sessionId)
    if (this.yolo.isReady(sessionId)) this.yolo.stop(sessionId)
    this.extensionUi.cancel(sessionId)
    try {
      await s.sendCommand('abort', {}, 3000)
    } catch {}
    s.close()
  }

  closeAll(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.shuttingDown = true
    this.lifecycle.close()
    this.compactions.close()
    let resolve!: () => void, reject!: (error: unknown) => void
    this.shutdownPromise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    this.unsubscribeYolo()
    const sessions = [...this.sessions]
    // Freeze every session before any permission observer can run during shutdown.
    for (const [id] of sessions) { this.closing.add(id); this.policies.forgetExecutionAcknowledgement('pi', id); if (this.yolo.isReady(id)) this.yolo.hold(id) }
    this.extensionUi.closeAll()
    const waits = sessions.map(([id, session]) => {
      this.messages.close(id)
      try { session.close(); return session.waitForExit().catch(() => session.terminate()).then(() => this.releaseSession(id, session)) } catch (error) { return Promise.reject(error) }
    })
    void Promise.allSettled(waits).then(results => {
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
      if (failures.length) reject(new AggregateError(failures, 'Pi sessions did not exit or drain output')); else resolve()
    })
    return this.shutdownPromise
  }

  async sendPrompt(sessionId: string, text: string, mode: 'normal' | 'steer' | 'followUp', images?: Array<{ data: string; mimeType: string }>): Promise<void> {
    await this.sendPromptWithResult(sessionId, text, mode, images)
  }

  /** Private adapter view of the same native handoff; not a second outbox or public command tunnel. */
  async promptForBackend(sessionId: string, text: string, mode: 'normal' | 'steer' | 'followUp', images: ImageRef[]): Promise<unknown> {
    this.getCwd(sessionId)
    const owner = this.operationOwner(sessionId)
    this.requireExecution(sessionId, owner, 'deliver')
    if (!this.policies.canHandoffBackendMessage(this.uiOperationFacts(sessionId, owner)).allowed) throw new Error('Session is unavailable')
    const value = validateMessageContent(text, images)
    return this.sendPromptWithResult(sessionId, value.text, mode, value.images, owner)
  }

  private async sendPromptWithResult(sessionId: string, text: string, mode: 'normal' | 'steer' | 'followUp', images?: Array<{ data: string; mimeType: string }>, backendOwner?: PiOperationOwner): Promise<unknown> {
    const owner = backendOwner ?? this.operationOwner(sessionId), s = owner.runtime
    if (!s) throw new Error('session not found')
    if (!this.policies.canSendLegacyPrompt(this.operationFacts(sessionId, owner)).allowed) throw new Error('Session unavailable; check or recover it first')
    this.requireExecution(sessionId, owner, 'deliver')
    // RPC 要求每个图片对象带 type:"image"
    const imgField = images?.length
      ? { images: images.map((im) => ({ type: 'image', data: im.data, mimeType: im.mimeType })) }
      : {}
    // Payload validation/accessors and the UI callback may have changed the owner or admission.
    if (backendOwner && !this.policies.canHandoffBackendMessage(this.uiOperationFacts(sessionId, owner)).allowed) throw new Error('Session is unavailable')
    if (!this.policies.canSendLegacyPrompt(this.operationFacts(sessionId, owner)).allowed) throw new Error('Session unavailable; check or recover it first')
    this.requireExecution(sessionId, owner, 'deliver')
    if (mode === 'followUp') {
      return this.executionCommand(sessionId, s, 'follow_up', { message: text, ...imgField })
    } else if (mode === 'steer') {
      return this.executionCommand(sessionId, s, 'prompt', { message: text, streamingBehavior: 'steer', ...imgField })
    } else {
      return this.executionCommand(sessionId, s, 'prompt', { message: text, ...imgField })
    }
  }

  async abort(sessionId: string): Promise<PiQueue> {
    const result = await this.stopSession(sessionId)
    if (!result.acknowledged) throw result.error
    return result.queue
  }

  /** Preserve successful clear_queue data even if the subsequent abort cannot be confirmed. */
  async cancelForBackend(sessionId: string): Promise<{ status: 'requested' | 'unconfirmed'; returnedQueue?: PiQueue }> {
    this.getCwd(sessionId)
    const result = await this.stopSession(sessionId)
    return { status: result.acknowledged ? 'requested' : 'unconfirmed', ...(result.returned ? { returnedQueue: result.queue } : {}) }
  }

  private async stopSession(sessionId: string): Promise<{ queue: PiQueue; returned: boolean; acknowledged: boolean; error?: unknown }> {
    assertAgentOperation()
    // An accepted Stop is finished by the host: losing the window cannot strand a cleared queue without abort.
    return runAgentBackground(() => this.stopOwnedSession(sessionId))
  }

  private async stopOwnedSession(sessionId: string): Promise<{ queue: PiQueue; returned: boolean; acknowledged: boolean; error?: unknown }> {
    if (this.recovering.has(sessionId)) throw new Error('Session is recovering; please wait')
    const owner = this.operationOwner(sessionId), s = owner.runtime
    if (!s) return { queue: { steering: [], followUp: [] }, returned: false, acknowledged: true }
    const result = await this.lifecycle.stop({
      hold: () => this.yolo.executionState(sessionId) ? this.yolo.beginStop(sessionId) : () => {},
      pause: () => this.messages.pause(sessionId),
      current: () => this.operationFacts(sessionId, owner).current && !s.hasExited && !this.recovering.has(sessionId) && !this.closing.has(sessionId) && !this.shuttingDown,
      clearNativeQueue: () => s.sendCommand('clear_queue', {}, 3000) as Promise<PiQueue>,
      cancelInteractions: () => this.extensionUi.cancel(sessionId),
      abort: () => s.sendCommand('abort')
    })
    return { queue: result.returnedQueue ?? { steering: [], followUp: [] }, returned: Object.hasOwn(result, 'returnedQueue'), acknowledged: result.acknowledged, error: result.error }
  }

  private canInjectPriority(id: string, state: PiState): boolean {
    const observed = this.observedCompactions.get(id)
    if (this.compactions.has(id) || observed === 'manual' || observed === 'unknown') return false
    // Pi keeps its run active during automatic compaction and accepts prompt+steer into its
    // native steering queue. Do not demote that message to a post-settlement GUI outbox send.
    return state.isStreaming || (!state.isCompacting && observed === undefined)
  }

  async submitMessage(id: string, message: MessageSubmission): Promise<{ id: string }> {
    this.getCwd(id)
    const owner = this.operationOwner(id)
    this.requireExecution(id, owner, 'enqueue')
    if (!this.policies.canSubmitMessage(this.uiOperationFacts(id, owner)).allowed) throw new Error('会话尚未就绪，请检查或恢复会话')
    if (message.priority) {
      // Steer cuts in line: inject into the live Pi run before its next model call,
      // or start a run when idle — instead of waiting in the outbox for the session
      // to become idle. While outbox work is held (dispatching/editing/paused), keep
      // the outbox order at the front instead of racing an in-flight handoff.
      const session = owner.runtime
      if (session && !this.closing.has(id) && !this.compactions.has(id)) {
        const state = (await session.sendCommand('get_state', {}, 5000)) as PiState
        if (!this.operationFacts(id, owner).current || this.closing.has(id)) throw new Error('session is closing')
        const admission = this.uiOperationFacts(id, owner)
        if (!this.policies.canSubmitMessage(admission).allowed) throw new Error('会话尚未就绪，请检查或恢复会话')
        if (!admission.compacting && this.canInjectPriority(id, state) && (state.isStreaming || this.messages.snapshot(id).items.length === 0)) {
          const value = validateMessageContent(message.text, message.images ?? [])
          const imgField = value.images.length
            ? { images: value.images.map(image => ({ type: 'image', ...image })) }
            : {}
          const current = this.uiOperationFacts(id, owner)
          if (!this.policies.canSubmitMessage(current).allowed) throw new Error('会话尚未就绪，请检查或恢复会话')
          if (!current.compacting && this.canInjectPriority(id, state)) {
            this.requireExecution(id, owner, 'deliver')
            // This bypasses the outbox receipts, so a failure after the write attempt (e.g. a response
            // timeout) must not look retryable: Pi may already have accepted the steer.
            try { await this.executionCommand(id, session, 'prompt', { message: value.text, streamingBehavior: 'steer', ...imgField }) }
            catch (error) { throw error instanceof AgentOperationError ? error : piOperationFailure(error, true) }
            return { id: message.clientId }
          }
        }
      }
    }
    if (!this.policies.canSubmitMessage(this.uiOperationFacts(id, owner)).allowed) throw new Error('会话尚未就绪，请检查或恢复会话')
    this.requireExecution(id, owner, 'enqueue')
    const calibrate = this.messages.needsCalibration(id)
    const receipt = this.messages.submit(id, message)
    // An actual user send must not disappear into a queue whose settled event was lost.
    // Idle sends already query state in drain(); probe separately only if they are blocked.
    if (calibrate && !this.compactions.has(id)) void this.checkSession(id).catch(() => {})
    return receipt
  }
  getPendingMessages(id: string) { return piOutboxSnapshot(this.messages.snapshot(id)) }
  editPendingMessage(id: string, messageId: string, revision: number): void { piOutboxEdit(() => this.messages.edit(id, messageId, revision)) }
  updatePendingMessage(id: string, messageId: string, revision: number, text: string, images: ImageRef[]): void { piOutboxEdit(() => this.messages.update(id, messageId, revision, text, images)) }
  finishEditingMessage(id: string, messageId: string, revision: number): void { piOutboxEdit(() => this.messages.finishEditing(id, messageId, revision)) }
  cancelPendingMessage(id: string, messageId: string, revision: number): void { piOutboxEdit(() => this.messages.cancel(id, messageId, revision)) }
  resumePendingMessages(id: string): void {
    if (!this.policies.canResumePendingMessages(this.operationFacts(id, this.operationOwner(id))).allowed) throw new Error('请先检查或恢复会话')
    this.messages.resume(id)
    if (this.messages.needsCalibration(id)) void this.checkSession(id).catch(() => {})
  }

  /** Pi-only compatibility identity. Never expose this native handle over IPC. */
  backendRuntime(id: string): object | undefined { return this.sessions.get(id) }
  backendRuntimeCurrent(id: string, runtime: object): boolean {
    return this.sessions.get(id) === runtime && !this.sessions.get(id)?.hasExited && !this.closing.has(id) && !this.deleting.has(id) && !this.recovering.has(id)
  }
  async closeAndWait(id: string): Promise<void> {
    const runtime = this.sessions.get(id)
    await this.close(id)
    if (!runtime) return
    // Pi runs extension session_shutdown hooks and reaps its detached children after stdin EOF.
    // SIGKILL only once the bounded graceful wait (EOF, then delayed SIGTERM) has expired.
    try { await runtime.waitForExit() } catch { await runtime.terminate() }
  }

  sessionInTransition(id: string): boolean { const epoch = this.fileOwners.get(id); return this.recovering.has(id) || this.deleting.has(id) || this.closing.has(id) || this.compactions.has(id) || !!epoch?.switching || !!epoch?.boundary || !!epoch?.transitions.size }
  sessionAlive(id: string): boolean { const session = this.sessions.get(id); return !!session && !session.hasExited }
  sessionFile(id: string): string | undefined { return this.sessionFiles.get(id) || this.sessions.get(id)?.sessionPath }
  sessionForFile(file: string): string | undefined {
    const key = sessionFileKey('.', file)
    for (const [id, session] of this.sessions) if (this.sessionFiles.get(id) === key || (!this.sessionFiles.has(id) && session.sessionPath && sessionFileKey(session.cwd, session.sessionPath) === key)) return id
    return undefined
  }
  async renameSession(id: string, name: string): Promise<void> {
    if (!name.trim() || name.length > 120 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('Invalid session name')
    const owner = this.operationOwner(id), facts = this.operationFacts(id, owner)
    if (!this.policies.canRenameSession(facts).allowed) {
      if (facts.recovering || facts.deleting || facts.closing) throw new Error('Session is unavailable')
      if (!facts.exists) throw new Error('session not found')
      throw new Error('Session is unavailable')
    }
    await owner.runtime!.sendCommand('set_session_name', { name: name.trim() })
  }
  deleteSessionFile(file: string, remove: () => Promise<void>): Promise<void> {
    return this.withFileOwner(file, id => this.deleteOwnedSessionFile(file, remove, id))
  }
  private async deleteOwnedSessionFile(file: string, remove: () => Promise<void>, id: string | undefined): Promise<void> {
    if (id && (this.recovering.has(id) || this.deleting.has(id) || this.closing.has(id))) throw new Error('Session is unavailable')
    if (id) this.deleting.add(id)
    try {
      if (id) {
        this.messages.freeze(id)
        if (this.yolo.isReady(id)) this.yolo.hold(id)
        this.extensionUi.cancel(id)
        await this.sessions.get(id)!.terminate()
      }
      await remove()
      // A failed trash operation keeps the exited tab, draft and outbox recoverable.
      if (id) await this.close(id)
    } finally { if (id) this.deleting.delete(id) }
  }
  generateSessionName(id: string, language: 'zh' | 'en'): Promise<string> {
    const pending = this.naming.get(id)
    if (pending) return pending
    const owner = this.operationOwner(id), session = owner.runtime
    if (!this.policies.canSuggestSessionName(this.operationFacts(id, owner)).allowed || !session) return Promise.reject(new Error('Session unavailable'))
    try { this.requireExecution(id, owner, 'deliver') } catch (error) { return Promise.reject(error) }
    const request = (async () => {
      const state = await this.getState(id)
      if (state.isStreaming || state.isCompacting) throw new Error('Wait for the session to finish before AI naming')
      const commands = await session.sendCommand('get_commands') as { commands: Array<{ name: string; sourceInfo?: { path?: string } }> }
      const command = commands.commands.find(item => item.name.startsWith('spi-session-title-bridge') && item.sourceInfo?.path && sessionFileKey('.', item.sourceInfo.path) === sessionFileKey('.', this.extensionPath))
      if (!command) throw new Error('This Pi version does not provide the sPi AI naming bridge')
      if (!this.operationFacts(id, owner).current || session.hasExited || !this.policies.canSuggestSessionName(this.operationFacts(id, owner)).allowed) throw new Error('Session changed')
      this.requireExecution(id, owner, 'deliver')
      const requestId = randomUUID()
      let timer: ReturnType<typeof setTimeout> | undefined
      const result = new Promise<string>((resolve, reject) => {
        this.titleResults.set(requestId, { session, resolve, reject })
        timer = setTimeout(() => reject(new Error('AI naming timed out')), 40000)
      })
      try {
        const [name] = await Promise.all([result, this.executionCommand(id, session, 'prompt', { message: '/' + command.name + ' ' + JSON.stringify({ requestId, language }) }, 40000)])
        return name
      } finally { clearTimeout(timer); this.titleResults.delete(requestId) }
    })().finally(() => this.naming.delete(id))
    this.naming.set(id, request)
    return request
  }

  /** Every tracked native slot, including exited and closing ones. No filtering or probing. */
  retainedSessionIds(): readonly string[] { return [...this.sessions.keys()] }

  /** Passive catalog: never starts/reopens a Pi process or probes an RPC endpoint. */
  listSessions(): Array<{ sessionId: string; cwd: string }> {
    return [...this.sessions].filter(([id, session]) => !this.closing.has(id) && !session.hasExited).map(([sessionId, session]) => ({ sessionId, cwd: this.fileOwners.get(sessionId)?.cwd ?? session.cwd }))
  }

  getCwd(sessionId: string): string {
    const session = this.sessions.get(sessionId)
    if (!session || this.closing.has(sessionId)) throw new Error('session not found or closing')
    return this.fileOwners.get(sessionId)?.cwd ?? session.cwd
  }

  /** GUI/compatibility state uses the same file identity as catalog rows and pins. Never mutate the native
   * reply, launch cwd or RPC arguments; filesystem identity is distinct from the Windows cwd namespace.
   */
  private presentState(id: string, state: PiState): PiState {
    const file = this.sessionFiles.get(id)
    return typeof state.sessionFile === 'string' && state.sessionFile && file ? { ...state, sessionFile: file } : state
  }
  private observeHistoryFile(cwd: string, file: string, fresh: boolean): void {
    try { this.observeHistory(cwd, file, fresh) } catch { /* A catalog observation cannot interrupt native lifecycle/ACK handling. */ }
  }
  async getState(sessionId: string): Promise<PiState> {
    const owner = this.operationOwner(sessionId), s = owner.runtime
    if (!s) throw new Error('session not found')
    const epoch = this.fileOwners.get(sessionId), version = epoch?.version, work = epoch?.workVersion
    const state = (await s.sendCommand('get_state')) as PiState
    if (!this.operationFacts(sessionId, owner).current || s.hasExited || this.closing.has(sessionId)) throw new Error('session is closing or changed')
    if (this.observeFileState(sessionId, epoch, version, work, state) || epoch && this.fileOwners.needsRefresh(epoch)) this.requestFileSync(sessionId)
    const presented = this.presentState(sessionId, state)
    this.markResponsive(sessionId, s, false, true)
    if (!this.operationFacts(sessionId, owner).current || s.hasExited || this.closing.has(sessionId)) throw new Error('session changed while reading state')
    const queue = this.queues.get(sessionId) ?? { steering: [], followUp: [] }
    return { ...presented, steering: [...queue.steering], followUp: [...queue.followUp] }
  }

  getContextUsage(id: string): Promise<ContextUsage | null> {
    const owner = this.operationOwner(id), session = owner.runtime
    if (!this.policies.canGetContextUsage(this.operationFacts(id, owner)).allowed || !session) return Promise.reject(new Error('Session is unavailable'))
    const pending = this.contextRequests.get(id)
    if (pending) return pending
    const request = session.sendCommand('get_session_stats').then(stats => {
      if (!this.operationFacts(id, owner).current || session.hasExited) throw new Error('Session changed')
      return contextUsageFromStats(stats)
    }).finally(() => { if (this.contextRequests.get(id) === request) this.contextRequests.delete(id) })
    this.contextRequests.set(id, request)
    return request
  }

  compactSession(id: string, value?: unknown): Promise<void> {
    const owner = this.operationOwner(id), session = owner.runtime
    const current = () => {
      const facts = this.operationFacts(id, owner)
      return facts.exists && facts.current && !facts.exited && !facts.closing && !facts.deleting && !facts.recovering && !facts.shuttingDown
    }
    let liveUi = false
    return this.compactions.run(id, value, {
      current,
      // Read injected UI once, BEFORE capability evaluation; the final operation facts are pure.
      assertExecution: () => { liveUi = this.uiAvailable(id); this.requireExecution(id, owner, 'deliver', liveUi) },
      facts: () => {
        const facts = this.operationFacts(id, owner)
        // This is our own manual reservation; observed native compaction is healthy busy work.
        return { ...facts, liveUi, compacting: false, running: facts.running || this.observedCompactions.has(id), hasPendingInteractions: this.extensionUi.hasPending(id), hasPendingMessages: this.messages.hasPending(id) }
      },
      block: () => this.messages.block(id),
      // Observation, publication and queue wake are host work. Only the compact write below is the caller's.
      state: () => runAgentBackground(() => { if (!current()) return Promise.reject(new Error('Session changed')); return this.getState(id) }),
      inspect: state => ({ busy: !!(state.isStreaming || state.isCompacting || this.observedCompactions.has(id)), hasModel: !!state.model }),
      compact: async instructions => {
        try {
          // Native /compact equivalent only; no prompt, model selection or synthetic native event.
          await this.executionCommand(id, session!, 'compact', instructions ? { customInstructions: instructions } : {}, 10 * 60_000)
        } catch (error) { throw compactionFailure(error) }
      },
      history: () => runAgentBackground(() => { if (!current()) return Promise.reject(new Error('Session changed')); return this.getMessages(id) }),
      publish: (state, messages) => runAgentBackground(() => this.emitEvent({ sessionId: id, event: { type: 'spi_session_compacted', state, messages } })),
      wake: () => runAgentBackground(() => this.messages.wake(id)),
      failure: reason => new Error(reason === 'conflict' ? 'Another compaction with different instructions is in progress' : reason === 'busy' ? 'Wait for the session and pending messages to finish before compacting' : reason === 'no-model' ? 'Select a model before compacting' : 'Session is unavailable; check or recover it first')
    })
  }

  /** Adapter-private read barrier. Never available to renderer/remote callers. */
  readAtBoundary<T>(id: string, type: 'get_state' | 'get_messages', capture: (data: unknown) => T): Promise<T> {
    const owner = this.operationOwner(id), runtime = owner.runtime
    if (!runtime) return Promise.reject(new Error('session not found'))
    const epoch = this.fileOwners.get(id), version = epoch?.version, work = epoch?.workVersion
    return runtime.readAtBoundary(type, data => {
      if (!this.operationFacts(id, owner).current || runtime.hasExited || this.closing.has(id)) throw new Error('session changed while reading')
      if (type === 'get_state') {
        const state = data as PiState
        if (this.observeFileState(id, epoch, version, work, state) || epoch && this.fileOwners.needsRefresh(epoch)) this.requestFileSync(id)
        data = this.presentState(id, state)
        this.markResponsive(id, runtime, false, true)
        if (!this.operationFacts(id, owner).current || runtime.hasExited || this.closing.has(id)) throw new Error('session changed while publishing state')
      }
      const result = capture(data)
      if (!this.operationFacts(id, owner).current || runtime.hasExited || this.closing.has(id)) throw new Error('session changed while capturing')
      return result
    })
  }
  async getMessages(sessionId: string): Promise<unknown[]> {
    const s = this.sessions.get(sessionId)
    if (!s) throw new Error('session not found')
    const data = (await s.sendCommand('get_messages')) as { messages: unknown[] }
    if (this.sessions.get(sessionId) !== s || s.hasExited || this.closing.has(sessionId)) throw new Error('session changed while reading history')
    return data.messages
  }

  getPendingExtensionUi(sessionId: string): PiRecord[] {
    if (!this.sessions.has(sessionId)) throw new Error('session not found')
    return this.extensionUi.pendingRequests(sessionId)
  }

  async answerExtensionUi(
    sessionId: string,
    id: string,
    payload: { value?: string; confirmed?: boolean; cancelled?: boolean }
  ): Promise<void> {
    const s = this.sessions.get(sessionId)
    if (!s) throw new Error('session not found')
    this.extensionUi.answer(sessionId, id, payload)
  }

  async getAvailableModels(sessionId: string): Promise<unknown[]> {
    const s = this.sessions.get(sessionId)
    if (!s) throw new Error('session not found')
    const data = (await s.sendCommand('get_available_models')) as { models: unknown[] }
    return data.models
  }

  async getAvailableThinkingLevels(sessionId: string): Promise<string[]> {
    const s = this.sessions.get(sessionId)
    if (!s) throw new Error('session not found')
    const data = (await s.sendCommand('get_available_thinking_levels')) as { levels: string[] }
    return data.levels
  }

  async setModel(sessionId: string, provider: string, modelId: string): Promise<void> {
    const owner = this.operationOwner(sessionId), facts = this.operationFacts(sessionId, owner)
    if (!this.policies.canSelectModel(facts).allowed) throw new Error(facts.compacting || facts.recovering ? 'Session is compacting or recovering; please wait' : 'session not found')
    await owner.runtime!.sendCommand('set_model', { provider, modelId })
  }

  async setThinkingLevel(sessionId: string, level: string): Promise<void> {
    const owner = this.operationOwner(sessionId), facts = this.operationFacts(sessionId, owner)
    if (!this.policies.canSetSessionOption(facts).allowed) throw new Error(facts.compacting || facts.recovering ? 'Session is compacting or recovering; please wait' : 'session not found')
    await owner.runtime!.sendCommand('set_thinking_level', { level })
  }

  async getCommands(sessionId: string): Promise<Array<{ name: string; description?: string; source: string }>> {
    const s = this.sessions.get(sessionId)
    if (!s) throw new Error('session not found')
    const data = (await s.sendCommand('get_commands')) as { commands: Array<{ name: string; description?: string; source: string }> }
    return data.commands
  }

  get pendingMessageCount(): number { return this.messages.pendingCount }

  get size(): number {
    return this.sessions.size
  }
}
