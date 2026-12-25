import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import type { AgentBackendBinding, AgentBackendCatalog, AgentBackendCommand, AgentBackendDefinition, AgentBackendManagement, AgentBackendOptionalOperations, AgentBackendSession, AgentBackendSessionContext, AgentBackendSubmission, AgentBackendSubmissionResult } from '../../agentBackend'
import type { AgentCompaction } from '../../agentCompaction'
import type { AgentManager, AgentManagedOperations } from '../../agentManager'
import type { MessageQueue, AgentOutboxHandoff } from '../../messageQueue'
import { validateMessageContent } from '../../messageQueue'
import { compactionInstructions } from '../../../../shared/agent/compaction'
import { AgentOperationError, type AgentBackendState, type AgentCancellationResult, type AgentCapabilities, type AgentCapability, type AgentExecutionFacts, type AgentModelDescriptor, type AgentOptionChoice, type AgentOptionValue, type AgentPersistentReference } from '../../../../shared/agent/types'
import { validateAgentInteraction, validateAgentInteractionAnswer, type AgentInteraction, type AgentInteractionAnswer } from '../../../../shared/agent/interactions'
import type { AgentBackendChange, AgentBackendSnapshot } from '../../../../shared/agent/events'
import type { AgentMessageEnding } from '../../../../shared/agent/messages'
import { canEnableYolo } from '../../executionCapabilities'
import { assertAgentOperation } from '../../agentOperationLease'
import { agyCapabilities, AGY_APPROVAL, AGY_BACKEND_ID, AGY_PROFILE, AGY_PROTECTION } from './capabilities'
import { AcpClosedError, AcpConnection, AcpRemoteError, AcpTimeoutError, record, type AcpExit, type AcpId, type Json } from './connection'
import { AgyProjection, agyError } from './projection'
import { agyConversationId, deleteAgyConversation, findAgyLauncher, validateAgyLauncher, type AgyLauncher } from './runtime'
import { AgySessionSettings } from './settings'

export interface AgyAgentBackendOptions {
  manager: AgentManager
  hasUi(sessionId: string): boolean
  /** Trusted composition/test seam, never supplied over IPC. */
  resolveLauncher?(): Promise<AgyLauncher>
  /** sPi-owned memory of each conversation's selected model. */
  settingsFile?: string
  /** Test seam: agy can stall for a long time while it reaches Google services at startup. */
  connectTimeoutMs?: number
  /** Test seam for the sidebar's bounded wait on the native conversation list. */
  historyWaitMs?: number
}
interface AgyHistoryRow { id: string; cwd?: string; title?: string; updatedAt?: number }
interface AgyPermission { interaction: AgentInteraction; prepare(optionId?: string): (() => void) | null }
const unsupported = (): never => { throw new AgentOperationError('unsupported') }
const STOP_REQUESTS = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']
export function agyTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  // agy truncates titles by bytes and can leave a broken UTF-8 sequence before its ellipsis.
  const text = value.replace(/\uFFFD/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300)
  return text || undefined
}
function bounded(value: unknown, size: number): value is string { return typeof value === 'string' && value.trim().length > 0 && value.length <= size }
/** Only one-shot allow/reject options cross; "always" options would persist agy permission settings. */
export function parseAgyPermission(id: string, value: unknown, toolCallId?: string): AgentInteraction | undefined {
  const params = record(value), tool = record(params.toolCall)
  if (!bounded(tool.toolCallId, 256) || !Array.isArray(params.options) || !params.options.length || params.options.length > 32) return
  const seen = new Set<string>(), actions: { id: string; label: string; effect: 'allow-once' | 'deny-once' }[] = []
  for (const raw of params.options) {
    const option = record(raw)
    if (!bounded(option.optionId, 256) || !bounded(option.name, 256) || seen.has(option.optionId)) return
    seen.add(option.optionId)
    if (option.kind === 'allow_once' || option.kind === 'reject_once') actions.push({ id: option.optionId, label: option.name, effect: option.kind === 'allow_once' ? 'allow-once' : 'deny-once' })
  }
  if (!actions.length || actions.filter(action => action.effect === 'allow-once').length > 1) return
  const toolName = typeof tool.name === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(tool.name) ? tool.name : undefined
  const interaction: AgentInteraction = { id, kind: 'tool-approval', status: 'pending', title: bounded(tool.title, 1024) ? tool.title : 'agy 工具确认',
    fields: [{ id: 'action', kind: 'choice', label: '', required: true, choices: actions.map(({ id, label }) => ({ id, label })) }],
    approval: { scope: AGY_APPROVAL, ...(toolName ? { toolName } : {}), actionFieldId: 'action', actions }, ...(toolCallId ? { toolCallId } : {}) }
  try { validateAgentInteraction(interaction) } catch { return }
  return interaction
}
function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AcpTimeoutError()), ms); timer.unref() })]).finally(() => clearTimeout(timer))
}

/** Native agy adapter over a long-lived ACP server per session. Does not borrow Pi RPC, permissions, config or history. */
export class AgyAgentBackend implements AgentBackendDefinition {
  readonly agentBackendId = AGY_BACKEND_ID
  readonly label = 'Antigravity (agy)'
  readonly profiles = [{ id: AGY_PROFILE, label: 'ACP' }]
  readonly capabilities = agyCapabilities()
  readonly executionProtection = AGY_PROTECTION
  readonly operationScopes = Object.fromEntries(Object.entries({ ...this.capabilities.core, ...this.capabilities.optional }).map(([key, cap]) => [key, cap.scope[0]]))
  readonly sessions = new Map<string, AgySession>()
  readonly settings: AgySessionSettings
  readonly catalog: AgentBackendCatalog = {
    list: async (profileId, query = {}) => {
      if (!this.profiles.some(profile => profile.id === profileId)) throw new AgentOperationError('invalid-request')
      if (this.closing || this.options.manager.isShuttingDown) throw new AgentOperationError('unavailable')
      // The sidebar merges every backend; a slow or missing agy must not hold back the others.
      let rows: AgyHistoryRow[]
      try { rows = await deadline(this.historyRows(), this.options.historyWaitMs ?? 3000) } catch { rows = this.historyCache?.rows ?? [] }
      const cwd = typeof query.cwd === 'string' && isAbsolute(query.cwd) ? resolve(query.cwd) : undefined
      return rows.filter(row => !cwd || (row.cwd && resolve(row.cwd) === cwd)).slice(0, query.limit ?? 50)
        .map(row => ({ reference: { agentBackendId: this.agentBackendId, profileId, locator: row.id }, ...(row.title ? { label: row.title } : {}), ...(row.cwd ? { cwd: row.cwd } : {}), ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}) }))
    },
    resolve: async reference => this.catalogReference(reference),
    mutate: async (reference, action) => {
      const canonical = this.catalogReference(reference)
      return action({
        reference: canonical,
        rename: async () => unsupported(),
        delete: async () => {
          const owner = this.nativeOwners.get(canonical.locator)
          if (owner) await this.options.manager.closeSession(owner)
          await deleteAgyConversation(await this.resolve(), canonical.locator)
          if (this.historyCache) this.historyCache = { ...this.historyCache, rows: this.historyCache.rows.filter(row => row.id !== canonical.locator) }
          this.settings.forget(canonical.locator)
        }
      })
    }
  }
  readonly outbox: MessageQueue
  readonly interactions
  readonly compactions: AgentCompaction
  private nativeOwners = new Map<string, string>()
  private generation = 0
  private closing = false
  private launcher?: AgyLauncher
  private discovery?: Promise<AgyLauncher>
  private failedDiscovery?: { key: string; until: number }
  private probes = new AbortController()
  private listing?: { connection: AcpConnection; ready: Promise<void>; idle?: ReturnType<typeof setTimeout> }
  private historyCache?: { at: number; rows: AgyHistoryRow[] }
  private historyFlight?: Promise<AgyHistoryRow[]>
  constructor(readonly options: AgyAgentBackendOptions) {
    if (options.manager.hasBackend(this.agentBackendId)) throw new Error('Duplicate Agent backend ID')
    this.settings = new AgySessionSettings(options.settingsFile)
    this.outbox = options.manager.createOutbox(this.agentBackendId, {
      state: async id => { const session = this.session(id); return { busy: session.busy || this.compactions.has(id), activeRun: session.busy } },
      changed() {},
      deliver: async (id, item, handoff) => {
        const session = this.session(id)
        let committed = false
        try {
          if (this.compactions.has(id)) return { status: 'not-sent', reason: 'admission' }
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
        const session = this.sessions.get(id), pending = owner as AgyPermission | undefined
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
    this.compactions = options.manager.createCompaction(this.agentBackendId)
    const session = (id: string) => this.session(id), queue = this.outbox
    const operations: AgentManagedOperations = {
      open: async () => unsupported(),
      close: id => session(id).dispose(), closeAndWait: id => session(id).dispose(),
      shutdown: () => {
        this.closing = true; this.probes.abort()
        for (const value of this.sessions.values()) value.freeze()
        const listing = this.listing?.connection.close()
        return Promise.all([...this.sessions.values()].map(value => value.dispose()).concat(this.discovery ? [this.discovery.then(() => {}, () => {})] : [], listing ? [listing.then(() => {})] : [])).then(() => {})
      },
      checkHealth: async id => (await session(id).getSnapshot()).state.transport,
      recover: async () => unsupported(), legacyPrompt: async () => unsupported(),
      deliver: async (id, text, mode, images) => { if (mode !== 'normal') unsupported(); return session(id).start({ id: 'direct', text, images }) },
      stop: id => session(id).cancel(), cancel: id => session(id).cancel(),
      submitMessage: async (id, message) => {
        const owner = session(id)
        this.admit(owner, 'enqueue')
        owner.validateContent(message.text, message.images ?? [])
        return queue.submit(id, message)
      },
      editPendingMessage: (id, mid, rev) => { session(id).validateOwner(); queue.edit(id, mid, rev) },
      updatePendingMessage: (id, mid, rev, text, images) => { const owner = session(id); owner.validateOwner(); owner.validateContent(text, images); queue.update(id, mid, rev, text, images) },
      finishEditingMessage: (id, mid, rev) => { session(id).validateOwner(); queue.finishEditing(id, mid, rev) },
      cancelPendingMessage: (id, mid, rev) => { session(id).validateOwner(); queue.cancel(id, mid, rev) },
      resumePendingMessages: id => { this.admit(session(id), 'deliver'); queue.resume(id) },
      renameSession: async () => unsupported(), deleteHistory: async () => unsupported(), suggestName: async () => unsupported(), compact: (id, instructions) => session(id).compact(instructions),
      answerInteraction: (id, request, answer) => session(id).answer(request, answer as AgentInteractionAnswer),
      selectModel: async () => unsupported(), setOption: async () => unsupported(),
      setAutomationEnabled: (id, enabled) => session(id).setAutomation(enabled)
    }
    try { options.manager.registerBackend(this, operations, capabilities => canEnableYolo({
      agentBackendId: this.agentBackendId, sessionId: 'preview', protection: this.executionProtection, nativeConfirmationOnly: true, readCapabilities: () => capabilities
    }, AGY_APPROVAL)) }
    catch (error) { options.manager.discardCompaction(this.agentBackendId, this.compactions); options.manager.discardInteractions(this.agentBackendId, this.interactions); options.manager.discardOutbox(this.agentBackendId, this.outbox); throw error }
  }
  get connectTimeout(): number { return this.options.connectTimeoutMs ?? 90000 }
  session(id: string): AgySession { const session = this.sessions.get(id); if (!session) throw new AgentOperationError('unavailable'); return session }
  ownsSession(id: string): boolean { return this.sessions.has(id) }
  ownedSessionIds(): string[] { return [...this.sessions.keys()] }
  isCurrent(session: AgySession): boolean { return !this.closing && this.sessions.get(session.identity.sessionId) === session }
  executionContext(id: string) {
    const session = this.session(id)
    return { context: { agentBackendId: this.agentBackendId, sessionId: id, protection: this.executionProtection, nativeConfirmationOnly: true, readCapabilities: () => session.capabilities }, read: () => session.facts() }
  }
  admit(session: AgySession, phase: 'enqueue' | 'deliver'): void {
    session.validateOwner()
    const source = this.executionContext(session.identity.sessionId)
    const accepted = phase === 'enqueue' ? this.options.manager.canSubmitMessage(session.operationFacts()) : this.options.manager.canHandoffBackendMessage(session.operationFacts())
    if (!accepted.allowed || !this.options.manager.canAcceptExecution(source.read, source.context, phase).allowed || phase === 'deliver' && session.busy) throw new AgentOperationError('unavailable')
    session.validateOwner()
  }
  async resolve(): Promise<AgyLauncher> {
    if (this.closing || this.options.manager.isShuttingDown) throw new AgentOperationError('unavailable')
    if (this.launcher) { try { validateAgyLauncher(this.launcher); return this.launcher } catch { this.launcher = undefined } }
    const key = JSON.stringify([process.env.PATH, process.env.HOME, process.env.USERPROFILE])
    if (this.failedDiscovery?.key === key && this.failedDiscovery.until > performance.now()) throw new AgentOperationError('unavailable')
    if (!this.discovery) this.discovery = (this.options.resolveLauncher?.() ?? findAgyLauncher(undefined, this.probes.signal)).then(value => {
      if (this.closing || this.options.manager.isShuttingDown) throw new AgentOperationError('unavailable')
      validateAgyLauncher(value)
      this.failedDiscovery = undefined
      this.launcher = Object.freeze({ ...value }); return this.launcher
    }).catch(error => {
      if (!this.closing && !this.options.manager.isShuttingDown) this.failedDiscovery = { key, until: performance.now() + 5000 }
      throw error
    }).finally(() => { this.discovery = undefined })
    return this.discovery
  }
  async detect() { try { const launcher = await this.resolve(); return { status: 'available' as const, version: launcher.version } } catch { return { status: 'unavailable' as const, reason: 'agy-unavailable' } } }
  /** One shared listing server; agy reports every conversation in a single unpaged session/list today. */
  private historyRows(): Promise<AgyHistoryRow[]> {
    if (this.historyCache && performance.now() - this.historyCache.at < 3000) return Promise.resolve(this.historyCache.rows)
    this.historyFlight ??= (async () => {
      const launcher = await this.resolve()
      let listing = this.listing
      if (!listing?.connection.alive) {
        const connection = new AcpConnection(launcher, homedir(), { notification() {}, request: () => false })
        const owned: NonNullable<typeof this.listing> = { connection, ready: connection.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, this.connectTimeout).then(result => { if (result.protocolVersion !== 1) throw new Error('acp-version') }) }
        void owned.ready.catch(() => {})
        listing = this.listing = owned
        void connection.closed.then(() => { if (this.listing === owned) this.listing = undefined })
      }
      const current = listing
      try {
        await current.ready
        const rows: AgyHistoryRow[] = [], seen = new Set<string>()
        let cursor: string | undefined
        for (let page = 0; page < 50; page++) {
          const result = await current.connection.request('session/list', cursor ? { cursor } : {}, this.connectTimeout)
          for (const raw of Array.isArray(result.sessions) ? result.sessions : []) {
            const item = record(raw)
            if (!agyConversationId(item.sessionId) || seen.has(item.sessionId.toLowerCase()) || rows.length >= 10000) continue
            const id = item.sessionId.toLowerCase(), updatedAt = typeof item.updatedAt === 'string' ? Date.parse(item.updatedAt) : NaN, title = agyTitle(item.title)
            seen.add(id)
            rows.push({ id, ...(typeof item.cwd === 'string' && isAbsolute(item.cwd) && !item.cwd.includes('\0') ? { cwd: item.cwd } : {}), ...(title ? { title } : {}), ...(Number.isFinite(updatedAt) ? { updatedAt } : {}) })
          }
          cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
          if (!cursor) break
        }
        this.historyCache = { at: performance.now(), rows }
        clearTimeout(current.idle)
        current.idle = setTimeout(() => { if (this.listing === current) void current.connection.close() }, 60000)
        current.idle.unref()
        return rows
      } catch (error) { void current.connection.close(); throw error }
    })().finally(() => { this.historyFlight = undefined })
    return this.historyFlight
  }
  invalidateHistory(): void { if (this.historyCache) this.historyCache = { ...this.historyCache, at: -Infinity } }
  resolveOpenReference(reference: AgentPersistentReference, cwd: string): Promise<AgentPersistentReference> {
    if (reference?.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === reference.profileId) || !agyConversationId(reference.locator) || !isAbsolute(cwd)) return Promise.reject(new AgentOperationError('invalid-request'))
    const locator = reference.locator.toLowerCase(), owner = this.nativeOwners.get(locator)
    if (owner && this.sessions.get(owner)?.cwd !== resolve(cwd)) return Promise.reject(new AgentOperationError('conflict', owner))
    return Promise.resolve({ agentBackendId: this.agentBackendId, profileId: reference.profileId, locator })
  }
  private catalogReference(reference: AgentPersistentReference): AgentPersistentReference {
    if (reference?.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === reference.profileId) || !agyConversationId(reference.locator)) throw new AgentOperationError('invalid-request')
    return { agentBackendId: this.agentBackendId, profileId: reference.profileId, locator: reference.locator.toLowerCase() }
  }
  async ownerForReference(reference: AgentPersistentReference): Promise<string | undefined> { return this.nativeOwners.get(this.catalogReference(reference).locator) }
  claim(id: string, session: AgySession): void {
    if (!agyConversationId(id)) throw new AgentOperationError('invalid-request')
    id = id.toLowerCase()
    const owner = this.nativeOwners.get(id)
    if (owner && owner !== session.identity.sessionId) throw new AgentOperationError('conflict', owner)
    this.nativeOwners.set(id, session.identity.sessionId)
  }
  release(session: AgySession): void {
    const id = session.identity.sessionId
    if (this.sessions.get(id) !== session) return
    this.sessions.delete(id); this.compactions.forget(id); this.outbox.close(id); this.interactions.forget(id); this.options.manager.observeAutomation(this.agentBackendId, id)
    for (const [native, owner] of this.nativeOwners) if (owner === id) this.nativeOwners.delete(native)
  }
  async createSession(context: AgentBackendSessionContext): Promise<AgySession> {
    if (this.closing || this.options.manager.isShuttingDown || context.identity.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === context.identity.profileId) || this.sessions.has(context.identity.sessionId) || !isAbsolute(context.cwd)) throw new AgentOperationError('invalid-request')
    if (context.identity.reference) context = { ...context, identity: { ...context.identity, reference: await this.resolveOpenReference(context.identity.reference, context.cwd) } }
    const session = new AgySession(this, context, ++this.generation)
    this.sessions.set(context.identity.sessionId, session)
    try {
      if (context.identity.reference) this.claim(context.identity.reference.locator, session)
      this.outbox.open(context.identity.sessionId)
      if (!(await stat(context.cwd)).isDirectory()) throw new AgentOperationError('unavailable')
      session.connect(await this.resolve())
      return session
    } catch (error) { await session.dispose(); throw error instanceof AgentOperationError ? error : new AgentOperationError('unavailable') }
  }
  private management(id: string): AgentBackendManagement {
    return {
      checkHealth: async () => (await this.session(id).getSnapshot()).state.transport,
      close: () => this.session(id).dispose(),
      rename: async () => unsupported(),
      recover: async (context, committed) => {
        const old = this.sessions.get(id)
        old?.freeze()
        committed()
        if (old) await old.dispose()
        const session = await this.createSession(context)
        return { session, management: this.management(id) }
      }
    }
  }
  async createBinding(context: AgentBackendSessionContext): Promise<AgentBackendBinding> {
    const session = await this.createSession(context)
    return { session, management: this.management(context.identity.sessionId) }
  }
}

export class AgySession implements AgentBackendSession {
  readonly identity
  readonly operations: AgentBackendOptionalOperations
  readonly cwd: string
  private caps = agyCapabilities()
  private sequence = 0
  private projection: AgyProjection
  private state: AgentBackendState = { ready: false, execution: 'idle', compaction: { status: 'idle' }, transport: { status: 'connecting' }, options: [] }
  private connection?: AcpConnection
  private turn?: { taskId: string; connection: AcpConnection; compact?: boolean; done: Promise<'completed' | 'cancelled' | 'failed'>; resolveDone: (outcome: 'completed' | 'cancelled' | 'failed') => void }
  private compacting = false
  private stopping = false
  private frozen = false
  private disposed = false
  private disposing?: Promise<void>
  private ordinal = 0
  private permissions = 0
  private monitor?: ReturnType<typeof setInterval>
  private stopTimer?: ReturnType<typeof setTimeout>
  private nativeId?: string
  private loading = false
  private automation = false
  private models = new Map<string, string>()
  private commands = new Map<string, { name: string; description?: string }>()
  private modeChoices: AgentOptionChoice[] = []
  private modeLabel = '模式'
  constructor(private backend: AgyAgentBackend, private context: AgentBackendSessionContext, private generation: number) {
    this.identity = structuredClone(context.identity); this.cwd = resolve(context.cwd); this.nativeId = context.identity.reference?.locator
    this.projection = new AgyProjection(this.identity.sessionId, change => this.emit(change))
    this.operations = {
      models: { list: async () => this.listModels(), select: key => this.selectModel(key) },
      options: { set: (id, value) => this.setOption(id, value) },
      commands: { list: async () => this.listCommands(), invoke: (id, args) => {
        const command = this.commands.get(id)
        if (!command || typeof args !== 'string' || args.includes('\0')) return Promise.reject(new AgentOperationError('invalid-request'))
        return this.start({ id, text: '/' + command.name + (args.trim() ? ' ' + args.trim() : ''), images: [] })
      } },
      contextUsage: { get: async () => { this.validateOwner(); return this.state.contextUsage ?? null } },
      compaction: { compact: instructions => this.compact(instructions) }
    }
  }
  get capabilities(): AgentCapabilities { return structuredClone(this.caps) }
  private capability(key: keyof AgentCapabilities['optional'], level: AgentCapability['level']): void {
    if (this.caps.optional[key].level === level) return
    this.caps.optional[key] = { ...this.caps.optional[key], level }
    this.emit({ type: 'capabilities', capabilities: this.capabilities })
  }
  private emit(change: AgentBackendChange): void { if (!this.disposed) this.context.emit({ sequence: ++this.sequence, change }) }
  private notify(code: string, message: string, level: 'info' | 'warning' | 'error' = 'warning'): void {
    this.emit({ type: 'notification', notification: { id: `${this.identity.sessionId}:${code}:${this.sequence}`, level, code, message } })
  }
  publishInteraction(change: AgentBackendChange): void { this.emit(change) }
  get automationEnabled(): boolean { return this.automation }
  setAutomation(enabled: boolean): void {
    this.validateOwner()
    const { manager } = this.backend.options
    if (enabled && (!manager.canEnableYolo(this.backend.executionContext(this.identity.sessionId).context, AGY_APPROVAL).allowed)) unsupported()
    this.automation = enabled
    manager.observeAutomation(AGY_BACKEND_ID, this.identity.sessionId, enabled)
    if (enabled) this.backend.interactions.refresh()
  }
  canAnswer(owner: object | undefined): boolean {
    return !!owner && !!this.turn && !this.stopping && this.backend.isCurrent(this) &&
      this.backend.options.manager.canAnswerInteraction(() => this.facts()).allowed
  }
  private publishState(): void { this.emit({ type: 'state', state: structuredClone(this.state) }) }
  private pauseQueue(): void {
    const id = this.identity.sessionId, queue = this.backend.outbox
    if (queue.hasSession(id) && !queue.snapshot(id).paused) queue.pause(id)
  }
  get busy(): boolean { return !!this.turn }
  validateOwner(): void { if (this.disposed || this.frozen || !this.backend.isCurrent(this) || this.backend.options.manager.isShuttingDown) throw new AgentOperationError('unavailable') }
  validateContent(text: string, images: readonly { mimeType: string; data: string }[]): void {
    if (typeof text !== 'string' || text.includes('\0')) throw new AgentOperationError('invalid-request')
    try { validateMessageContent(text, images) } catch { throw new AgentOperationError('invalid-request') }
    if (images.length && this.caps.optional.images.level !== 'supported') unsupported()
    if (images.some(image => !/^image\/(?:png|jpeg|gif|webp)$/i.test(image.mimeType))) throw new AgentOperationError('invalid-request')
  }
  facts(): AgentExecutionFacts {
    return { generation: this.generation, lifecycle: this.frozen || this.disposed ? 'closing' : 'open', health: this.state.transport.status, ready: this.state.ready, liveUi: this.backend.options.hasUi(this.identity.sessionId), stopping: this.stopping, held: this.stopping, retired: this.disposed, exited: this.state.transport.status === 'exited' }
  }
  operationFacts() {
    const facts = this.facts()
    return { exists: !this.disposed, current: this.backend.isCurrent(this), closing: this.frozen, deleting: false, recovering: false, compacting: this.compacting || this.backend.compactions.has(this.identity.sessionId), exited: facts.exited, shuttingDown: this.backend.options.manager.isShuttingDown, ready: facts.ready, stopping: this.stopping, running: this.busy, naming: false, health: facts.health, liveUi: facts.liveUi }
  }
  async getSnapshot(): Promise<AgentBackendSnapshot> {
    this.validateOwner()
    return structuredClone({ sequence: this.sequence, identity: this.identity, cwd: this.cwd, state: this.state, capabilities: this.caps, messages: this.projection.messages, tools: this.projection.tools, interactions: this.backend.interactions.pendingRequests(this.identity.sessionId) })
  }
  /** Starts the native server in the background; the tab shows "connecting" until agy has opened the conversation. */
  connect(launcher: AgyLauncher): void {
    this.validateOwner()
    const connection: AcpConnection = new AcpConnection(launcher, this.cwd, {
      notification: (method, params) => { if (connection === this.connection) this.onNotification(method, params) },
      request: (id, method, params): boolean => this.onRequest(connection, id, method, params)
    })
    this.connection = connection
    this.publishState()
    void connection.closed.then(exit => this.onExit(connection, exit))
    void this.open(connection).catch(error => {
      if (connection !== this.connection || this.disposed || this.frozen) return
      if (error instanceof AcpTimeoutError) this.notify('agy-connect-timeout', 'agy 没有在限定时间内完成连接，常见原因是 agy 暂时无法访问 Google 服务。可以点击“恢复会话”重试。', 'error')
      else if (!(error instanceof AcpClosedError)) this.notify('agy-connect-failed', 'agy 未能打开此会话（启动失败、未登录或会话已不存在）。可以点击“恢复会话”重试。', 'error')
      void connection.close()
    })
  }
  private async open(connection: AcpConnection): Promise<void> {
    await connection.spawned
    const init = await connection.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, this.backend.connectTimeout)
    if (init.protocolVersion !== 1) throw new Error('acp-version')
    if (record(record(record(init).agentCapabilities).promptCapabilities).image !== true) this.capability('images', 'unsupported')
    let result: Json
    if (this.nativeId) {
      this.projection.beginReplay(); this.loading = true
      try { result = await connection.request('session/load', { cwd: this.cwd, mcpServers: [], sessionId: this.nativeId }, this.backend.connectTimeout) }
      finally { this.loading = false }
      if (connection !== this.connection) return
      this.projection.endReplay()
    } else {
      result = await connection.request('session/new', { cwd: this.cwd, mcpServers: [] }, this.backend.connectTimeout)
      if (connection !== this.connection) return
      if (!agyConversationId(result.sessionId)) throw new Error('acp-invalid-session-id')
      const id = result.sessionId.toLowerCase()
      this.backend.claim(id, this); this.nativeId = id
      this.identity.reference = { agentBackendId: AGY_BACKEND_ID, profileId: this.identity.profileId, locator: id }
      this.emit({ type: 'identity', identity: structuredClone(this.identity) })
    }
    this.applyModels(record(result.models))
    this.applyConfig(result.configOptions)
    const remembered = this.backend.settings.model(this.nativeId!)
    if (remembered && this.models.has(remembered) && remembered !== this.state.selectedModelKey) {
      try { await connection.request('session/set_model', { sessionId: this.nativeId, modelId: remembered }, 30000); this.state.selectedModelKey = remembered }
      catch { this.notify('agy-model-restore-failed', '无法恢复此会话上次选择的模型，本次使用 agy 的默认模型。') }
    }
    if (connection !== this.connection || this.disposed || this.frozen) return
    this.state.ready = true; this.state.transport = { status: 'healthy' }; this.publishState()
  }
  private applyModels(models: Json): void {
    const available = Array.isArray(models.availableModels) ? models.availableModels.map(record).filter(item => bounded(item.modelId, 256) && bounded(item.name, 256)).slice(0, 256) : []
    this.models = new Map(available.map(item => [item.modelId as string, item.name as string]))
    if (!this.models.size) {
      this.capability('models', 'unsupported')
      this.notify('agy-models-unavailable', 'agy 没有返回可用模型列表，暂时无法切换模型；可以点击“恢复会话”重试。')
      return
    }
    if (typeof models.currentModelId === 'string' && this.models.has(models.currentModelId)) this.state.selectedModelKey = models.currentModelId
    this.capability('models', 'supported')
  }
  private applyConfig(value: unknown): void {
    if (!Array.isArray(value)) return
    const options = value.map(record)
    const mode = options.find(option => option.id === 'mode' && option.type === 'select' && Array.isArray(option.options))
    if (mode) {
      this.modeChoices = (mode.options as unknown[]).map(record).filter(item => bounded(item.value, 128) && bounded(item.name, 256)).slice(0, 32).map(item => ({ id: item.value as string, label: item.name as string }))
      if (bounded(mode.name, 128)) this.modeLabel = mode.name === 'Mode' ? '模式' : mode.name
      const current = typeof mode.currentValue === 'string' && this.modeChoices.some(choice => choice.id === mode.currentValue) ? mode.currentValue : undefined
      this.state.options = this.modeChoices.length ? [{ id: 'mode', label: this.modeLabel, kind: 'choice', editable: !this.compacting, choices: this.modeChoices, ...(current ? { value: current } : {}) }] : []
      this.capability('options', this.modeChoices.length ? 'supported' : 'unsupported')
    }
    // A native model change (e.g. a slash command) is reported as family + thinking level.
    const family = options.find(option => option.id === 'model')?.currentValue, level = options.find(option => option.id === 'thought_level')?.currentValue
    if (typeof family === 'string' && typeof level === 'string' && this.models.has(`${family}-${level}`)) this.state.selectedModelKey = `${family}-${level}`
  }
  private listModels(): readonly AgentModelDescriptor[] {
    this.validateOwner()
    return [...this.models].map(([key, label]) => ({ key, label }))
  }
  private liveConnection(): AcpConnection {
    const connection = this.connection
    if (!connection?.alive || !this.state.ready || !this.nativeId) throw new AgentOperationError('unavailable')
    return connection
  }
  private async selectModel(key: string): Promise<void> {
    this.validateOwner()
    if (typeof key !== 'string' || !this.models.has(key)) throw new AgentOperationError('invalid-request')
    if (!this.backend.options.manager.canSelectModel(this.operationFacts()).allowed) throw new AgentOperationError('unavailable')
    const connection = this.liveConnection(), id = this.nativeId!
    try { await connection.request('session/set_model', { sessionId: id, modelId: key }, 30000) }
    catch { throw new AgentOperationError('unavailable') }
    this.validateOwner()
    this.state.selectedModelKey = key; this.publishState()
    this.backend.settings.remember(id, key)
  }
  private async setOption(id: string, value: AgentOptionValue): Promise<void> {
    this.validateOwner()
    if (id !== 'mode' || typeof value !== 'string' || !this.modeChoices.some(choice => choice.id === value)) throw new AgentOperationError('invalid-request')
    if (!this.backend.options.manager.canSetSessionOption(this.operationFacts()).allowed) throw new AgentOperationError('unavailable')
    const connection = this.liveConnection()
    let result: Json
    try { result = await connection.request('session/set_config_option', { sessionId: this.nativeId, configId: 'mode', value }, 30000) }
    catch { throw new AgentOperationError('unavailable') }
    this.validateOwner()
    this.applyConfig(result.configOptions); this.publishState()
  }
  private listCommands(): readonly AgentBackendCommand[] {
    this.validateOwner()
    return [...this.commands].map(([id, command]) => ({ id, label: '/' + command.name, ...(command.description ? { description: command.description } : {}) }))
  }
  private onNotification(method: string, params: Json): void {
    if (method !== 'session/update') { this.projection.diagnostic('agy-acp-unsupported-notification'); return }
    if (!this.nativeId || params.sessionId !== this.nativeId) return
    const update = record(params.update), kind = update.sessionUpdate
    try {
      if (kind === 'available_commands_update') {
        this.commands.clear()
        for (const raw of Array.isArray(update.availableCommands) ? update.availableCommands.slice(0, 512) : []) {
          const item = record(raw)
          if (typeof item.name !== 'string' || !/^[a-zA-Z0-9][\w:.-]{0,63}$/.test(item.name)) continue
          this.commands.set(`agy-command:${item.name}`, { name: item.name, ...(bounded(item.description, 2048) ? { description: item.description } : {}) })
        }
        this.capability('commands', 'supported')
        this.capability('compaction', this.commands.has('agy-command:compact') ? 'supported' : 'unsupported')
      } else if (kind === 'usage_update') {
        const used = update.used, size = update.size
        if (typeof used !== 'number' || typeof size !== 'number' || !Number.isFinite(used) || !Number.isFinite(size) || used < 0 || size <= 0) return
        this.state.contextUsage = { tokens: Math.round(used), contextWindow: Math.round(size), percent: Math.min(100, used / size * 100) }
        this.capability('contextUsage', 'supported'); this.publishState()
      } else if (kind === 'config_option_update') { this.applyConfig(update.configOptions); this.publishState() }
      else if (kind === 'current_mode_update') {
        const option = this.state.options[0]
        if (option?.kind === 'choice' && typeof update.currentModeId === 'string' && option.choices.some(choice => choice.id === update.currentModeId)) { this.state.options = [{ ...option, value: update.currentModeId }]; this.publishState() }
      } else if (kind === 'session_info_update') {
        const title = agyTitle(update.title)
        if (title && title !== this.state.displayName) { this.state.displayName = title; this.publishState(); this.backend.invalidateHistory() }
      } else if (this.loading || this.turn) this.projection.update(update)
    } catch { this.projection.diagnostic('agy-acp-malformed-update') }
  }
  private onRequest(connection: AcpConnection, id: AcpId, method: string, params: Json): boolean {
    if (method !== 'session/request_permission') return false
    const cancel = () => { connection.respond(id, { outcome: { outcome: 'cancelled' } }) }
    const turn = this.turn
    if (connection !== this.connection || !turn || this.stopping || params.sessionId !== this.nativeId) { cancel(); return true }
    const nativeTool = record(params.toolCall).toolCallId
    const interaction = parseAgyPermission(`${turn.taskId}:permission:${++this.permissions}`, params, typeof nativeTool === 'string' ? this.projection.toolIdFor(nativeTool) : undefined)
    if (!interaction) { cancel(); return true }
    const owner: AgyPermission = { interaction, prepare: optionId => {
      if (!connection.canRespond(id) || this.turn !== turn) return null
      const field = interaction.fields[0]
      const choice = optionId === undefined ? undefined : field.kind === 'choice' ? field.choices.find(item => item.id === optionId) : undefined
      if (optionId !== undefined && !choice) return null
      return () => {
        if (!connection.respond(id, { outcome: choice ? { outcome: 'selected', optionId: choice.id } : { outcome: 'cancelled' } })) throw new Error('acp-stale-permission')
      }
    } }
    if (!this.canAnswer(owner) || !this.backend.interactions.receive(this.identity.sessionId, interaction, owner)) owner.prepare()?.()
    return true
  }
  private onExit(connection: AcpConnection, exit: AcpExit): void {
    if (connection !== this.connection) return
    this.connection = undefined
    this.backend.interactions.cancel(this.identity.sessionId)
    if (!exit.owned && !this.disposed && !this.frozen) {
      if (exit.malformed) this.projection.diagnostic('agy-acp-malformed-traffic')
      else this.notify('agy-exited', 'agy 进程已意外退出；可以点击“恢复会话”重新加载此会话。', 'error')
    }
    this.state.ready = false; this.state.transport = { status: 'exited' }; this.publishState()
    this.pauseQueue()
  }
  submit(message: AgentBackendSubmission): Promise<AgentBackendSubmissionResult> { return this.start(message) }
  private setOptionsEditable(editable: boolean): void {
    if (!this.state.options.length) return
    this.state.options = this.state.options.map(option => option.kind === 'unknown' || option.editable === editable ? option : { ...option, editable })
  }
  compact(value?: unknown): Promise<void> {
    let validated: string | undefined
    try { validated = compactionInstructions(value) } catch { return Promise.reject(new AgentOperationError('invalid-request')) }
    const id = this.identity.sessionId
    const current = () => !this.disposed && !this.frozen && this.backend.isCurrent(this) && this.state.transport.status !== 'exited' && !this.backend.options.manager.isShuttingDown
    let liveUi = false
    return this.backend.compactions.run(id, validated, {
      current,
      assertExecution: () => {
        liveUi = this.backend.options.hasUi(id)
        const source = this.backend.executionContext(id)
        const read = () => ({ ...this.facts(), liveUi })
        const decision = this.backend.options.manager.canAcceptExecution(read, source.context, 'deliver')
        if (!decision.allowed) throw new AgentOperationError(['unknown-safety', 'unsupported'].includes(decision.reason) ? 'unsupported' : 'unavailable')
      },
      facts: () => ({
        ...this.operationFacts(),
        liveUi,
        compacting: this.compacting,
        hasPendingInteractions: this.backend.interactions.pendingRequests(id).length > 0,
        hasPendingMessages: this.backend.outbox.hasPending(id)
      }),
      block: () => this.backend.outbox.block(id),
      state: async () => {
        this.validateOwner()
        if (!this.commands.has('agy-command:compact')) throw new AgentOperationError('unsupported')
        this.liveConnection()
        return { busy: this.busy, hasModel: true }
      },
      inspect: state => state,
      compact: async instructions => {
        const text = instructions ? '/compact ' + instructions : '/compact'
        const outcome = await this.launchTurn({ id: 'compact', text, images: [] }, { compact: true }).done
        if (outcome !== 'completed') throw new AgentOperationError('unavailable')
      },
      history: async () => undefined,
      publish: () => {},
      wake: () => this.backend.outbox.wake(id),
      failure: reason => new AgentOperationError(reason === 'conflict' ? 'conflict' : 'unavailable')
    })
  }
  async start(message: AgentBackendSubmission, handoff?: AgentOutboxHandoff): Promise<AgentBackendSubmissionResult> {
    return this.launchTurn(message, { handoff }).result
  }
  private launchTurn(message: AgentBackendSubmission, options?: { handoff?: AgentOutboxHandoff; compact?: boolean }): { result: AgentBackendSubmissionResult; done: Promise<'completed' | 'cancelled' | 'failed'> } {
    const handoff = options?.handoff, compact = options?.compact === true
    this.validateOwner(); this.validateContent(message.text, message.images)
    const connection = this.liveConnection(), sessionId = this.nativeId!
    this.backend.admit(this, 'deliver')
    const taskId = `${this.identity.sessionId}:task:${++this.ordinal}`
    if (handoff && (!handoff.canHandoff() || !handoff.commit())) throw new AgentOperationError('unavailable')
    // No await between the final admission/queue commit and the native write.
    const prompt = [...message.images.map(image => ({ type: 'image', mimeType: image.mimeType, data: image.data })), ...(message.text ? [{ type: 'text', text: message.text }] : [])]
    const request = connection.request('session/prompt', { sessionId, prompt })
    let resolveDone!: (outcome: 'completed' | 'cancelled' | 'failed') => void
    const done = new Promise<'completed' | 'cancelled' | 'failed'>(resolve => { resolveDone = resolve })
    const turn = { taskId, connection, ...(compact ? { compact: true } : {}), done, resolveDone }
    this.turn = turn; this.stopping = false
    if (compact) {
      this.compacting = true
      this.state.compaction = { status: 'compacting', trigger: 'manual' }
      this.setOptionsEditable(false)
    }
    this.state.execution = 'running'; this.state.task = { id: taskId, status: 'active' }
    this.projection.begin(message.text, message.images); this.publishState()
    this.monitor = setInterval(() => {
      try { if (!this.backend.options.hasUi(this.identity.sessionId)) void this.cancel().catch(() => {}) }
      catch { void connection.close() }
    }, 250)
    this.monitor.unref()
    void request.then(result => this.settle(turn, result), error => this.settle(turn, undefined, error))
    return { result: { disposition: 'started', taskId }, done }
  }
  private settle(turn: NonNullable<AgySession['turn']>, result?: Json, error?: unknown): void {
    if (this.turn !== turn) return
    clearInterval(this.monitor); this.monitor = undefined; clearTimeout(this.stopTimer); this.stopTimer = undefined
    this.turn = undefined
    this.backend.interactions.cancel(this.identity.sessionId)
    const reason = typeof result?.stopReason === 'string' ? result.stopReason : undefined
    if (result && (!reason || !STOP_REQUESTS.includes(reason))) this.projection.diagnostic('agy-acp-stop-reason')
    const success = reason === 'end_turn' || reason === 'max_tokens' || reason === 'max_turn_requests'
    const cancelled = !success && (reason === 'cancelled' || this.stopping)
    const outcome = success ? 'completed' : cancelled ? 'cancelled' : 'failed'
    const ending: AgentMessageEnding = reason === 'max_tokens' || reason === 'max_turn_requests' ? { reason: 'length' } : { reason: 'stop' }
    const code = error instanceof AcpRemoteError ? agyError(error.remoteMessage) : reason === 'refusal' ? 'provider-error' : 'unknown'
    this.projection.finish(outcome, ending, code)
    if (turn.compact) {
      this.compacting = false
      this.state.compaction = { status: 'idle' }
      this.setOptionsEditable(true)
    }
    this.stopping = false; this.state.execution = 'idle'; this.state.task = { id: turn.taskId, status: 'settled', outcome }
    this.publishState()
    if (!success) this.pauseQueue()
    if (!turn.compact && !this.disposed && !this.frozen) this.backend.outbox.activity(this.identity.sessionId, false)
    this.backend.invalidateHistory()
    turn.resolveDone(outcome)
  }
  async cancel(): Promise<AgentCancellationResult> {
    this.validateOwner()
    const taskId = this.state.task?.id, turn = this.turn
    if (!turn) return { status: 'unconfirmed', ...(taskId ? { taskId } : {}) }
    if (this.stopping) return { status: 'requested', ...(taskId ? { taskId } : {}) }
    // Freeze before pause notifications: a reentrant Stop cannot admit a replacement run.
    this.stopping = true
    this.pauseQueue()
    this.state.execution = 'stopping'; this.publishState()
    try { turn.connection.notify('session/cancel', { sessionId: this.nativeId }) } catch { /* Settled by close. */ }
    this.backend.interactions.cancel(this.identity.sessionId)
    // A server that ignores cancel is stopped; the conversation itself can be reloaded through recovery.
    this.stopTimer = setTimeout(() => {
      if (this.turn !== turn) return
      this.notify('agy-stop-forced', 'agy 在 15 秒内没有响应停止请求，已强制结束 agy 进程；可以点击“恢复会话”重新加载此会话。')
      void turn.connection.close()
    }, 15000)
    this.stopTimer.unref()
    return { status: 'requested', ...(taskId ? { taskId } : {}) }
  }
  async answer(id: string, answer: AgentInteractionAnswer): Promise<void> {
    this.validateOwner()
    this.backend.interactions.answer(this.identity.sessionId, id, answer)
  }
  freeze(): void { this.frozen = true; void this.connection?.close() }
  dispose(): Promise<void> {
    if (this.disposing) return this.disposing
    this.frozen = true; this.pauseQueue(); clearInterval(this.monitor); this.monitor = undefined; clearTimeout(this.stopTimer)
    this.backend.interactions.cancel(this.identity.sessionId)
    const active = this.connection, activeTurn = this.turn
    this.disposing = Promise.allSettled([active?.close() ?? Promise.resolve()]).then(() => {
      if (this.turn === activeTurn && activeTurn) {
        this.turn = undefined; this.compacting = false
        activeTurn.resolveDone('cancelled')
      }
      this.disposed = true; this.backend.release(this)
    })
    return this.disposing
  }
}
