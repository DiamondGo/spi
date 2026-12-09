import type { Caller, ApiRegistry } from '../api/registry'
import type { AgentManager } from '../agents/agentManager'
import type { AgentSessionBinding, AgentSessionTarget } from '../../shared/agent/api'
import { AgentOperationError } from '../../shared/agent/types'
import { runAgentBackground, runAgentOperation } from '../agents/agentOperationLease'
import { AGENT_PROTOCOL_VERSION, AGENT_REMOTE_CHANNELS, decodeAgentCall, decodeAgentEvent, decodeAgentReply, remoteFailure, targetKey, wireObject, type AgentRemoteCall } from './agentProtocol'
import { AgentPeerOutbox, type SendLease } from './agentPeerOutbox'
import { RpcReply } from './rpc'
import type { PreparedHostProtocol, HostConnectionContext, HostProtocolConnection } from './hostProtocol'

interface Interest { target: AgentSessionTarget; active: boolean; retiring: boolean; established: boolean }
interface Dependencies {
  api: ApiRegistry
  manager: AgentManager
  hostEpoch: number
  release(owner: string): void
  detachTerminal(owner: string): void
  uiChanged?(): void
}
/** One host, no identity/pairing/persistence shadow. HostService supplies authenticated connection facts. */
export function createAgentHostProtocol(deps: Dependencies) {
  const connections = new Map<string, Connection>()
  let disposed = false
  let uiNotification = false
  const changed = () => {
    if (uiNotification || !deps.uiChanged) return
    uiNotification = true
    // Observe the completed synchronous FIFO election, not an artificial A-gone/B-not-yet-promoted gap.
    runAgentBackground(() => queueMicrotask(() => { uiNotification = false; try { deps.uiChanged?.() } catch { /* Notification cannot undo accepted work. */ } }))
  }
  const diagnostics = { unknown: 0, malformed: 0, unqualified: 0, overflow: 0 }
  function current(c: Connection): boolean { return !disposed && !c.closed && connections.get(c.context.connectionId) === c && c.context.current() }
  function connection(caller: Caller): Connection {
    const c = caller.kind === 'remote' && caller.connectionId ? connections.get(caller.connectionId) : undefined
    if (!c || c.context.caller !== caller || !current(c)) throw new AgentOperationError('unavailable')
    return c
  }
  function live(target: AgentSessionTarget): boolean { try { deps.manager.sessionBinding(target); return true } catch { return false } }
  class Connection implements HostProtocolConnection {
    closed = false
    readonly known = new Map<string, AgentSessionBinding>()
    readonly interests = new Map<string, Interest>()
    readonly retiring = new Set<Interest>()
    readonly outbox: AgentPeerOutbox
    constructor(readonly context: HostConnectionContext) {
      this.outbox = new AgentPeerOutbox(context.peer, () => { diagnostics.overflow++; this.close(); void context.peer.close('connection too slow') })
    }
    hello() { return { connectionId: this.context.connectionId, roleVersion: this.context.roleVersion, hostEpoch: deps.hostEpoch } }
    roleChanged(): void { deps.detachTerminal(this.context.caller.owner); changed() }
    close(): void {
      if (this.closed) return
      this.closed = true
      for (const grant of [...this.interests.values(), ...this.retiring]) grant.active = false
      this.interests.clear(); this.retiring.clear(); this.known.clear(); this.outbox.close()
      connections.delete(this.context.connectionId); deps.release(this.context.caller.owner); deps.detachTerminal(this.context.caller.owner); changed()
    }
    remember(binding: AgentSessionBinding): void {
      if (!live(binding)) throw new AgentOperationError('conflict')
      if (!this.known.has(binding.sessionId) && this.known.size >= 1024) {
        // Sessions closed without a subscription never send this connection a closed event.
        for (const [id, known] of this.known) if (!live(known)) this.known.delete(id)
        if (this.known.size >= 1024) throw new AgentOperationError('unavailable')
      }
      this.known.set(binding.sessionId, binding)
    }
    scope(target: AgentSessionTarget): void {
      if (this.known.get(target.sessionId)?.generation !== target.generation || !live(target)) throw new AgentOperationError('conflict')
    }
    envelope(raw: any, send: boolean): AgentRemoteCall {
      wireObject(raw, ['connectionId', 'roleVersion', 'channel', 'args'])
      if (!current(this) || raw.connectionId !== this.context.connectionId || raw.roleVersion !== this.context.roleVersion) throw new AgentOperationError('unavailable')
      const call = decodeAgentCall(raw.channel, raw.args, send)
      if (call.permission === 'control' && !this.context.control) throw new AgentOperationError('unavailable')
      // Unsubscribe may revoke an already-retiring old generation. It can only clear this connection's grant.
      if (call.target && call.channel !== 'agent:unsubscribe') this.scope(call.target)
      return call
    }
    drop(target: AgentSessionTarget): void {
      const key = targetKey(target), grant = this.interests.get(key)
      if (grant) { grant.active = false; this.interests.delete(key) }
      for (const pending of this.retiring) if (targetKey(pending.target) === key) pending.active = false
      this.outbox.discard(target); changed()
    }
    content(grant: Interest): boolean { return current(this) && grant.active && (grant.retiring || live(grant.target)) }
    prepareReplacement(target: AgentSessionTarget): void {
      const grant = this.interests.get(targetKey(target))
      if (!grant || !this.content(grant)) return
      grant.retiring = true; this.retiring.add(grant)
      this.outbox.flush(target) // Synchronously enqueue old tail before manager swaps the projection.
    }
    emit(channel: string, raw: unknown, owned = false, attachment?: SendLease): void {
      if (!current(this)) { diagnostics.unqualified++; return }
      let payload: any
      try { payload = decodeAgentEvent(channel, raw) } catch { diagnostics.unknown++; return }
      if (channel === 'terminal:event') {
        if (!owned || !attachment || !this.context.control) { diagnostics.unqualified++; return }
        const version = this.context.roleVersion
        const lease = () => current(this) && this.context.control && this.context.roleVersion === version && attachment()
        void this.outbox.emit(channel, payload, lease); return
      }
      if (channel === 'agent:catalog-changed' || channel === 'agent:pins-changed') {
        if (payload.hostEpoch !== deps.hostEpoch) { diagnostics.malformed++; return }
        void this.outbox.emit(channel, payload, () => current(this)); return
      }
      const target = { sessionId: payload.sessionId, generation: channel === 'agent:binding-replaced' ? payload.oldGeneration : payload.generation }
      const key = targetKey(target), grant = this.interests.get(key)
      if (!grant || !this.content(grant)) { diagnostics.unqualified++; return }
      if (channel === 'agent:binding-replaced') {
        if (!grant.retiring) { this.drop(target); return }
        this.interests.delete(key); this.remember(payload.binding); changed()
        void this.outbox.emit(channel, payload, () => this.content(grant)).finally(() => { grant.active = false; this.retiring.delete(grant) })
        return
      }
      const closed = payload.change.type === 'lifecycle' && payload.change.lifecycle === 'closed' || payload.change.type === 'snapshot' && payload.change.snapshot.state.lifecycle === 'closed'
      if (closed) { grant.retiring = true; this.retiring.add(grant); this.interests.delete(key); this.known.delete(target.sessionId); changed() }
      const delivery = this.outbox.emit(channel, payload, () => this.content(grant))
      if (closed) void delivery.finally(() => { grant.active = false; this.retiring.delete(grant) })
    }
    async invoke(raw: unknown): Promise<unknown> {
      let call: AgentRemoteCall | undefined, grant: Interest | undefined, created = false
      try {
        call = this.envelope(raw, false)
        const accepted = call, version = this.context.roleVersion
        const qualified = () => {
          if (!current(this) || this.context.roleVersion !== version || accepted.permission === 'control' && !this.context.control) throw new AgentOperationError('unavailable')
        }
        const lease = { assertCurrent: qualified }
        if (call.method === 'subscribe') {
          const key = targetKey(call.target!); grant = this.interests.get(key)
          if (!grant) {
            if (this.interests.size + this.retiring.size >= 256) throw new AgentOperationError('unavailable')
            grant = { target: { ...call.target! }, active: true, retiring: false, established: false }; this.interests.set(key, grant); created = true
          }
        }
        // Every reply, auxiliary included, passes the SAME outbound allowlist. decodeAgentReply already
        // returns the raw value for a non-enveloped channel, so an auxiliary read keeps host-side
        // validation instead of shipping an unchecked handler result to the wire.
        const auxiliary = !accepted.method && !accepted.terminal
        let result: any = decodeAgentReply(call, await runAgentOperation(lease, () => deps.api.invoke(accepted.channel, this.context.caller, accepted.args)))
        if (!auxiliary && created && !result.ok) this.drop(call.target!)
        if (call.method === 'subscribe' && result.ok && grant) { grant.established = true; changed() }
        // Scope is granted only by host bindings, never arbitrary IDs supplied by the client.
        if (result.ok && (call.method === 'open' || call.method === 'recover')) this.remember(result.value)
        if (result.ok && call.method === 'list') for (const binding of result.value) this.remember(binding)
        const qualifyResult = () => {
          qualified()
          if (accepted.target && accepted.method !== 'recover' && accepted.method !== 'close') this.scope(accepted.target)
          if (accepted.method === 'recover' && result.ok) this.scope(result.value)
          if (accepted.method === 'list' && result.ok && !result.value.every((binding: AgentSessionBinding) => live(binding))) throw new AgentOperationError('conflict')
        }
        let codeOnly = false
        const finalize = () => {
          try { qualifyResult(); codeOnly = result?.ok === false; return result }
          catch { codeOnly = true; return result?.ok === false ? result : remoteFailure(accepted.permission === 'control' ? 'delivery-uncertain' : 'unavailable') }
        }
        const allowed = () => {
          if (!current(this)) return false
          if (codeOnly) return true
          try { qualifyResult(); return true } catch { return false }
        }
        return new RpcReply(finalize(), finalize, allowed)
      } catch (error) {
        if (created && call?.target) this.drop(call.target)
        diagnostics.malformed++
        const code = error instanceof AgentOperationError ? error.code : 'unavailable'
        // Only an already-DECODED auxiliary read propagates as an error frame, so the client rejects
        // instead of decoding a failure envelope it has no envelope parser for. An unknown channel never
        // reached decoding and keeps its controlled failure. The frame carries the code only, never the
        // native error body: a missing directory must not leak its host path to a remote renderer.
        if (call && !call.method && !call.terminal) throw new Error(code)
        return remoteFailure(code)
      }
    }
    send(raw: unknown): void {
      try {
        const call = this.envelope(raw, true), version = this.context.roleVersion
        runAgentOperation({ assertCurrent: () => {
          if (!current(this) || version !== this.context.roleVersion || call.permission === 'control' && !this.context.control) throw new AgentOperationError('unavailable')
          if (call.target && call.channel !== 'agent:unsubscribe') this.scope(call.target)
        } }, () => {
          if (call.channel === 'agent:unsubscribe') this.drop(call.target!)
          deps.api.send(call.channel, this.context.caller, call.args)
        })
      } catch { diagnostics.unqualified++ }
    }
  }
  const off = deps.manager.onBeforeBindingReplaced(event => {
    const target = { sessionId: event.sessionId, generation: event.oldGeneration }
    for (const c of connections.values()) c.prepareReplacement(target)
  })
  const protocol: PreparedHostProtocol = {
    version: AGENT_PROTOCOL_VERSION,
    attach(context) { if (disposed) throw new AgentOperationError('unavailable'); const c = new Connection(context); connections.set(context.connectionId, c); return c }
  }
  return {
    protocol, channels: AGENT_REMOTE_CHANNELS,
    qualify(caller: Caller): void { connection(caller) },
    qualifyTerminal(caller: Caller): void { if (!connection(caller).context.control) throw new AgentOperationError('unavailable') },
    emit(caller: Caller, channel: string, payload: unknown, lease?: SendLease): void { try { connection(caller).emit(channel, payload, true, lease) } catch {} },
    broadcast(channel: string, payload: unknown): void { for (const c of connections.values()) c.emit(channel, payload) },
    /** Session-level current UI fact for native delivery/automation; never the submitting invocation's lease. */
    hasLiveUi(target: AgentSessionTarget): boolean { return [...connections.values()].some(c => current(c) && c.context.control && !!c.interests.get(targetKey(target))?.established && !!c.interests.get(targetKey(target))?.active && live(target) && deps.manager.sessionMode(target) === 'active') },
    diagnostics: () => ({ ...diagnostics }),
    close(): void { if (disposed) return; disposed = true; off(); for (const c of [...connections.values()]) c.close() }
  }
}
export type AgentHostProtocol = ReturnType<typeof createAgentHostProtocol>
