import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { AgentBackendBinding, AgentBackendDefinition, AgentBackendOptionalOperations, AgentBackendSession, AgentBackendSessionContext, AgentBackendSubmission, AgentBackendSubmissionResult } from '../../agentBackend'
import type { AgentManager, AgentManagedOperations } from '../../agentManager'
import type { MessageQueue, AgentOutboxHandoff } from '../../messageQueue'
import { validateMessageContent } from '../../messageQueue'
import { AgentOperationError, type AgentBackendState, type AgentCancellationResult, type AgentExecutionFacts, type AgentModelDescriptor, type AgentPersistentReference } from '../../../../shared/agent/types'
import { validateAgentInteraction, validateAgentInteractionAnswer, type AgentInteraction, type AgentInteractionAnswer } from '../../../../shared/agent/interactions'
import type { AgentBackendChange, AgentBackendSnapshot } from '../../../../shared/agent/events'
import { cursorCapabilities, cursorAcpCapabilities, cursorCapability, CURSOR_BACKEND_ID, CURSOR_PROTECTION } from './capabilities'
import { CursorProjection, cursorChatId, cursorError } from './projection'
import { parseCursorModelList } from './models'
import { cursorRead, findCursorLauncher, runCursor, validateCursorLauncher, type CursorLauncher, type CursorProcess } from './runtime'
import { CURSOR_ACP_APPROVAL, CURSOR_ACP_PROFILE, runCursorAcp, type AcpPermission } from './acp'
import { canEnableYolo } from '../../executionCapabilities'
import { assertAgentOperation, runAgentBackground } from '../../agentOperationLease'

export interface CursorAgentBackendOptions {
  manager: AgentManager
  hasUi(sessionId: string): boolean
  /** Trusted composition/test seam, never supplied over IPC. */
  resolveLauncher?(): Promise<CursorLauncher>
}
const unsupported = (): never => { throw new AgentOperationError('unsupported') }

/** Native Cursor CLI adapter. Does not borrow Pi RPC, permissions, config or history. */
export class CursorAgentBackend implements AgentBackendDefinition {
  readonly agentBackendId = CURSOR_BACKEND_ID
  readonly label = 'Cursor CLI'
  readonly profiles = [{ id: 'default', label: 'Cursor CLI' }, { id: CURSOR_ACP_PROFILE, label: 'Cursor ACP (Preview)' }]
  readonly capabilities = cursorCapabilities()
  readonly executionProtection = CURSOR_PROTECTION
  readonly operationScopes = Object.fromEntries(Object.entries({ ...this.capabilities.core, ...this.capabilities.optional }).map(([key, cap]) => [key, cap.scope[0]]))
  readonly sessions = new Map<string, CursorSession>()
  readonly outbox: MessageQueue
  readonly interactions
  private nativeOwners = new Map<string, string>()
  private generation = 0
  private closing = false
  private launcher?: CursorLauncher
  private discovery?: Promise<CursorLauncher>
  private failedDiscovery?: { key: string; until: number }
  private probes = new AbortController()
  constructor(readonly options: CursorAgentBackendOptions) {
    if (options.manager.hasBackend(this.agentBackendId)) throw new Error('Duplicate Agent backend ID')
    this.outbox = options.manager.createOutbox(this.agentBackendId, {
      state: async id => { const session = this.session(id); return { busy: session.busy, activeRun: session.busy } },
      changed() {},
      deliver: async (id, item, handoff) => {
        const session = this.session(id)
        let committed = false
        try {
          if (!session.busy && session.launcherNeedsRefresh()) await session.refreshLauncher()
          this.admit(session, 'deliver')
          if (!handoff.canHandoff()) return { status: 'not-sent', reason: 'queue-state' }
          await session.start({ id: item.id, text: item.text, images: item.images }, {
            canHandoff: () => handoff.canHandoff(),
            commit: () => { const accepted = handoff.commit(); committed ||= accepted; return accepted }
          })
          return { status: 'accepted', disposition: 'started' }
        } catch { return committed ? { status: 'uncertain' } : { status: 'not-sent' } }
      }
    })
    this.interactions = options.manager.createInteractions<AgentInteraction, AgentInteractionAnswer>(this.agentBackendId, {
      validateRequest: validateAgentInteraction, validateAnswer: validateAgentInteractionAnswer,
      canAnswer: (id, owner) => this.sessions.get(id)?.canAnswer(owner) === true,
      automatic: (id, request, owner) => {
        const session = this.sessions.get(id)
        if (!session?.canAnswer(owner)) return null
        const { read, context } = this.executionContext(id)
        return options.manager.getAutoToolAnswer(read, () => session.automationEnabled, context, request)
      },
      cancellation: () => ({ kind: 'cancel' }), isCancellation: answer => answer.kind === 'cancel',
      prepare: (id, _request, answer, owner) => {
        const session = this.sessions.get(id), pending = owner as AcpPermission | undefined
        if (!session || !pending) return null
        if (answer.kind === 'cancel') return pending.prepare() ?? (() => {})
        assertAgentOperation()
        if (!session.canAnswer(owner)) return null
        const { read, context } = this.executionContext(id)
        if (!options.manager.canAcceptExecution(read, context, 'deliver').allowed) return null
        const value = answer.values.action
        if (typeof value !== 'string') return null
        return pending.prepare(value)
      },
      publish: (id, interaction) => this.sessions.get(id)?.publishInteraction({ type: 'interaction', operation: 'replace', interaction }),
      resolved: (id, request, result) => {
        const session = this.sessions.get(id)
        session?.publishInteraction({ type: 'interaction', operation: 'replace', interaction: {
          ...request, status: result.resolution === 'manual' || result.resolution === 'auto-allow-once' ? 'answered' : result.resolution
        } })
        session?.publishInteraction({ type: 'interaction-result', result: {
          ...result, ...(request.kind === 'tool-approval' ? { approvalScope: request.approval.scope } : {})
        } })
      }
    })
    const session = (id: string) => this.session(id), queue = this.outbox
    const operations: AgentManagedOperations = {
      open: async () => unsupported(),
      close: id => session(id).dispose(), closeAndWait: id => session(id).dispose(),
      shutdown: () => {
        this.closing = true; this.probes.abort()
        for (const value of this.sessions.values()) value.freeze()
        return Promise.all([...this.sessions.values()].map(value => value.dispose()).concat(this.discovery ? [this.discovery.then(() => {}, () => {})] : [])).then(() => {})
      },
      checkHealth: async id => (await session(id).getSnapshot()).state.transport,
      recover: async () => unsupported(), legacyPrompt: async () => unsupported(),
      deliver: async (id, text, mode, images) => { if (mode !== 'normal') unsupported(); return session(id).start({ id: 'direct', text, images }) },
      stop: id => session(id).cancel(), cancel: id => session(id).cancel(),
      submitMessage: async (id, message) => {
        const owner = session(id)
        if (!owner.busy && owner.launcherNeedsRefresh()) await owner.refreshLauncher()
        this.admit(owner, 'enqueue')
        if (message.images?.length) unsupported()
        owner.validateText(message.text)
        return queue.submit(id, message)
      },
      editPendingMessage: (id, mid, rev) => { session(id).validateOwner(); queue.edit(id, mid, rev) },
      updatePendingMessage: (id, mid, rev, text, images) => { const owner = session(id); owner.validateOwner(); if (images.length) unsupported(); owner.validateText(text); queue.update(id, mid, rev, text, images) },
      finishEditingMessage: (id, mid, rev) => { session(id).validateOwner(); queue.finishEditing(id, mid, rev) },
      cancelPendingMessage: (id, mid, rev) => { session(id).validateOwner(); queue.cancel(id, mid, rev) },
      resumePendingMessages: id => { this.admit(session(id), 'deliver'); queue.resume(id) },
      renameSession: async () => unsupported(), deleteHistory: async () => unsupported(), suggestName: async () => unsupported(), compact: async () => unsupported(), answerInteraction: (id, request, answer) => session(id).answer(request, answer as AgentInteractionAnswer),
      selectModel: async (id, key) => session(id).selectModel(key), setOption: async () => unsupported(),
      setAutomationEnabled: (id, enabled) => session(id).setAutomation(enabled)
    }
    try { options.manager.registerBackend(this, operations, capabilities => canEnableYolo({
      agentBackendId: this.agentBackendId, sessionId: 'preview', protection: this.executionProtection, nativeConfirmationOnly: true, readCapabilities: () => capabilities
    }, CURSOR_ACP_APPROVAL)) }
    catch (error) { options.manager.discardInteractions(this.agentBackendId, this.interactions); options.manager.discardOutbox(this.agentBackendId, this.outbox); throw error }
  }
  session(id: string): CursorSession { const session = this.sessions.get(id); if (!session) throw new AgentOperationError('unavailable'); return session }
  ownsSession(id: string): boolean { return this.sessions.has(id) }
  ownedSessionIds(): string[] { return [...this.sessions.keys()] }
  isCurrent(session: CursorSession): boolean { return !this.closing && this.sessions.get(session.identity.sessionId) === session }
  executionContext(id: string) {
    const session = this.session(id)
    return { context: { agentBackendId: this.agentBackendId, sessionId: id, protection: this.executionProtection, nativeConfirmationOnly: session.acp, readCapabilities: () => session.capabilities }, read: () => session.facts() }
  }
  admit(session: CursorSession, phase: 'enqueue' | 'deliver'): void {
    session.validateOwner()
    const source = this.executionContext(session.identity.sessionId)
    const accepted = phase === 'enqueue' ? this.options.manager.canSubmitMessage(session.operationFacts()) : this.options.manager.canHandoffBackendMessage(session.operationFacts())
    if (!accepted.allowed || !this.options.manager.canAcceptExecution(source.read, source.context, phase).allowed || phase === 'deliver' && session.busy) throw new AgentOperationError('unavailable')
    session.validateOwner()
  }
  async resolve(): Promise<CursorLauncher> {
    if (this.closing || this.options.manager.isShuttingDown) throw new AgentOperationError('unavailable')
    if (this.launcher) { try { validateCursorLauncher(this.launcher); return this.launcher } catch { this.launcher = undefined } }
    const key = JSON.stringify([process.env.PATH, process.env.HOME, process.env.USERPROFILE])
    if (this.failedDiscovery?.key === key && this.failedDiscovery.until > performance.now()) throw new AgentOperationError('unavailable')
    if (!this.discovery) this.discovery = (this.options.resolveLauncher?.() ?? findCursorLauncher(undefined, this.probes.signal)).then(value => {
      if (this.closing || this.options.manager.isShuttingDown) throw new AgentOperationError('unavailable')
      validateCursorLauncher(value)
      this.failedDiscovery = undefined
      this.launcher = Object.freeze({ ...value }); return this.launcher
    }).catch(error => {
      if (!this.closing && !this.options.manager.isShuttingDown) this.failedDiscovery = { key, until: performance.now() + 5000 }
      throw error
    }).finally(() => { this.discovery = undefined })
    return this.discovery
  }
  async detect() { try { const launcher = await this.resolve(); return { status: 'available' as const, version: launcher.version } } catch { return { status: 'unavailable' as const, reason: 'cursor-cli-unavailable' } } }
  resolveOpenReference(reference: AgentPersistentReference, cwd: string): Promise<AgentPersistentReference> {
    if (reference?.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === reference.profileId) || !cursorChatId(reference.locator) || !isAbsolute(cwd)) return Promise.reject(new AgentOperationError('invalid-request'))
    const locator = reference.locator.toLowerCase(), owner = this.nativeOwners.get(locator)
    if (owner && this.sessions.get(owner)?.cwd !== resolve(cwd)) return Promise.reject(new AgentOperationError('conflict', owner))
    return Promise.resolve({ agentBackendId: this.agentBackendId, profileId: reference.profileId, locator })
  }
  async ownerForReference(reference: AgentPersistentReference): Promise<string | undefined> {
    if (reference?.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === reference.profileId) || !cursorChatId(reference.locator)) throw new AgentOperationError('invalid-request')
    return this.nativeOwners.get(reference.locator.toLowerCase())
  }
  claim(id: string, session: CursorSession): void {
    if (!cursorChatId(id)) throw new AgentOperationError('invalid-request')
    id = id.toLowerCase()
    const owner = this.nativeOwners.get(id)
    if (owner && owner !== session.identity.sessionId) throw new AgentOperationError('conflict', owner)
    this.nativeOwners.set(id, session.identity.sessionId)
  }
  release(session: CursorSession): void {
    const id = session.identity.sessionId
    if (this.sessions.get(id) !== session) return
    this.sessions.delete(id); this.outbox.close(id); this.interactions.forget(id); this.options.manager.observeAutomation(this.agentBackendId, id)
    for (const [native, owner] of this.nativeOwners) if (owner === id) this.nativeOwners.delete(native)
  }
  async createSession(context: AgentBackendSessionContext): Promise<CursorSession> {
    if (this.closing || this.options.manager.isShuttingDown || context.identity.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === context.identity.profileId) || this.sessions.has(context.identity.sessionId) || !isAbsolute(context.cwd)) throw new AgentOperationError('invalid-request')
    if (context.identity.reference) context = { ...context, identity: { ...context.identity, reference: await this.resolveOpenReference(context.identity.reference, context.cwd) } }
    const session = new CursorSession(this, context, ++this.generation)
    this.sessions.set(context.identity.sessionId, session)
    try {
      if (context.identity.reference) this.claim(context.identity.reference.locator, session)
      this.outbox.open(context.identity.sessionId)
      if (!(await stat(context.cwd)).isDirectory()) throw new AgentOperationError('unavailable')
      await session.initialize(await this.resolve())
      return session
    } catch (error) { await session.dispose(); throw error instanceof AgentOperationError ? error : new AgentOperationError('unavailable') }
  }
  async createBinding(context: AgentBackendSessionContext): Promise<AgentBackendBinding> {
    const session = await this.createSession(context)
    return { session, management: { checkHealth: async () => (await session.getSnapshot()).state.transport, close: () => session.dispose(), rename: async () => unsupported(), recover: async () => unsupported() } }
  }
}

export class CursorSession implements AgentBackendSession {
  readonly identity
  readonly acp: boolean
  readonly capabilities
  readonly operations: AgentBackendOptionalOperations
  readonly cwd: string
  private sequence = 0
  private launcher?: CursorLauncher
  private projection: CursorProjection
  private state: AgentBackendState = { ready: false, execution: 'idle', compaction: { status: 'unknown' }, transport: { status: 'connecting' }, options: [] }
  private process?: CursorProcess
  private stopping = false
  private frozen = false
  private disposed = false
  private disposing?: Promise<void>
  private turn = 0
  private monitor?: ReturnType<typeof setInterval>
  private nativeId?: string
  private models = new Map<string, { id: string; label: string }>()
  private requestedModel?: { key: string; id: string }
  private reads = new Map<AbortController, Promise<string>>()
  private automation = false
  constructor(private backend: CursorAgentBackend, private context: AgentBackendSessionContext, private generation: number) {
    this.identity = structuredClone(context.identity); this.cwd = resolve(context.cwd); this.nativeId = context.identity.reference?.locator
    this.acp = context.identity.profileId === CURSOR_ACP_PROFILE
    this.capabilities = this.acp ? cursorAcpCapabilities(CURSOR_ACP_APPROVAL) : cursorCapabilities()
    this.projection = new CursorProjection(this.identity.sessionId, change => this.emit(change), id => {
      id = id.toLowerCase()
      if (this.nativeId && this.nativeId !== id) throw new Error('cursor-chat-changed')
      this.backend.claim(id, this); this.nativeId = id
      if (!this.identity.reference) { this.identity.reference = { agentBackendId: CURSOR_BACKEND_ID, profileId: this.identity.profileId, locator: id }; this.emit({ type: 'identity', identity: structuredClone(this.identity) }) }
    })
    this.operations = this.acp ? {} : { models: { list: () => this.listModels(), select: key => this.selectModel(key) } }
  }
  private emit(change: AgentBackendChange): void { if (!this.disposed) this.context.emit({ sequence: ++this.sequence, change }) }
  publishInteraction(change: AgentBackendChange): void { this.emit(change) }
  get automationEnabled(): boolean { return this.automation }
  setAutomation(enabled: boolean): void {
    this.validateOwner()
    const { manager } = this.backend.options
    if (enabled && (!this.acp || !manager.canEnableYolo(this.backend.executionContext(this.identity.sessionId).context, CURSOR_ACP_APPROVAL).allowed)) unsupported()
    this.automation = enabled
    manager.observeAutomation(CURSOR_BACKEND_ID, this.identity.sessionId, enabled)
    if (enabled) this.backend.interactions.refresh()
  }
  canAnswer(owner: object | undefined): boolean {
    return !!owner && this.acp && this.busy && !this.stopping && this.backend.isCurrent(this) &&
      this.backend.options.manager.canAnswerInteraction(() => this.facts()).allowed
  }
  private publishState(): void { this.emit({ type: 'state', state: structuredClone(this.state) }) }
  private pauseQueue(): void {
    const id = this.identity.sessionId, queue = this.backend.outbox
    if (queue.hasSession(id) && !queue.snapshot(id).paused) queue.pause(id)
  }
  get busy(): boolean { return !!this.process }
  validateOwner(): void { if (this.disposed || this.frozen || !this.backend.isCurrent(this) || this.backend.options.manager.isShuttingDown) throw new AgentOperationError('unavailable') }
  async initialize(launcher: CursorLauncher): Promise<void> {
    this.validateOwner(); if (this.acp && !launcher.acp) unsupported()
    this.launcher = launcher; this.state.ready = true; this.state.transport = { status: 'healthy' }; this.publishState()
    if (this.nativeId) this.emit({ type: 'notification', notification: { id: `${this.identity.sessionId}:history`, level: 'info', code: 'cursor-history-unavailable', message: '此会话只显示本次打开后产生的输出。' } })
  }
  facts(): AgentExecutionFacts {
    return { generation: this.generation, lifecycle: this.frozen || this.disposed ? 'closing' : 'open', health: this.state.transport.status, ready: this.state.ready, liveUi: this.backend.options.hasUi(this.identity.sessionId), stopping: this.stopping, held: this.stopping, retired: this.disposed, exited: this.state.transport.status === 'exited' }
  }
  operationFacts() {
    const facts = this.facts()
    return { exists: !this.disposed, current: this.backend.isCurrent(this), closing: this.frozen, deleting: false, recovering: false, compacting: false, exited: facts.exited, shuttingDown: this.backend.options.manager.isShuttingDown, ready: facts.ready, stopping: this.stopping, running: this.busy, naming: false, health: facts.health, liveUi: facts.liveUi }
  }
  async getSnapshot(): Promise<AgentBackendSnapshot> {
    this.validateOwner()
    return structuredClone({ sequence: this.sequence, identity: this.identity, cwd: this.cwd, state: this.state, capabilities: this.capabilities, messages: this.projection.messages, tools: this.projection.tools, interactions: this.backend.interactions.pendingRequests(this.identity.sessionId) })
  }
  private launcherFault = false
  launcherNeedsRefresh(): boolean {
    if (this.launcherFault) return true
    try { validateCursorLauncher(this.launcher!); return false } catch { return true }
  }
  /** Re-select the launcher after a CLI self-update/replacement. A launcher that cannot be re-selected is
   * reported as an unresponsive transport (never left "healthy"), and a later successful refresh clears it.
   */
  async refreshLauncher(): Promise<void> {
    this.validateOwner()
    try { validateCursorLauncher(this.launcher!) } catch {
      let next: CursorLauncher | undefined
      try { next = await this.backend.resolve() } catch { /* Reported below. */ }
      this.validateOwner()
      if (!next || this.acp && !next.acp) {
        if (!this.launcherFault && !this.busy) {
          this.launcherFault = true
          // Publish the explanation before transport invalidation makes the projection refuse ordinary deltas.
          this.emit({ type: 'notification', notification: { id: `${this.identity.sessionId}:launcher`, level: 'warning', code: 'cursor-launcher-unavailable', message: 'Cursor CLI 启动器已被替换或移除，无法重新定位；请确认 Cursor CLI 已安装后重试。' } })
          this.state.transport = { status: 'unresponsive' }; this.publishState()
        }
        throw new AgentOperationError('unavailable')
      }
      this.launcher = next
    }
    if (this.launcherFault) {
      this.launcherFault = false
      if (this.state.transport.status === 'unresponsive') { this.state.transport = { status: 'healthy' }; this.publishState() }
    }
  }
  validateText(text: string): void { if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.byteLength(text) > 64 * 1024) throw new AgentOperationError('invalid-request') }
  submit(message: AgentBackendSubmission): Promise<AgentBackendSubmissionResult> { return this.start(message) }
  async start(message: AgentBackendSubmission, handoff?: AgentOutboxHandoff): Promise<AgentBackendSubmissionResult> {
    this.validateOwner(); this.validateText(message.text)
    validateMessageContent(message.text, message.images)
    if (message.images.length) unsupported()
    // The launcher may have been replaced by a CLI self-update since this tab opened. Refresh BEFORE the
    // final admission/commit; everything from admission to the first native write below stays synchronous.
    if (!this.busy && this.launcherNeedsRefresh()) await this.refreshLauncher()
    this.validateOwner(); this.backend.admit(this, 'deliver')
    if (this.requestedModel && !this.models.has(this.requestedModel.key)) throw new AgentOperationError('unavailable')
    validateCursorLauncher(this.launcher!)
    const taskId = `${this.identity.sessionId}:task:${++this.turn}`
    if (handoff && (!handoff.canHandoff() || !handoff.commit())) throw new AgentOperationError('unavailable')
    // No await/callback between the final admission/queue commit and the first possible native write.
    let initialized = false
    const process = this.acp ? runCursorAcp(this.launcher!, this.cwd, this.nativeId, message.text, taskId, {
      mayPrompt: () => runAgentBackground(() => {
        if (this.process !== process || this.stopping || this.frozen || !this.backend.isCurrent(this)) return false
        const { read, context } = this.backend.executionContext(this.identity.sessionId)
        return this.backend.options.manager.canAcceptExecution(read, context, 'deliver').allowed
      }),
      session: id => this.projection.acpSession(id),
      update: value => this.projection.acpUpdate(value),
      permission: request => {
        if (this.process !== process || !this.canAnswer(request) || !this.backend.interactions.receive(this.identity.sessionId, request.interaction, request, { timeoutMs: 120000 })) request.prepare()?.()
      },
      result: (result, error) => this.projection.acpResult(result, error)
    }) : runCursor(this.launcher!, this.cwd, this.nativeId, message.text, value => {
      if (this.process !== process || this.disposed) return
      const event = value as Record<string, unknown>
      if (event?.type === 'system' && event.subtype === 'init') initialized = true
      if (!initialized && !['connection', 'retry'].includes(String(event?.type))) throw new Error('missing-init')
      if (event?.session_id !== undefined && (!cursorChatId(event.session_id) || this.nativeId && event.session_id.toLowerCase() !== this.nativeId)) throw new Error('chat-mismatch')
      this.projection.receive(value)
    }, this.requestedModel?.id)
    this.process = process; this.stopping = false
    this.state.execution = 'running'; this.state.task = { id: taskId, status: 'active' }
    this.projection.begin(message.text); this.publishState()
    if (!this.frozen && !this.disposed) {
      this.monitor = setInterval(() => {
        try { if (!this.backend.options.hasUi(this.identity.sessionId)) void this.cancel().catch(() => {}) }
        catch { this.process?.stop() }
      }, 250)
      this.monitor.unref()
    }
    void process.closed.then(exit => {
      if (this.process !== process) return
      clearInterval(this.monitor); this.monitor = undefined; this.process = undefined
      this.backend.interactions.cancel(this.identity.sessionId)
      // A resource-limit stop is also an owned stop, but it is a failed turn, not a user cancellation.
      const cancelled = (this.stopping || exit.stopped) && !exit.malformed && !exit.limited
      const success = !exit.malformed && !exit.limited && !cancelled && exit.code === 0 && this.projection.sawResult && this.projection.resultSucceeded
      this.projection.finish(success ? 'completed' : cancelled ? 'cancelled' : 'failed', this.projection.resultError !== 'unknown' ? this.projection.resultError : cursorError(exit.stderr))
      this.stopping = false; this.state.execution = 'idle'; this.state.task = { id: taskId, status: 'settled', outcome: success ? 'completed' : cancelled ? 'cancelled' : 'failed' }
      // Only corrupt traffic, or an unexplained failure before any chat identity existed, retires the session.
      // An owned stop/limit before system/init proves nothing about the CLI: the next turn simply starts a new chat.
      if (exit.malformed || !this.nativeId && !cancelled && !exit.limited) { this.state.ready = false; this.state.transport = { status: 'exited' } }
      if (exit.limited) this.emit({ type: 'notification', notification: { id: `${taskId}:limit`, level: 'warning', code: 'cursor-turn-limit', message: 'Cursor CLI 单轮输出超过资源上限，已停止本轮；尚未确认外部工具已经结束。可以重试或继续下一轮。' } })
      this.publishState()
      if (!success) this.pauseQueue()
      if (!this.disposed && !this.frozen) this.backend.outbox.activity(this.identity.sessionId, false)
    }).catch(() => {
      // Observer failure cannot reopen/drain a potentially delivered run.
      this.state.ready = false; this.state.transport = { status: 'exited' }
      this.pauseQueue()
    })
    await process.started
    return { disposition: 'started', taskId }
  }
  async cancel(): Promise<AgentCancellationResult> {
    this.validateOwner()
    const taskId = this.state.task?.id
    if (this.stopping) return { status: this.process ? 'requested' : 'unconfirmed', ...(taskId ? { taskId } : {}) }
    // Freeze before pause notifications: a reentrant Stop cannot recursively pause
    // or admit a replacement run while this run is being cancelled.
    this.stopping = true
    this.pauseQueue()
    if (this.process) {
      this.state.execution = 'stopping'; this.process.stop(); this.backend.interactions.cancel(this.identity.sessionId); this.publishState()
      this.emit({ type: 'notification', notification: { id: `${taskId}:cancel`, level: 'warning', code: 'cursor-stop-unconfirmed', message: '已请求停止 Cursor CLI；尚未确认外部工具已经结束。' } })
    } else this.stopping = false
    return { status: this.process ? 'requested' : 'unconfirmed', ...(taskId ? { taskId } : {}) }
  }
  async answer(id: string, answer: AgentInteractionAnswer): Promise<void> {
    this.validateOwner(); if (!this.acp) unsupported()
    this.backend.interactions.answer(this.identity.sessionId, id, answer)
  }
  private async listModels(): Promise<AgentModelDescriptor[]> {
    this.validateOwner()
    if (this.launcherNeedsRefresh()) await this.refreshLauncher()
    this.validateOwner(); validateCursorLauncher(this.launcher!)
    const controller = new AbortController(), read = cursorRead(this.launcher!.path, ['--list-models'], this.cwd, controller.signal)
    this.reads.set(controller, read)
    let text: string
    try { text = await read } finally { this.reads.delete(controller) }
    this.validateOwner()
    const listed = parseCursorModelList(text), models = new Map<string, { id: string; label: string }>()
    let current: string | undefined
    for (const model of listed) {
      const key = 'cursor-model:' + createHash('sha256').update(model.id).digest('hex').slice(0, 24)
      models.set(key, { id: model.id, label: model.label })
      if (model.current) current = key
    }
    this.models = models
    const selected = this.requestedModel ? models.has(this.requestedModel.key) ? this.requestedModel.key : undefined : current
    if (this.state.selectedModelKey !== selected) { this.state.selectedModelKey = selected; this.publishState() }
    this.capabilities.optional.models = cursorCapability('cli.list-models', 'partial'); this.emit({ type: 'capabilities', capabilities: structuredClone(this.capabilities) })
    return [...models].map(([key, model]) => ({ key, label: model.label }))
  }
  async selectModel(key: string): Promise<void> {
    this.validateOwner()
    if (this.busy || this.backend.outbox.hasPending(this.identity.sessionId)) throw new AgentOperationError('unavailable')
    const model = this.models.get(key)
    if (!model) throw new AgentOperationError('invalid-request')
    this.requestedModel = { key, id: model.id }
    this.state.selectedModelKey = key; this.publishState()
  }
  freeze(): void { this.frozen = true; this.process?.stop(); for (const controller of this.reads.keys()) controller.abort() }
  dispose(): Promise<void> {
    if (this.disposing) return this.disposing
    this.frozen = true; this.pauseQueue(); clearInterval(this.monitor); this.monitor = undefined
    const active = this.process; active?.stop(); this.backend.interactions.cancel(this.identity.sessionId)
    const reads = [...this.reads.values()]
    for (const controller of this.reads.keys()) controller.abort()
    this.disposing = Promise.allSettled([active?.closed ?? Promise.resolve(), ...reads]).then(() => { this.disposed = true; this.backend.release(this) })
    return this.disposing
  }
}
