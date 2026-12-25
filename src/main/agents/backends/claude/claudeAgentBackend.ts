import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import type { AgentBackendBinding, AgentBackendCatalog, AgentBackendCommand, AgentBackendDefinition, AgentBackendManagement, AgentBackendOptionalOperations, AgentBackendSession, AgentBackendSessionContext, AgentBackendSubmission, AgentBackendSubmissionResult, AgentHistoryEntry } from '../../agentBackend'
import type { AgentCompaction } from '../../agentCompaction'
import type { AgentManager, AgentManagedOperations } from '../../agentManager'
import type { MessageQueue, AgentOutboxHandoff } from '../../messageQueue'
import { validateMessageContent } from '../../messageQueue'
import { compactionInstructions } from '../../../../shared/agent/compaction'
import { AgentOperationError, type AgentBackendState, type AgentCancellationResult, type AgentCapabilities, type AgentCapability, type AgentExecutionFacts, type AgentModelDescriptor, type AgentOptionChoice, type AgentOptionDescriptor, type AgentOptionValue, type AgentPersistentReference } from '../../../../shared/agent/types'
import { validateAgentInteraction, validateAgentInteractionAnswer, type AgentInteraction, type AgentInteractionAnswer, type AgentInteractionField, type AgentInteractionValue } from '../../../../shared/agent/interactions'
import type { AgentBackendChange, AgentBackendSnapshot } from '../../../../shared/agent/events'
import type { AgentMessageEnding } from '../../../../shared/agent/messages'
import { canEnableYolo } from '../../executionCapabilities'
import { assertAgentOperation } from '../../agentOperationLease'
import { claudeCapabilities, CLAUDE_APPROVAL, CLAUDE_BACKEND_ID, CLAUDE_PROFILE, CLAUDE_PROTECTION } from './capabilities'
import { AcpClosedError, AcpConnection, AcpRemoteError, AcpTimeoutError, record, type AcpExit, type AcpId, type Json } from './connection'
import { ClaudeProjection, claudeError } from './projection'
import { claudeSessionId, findClaudeLauncher, validateClaudeLauncher, type ClaudeLauncher } from './runtime'

export interface ClaudeAgentBackendOptions {
  manager: AgentManager
  hasUi(sessionId: string): boolean
  /** The adapter bundled with this sPi build; absent means Claude is unavailable unless a launcher is supplied. */
  adapterPath?: string
  /** Trusted composition/test seam, never supplied over IPC. */
  resolveLauncher?(): Promise<ClaudeLauncher>
  connectTimeoutMs?: number
  /** Test seam for the sidebar's bounded wait on the native session list. */
  historyWaitMs?: number
}
interface ClaudeHistoryRow { id: string; cwd?: string; title?: string; updatedAt?: number }
interface ClaudePending { interaction: AgentInteraction; prepare(answer?: AgentInteractionAnswer): (() => void) | null }
const unsupported = (): never => { throw new AgentOperationError('unsupported') }
const STOP_REQUESTS = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']
/** Notifications the adapter sends to every client that carry nothing sPi presents. */
const SILENT_NOTIFICATIONS = ['_auth/status_update', 'quota/status_update', 'elicitation/complete']
const OPTION_LABELS: Record<string, string> = { mode: '模式', effort: '思考级别', fast: '快速模式' }
/** "Bypass permissions" would silently skip every approval card sPi promises to show. */
const HIDDEN_CHOICES: Record<string, readonly string[]> = { mode: ['bypassPermissions'] }
export function claudeTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300)
  return text || undefined
}
function bounded(value: unknown, size: number): value is string { return typeof value === 'string' && value.trim().length > 0 && value.length <= size }
/** Only one-shot allow/reject options cross; "always" options would persist Claude Code permission rules. */
export function parseClaudePermission(id: string, value: unknown, toolCallId?: string): AgentInteraction | undefined {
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
  const meta = record(record(tool._meta).claudeCode)
  const name = [meta.toolName, tool.name].find((item): item is string => typeof item === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(item))
  const interaction: AgentInteraction = { id, kind: 'tool-approval', status: 'pending', title: bounded(tool.title, 1024) ? tool.title : 'Claude 工具确认',
    fields: [{ id: 'action', kind: 'choice', label: '', required: true, choices: actions.map(({ id, label }) => ({ id, label })) }],
    approval: { scope: CLAUDE_APPROVAL, ...(name ? { toolName: name } : {}), actionFieldId: 'action', actions }, ...(toolCallId ? { toolCallId } : {}) }
  try { validateAgentInteraction(interaction) } catch { return }
  return interaction
}
type FormValue = 'string' | 'number' | 'integer' | 'boolean' | 'choice' | 'multi-choice'
export interface ClaudeForm { interaction: AgentInteraction; types: Record<string, FormValue> }
function formChoices(values: unknown, enumValues: unknown): AgentOptionChoice[] | undefined {
  const list = Array.isArray(values) ? values.map(record).filter(item => bounded(item.const, 1024)).map(item => ({ id: item.const as string, label: bounded(item.title, 1024) ? item.title as string : item.const as string }))
    : Array.isArray(enumValues) ? enumValues.filter(item => bounded(item, 1024)).map(item => ({ id: item as string, label: item as string })) : undefined
  return list?.length && list.length <= 64 && new Set(list.map(item => item.id)).size === list.length ? list : undefined
}
/** An ACP form elicitation (Claude's AskUserQuestion, an MCP server question) as a feedback card. URL elicitations are refused. */
export function parseClaudeElicitation(id: string, value: unknown, toolCallId?: string): ClaudeForm | undefined {
  const params = record(value), schema = record(params.requestedSchema), properties = record(schema.properties)
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter(item => typeof item === 'string') : [])
  const entries = Object.entries(properties)
  if (params.mode !== undefined && params.mode !== 'form' || !entries.length || entries.length > 32) return
  const fields: AgentInteractionField[] = [], types: Record<string, FormValue> = {}
  for (const [key, raw] of entries) {
    const property = record(raw)
    if (!bounded(key, 128)) return
    const title = bounded(property.title, 512) ? property.title : undefined, description = bounded(property.description, 2048) ? property.description : undefined
    const label = title && description ? `${title}：${description}` : title ?? description ?? key
    const base = { id: key, label, required: required.has(key) }
    if (property.type === 'string' && (property.oneOf || property.enum)) {
      const choices = formChoices(property.oneOf, property.enum); if (!choices) return
      fields.push({ ...base, kind: 'choice', choices }); types[key] = 'choice'
    } else if (property.type === 'array') {
      const items = record(property.items), choices = formChoices(items.anyOf ?? items.oneOf, items.enum); if (!choices) return
      fields.push({ ...base, kind: 'multi-choice', choices }); types[key] = 'multi-choice'
    } else if (property.type === 'boolean') {
      fields.push({ ...base, kind: 'confirm', ...(typeof property.default === 'boolean' ? { defaultValue: property.default } : {}) }); types[key] = 'boolean'
    } else if (property.type === 'string' || property.type === 'number' || property.type === 'integer') {
      const maxLength = typeof property.maxLength === 'number' && Number.isSafeInteger(property.maxLength) && property.maxLength > 0 ? Math.min(property.maxLength, 64 * 1024) : 64 * 1024
      fields.push({ ...base, kind: 'text', multiline: property.type === 'string' && !property.format, maxLength }); types[key] = property.type
    } else return
  }
  const interaction: AgentInteraction = { id, kind: 'feedback', status: 'pending', title: bounded(params.message, 4096) ? params.message : 'Claude 提问', fields, ...(toolCallId ? { toolCallId } : {}) }
  try { validateAgentInteraction(interaction) } catch { return }
  return { interaction, types }
}
export function claudeFormContent(form: ClaudeForm, values: Readonly<Record<string, AgentInteractionValue>>): Json | undefined {
  const content: Json = {}
  for (const [key, type] of Object.entries(form.types)) {
    const value = values[key]
    if (value === undefined || value === '') continue
    if (type === 'number' || type === 'integer') {
      const number = typeof value === 'string' ? Number(value.trim()) : NaN
      if (!Number.isFinite(number) || type === 'integer' && !Number.isInteger(number)) return
      content[key] = number
    } else content[key] = value
  }
  return content
}
function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AcpTimeoutError()), ms); timer.unref() })]).finally(() => clearTimeout(timer))
}

/** Claude Code through the bundled claude-agent-acp adapter: one long-lived ACP server per session. Does not borrow Pi RPC, permissions, config or history. */
export class ClaudeAgentBackend implements AgentBackendDefinition {
  readonly agentBackendId = CLAUDE_BACKEND_ID
  readonly label = 'Claude Code'
  readonly profiles = [{ id: CLAUDE_PROFILE, label: 'ACP' }]
  readonly capabilities = claudeCapabilities()
  readonly executionProtection = CLAUDE_PROTECTION
  readonly operationScopes = Object.fromEntries(Object.entries({ ...this.capabilities.core, ...this.capabilities.optional }).map(([key, cap]) => [key, cap.scope[0]]))
  readonly sessions = new Map<string, ClaudeSession>()
  readonly catalog: AgentBackendCatalog = {
    list: async (profileId, query = {}) => {
      if (!this.profiles.some(profile => profile.id === profileId)) throw new AgentOperationError('invalid-request')
      if (this.closing || this.options.manager.isShuttingDown) throw new AgentOperationError('unavailable')
      const cwd = typeof query.cwd === 'string' && isAbsolute(query.cwd) ? resolve(query.cwd) : undefined, limit = query.limit ?? 50
      // The sidebar merges every backend; a slow or missing Claude must not hold back the others.
      let rows: ClaudeHistoryRow[]
      try { rows = await deadline(this.historyRows(cwd, limit), this.options.historyWaitMs ?? 3000) } catch { rows = this.historyCache.get(cwd ?? '')?.rows ?? [] }
      return rows.filter(row => !cwd || (row.cwd && resolve(row.cwd) === cwd)).slice(0, limit)
        .map(row => ({ reference: { agentBackendId: this.agentBackendId, profileId, locator: row.id }, ...(row.title ? { label: row.title } : {}), ...(row.cwd ? { cwd: row.cwd } : {}), ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}) }) satisfies AgentHistoryEntry)
    },
    resolve: async reference => this.catalogReference(reference),
    mutate: async (reference, action) => {
      const canonical = this.catalogReference(reference)
      return action({
        reference: canonical,
        rename: async name => {
          const title = claudeTitle(name)
          if (!title) throw new AgentOperationError('invalid-request')
          const owner = this.nativeOwners.get(canonical.locator), live = owner ? this.sessions.get(owner) : undefined
          // A live conversation is renamed by its own writer, never by a second process.
          if (live) await live.rename(title)
          else await this.listingRequest('session/set_title', { sessionId: canonical.locator, title })
          this.invalidateHistory()
        },
        delete: async () => {
          const owner = this.nativeOwners.get(canonical.locator)
          if (owner) await this.options.manager.closeSession(owner)
          await this.listingRequest('session/delete', { sessionId: canonical.locator })
          for (const cache of this.historyCache.values()) cache.rows = cache.rows.filter(row => row.id !== canonical.locator)
        }
      })
    },
    rename: (reference, name) => this.catalog.mutate!(reference, mutation => mutation.rename(name)),
    delete: reference => this.catalog.mutate!(reference, mutation => mutation.delete())
  }
  readonly outbox: MessageQueue
  readonly interactions
  readonly compactions: AgentCompaction
  private nativeOwners = new Map<string, string>()
  private generation = 0
  private closing = false
  private launcher?: ClaudeLauncher
  private discovery?: Promise<ClaudeLauncher>
  private failedDiscovery?: { key: string; until: number }
  private probes = new AbortController()
  private listing?: { connection: AcpConnection; ready: Promise<void>; idle?: ReturnType<typeof setTimeout> }
  private historyCache = new Map<string, { at: number; rows: ClaudeHistoryRow[] }>()
  private historyFlights = new Map<string, Promise<ClaudeHistoryRow[]>>()
  constructor(readonly options: ClaudeAgentBackendOptions) {
    if (options.manager.hasBackend(this.agentBackendId)) throw new Error('Duplicate Agent backend ID')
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
        const session = this.sessions.get(id), pending = owner as ClaudePending | undefined
        if (!session || !pending) return null
        if (answer.kind === 'cancel') return pending.prepare() ?? (() => {})
        assertAgentOperation()
        if (!session.canAnswer(owner)) return null
        if (pending.interaction.kind === 'tool-approval') {
          const { read, context } = this.executionContext(id)
          if (!options.manager.canAcceptExecution(read, context, 'deliver').allowed) return null
        }
        return pending.prepare(answer)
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
      deliver: async (id, text, mode, images) => {
        if (mode === 'steer') return session(id).steer({ id: 'direct', text, images })
        if (mode !== 'normal') unsupported()
        return session(id).start({ id: 'direct', text, images })
      },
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
      renameSession: (id, name) => session(id).rename(name), deleteHistory: async () => unsupported(), suggestName: async () => unsupported(), compact: (id, instructions) => session(id).compact(instructions),
      answerInteraction: (id, request, answer) => session(id).answer(request, answer as AgentInteractionAnswer),
      selectModel: async () => unsupported(), setOption: async () => unsupported(),
      setAutomationEnabled: (id, enabled) => session(id).setAutomation(enabled)
    }
    try { options.manager.registerBackend(this, operations, capabilities => canEnableYolo({
      agentBackendId: this.agentBackendId, sessionId: 'preview', protection: this.executionProtection, nativeConfirmationOnly: true, readCapabilities: () => capabilities
    }, CLAUDE_APPROVAL)) }
    catch (error) { options.manager.discardCompaction(this.agentBackendId, this.compactions); options.manager.discardInteractions(this.agentBackendId, this.interactions); options.manager.discardOutbox(this.agentBackendId, this.outbox); throw error }
  }
  get connectTimeout(): number { return this.options.connectTimeoutMs ?? 60000 }
  session(id: string): ClaudeSession { const session = this.sessions.get(id); if (!session) throw new AgentOperationError('unavailable'); return session }
  ownsSession(id: string): boolean { return this.sessions.has(id) }
  ownedSessionIds(): string[] { return [...this.sessions.keys()] }
  isCurrent(session: ClaudeSession): boolean { return !this.closing && this.sessions.get(session.identity.sessionId) === session }
  executionContext(id: string) {
    const session = this.session(id)
    return { context: { agentBackendId: this.agentBackendId, sessionId: id, protection: this.executionProtection, nativeConfirmationOnly: true, readCapabilities: () => session.capabilities }, read: () => session.facts() }
  }
  admit(session: ClaudeSession, phase: 'enqueue' | 'deliver'): void {
    session.validateOwner()
    const source = this.executionContext(session.identity.sessionId)
    const accepted = phase === 'enqueue' ? this.options.manager.canSubmitMessage(session.operationFacts()) : this.options.manager.canHandoffBackendMessage(session.operationFacts())
    if (!accepted.allowed || !this.options.manager.canAcceptExecution(source.read, source.context, phase).allowed || phase === 'deliver' && session.busy) throw new AgentOperationError('unavailable')
    session.validateOwner()
  }
  async resolve(): Promise<ClaudeLauncher> {
    if (this.closing || this.options.manager.isShuttingDown) throw new AgentOperationError('unavailable')
    if (this.launcher) { try { validateClaudeLauncher(this.launcher); return this.launcher } catch { this.launcher = undefined } }
    const key = JSON.stringify([process.env.PATH, process.env.HOME, process.env.USERPROFILE])
    if (this.failedDiscovery?.key === key && this.failedDiscovery.until > performance.now()) throw new AgentOperationError('unavailable')
    const find = (): Promise<ClaudeLauncher> => {
      if (this.options.resolveLauncher) return this.options.resolveLauncher()
      if (!this.options.adapterPath) return Promise.reject(new AgentOperationError('unavailable'))
      return findClaudeLauncher({ runner: process.execPath, adapter: this.options.adapterPath, signal: this.probes.signal })
    }
    if (!this.discovery) this.discovery = find().then(value => {
      if (this.closing || this.options.manager.isShuttingDown) throw new AgentOperationError('unavailable')
      validateClaudeLauncher(value)
      this.failedDiscovery = undefined
      this.launcher = Object.freeze({ ...value }); return this.launcher
    }).catch(error => {
      if (!this.closing && !this.options.manager.isShuttingDown) this.failedDiscovery = { key, until: performance.now() + 5000 }
      throw error
    }).finally(() => { this.discovery = undefined })
    return this.discovery
  }
  async detect() { try { const launcher = await this.resolve(); return { status: 'available' as const, version: launcher.version } } catch { return { status: 'unavailable' as const, reason: 'claude-unavailable' } } }
  /** One shared server for history reads and offline title/delete changes; it exits after a minute idle. */
  private async listingRequest(method: string, params: Json): Promise<Json> {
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
      const result = await current.connection.request(method, params, this.connectTimeout)
      clearTimeout(current.idle)
      current.idle = setTimeout(() => { if (this.listing === current) void current.connection.close() }, 60000)
      current.idle.unref()
      return result
    } catch (error) {
      if (!(error instanceof AcpRemoteError)) void current.connection.close()
      throw error instanceof AgentOperationError ? error : new AgentOperationError('unavailable')
    }
  }
  private historyRows(cwd: string | undefined, limit: number): Promise<ClaudeHistoryRow[]> {
    const key = cwd ?? '', cached = this.historyCache.get(key)
    if (cached && performance.now() - cached.at < 3000) return Promise.resolve(cached.rows)
    let flight = this.historyFlights.get(key)
    if (!flight) {
      flight = (async () => {
        const rows: ClaudeHistoryRow[] = [], seen = new Set<string>()
        let cursor: string | undefined
        for (let page = 0; page < 20 && rows.length < Math.max(limit, 50); page++) {
          const result = await this.listingRequest('session/list', { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) })
          for (const raw of Array.isArray(result.sessions) ? result.sessions : []) {
            const item = record(raw)
            if (!claudeSessionId(item.sessionId) || seen.has(item.sessionId.toLowerCase()) || rows.length >= 10000) continue
            const id = item.sessionId.toLowerCase(), updatedAt = typeof item.updatedAt === 'string' ? Date.parse(item.updatedAt) : NaN, title = claudeTitle(item.title)
            seen.add(id)
            rows.push({ id, ...(typeof item.cwd === 'string' && isAbsolute(item.cwd) && !item.cwd.includes('\0') ? { cwd: item.cwd } : {}), ...(title ? { title } : {}), ...(Number.isFinite(updatedAt) ? { updatedAt } : {}) })
          }
          cursor = typeof result.nextCursor === 'string' && result.nextCursor && result.nextCursor.length <= 1024 ? result.nextCursor : undefined
          if (!cursor) break
        }
        this.historyCache.set(key, { at: performance.now(), rows })
        return rows
      })().finally(() => { this.historyFlights.delete(key) })
      this.historyFlights.set(key, flight)
    }
    return flight
  }
  invalidateHistory(): void { for (const cache of this.historyCache.values()) cache.at = -Infinity }
  resolveOpenReference(reference: AgentPersistentReference, cwd: string): Promise<AgentPersistentReference> {
    if (reference?.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === reference.profileId) || !claudeSessionId(reference.locator) || !isAbsolute(cwd)) return Promise.reject(new AgentOperationError('invalid-request'))
    const locator = reference.locator.toLowerCase(), owner = this.nativeOwners.get(locator)
    if (owner && this.sessions.get(owner)?.cwd !== resolve(cwd)) return Promise.reject(new AgentOperationError('conflict', owner))
    return Promise.resolve({ agentBackendId: this.agentBackendId, profileId: reference.profileId, locator })
  }
  private catalogReference(reference: AgentPersistentReference): AgentPersistentReference {
    if (reference?.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === reference.profileId) || !claudeSessionId(reference.locator)) throw new AgentOperationError('invalid-request')
    return { agentBackendId: this.agentBackendId, profileId: reference.profileId, locator: reference.locator.toLowerCase() }
  }
  async ownerForReference(reference: AgentPersistentReference): Promise<string | undefined> { return this.nativeOwners.get(this.catalogReference(reference).locator) }
  claim(id: string, session: ClaudeSession): void {
    if (!claudeSessionId(id)) throw new AgentOperationError('invalid-request')
    id = id.toLowerCase()
    const owner = this.nativeOwners.get(id)
    if (owner && owner !== session.identity.sessionId) throw new AgentOperationError('conflict', owner)
    this.nativeOwners.set(id, session.identity.sessionId)
  }
  release(session: ClaudeSession): void {
    const id = session.identity.sessionId
    if (this.sessions.get(id) !== session) return
    this.sessions.delete(id); this.compactions.forget(id); this.outbox.close(id); this.interactions.forget(id); this.options.manager.observeAutomation(this.agentBackendId, id)
    for (const [native, owner] of this.nativeOwners) if (owner === id) this.nativeOwners.delete(native)
  }
  async createSession(context: AgentBackendSessionContext): Promise<ClaudeSession> {
    if (this.closing || this.options.manager.isShuttingDown || context.identity.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === context.identity.profileId) || this.sessions.has(context.identity.sessionId) || !isAbsolute(context.cwd)) throw new AgentOperationError('invalid-request')
    if (context.identity.reference) context = { ...context, identity: { ...context.identity, reference: await this.resolveOpenReference(context.identity.reference, context.cwd) } }
    const session = new ClaudeSession(this, context, ++this.generation)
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
      rename: name => this.session(id).rename(name),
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

export class ClaudeSession implements AgentBackendSession {
  readonly identity
  readonly operations: AgentBackendOptionalOperations
  readonly cwd: string
  private caps = claudeCapabilities()
  private sequence = 0
  private projection: ClaudeProjection
  private state: AgentBackendState = { ready: false, execution: 'idle', compaction: { status: 'idle' }, transport: { status: 'connecting' }, options: [] }
  private connection?: AcpConnection
  private turn?: { taskId: string; connection: AcpConnection; compact?: boolean; done: Promise<'completed' | 'cancelled' | 'failed'>; resolveDone: (outcome: 'completed' | 'cancelled' | 'failed') => void }
  private compacting = false
  private stopping = false
  private frozen = false
  private disposed = false
  private disposing?: Promise<void>
  private ordinal = 0
  private requests = 0
  private monitor?: ReturnType<typeof setInterval>
  private stopTimer?: ReturnType<typeof setTimeout>
  private nativeId?: string
  private loading = false
  private automation = false
  private authNoticed = false
  private models = new Map<string, { label: string; description?: string }>()
  private commands = new Map<string, { name: string; description?: string }>()
  private choiceOptions = new Map<string, { label: string; choices: AgentOptionChoice[]; value?: string }>()
  constructor(private backend: ClaudeAgentBackend, private context: AgentBackendSessionContext, private generation: number) {
    this.identity = structuredClone(context.identity); this.cwd = resolve(context.cwd); this.nativeId = context.identity.reference?.locator
    this.projection = new ClaudeProjection(this.identity.sessionId, change => this.emit(change))
    this.operations = {
      models: { list: async () => this.listModels(), select: key => this.selectModel(key) },
      options: { set: (id, value) => this.setOption(id, value) },
      steering: { submit: message => this.steer(message) },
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
    if (enabled && (!manager.canEnableYolo(this.backend.executionContext(this.identity.sessionId).context, CLAUDE_APPROVAL).allowed)) unsupported()
    this.automation = enabled
    manager.observeAutomation(CLAUDE_BACKEND_ID, this.identity.sessionId, enabled)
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
  /** Starts the adapter in the background; the tab shows "connecting" until Claude Code has opened the conversation. */
  connect(launcher: ClaudeLauncher): void {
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
      if (error instanceof AcpTimeoutError) this.notify('claude-connect-timeout', 'Claude Code 没有在限定时间内完成连接。可以点击“恢复会话”重试。', 'error')
      else if (!(error instanceof AcpClosedError)) this.notify('claude-connect-failed', 'Claude Code 未能打开此会话（启动失败、未登录或会话已不存在）。可以点击“恢复会话”重试。', 'error')
      void connection.close()
    })
  }
  private async open(connection: AcpConnection): Promise<void> {
    await connection.spawned
    const init = await connection.request('initialize', { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } }, this.backend.connectTimeout)
    if (init.protocolVersion !== 1) throw new Error('acp-version')
    if (record(record(record(init).agentCapabilities).promptCapabilities).image !== true) this.capability('images', 'unsupported')
    if (record(record(init._meta).steering).supported !== true) this.capability('steering', 'unsupported')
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
      if (!claudeSessionId(result.sessionId)) throw new Error('acp-invalid-session-id')
      const id = result.sessionId.toLowerCase()
      this.backend.claim(id, this); this.nativeId = id
      this.identity.reference = { agentBackendId: CLAUDE_BACKEND_ID, profileId: this.identity.profileId, locator: id }
      this.emit({ type: 'identity', identity: structuredClone(this.identity) })
    }
    this.applyConfig(result.configOptions)
    if (!this.models.size) {
      this.capability('models', 'unsupported')
      this.notify('claude-models-unavailable', 'Claude Code 没有返回可用模型列表，暂时无法切换模型；可以点击“恢复会话”重试。')
    }
    if (connection !== this.connection || this.disposed || this.frozen) return
    this.state.ready = true; this.state.transport = { status: 'healthy' }; this.publishState()
  }
  /** Claude Code reports the model, effort, fast mode and permission mode as config options; their values are native. */
  private applyConfig(value: unknown): void {
    if (!Array.isArray(value)) return
    this.choiceOptions.clear()
    for (const option of value.map(record).slice(0, 32)) {
      if (option.type !== 'select' || !bounded(option.id, 64) || !Array.isArray(option.options)) continue
      const choices = (option.options as unknown[]).map(record).filter(item => bounded(item.value, 256) && bounded(item.name, 256)).slice(0, 256)
      const current = typeof option.currentValue === 'string' && choices.some(item => item.value === option.currentValue) ? option.currentValue : undefined
      if (option.id === 'model') {
        this.models = new Map(choices.map(item => [item.value as string, { label: item.name as string, ...(bounded(item.description, 512) ? { description: item.description as string } : {}) }]))
        if (current) this.state.selectedModelKey = current
        this.capability('models', this.models.size ? 'supported' : 'unsupported')
        continue
      }
      const hidden = HIDDEN_CHOICES[option.id] ?? []
      this.choiceOptions.set(option.id, {
        label: OPTION_LABELS[option.id] ?? (bounded(option.name, 128) ? option.name : option.id),
        choices: choices.filter(item => !hidden.includes(item.value as string)).map(item => ({ id: item.value as string, label: item.name as string })),
        ...(current && !hidden.includes(current) ? { value: current } : {})
      })
    }
    this.publishOptions()
  }
  private publishOptions(): void {
    this.state.options = [...this.choiceOptions].filter(([, option]) => option.choices.length).map(([id, option]): AgentOptionDescriptor => ({
      id, label: option.label, kind: 'choice', editable: !this.compacting, choices: option.choices, ...(option.value ? { value: option.value } : {})
    }))
    this.capability('options', this.state.options.length ? 'supported' : 'unsupported')
  }
  private listModels(): readonly AgentModelDescriptor[] {
    this.validateOwner()
    return [...this.models].map(([key, model]) => ({ key, label: model.label, ...(model.description ? { description: model.description } : {}) }))
  }
  private liveConnection(): AcpConnection {
    const connection = this.connection
    if (!connection?.alive || !this.state.ready || !this.nativeId) throw new AgentOperationError('unavailable')
    return connection
  }
  private async setConfig(configId: string, value: string): Promise<void> {
    const connection = this.liveConnection()
    let result: Json
    try { result = await connection.request('session/set_config_option', { sessionId: this.nativeId, configId, value }, 30000) }
    catch { throw new AgentOperationError('unavailable') }
    this.validateOwner()
    this.applyConfig(result.configOptions)
    if (configId === 'model') this.state.selectedModelKey = value
    this.publishState()
  }
  private async selectModel(key: string): Promise<void> {
    this.validateOwner()
    if (typeof key !== 'string' || !this.models.has(key)) throw new AgentOperationError('invalid-request')
    if (!this.backend.options.manager.canSelectModel(this.operationFacts()).allowed) throw new AgentOperationError('unavailable')
    await this.setConfig('model', key)
  }
  private async setOption(id: string, value: AgentOptionValue): Promise<void> {
    this.validateOwner()
    const option = this.choiceOptions.get(id)
    if (!option || typeof value !== 'string' || !option.choices.some(choice => choice.id === value)) throw new AgentOperationError('invalid-request')
    if (!this.backend.options.manager.canSetSessionOption(this.operationFacts()).allowed) throw new AgentOperationError('unavailable')
    await this.setConfig(id, value)
  }
  async rename(name: string): Promise<void> {
    this.validateOwner()
    const title = claudeTitle(name)
    if (!title) throw new AgentOperationError('invalid-request')
    const connection = this.liveConnection()
    let result: Json
    try { result = await connection.request('session/set_title', { sessionId: this.nativeId, title }, 30000) }
    catch { throw new AgentOperationError('unavailable') }
    this.validateOwner()
    this.state.displayName = claudeTitle(result.title) ?? title; this.publishState()
    this.backend.invalidateHistory()
  }
  private listCommands(): readonly AgentBackendCommand[] {
    this.validateOwner()
    return [...this.commands].map(([id, command]) => ({ id, label: '/' + command.name, ...(command.description ? { description: command.description } : {}) }))
  }
  private onNotification(method: string, params: Json): void {
    if (method === 'auth/status_update') {
      if (params.state === 'unauthenticated' && !this.authNoticed) {
        this.authNoticed = true
        this.notify('claude-auth-required', 'Claude Code 尚未登录。请在终端运行 claude 完成登录，然后点击“恢复会话”重试。', 'error')
      }
      return
    }
    if (SILENT_NOTIFICATIONS.includes(method)) return
    if (method !== 'session/update') { this.projection.diagnostic('claude-acp-unsupported-notification'); return }
    if (!this.nativeId || params.sessionId !== this.nativeId) return
    const update = record(params.update), kind = update.sessionUpdate
    try {
      if (kind === 'available_commands_update') {
        this.commands.clear()
        for (const raw of Array.isArray(update.availableCommands) ? update.availableCommands.slice(0, 512) : []) {
          const item = record(raw)
          if (typeof item.name !== 'string' || !/^[a-zA-Z0-9][\w:.-]{0,63}$/.test(item.name)) continue
          this.commands.set(`claude-command:${item.name}`, { name: item.name, ...(bounded(item.description, 2048) ? { description: item.description } : {}) })
        }
        this.capability('commands', 'supported')
        this.capability('compaction', this.commands.has('claude-command:compact') ? 'supported' : 'unsupported')
      } else if (kind === 'usage_update') {
        const used = update.used, size = update.size
        if (typeof used !== 'number' || typeof size !== 'number' || !Number.isFinite(used) || !Number.isFinite(size) || used < 0 || size <= 0) return
        this.state.contextUsage = { tokens: Math.round(used), contextWindow: Math.round(size), percent: Math.min(100, used / size * 100) }
        this.capability('contextUsage', 'supported'); this.publishState()
      } else if (kind === 'config_option_update') { this.applyConfig(update.configOptions); this.publishState() }
      else if (kind === 'current_mode_update') {
        const mode = this.choiceOptions.get('mode')
        if (mode && typeof update.currentModeId === 'string') {
          if (mode.choices.some(choice => choice.id === update.currentModeId)) mode.value = update.currentModeId
          else delete mode.value
          this.publishOptions(); this.publishState()
        }
      } else if (kind === 'session_info_update') {
        const title = claudeTitle(update.title)
        if (title && title !== this.state.displayName) { this.state.displayName = title; this.publishState(); this.backend.invalidateHistory() }
      } else if (this.loading || this.turn) this.projection.update(update)
    } catch { this.projection.diagnostic('claude-acp-malformed-update') }
  }
  private onRequest(connection: AcpConnection, id: AcpId, method: string, params: Json): boolean {
    if (method === 'session/request_permission') return this.onPermission(connection, id, params)
    if (method === 'elicitation/create') return this.onElicitation(connection, id, params)
    return false
  }
  private receive(owner: ClaudePending): void {
    if (!this.canAnswer(owner) || !this.backend.interactions.receive(this.identity.sessionId, owner.interaction, owner)) owner.prepare()?.()
  }
  private onPermission(connection: AcpConnection, id: AcpId, params: Json): boolean {
    const cancel = () => { connection.respond(id, { outcome: { outcome: 'cancelled' } }) }
    const turn = this.turn
    if (connection !== this.connection || !turn || this.stopping || params.sessionId !== this.nativeId) { cancel(); return true }
    const nativeTool = record(params.toolCall).toolCallId
    const interaction = parseClaudePermission(`${turn.taskId}:permission:${++this.requests}`, params, typeof nativeTool === 'string' ? this.projection.toolIdFor(nativeTool) : undefined)
    if (!interaction || interaction.kind !== 'tool-approval') { cancel(); return true }
    this.receive({ interaction, prepare: answer => {
      if (!connection.canRespond(id) || this.turn !== turn) return null
      const field = interaction.fields[0], value = answer?.kind === 'submit' ? answer.values[interaction.approval.actionFieldId] : undefined
      const choice = typeof value === 'string' && field.kind === 'choice' ? field.choices.find(item => item.id === value) : undefined
      if (answer?.kind === 'submit' && !choice) return null
      return () => {
        if (!connection.respond(id, { outcome: choice ? { outcome: 'selected', optionId: choice.id } : { outcome: 'cancelled' } })) throw new Error('acp-stale-permission')
      }
    } })
    return true
  }
  private onElicitation(connection: AcpConnection, id: AcpId, params: Json): boolean {
    const cancel = () => { connection.respond(id, { action: 'cancel' }) }
    const turn = this.turn
    if (connection !== this.connection || !turn || this.stopping || params.sessionId !== this.nativeId) { cancel(); return true }
    const nativeTool = params.toolCallId
    const form = parseClaudeElicitation(`${turn.taskId}:question:${++this.requests}`, params, typeof nativeTool === 'string' ? this.projection.toolIdFor(nativeTool) : undefined)
    if (!form) { this.projection.diagnostic('claude-acp-unsupported-elicitation'); cancel(); return true }
    this.receive({ interaction: form.interaction, prepare: answer => {
      if (!connection.canRespond(id) || this.turn !== turn) return null
      const content = answer?.kind === 'submit' ? claudeFormContent(form, answer.values) : undefined
      if (answer?.kind === 'submit' && !content) return null
      return () => {
        if (!connection.respond(id, content ? { action: 'accept', content } : { action: 'cancel' })) throw new Error('acp-stale-elicitation')
      }
    } })
    return true
  }
  private onExit(connection: AcpConnection, exit: AcpExit): void {
    if (connection !== this.connection) return
    this.connection = undefined
    this.backend.interactions.cancel(this.identity.sessionId)
    if (!exit.owned && !this.disposed && !this.frozen) {
      if (exit.malformed) this.projection.diagnostic('claude-acp-malformed-traffic')
      else this.notify('claude-exited', 'Claude Code 进程已意外退出；可以点击“恢复会话”重新加载此会话。', 'error')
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
        if (!this.commands.has('claude-command:compact')) throw new AgentOperationError('unsupported')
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
  /** Injects a message into the running turn; with nothing running it starts an ordinary turn. */
  async steer(message: AgentBackendSubmission): Promise<AgentBackendSubmissionResult> {
    this.validateOwner(); this.validateContent(message.text, message.images)
    if (this.caps.optional.steering.level !== 'supported') unsupported()
    const turn = this.turn
    if (!turn) return this.start(message)
    if (this.stopping || turn.compact) throw new AgentOperationError('unavailable')
    const source = this.backend.executionContext(this.identity.sessionId)
    if (!this.backend.options.manager.canAcceptExecution(source.read, source.context, 'deliver').allowed) throw new AgentOperationError('unavailable')
    const prompt = [...message.images.map(image => ({ type: 'image', mimeType: image.mimeType, data: image.data })), ...(message.text ? [{ type: 'text', text: message.text }] : [])]
    let result: Json
    try { result = await turn.connection.request('_session/steering', { sessionId: this.nativeId, prompt, _meta: { steering: { idleBehavior: 'promptRequired' } } }, 30000) }
    catch { throw new AgentOperationError('unavailable') }
    this.validateOwner()
    if (result.outcome === 'injected' && this.turn === turn) {
      this.projection.steer(message.text, message.images)
      return { disposition: 'queued', taskId: turn.taskId }
    }
    // The turn ended before the message could join it; it starts the next turn instead.
    if (result.outcome === 'promptRequired' && !this.turn) return this.start(message)
    throw new AgentOperationError('unavailable')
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
  private settle(turn: NonNullable<ClaudeSession['turn']>, result?: Json, error?: unknown): void {
    if (this.turn !== turn) return
    clearInterval(this.monitor); this.monitor = undefined; clearTimeout(this.stopTimer); this.stopTimer = undefined
    this.turn = undefined
    this.backend.interactions.cancel(this.identity.sessionId)
    const reason = typeof result?.stopReason === 'string' ? result.stopReason : undefined
    if (result && (!reason || !STOP_REQUESTS.includes(reason))) this.projection.diagnostic('claude-acp-stop-reason')
    const success = reason === 'end_turn' || reason === 'max_tokens' || reason === 'max_turn_requests'
    const cancelled = !success && (reason === 'cancelled' || this.stopping)
    const outcome = success ? 'completed' : cancelled ? 'cancelled' : 'failed'
    const ending: AgentMessageEnding = reason === 'max_tokens' || reason === 'max_turn_requests' ? { reason: 'length' } : { reason: 'stop' }
    const code = error instanceof AcpRemoteError ? claudeError(error.remoteMessage) : reason === 'refusal' ? 'provider-error' : 'unknown'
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
    // An adapter that ignores cancel is stopped; the conversation itself can be reloaded through recovery.
    this.stopTimer = setTimeout(() => {
      if (this.turn !== turn) return
      this.notify('claude-stop-forced', 'Claude Code 在 15 秒内没有响应停止请求，已强制结束其进程；可以点击“恢复会话”重新加载此会话。')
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
