import { existsSync } from 'fs'
import { piInvocation } from './invocation'
import type { PiLauncherSelection } from './launcher'
import type { PiEventPayload, PiRecord, PiState } from '../../../../shared/types'
import type { AgentBackendCatalog, AgentBackendDefinition, AgentBackendOptionalOperations, AgentBackendSession, AgentBackendSessionContext, AgentBackendSubmission, AgentBackendSubmissionResult } from '../../agentBackend'
import { AgentOperationError } from '../../../../shared/agent/types'
import { runAgentBackground } from '../../agentOperationLease'
import type { AgentBackendBinding, AgentBackendManagement } from '../../agentBackend'
import type { AgentCapabilities, AgentCapability, AgentCancellationResult, AgentModelDescriptor, AgentSessionIdentity } from '../../../../shared/agent/types'
import type { AgentBackendChange, AgentBackendSnapshot } from '../../../../shared/agent/events'
import type { AgentInteractionAnswer } from '../../../../shared/agent/interactions'
import { PiManager } from '../../../pi/piManager'
import { AgentManager } from '../../agentManager'
import { createPiManagedOperations, encodePiNativeModelSelection, type PiManagedOperations } from './managedOperations'
import { YoloPolicy } from '../../../pi/yolo'
import { piCapabilities, PI_EXECUTION_PROTECTION, PI_APPROVAL_SCOPE } from './capabilities'
import { piAnswer, piInteraction, piModel, piNativeQueue, piOperationFailure, record, stableId, text } from './conversion'
import { PiProjection } from './projection'
import { piContextProtocolPath, type PiRuntimeEnvironment } from './runtime'
import { createPiSessionHistory, type PiSessionHistory } from './sessionHistory'
import { nativePiPathContext, canonicalPiFilePath } from './sessionPaths'

const PI_BACKEND_ID = 'pi'

export interface PiAgentBackendOptions {
  /** Production supplies the application's manager; standalone test hosts may let this own one. */
  manager?: AgentManager
  piPath: string
  resolveLauncher?(): Promise<PiLauncherSelection>
  extensionPath: string
  yolo?: YoloPolicy
  /** Test-host sandbox opt-in; the production application must leave this unset. */
  runtimeEnvironment?: PiRuntimeEnvironment
  /** Pi-only catalog/file authority. Not a generic backend activation hook. */
  history?: PiSessionHistory
  hasUi(sessionId?: string): boolean
  nodePath(): string | null
  /** Internal native observation for backend verification, never an IPC event. */
  onNativeEvent?(event: PiEventPayload): void
  onNativeClosed?(id: string): void
}
/** Pi adapter: managed writes and the private compatibility view share one native owner.
 * Generic policies/state/workflows belong to AgentManager; native facts/reads/conversion stay here.
 */
export class PiAgentBackend implements AgentBackendDefinition {
  readonly agentBackendId = PI_BACKEND_ID
  readonly label = 'Pi'
  readonly profiles = [{ id: 'default', label: 'Pi' }]
  readonly capabilities = piCapabilities()
  readonly executionProtection = PI_EXECUTION_PROTECTION
  readonly operationScopes = Object.fromEntries(Object.entries({ ...piCapabilities().core, ...piCapabilities().optional }).map(([name, capability]) => [name, capability.scope[0]]))
  readonly manager: AgentManager
  readonly catalog: AgentBackendCatalog
  readonly history: PiSessionHistory
  private readonly native: PiManager
  private readonly writes: PiManagedOperations
  private sessions = new Map<string, PiBackendSession>()
  private managementOwners = new Map<string, AgentBackendManagement>()
  constructor(private options: PiAgentBackendOptions) {
    this.manager = options.manager ?? new AgentManager()
    if (this.manager.hasBackend(this.agentBackendId)) throw new Error('Duplicate Agent backend ID')
    const environment = options.runtimeEnvironment ? { ...options.runtimeEnvironment } : undefined
    this.history = options.history ?? createPiSessionHistory({ context: () => nativePiPathContext(environment) })
    this.catalog = {
      list: (profile, query = {}) => this.catalogOperation(async () => {
        this.catalogProfile(profile)
        if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => key !== 'cwd' && key !== 'limit') ||
          (query.cwd !== undefined && (typeof query.cwd !== 'string' || !query.cwd || query.cwd.includes('\0'))) ||
          (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 0 || query.limit > 1000))) throw new AgentOperationError('invalid-request')
        const rows = query.cwd === undefined ? await this.history.scanRecent(query.limit ?? 50) : (await this.history.scanSessions(query.cwd)).slice(0, query.limit ?? 50)
        // A file whose native ownership is still uncertain is not yet a proven catalog entry.
        // The standard read port keeps the same host gate the legacy remote scans had; no path guessing.
        return rows.filter(row => this.historyVisible(row.path))
          .map(row => ({ reference: { agentBackendId: PI_BACKEND_ID, profileId: 'default', locator: row.path }, label: row.name ?? row.title, cwd: row.cwd, updatedAt: row.mtime }))
      }),
      resolve: reference => this.catalogOperation(async () => {
        this.catalogReference(reference)
        // Deliberately NOT gated by historyVisible. Listing answers "which entries exist", canonicalizing
        // an explicitly addressed reference answers "which file does this alias name", and its callers
        // (aliases, mutate, open-or-attach, historyResolve) each revalidate through the native file
        // authority. Gating it here would also hide a live history file mid-transition from pins/open.
        const locator = await this.history.checkedSessionFile(this.history.sessionFileKey(reference.locator))
        return { agentBackendId: PI_BACKEND_ID, profileId: 'default', locator }
      }),
      mutate: (reference, action) => this.catalogOperation(async () => {
        this.catalogReference(reference)
        return this.history.mutateSessionFile(reference.locator, async file => {
          const checked = await this.history.checkedSessionFile(file)
          return action({
            reference: { agentBackendId: PI_BACKEND_ID, profileId: 'default', locator: checked },
            rename: async value => {
              let name: string
              try { name = this.history.sessionName(value) } catch { throw new AgentOperationError('invalid-request') }
              await this.native.withFileOwner(checked, async id => {
                if (id && this.native.sessionInTransition(id)) throw new AgentOperationError('conflict')
                if (id && this.native.sessionAlive(id)) {
                  const session = this.sessions.get(id)
                  if (session) await session.rename(name)
                  else await this.writes.renameSession(id, name)
                }
                else await this.history.renameSessionFile(file, name)
              })
            },
            delete: async () => {
              if (!this.history.canTrash) throw new AgentOperationError('unsupported')
              const remove = await this.history.prepareTrashSessionFile(file)
              await this.writes.deleteHistory(checked, remove)
            }
          })
        })
      }),
      rename: (reference, name) => this.catalog.mutate!(reference, mutation => mutation.rename(name)),
      delete: reference => this.catalog.mutate!(reference, mutation => mutation.delete())
    }
    let compaction: ReturnType<AgentManager['createCompaction']> | undefined
    let lifecycle: ReturnType<AgentManager['createLifecycle']> | undefined
    let outbox: ReturnType<AgentManager['createOutbox']> | undefined
    let interactions: ReturnType<AgentManager['getInteractions']> | undefined
    let native: PiManager
    try {
      lifecycle = this.manager.createLifecycle(this.agentBackendId)
      compaction = this.manager.createCompaction(this.agentBackendId)
      native = new PiManager(options.resolveLauncher ? () => this.resolveSelection() : options.piPath, options.yolo ?? new YoloPolicy(() => {}), options.extensionPath, event => {
      this.sessions.get(event.sessionId)?.receive(event.event)
      if (event.event.type !== 'spi_session_ownership') options.onNativeEvent?.(event)
    }, id => {
      this.sessions.get(id)?.retire(); this.sessions.delete(id); this.manager.closedSession(id); options.onNativeClosed?.(id)
    }, options.hasUi, options.nodePath, options.runtimeEnvironment, this.manager, deps => { outbox = this.manager.createOutbox(this.agentBackendId, deps); return outbox }, () => this.capabilities, deps => { const owner = this.manager.createInteractions(this.agentBackendId, deps); interactions = owner; return owner }, lifecycle, (id, runtime) => {
      const session = this.sessions.get(id)
      if (session?.boundTo(runtime)) { this.sessions.delete(id); session.retire() }
    }, compaction, (cwd, file, fresh) => {
      this.history.rememberCwd(cwd)
      if (fresh) this.history.observeNewSession(cwd, file)
    }, async id => {
      const session = this.sessions.get(id)
      if (!session) return false
      await session.synchronizeContext(); return true
    }, file => this.history.isSessionFileLocked(file)) }
    catch (error) {
      if (compaction) this.manager.discardCompaction(this.agentBackendId, compaction)
      if (lifecycle) this.manager.discardLifecycle(this.agentBackendId, lifecycle)
      if (interactions) this.manager.discardInteractions(this.agentBackendId, interactions)
      if (outbox) this.manager.discardOutbox(this.agentBackendId, outbox)
      throw error
    }
    let writes: ReturnType<typeof createPiManagedOperations>
    try { writes = this.manager.registerBackend(this, createPiManagedOperations(native), capabilities => this.manager.canEnableYolo({ agentBackendId: PI_BACKEND_ID, sessionId: 'projection', protection: PI_EXECUTION_PROTECTION, readCapabilities: () => capabilities }, PI_APPROVAL_SCOPE)) }
    catch (error) {
      void native.closeAll().catch(() => { /* Still release this attempt's owned, unregistered resources. */ })
      if (compaction) this.manager.discardCompaction(this.agentBackendId, compaction)
      if (lifecycle) this.manager.discardLifecycle(this.agentBackendId, lifecycle)
      if (outbox) this.manager.discardOutbox(this.agentBackendId, outbox)
      if (interactions) this.manager.discardInteractions(this.agentBackendId, interactions)
      throw error
    }
    this.native = native
    this.writes = writes
  }
  private catalogProfile(profile: string): void {
    if (this.manager.isShuttingDown) throw new AgentOperationError('unavailable')
    if (profile !== 'default') throw new AgentOperationError('invalid-request')
  }
  private catalogReference(reference: import('../../../../shared/agent/types').AgentPersistentReference): void {
    this.catalogProfile(reference?.profileId)
    if (reference.agentBackendId !== PI_BACKEND_ID || typeof reference.locator !== 'string' || !reference.locator || reference.locator.includes('\0')) throw new AgentOperationError('invalid-request')
  }
  private async catalogOperation<T>(run: () => Promise<T>): Promise<T> {
    if (this.manager.isShuttingDown) throw new AgentOperationError('unavailable')
    try { return await run() } catch (error) { throw error instanceof AgentOperationError ? error : new AgentOperationError('unavailable') }
  }
  /** Per-file host gate, matching the legacy remote scans: a file is listed only when its own owner is
   * proven and not mid-transition. A session that is still uncertain about ANY file keeps that file
   * hidden, so an in-flight replacement cannot publish a private row before its terminal. Unrelated
   * settled sessions do not hide other rows. No path guessing and no native error body escapes. */
  private historyVisible(file: string): boolean {
    try {
      const key = this.history.sessionFileKey(file), access = this.native.fileOwnership(key)
      if (access.ownerId) return access.certain && !this.native.sessionInTransition(access.ownerId)
      return !access.uncertainIds.length
    } catch { return false }
  }
  ownsSession(id: string): boolean { return !!this.native.backendRuntime(id) }
  executionContext(id: string) { return this.native.executionContext(id) }
  ownedSessionIds(): readonly string[] { return this.native.retainedSessionIds() }
  async resolveOpenReference(reference: import('../../../../shared/agent/types').AgentPersistentReference, cwd: string) {
    this.catalogReference(reference)
    if (typeof cwd !== 'string' || !cwd || cwd.includes('\0')) throw new AgentOperationError('invalid-request')
    this.history.rememberCwd(cwd)
    return this.catalog.resolve!(reference)
  }
  ownerForReference(reference: import('../../../../shared/agent/types').AgentPersistentReference): Promise<string | undefined> {
    this.catalogReference(reference)
    return this.native.withFileOwner(reference.locator, async id => id)
  }
  async detect(): Promise<{ status: 'available' } | { status: 'unavailable'; reason: string }> {
    try {
      const selected = await this.resolveSelection()
      return existsSync(selected.piPath) && existsSync(this.options.extensionPath) && existsSync(piContextProtocolPath(this.options.extensionPath)) ? { status: 'available' } : { status: 'unavailable', reason: 'pi-or-bridge-missing' }
    } catch { return { status: 'unavailable', reason: 'pi-or-bridge-missing' } }
  }
  private async resolveSelection(): Promise<PiLauncherSelection> {
    const selected = this.options.resolveLauncher ? await this.options.resolveLauncher() : { piPath: this.options.piPath, nodePath: this.options.nodePath() }
    if (!selected.piPath || !existsSync(selected.piPath) || !existsSync(this.options.extensionPath) || !existsSync(piContextProtocolPath(this.options.extensionPath))) throw new AgentOperationError('unavailable')
    // Keep piInvocation's actionable error (e.g. a removed saved Node). The standard boundary
    // classifies it via piOperationFailure/openSession; the legacy path surfaces it to the user.
    piInvocation(selected.piPath, [], process.env, selected.nodePath)
    return { ...selected }
  }
  async createBinding(context: AgentBackendSessionContext): Promise<AgentBackendBinding> {
    const session = await this.createSession(context)
    return { session, management: this.management(context.identity.sessionId) }
  }
  private management(id: string): AgentBackendManagement {
    const current = () => { if (this.managementOwners.get(id) !== handle || this.manager.isShuttingDown) throw new AgentOperationError('conflict') }
    const handle: AgentBackendManagement = {
      checkHealth: async () => { current(); const health = await this.writes.checkHealth(id); current(); return { status: health.status, checkedAt: health.checkedAt, ...(health.stalled !== undefined ? { stalled: health.stalled } : {}) } },
      rename: async name => {
        current(); const session = this.sessions.get(id)
        if (!session) throw new AgentOperationError('unavailable')
        await session.rename(name); current()
      },
      close: async () => { current(); await this.writes.closeAndWait(id); if (this.managementOwners.get(id) === handle) this.managementOwners.delete(id) },
      recover: async (context, committed) => {
        current()
        let session: PiBackendSession | undefined
        try {
          const result = await this.writes.recover(id, committed); current()
          session = new PiBackendSession(context, this.native, this.writes, () => this.capabilities.safety, file => this.history.resolveFile(context.cwd, file))
          this.sessions.set(id, session); session.activate(result.state); await session.probeReadCapabilities(); current()
          return { session, management: this.management(id) }
        } catch (error) {
          if (session && this.sessions.get(id) === session) { session.retire(); this.sessions.delete(id) }
          // The existing management handle retains the failed replacement's native slot.
          throw piOperationFailure(error)
        }
      }
    }
    this.managementOwners.set(id, handle); return handle
  }
  async createSession(context: AgentBackendSessionContext): Promise<AgentBackendSession> {
    const id = context.identity
    if (id.agentBackendId !== PI_BACKEND_ID || id.profileId !== 'default' || !id.sessionId || this.sessions.has(id.sessionId) ||
      (id.reference && (id.reference.agentBackendId !== PI_BACKEND_ID || id.reference.profileId !== 'default' || typeof id.reference.locator !== 'string' || !id.reference.locator || id.reference.locator.includes('\0')))) throw new AgentOperationError('invalid-request')
    const priorRuntime = this.native.backendRuntime(id.sessionId)
    const session = new PiBackendSession(context, this.native, this.writes, () => this.capabilities.safety, file => this.history.resolveFile(context.cwd, file))
    this.sessions.set(id.sessionId, session)
    try {
      this.history.rememberCwd(context.cwd)
      const open = async () => {
        let locator = id.reference?.locator
        if (id.reference) {
          const file = this.history.sessionFileKey(this.history.resolveFile(context.cwd, id.reference.locator)), live = this.native.sessionForFile(file)
          locator = !live || !this.native.sessionAlive(live) ? await this.history.checkedSessionFile(file) : file
        }
        return this.writes.open(context.cwd, locator, id.sessionId)
      }
      const opened = id.reference
        ? await this.history.mutateSessionFile(this.history.resolveFile(context.cwd, id.reference.locator), open)
        : await open()
      session.activate(opened.state)
      await session.probeReadCapabilities()
      return session
    } catch (error) {
      this.sessions.delete(id.sessionId); session.retire()
      if (!priorRuntime && this.native.backendRuntime(id.sessionId)) await runAgentBackground(() => this.writes.closeAndWait(id.sessionId)).catch(() => {})
      throw piOperationFailure(error)
    }
  }
}

class PiBackendSession implements AgentBackendSession {
  readonly operations: AgentBackendOptionalOperations
  private identityValue: AgentSessionIdentity
  private caps = piCapabilities()
  private projection: PiProjection
  private runtime?: object
  private retired = false
  private sequence = 0
  private historyEpoch = 0
  private snapshotFlight?: { epoch: number; publish: boolean; captured: boolean; promise: Promise<AgentBackendSnapshot> }
  private advertisedCapabilities?: string
  private models = new Map<string, { provider: string; modelId: string }>()
  private commands = new Map<string, string>()
  private levels?: string[]
  constructor(private context: AgentBackendSessionContext, private owner: PiManager, private writes: PiManagedOperations, private readSafety: () => AgentCapabilities['safety'], private resolveHistoryFile: (file: string) => string) {
    this.identityValue = structuredClone(context.identity)
    this.projection = new PiProjection(context.identity.sessionId, change => this.publish(change))
    this.operations = {
      models: { list: () => this.listModels(), select: async key => {
        this.current(); const model = this.models.get(key)
        if (!model) throw new AgentOperationError('invalid-request')
        await this.operation(() => this.writes.selectModel(this.id, encodePiNativeModelSelection(model.provider, model.modelId)), 'models')
        this.levels = undefined; await this.refreshState(); await this.listOptions()
      } },
      options: { set: async (id, value) => {
        this.current(); if (id !== 'thinking-level' || typeof value !== 'string' || !this.levels?.includes(value)) throw new AgentOperationError('invalid-request')
        await this.operation(() => this.writes.setOption(this.id, 'thinking-level', value), 'options'); await this.refreshState()
      } },
      steering: { submit: message => this.send(message, 'steer') },
      followUp: { submit: message => this.send(message, 'followUp') },
      commands: { list: () => this.listCommands(), invoke: (id, args) => {
        this.current(); const name = this.commands.get(id)
        if (!name || typeof args !== 'string') return Promise.reject(new AgentOperationError('invalid-request'))
        return this.send({ id, text: '/' + name + (args ? ' ' + args : ''), images: [] }, 'normal')
      } },
      contextUsage: { get: async () => {
        const usage = await this.operation(() => this.owner.getContextUsage(this.id), 'contextUsage')
        this.capability('contextUsage', usage ? 'supported' : 'partial'); this.projection.state.contextUsage = usage; this.projection.emitState(); return usage
      } },
      compaction: { compact: async instructions => { await this.operation(() => this.writes.compact(this.id, instructions), 'compaction'); await this.refreshState() } },
      naming: { suggest: language => {
        if (language !== 'zh' && language !== 'en') return Promise.reject(new AgentOperationError('invalid-request'))
        return this.operation(() => this.writes.suggestName(this.id, language), 'naming')
      } }
    }
  }
  private get id(): string { return this.identityValue.sessionId }
  get identity(): AgentSessionIdentity { return structuredClone(this.identityValue) }
  get capabilities(): AgentCapabilities { return structuredClone({ ...this.caps, safety: this.readSafety() }) }
  private current(): void {
    if (this.retired || !this.runtime || !this.owner.backendRuntimeCurrent(this.id, this.runtime)) throw new AgentOperationError('unavailable')
  }
  validateOwner(): void { this.current() }
  boundTo(runtime: object): boolean { return this.runtime === runtime }
  private publish(change: AgentBackendChange, terminal = false): void {
    if (this.retired && !terminal) return
    const capabilities = this.capabilities, fingerprint = JSON.stringify(capabilities)
    if (change.type === 'capabilities') this.advertisedCapabilities = JSON.stringify(change.capabilities)
    else if (this.advertisedCapabilities !== fingerprint) {
      this.advertisedCapabilities = fingerprint
      this.publish({ type: 'capabilities', capabilities }, terminal)
      if (this.retired && !terminal) return
    }
    // Consumers cannot choose a native generation; AgentManager binds it to this session object.
    if (change.type === 'state') {
      const editable = !this.retired && change.state.ready && change.state.transport.status === 'healthy' && !this.owner.sessionInTransition(this.id) && change.state.compaction.status !== 'compacting'
      change.state.options = change.state.options.map(option => option.kind === 'unknown' ? option : { ...option, editable })
    }
    const event = { sequence: ++this.sequence, change: structuredClone(change) }
    try { this.context.emit(event) } catch { /* A consumer cannot break native event processing. */ }
  }
  activate(state: PiState): void {
    if (this.retired) throw new AgentOperationError('unavailable')
    this.runtime = this.owner.backendRuntime(this.id)
    this.projection.state.transport = { status: 'healthy' }
    this.applyState(state); this.projection.emitState()
  }
  retire(): void {
    if (this.retired) return
    // Retire before calling a consumer: reentrant operations cannot use the old generation.
    this.retired = true
    for (const interaction of this.projection.interactions.values()) this.publish({ type: 'interaction', operation: 'replace', interaction: { ...interaction, status: 'cancelled' } }, true)
    this.projection.interactions.clear()
    this.projection.state.ready = false; this.projection.state.transport = { status: 'exited' }
    this.publish({ type: 'state', state: structuredClone(this.projection.state) }, true)
  }
  receive(event: PiRecord): void {
    if (this.retired || (this.runtime && this.owner.backendRuntime(this.id) !== this.runtime)) return
    try {
      if (event.type === 'spi_session_ownership') {
        if (event.status === 'uncertain' || event.status === 'reset') {
          this.historyEpoch++
          if (event.status === 'reset') {
            this.projection.resetContext(); this.models.clear(); this.commands.clear(); this.levels = undefined
            for (const key of ['models', 'options', 'commands', 'naming'] as const) this.capability(key, 'unknown')
          }
          this.publish({ type: 'invalidated', reason: 'history-changed' })
        } else if (event.status === 'confirmed' && event.state) this.applyState(event.state as PiState)
        else if (event.status === 'released') {
          const editable = !this.owner.sessionInTransition(this.id) && this.projection.state.ready && this.projection.state.transport.status === 'healthy' && this.projection.state.compaction.status !== 'compacting'
          this.projection.state.options = this.projection.state.options.map(option => option.kind === 'unknown' ? option : { ...option, editable })
          this.projection.emitState()
        }
        return
      }
      if (event.type === 'compaction_end' || event.type === 'spi_session_compacted' || event.type === 'spi_session_health' && Array.isArray(event.messages)) this.historyEpoch++
      this.projection.receive(event)
      if (event.type === 'compaction_end') this.publish({ type: 'invalidated', reason: 'history-changed' })
      if (['compaction_start', 'compaction_end', 'spi_session_health'].includes(event.type)) {
        const editable = !this.owner.sessionInTransition(this.id) && this.projection.state.compaction.status !== 'compacting'
        this.projection.state.options = this.projection.state.options.map(option => option.kind === 'unknown' ? option : { ...option, editable })
      }
    }
    catch { this.projection.diagnostic('pi-malformed-event', 'malformed-event') }
  }
  private capability(key: keyof AgentCapabilities['optional'], level: AgentCapability['level']): void {
    if (this.caps.optional[key].level === level) return
    this.caps.optional[key] = { ...this.caps.optional[key], level }
    this.publish({ type: 'capabilities', capabilities: this.capabilities })
  }
  private async operation<T>(invoke: () => Promise<T>, capability?: keyof AgentCapabilities['optional']): Promise<T> {
    this.current()
    try { const result = await invoke(); this.current(); return result }
    catch (error) {
      const failure = error instanceof AgentOperationError ? error : piOperationFailure(error)
      if (capability && failure.code === 'unsupported') this.capability(capability, 'unsupported')
      throw failure
    }
  }
  async probeReadCapabilities(): Promise<void> {
    // Reads only. Never probe compact/naming by starting a model task.
    await Promise.all([this.listModels().catch(() => {}), this.listOptions().catch(() => {}), this.listCommands().catch(() => {})])
    this.current()
  }
  private applyState(state: PiState): void {
    const previousKey = this.projection.state.selectedModelKey, model = piModel(state.model)
    if (model) this.models.set(model.descriptor.key, model)
    this.projection.updateState(state, this.owner.yolo.isReady(this.id))
    if (previousKey && previousKey !== model?.descriptor.key) this.levels = undefined
    if (this.levels) this.projection.state.options = [{ id: 'thinking-level', label: '思考级别', kind: 'choice', editable: !this.owner.sessionInTransition(this.id) && this.projection.state.compaction.status !== 'compacting', choices: this.levels.map(level => ({ id: level, label: level })), value: state.thinkingLevel }]
    if (typeof state.sessionFile === 'string' && state.sessionFile) {
      let file = this.resolveHistoryFile(state.sessionFile), durable = existsSync(file)
      if (durable) { try { file = canonicalPiFilePath(file) } catch { durable = false } }
      if (this.identityValue.reference?.locator !== (durable ? file : undefined)) {
        this.identityValue = { ...this.identityValue }
        if (durable) this.identityValue.reference = { agentBackendId: PI_BACKEND_ID, profileId: 'default', locator: file }
        else delete this.identityValue.reference
        this.publish({ type: 'identity', identity: this.identity })
      }
    }
  }
  async rename(name: string): Promise<void> {
    await this.operation(() => this.writes.renameSession(this.id, name))
    await runAgentBackground(() => this.refreshState())
  }
  private async refreshState(): Promise<PiState> { return this.operation(() => this.owner.readAtBoundary(this.id, 'get_state', data => { this.current(); const state = data as PiState; this.applyState(state); this.projection.emitState(); return state })) }
  private async listModels(): Promise<readonly AgentModelDescriptor[]> {
    const values = await this.operation(() => this.owner.getAvailableModels(this.id), 'models')
    const models = values.map(piModel).filter(value => value !== null)
    for (const model of models) this.models.set(model.descriptor.key, model)
    this.capability('models', 'supported'); return models.map(model => model.descriptor)
  }
  private async listOptions(): Promise<void> {
    const levels = await this.operation(() => this.owner.getAvailableThinkingLevels(this.id), 'options')
    if (!Array.isArray(levels) || levels.some(level => typeof level !== 'string')) throw new AgentOperationError('unavailable')
    this.levels = [...levels]; this.capability('options', 'supported'); await this.refreshState()
  }
  private async listCommands() {
    const values = await this.operation(() => this.owner.getCommands(this.id), 'commands')
    this.commands.clear()
    const result = values.filter(command => typeof command.name === 'string' && !command.name.startsWith('spi-session-title-bridge')).map(command => {
      const id = stableId('pi-command', command.name); this.commands.set(id, command.name)
      return { id, label: '/' + command.name, ...(typeof command.description === 'string' ? { description: command.description } : {}) }
    })
    this.capability('commands', 'supported')
    this.capability('naming', values.some(command => command.name.startsWith('spi-session-title-bridge')) ? 'partial' : 'unsupported')
    return result
  }
  submit(message: AgentBackendSubmission): Promise<AgentBackendSubmissionResult> { return this.send(message, 'normal') }
  private async send(message: AgentBackendSubmission, mode: 'normal' | 'steer' | 'followUp'): Promise<AgentBackendSubmissionResult> {
    this.current()
    try {
      const value = record(await this.writes.deliver(this.id, message.text, mode === 'followUp' ? 'follow-up' : mode, [...message.images])); this.current()
      if (value.disposition === 'started' || value.disposition === 'queued' || value.disposition === 'handled') return { disposition: value.disposition }
      // Do not invent handled/started on old Pi: lack of an acceptance receipt is uncertain, never replay.
      throw new AgentOperationError('delivery-uncertain')
    } catch (error) { throw error instanceof AgentOperationError ? error : piOperationFailure(error, true) }
  }
  async cancel(): Promise<AgentCancellationResult> {
    this.current(); this.projection.state.execution = 'stopping'; this.projection.emitState()
    const result = await this.operation(() => this.writes.cancel(this.id))
    if (result.status === 'requested' && this.projection.state.task?.status !== 'active') { this.projection.state.execution = 'idle'; this.projection.emitState() }
    const returned = piNativeQueue(result.returnedQueue)
    return { status: result.status, ...(returned ? { returnedMessages: returned.items } : {}) }
  }
  async answer(id: string, answer: AgentInteractionAnswer): Promise<void> {
    this.current()
    const interaction = this.projection.interactions.get(id)
    if (!interaction) throw new AgentOperationError('conflict')
    const response = piAnswer(interaction, answer)
    await this.operation(() => this.writes.answerInteraction(this.id, id, response))
  }
  async synchronizeContext(): Promise<void> { await this.probeReadCapabilities(); await this.readSnapshot(true) }
  getSnapshot(): Promise<AgentBackendSnapshot> { return this.readSnapshot(false) }
  private readSnapshot(publishContext: boolean): Promise<AgentBackendSnapshot> {
    const previous = this.snapshotFlight
    if (previous?.epoch === this.historyEpoch && (!publishContext || previous.publish || !previous.captured)) { previous.publish ||= publishContext; return previous.promise }
    const flight = { epoch: this.historyEpoch, publish: publishContext, captured: false, promise: undefined as unknown as Promise<AgentBackendSnapshot> }
    flight.promise = runAgentBackground(() => Promise.resolve().then(() => this.captureSnapshot(flight))).finally(() => { if (this.snapshotFlight === flight) this.snapshotFlight = undefined })
    this.snapshotFlight = flight; return flight.promise
  }
  private async captureSnapshot(flight: { epoch: number; publish: boolean; captured: boolean }): Promise<AgentBackendSnapshot> {
    this.current(); await this.refreshState()
    if (flight.epoch !== this.historyEpoch) throw new AgentOperationError('conflict')
    const epoch = flight.epoch, committed = new Set([...this.projection.messages.values()].filter(message => message.complete).map(message => message.id))
    return this.operation(() => this.owner.readAtBoundary(this.id, 'get_messages', data => {
      this.current()
      if (epoch !== this.historyEpoch) throw new AgentOperationError('conflict')
      const messages = record(data).messages
      if (this.projection.historyUncertain && this.projection.state.execution !== 'idle') throw new AgentOperationError('conflict')
      if (!Array.isArray(messages)) throw new AgentOperationError('conflict')
      const completedDuringRead = new Set([...this.projection.messages.values()].filter(message => message.complete && !committed.has(message.id)).map(message => message.id))
      this.projection.mergeHistory(messages, completedDuringRead)
      const pending = this.owner.getPendingExtensionUi(this.id)
      const interactions = pending.map(event => this.projection.interactions.get(text(event.id)) ?? piInteraction(event, null)).filter(value => value !== null)
      this.projection.interactions.clear(); for (const item of interactions) this.projection.interactions.set(item.id, item)
      const snapshot = structuredClone({ identity: this.identity, cwd: this.owner.getCwd(this.id), state: this.projection.state, capabilities: this.capabilities, messages: [...this.projection.messages.values()], tools: [...this.projection.tools.values()], interactions })
      flight.captured = true
      if (flight.publish) this.publish({ type: 'context', snapshot }) // Before the next frame can mutate this baseline.
      return { sequence: this.sequence, ...snapshot }
    }))
  }
  async dispose(): Promise<void> {
    if (this.retired) return
    // An exited writer still owns a tab/outbox and must be closable. Identity, not
    // readiness/health, protects a replacement; native close retains its exit/drain lease.
    if (!this.runtime || this.owner.backendRuntime(this.id) !== this.runtime) throw new AgentOperationError('unavailable')
    try { await this.writes.closeAndWait(this.id) } catch (error) { throw piOperationFailure(error) }
    this.retire()
  }
}
