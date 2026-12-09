import { AGENT_CHANNELS, AGENT_EVENT, AGENT_UNSUBSCRIBE, AGENT_BINDING_REPLACED, type AgentApiCalls, type AgentApiResult, type AgentSessionTarget } from '../../shared/agent/api'
import { AgentOperationError, type AgentCapabilities, type AgentCapability, type AgentOperationErrorCode, type AgentPersistentReference } from '../../shared/agent/types'
import type { AgentManager } from './agentManager'
import { validateAgentInteractionAnswer } from '../../shared/agent/interactions'
import { requireAgentOperation, type AgentBackendSession } from './agentBackend'
import type { ApiRegistry, Caller } from '../api/registry'
import { publicEvent, replyData, requestData, targetData, bindingData } from './agentApiCodec'
import { agentCallerLease, runAgentOperation, type AgentOperationLease } from './agentOperationLease'

export interface AgentCatalogApi {
  pins(): readonly AgentPersistentReference[]
  togglePin(reference: AgentPersistentReference, lease: AgentOperationLease): readonly AgentPersistentReference[] | Promise<readonly AgentPersistentReference[]>
  cleanupDeleted(cleanupId: string, lease: AgentOperationLease): AgentApiCalls['cleanupDeleted']['value']
  liveRenamed(reference: AgentPersistentReference, name: string): Promise<void>
  rename(reference: AgentPersistentReference, name: string, lease: AgentOperationLease): Promise<void>
  delete(reference: AgentPersistentReference, lease: AgentOperationLease): Promise<AgentApiCalls['historyDelete']['value']>
}
export interface AgentRemoteAccess {
  readonly channels: ReadonlySet<string>
  qualify(caller: Caller): void
}
interface Dependencies {
  api: ApiRegistry
  manager(): Promise<AgentManager>
  id(): string
  requireLocal(caller: Caller): void
  emitLocal(caller: Caller, channel: string, payload: unknown): void
  /** Prepared new-state coordinator. No fallback to legacy pins/layout/config. */
  catalog?: AgentCatalogApi
  /** Static prepared host composition only. Omitted by current production Core. */
  remote?: AgentRemoteAccess
}
const codes: readonly AgentOperationErrorCode[] = ['unsupported', 'unavailable', 'conflict', 'invalid-request', 'delivery-uncertain']
const reads: readonly (keyof AgentApiCalls)[] = ['backends', 'list', 'snapshot', 'eventsSince', 'subscribe', 'checkHealth', 'pins', 'models', 'commands', 'contextUsage', 'historyList', 'historyResolve', 'executionConsent']
/** Default production registrations stay local-only. Only a static prepared host port enables reviewed methods. */
export function registerAgentApi(deps: Dependencies) {
  let disposed = false
  const interests = new Map<string, Map<string, { generation: number; off(): void }>>()
  const callers = new Map<string, Caller>(), managers = new Map<AgentManager, () => void>()
  function owner(caller: Caller): void {
    if (disposed) throw new AgentOperationError('unavailable')
    if (caller.kind === 'remote') { if (!deps.remote) throw new AgentOperationError('unavailable'); deps.remote.qualify(caller) }
    else deps.requireLocal(caller)
  }
  function remove(caller: Caller, target: AgentSessionTarget): void {
    const entries = interests.get(caller.owner), entry = entries?.get(target.sessionId)
    if (entry?.generation !== target.generation) return
    entry.off(); entries!.delete(target.sessionId); if (!entries!.size) { interests.delete(caller.owner); callers.delete(caller.owner) }
  }
  function release(ownerId: string): void { const entries = interests.get(ownerId); interests.delete(ownerId); callers.delete(ownerId); for (const item of entries?.values() ?? []) item.off() }
  function bind(manager: AgentManager): void {
    if (managers.has(manager)) return
    managers.set(manager, manager.onBindingReplaced(event => {
      const payload = { agentBackendId: event.agentBackendId, profileId: event.profileId, sessionId: event.sessionId, oldGeneration: event.oldGeneration, binding: bindingData(event.binding) }
      for (const [id, entries] of [...interests]) {
        const caller = callers.get(id)
        if (!caller || entries.get(event.sessionId)?.generation !== event.oldGeneration) continue
        try { owner(caller); deps.emitLocal(caller, AGENT_BINDING_REPLACED, payload) } catch { /* Window lost its qualification. */ }
        finally { remove(caller, { sessionId: event.sessionId, generation: event.oldGeneration }) }
      }
    }))
  }
  function subscribe(manager: AgentManager, caller: Caller, target: AgentSessionTarget): void {
    manager.sessionBinding(target)
    let entries = interests.get(caller.owner)
    if (!entries) { entries = new Map(); interests.set(caller.owner, entries) }
    const previous = entries.get(target.sessionId)
    if (previous?.generation === target.generation) return
    if (!previous && entries.size >= 256) throw new AgentOperationError('unavailable')
    previous?.off(); callers.set(caller.owner, caller)
    const off = manager.subscribeSession(target.sessionId, event => {
      if (event.generation !== target.generation) return
      try {
        owner(caller)
        let payload
        try { payload = publicEvent(event) }
        catch { payload = publicEvent({ ...event, automation: undefined, synchronization: undefined, change: { type: 'synchronization', synchronization: { status: 'resync-required', reason: 'malformed' } } }) }
        deps.emitLocal(caller, AGENT_EVENT, payload)
        if (event.change.type === 'lifecycle' && event.change.lifecycle === 'closed' || event.change.type === 'snapshot' && event.change.snapshot.state.lifecycle === 'closed') remove(caller, target)
      } catch { remove(caller, target) }
    })
    entries.set(target.sessionId, { generation: target.generation, off })
  }
  function scope(manager: AgentManager, session: AgentBackendSession, key: keyof AgentCapabilities['core'] | keyof AgentCapabilities['optional']): string | undefined {
    return manager.listBackends().find(backend => backend.agentBackendId === session.identity.agentBackendId)?.operationScopes?.[key]
  }
  function core(manager: AgentManager, session: AgentBackendSession, key: keyof AgentCapabilities['core']): void { requireAgentOperation(session.capabilities.core[key], true, scope(manager, session, key)) }
  function feature<T>(manager: AgentManager, session: AgentBackendSession, key: keyof AgentCapabilities['optional'], operation: T | undefined): T { return requireAgentOperation(session.capabilities.optional[key] as AgentCapability, operation, scope(manager, session, key)) }
  function readFeature<T>(manager: AgentManager, session: AgentBackendSession, key: 'models' | 'commands' | 'contextUsage', operation: T | undefined): T {
    const capability = session.capabilities.optional[key], verified = scope(manager, session, key)
    if (capability.level === 'unknown' && operation !== undefined && verified && capability.scope.includes(verified)) return operation
    return feature(manager, session, key, operation)
  }
  function catalog(): AgentCatalogApi { if (!deps.catalog) throw new AgentOperationError('unavailable'); return deps.catalog }
  async function invoke(method: keyof AgentApiCalls, caller: Caller, args: unknown[]): Promise<AgentApiResult<unknown>> {
    try {
      owner(caller)
      const lease = agentCallerLease(() => owner(caller)), r: any = requestData(method, args)
      const manager = await deps.manager(); lease.assertCurrent(); bind(manager)
      const use = <T,>(target: AgentSessionTarget, action: (session: AgentBackendSession, writes: import('./agentManager').AgentManagedOperations) => T | Promise<T>, uncertain = !reads.includes(method)) => manager.withSession(target, action, uncertain, lease)
      let value: unknown
      switch (method) {
        case 'backends': value = await Promise.all(manager.listBackends().map(async backend => {
          let availability: { status: 'available' | 'unavailable' | 'unknown'; reason?: 'backend-unavailable' }
          try { const detected = await backend.detect(); availability = detected.status === 'available' ? { status: 'available' } : { status: detected.status, reason: 'backend-unavailable' } } catch { availability = { status: 'unavailable', reason: 'backend-unavailable' } }
          return { ...backend, availability }
        })); break
        case 'list': value = manager.listSessionBindings(); break
        case 'open': {
          if (r.reference && (r.reference.agentBackendId !== r.agentBackendId || r.reference.profileId !== r.profileId)) throw new AgentOperationError('invalid-request')
          value = await manager.openOrAttach(r, deps.id, lease); break
        }
        case 'snapshot': value = manager.sessionMode(r) === 'active' ? await use(r, session => { core(manager, session, 'snapshots'); return manager.getSessionSnapshot(r.sessionId) }) : await manager.getSessionSnapshot(r.sessionId); break
        case 'eventsSince': manager.sessionBinding(r.target); value = manager.sessionEventsSince(r.target.sessionId, r.target.generation, r.revision); break
        case 'subscribe': subscribe(manager, caller, r); break
        case 'close': manager.sessionBinding(r); await runAgentOperation(lease, () => manager.closeSession(r.sessionId)); break
        case 'checkHealth': value = await manager.checkHealth(r, lease); break
        case 'recover': value = await manager.recover(r, lease); break
        case 'rename': await manager.rename(r.target, r.name, lease, async binding => {
          if (binding.identity.reference) await deps.catalog?.liveRenamed(binding.identity.reference, r.name.trim())
        }); break
        case 'executionConsent': value = manager.executionConsent(r, caller.owner, deps.id(), lease); break
        case 'acknowledgeExecution': manager.confirmExecution(r.target, caller.owner, r.challengeId, lease); break
        case 'pins': value = catalog().pins(); break
        case 'togglePin': value = await catalog().togglePin(r, lease); break
        case 'cleanupDeleted': value = catalog().cleanupDeleted(r.cleanupId, lease); break
        case 'submit': value = await use(r.target, (session, writes) => { core(manager, session, 'submit'); manager.requireSessionExecution(r.target, 'enqueue'); if (r.message.images?.length) feature(manager, session, 'images', true); return writes.submitMessage(r.target.sessionId, r.message) }, true); break
        case 'steer': case 'followUp': value = await use(r.target, session => {
          manager.requireSessionExecution(r.target, 'deliver')
          if (r.message.images?.length) feature(manager, session, 'images', true)
          const operation = method === 'steer' ? feature(manager, session, 'steering', session.operations.steering) : feature(manager, session, 'followUp', session.operations.followUp)
          return operation.submit({ id: r.message.clientId, text: r.message.text, images: r.message.images ?? [] })
        }, true); break
        case 'cancel': value = await use(r, session => { core(manager, session, 'cancel'); return session.cancel() }, true); break
        case 'answer': await use(r.target, async session => {
          core(manager, session, 'interactions'); const interaction = manager.sessionInteraction(r.target, r.interactionId)
          if (!interaction) throw new AgentOperationError('conflict')
          validateAgentInteractionAnswer(interaction, r.answer)
          if (interaction.kind === 'tool-approval' && r.answer.kind === 'submit') {
            const selected = interaction.approval.actions.find(action => action.id === r.answer.values[interaction.approval.actionFieldId])
            if (selected && selected.effect !== 'deny-once') manager.requireSessionExecution(r.target, 'deliver')
          }
          await session.answer(r.interactionId, r.answer)
        }, true); break
        case 'setAutomation': await use(r.target, (_session, writes) => { writes.setAutomationEnabled(r.target.sessionId, r.enabled) }); break
        case 'editMessage': await use(r.target, (_session, writes) => { writes.editPendingMessage(r.target.sessionId, r.messageId, r.revision) }); break
        case 'updateMessage': await use(r.target, (session, writes) => { if (r.images.length) feature(manager, session, 'images', true); writes.updatePendingMessage(r.target.sessionId, r.messageId, r.revision, r.text, r.images) }); break
        case 'finishEditing': await use(r.target, (_session, writes) => { writes.finishEditingMessage(r.target.sessionId, r.messageId, r.revision) }); break
        case 'cancelMessage': await use(r.target, (_session, writes) => { writes.cancelPendingMessage(r.target.sessionId, r.messageId, r.revision) }); break
        case 'resumeMessages': await use(r, (_session, writes) => { writes.resumePendingMessages(r.sessionId) }); break
        case 'models': value = await use(r, session => readFeature(manager, session, 'models', session.operations.models).list()); break
        case 'selectModel': await use(r.target, async session => { await feature(manager, session, 'models', session.operations.models).select(r.key) }); break
        case 'setOption': await use(r.target, async session => { await feature(manager, session, 'options', session.operations.options).set(r.optionId, r.value) }); break
        case 'commands': value = await use(r, session => readFeature(manager, session, 'commands', session.operations.commands).list()); break
        case 'invokeCommand': value = await use(r.target, session => { manager.requireSessionExecution(r.target, 'deliver'); return feature(manager, session, 'commands', session.operations.commands).invoke(r.commandId, r.argumentsText) }, true); break
        case 'contextUsage': value = await use(r, session => readFeature(manager, session, 'contextUsage', session.operations.contextUsage).get()); break
        case 'compact': await use(r.target, async session => { manager.requireSessionExecution(r.target, 'deliver'); await feature(manager, session, 'compaction', session.operations.compaction).compact(r.instructions) }); break
        case 'suggestName': value = await use(r.target, session => { manager.requireSessionExecution(r.target, 'deliver'); return feature(manager, session, 'naming', session.operations.naming).suggest(r.language) }); break
        case 'historyList': value = await manager.catalog.list(r); break
        case 'historyResolve': value = (await manager.catalog.resolve({ host: { kind: 'local' }, reference: r })).reference; break
        case 'historyRename': await catalog().rename(r.reference, r.name, lease); break
        case 'historyDelete': value = await catalog().delete(r, lease); break
      }
      try { lease.assertCurrent() } catch {
        throw new AgentOperationError(reads.includes(method) ? 'unavailable' : 'delivery-uncertain')
      }
      return { ok: true, value: replyData(method, value) }
    } catch (error) {
      const known = error as { name?: unknown; code?: unknown; blockedBy?: unknown }, operation = known?.name === 'AgentOperationError' && codes.includes(known.code as AgentOperationErrorCode)
      const code = operation ? known.code as AgentOperationErrorCode : 'unavailable', blockedBy = operation && typeof known.blockedBy === 'string' && known.blockedBy ? known.blockedBy : undefined
      return { ok: false, error: { code, ...(blockedBy ? { blockedBy: { sessionId: blockedBy } } : {}) } }
    }
  }
  for (const method of Object.keys(AGENT_CHANNELS) as Array<keyof AgentApiCalls>) deps.api.handle(AGENT_CHANNELS[method], (caller, ...args) => invoke(method, caller, args), { remote: deps.remote?.channels.has(AGENT_CHANNELS[method]) ?? false })
  deps.api.on(AGENT_UNSUBSCRIBE, (caller, ...args) => { owner(caller); if (args.length !== 1) throw new AgentOperationError('invalid-request'); remove(caller, targetData(args[0])) }, { remote: deps.remote?.channels.has(AGENT_UNSUBSCRIBE) ?? false })
  return { release, close() { disposed = true; for (const id of [...interests.keys()]) release(id); for (const off of managers.values()) off(); managers.clear() } }
}
