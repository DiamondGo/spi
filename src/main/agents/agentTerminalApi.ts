// Generation-scoped Agent terminal. Prepared local/remote ports; production does not register it before cutover.
import type { AgentApiResult, AgentSessionTarget } from '../../shared/agent/api'
import {
  AGENT_TERMINAL_CHANNELS, AGENT_TERMINAL_EVENT, AGENT_TERMINAL_INPUT_LIMIT, AGENT_TERMINAL_SENDS,
  type AgentTerminalApiCalls, type AgentTerminalEvent, type AgentTerminalExitReason, type AgentTerminalInfo, type AgentTerminalSendCalls
} from '../../shared/agent/terminal'
import { AgentOperationError, type AgentOperationErrorCode } from '../../shared/agent/types'
import type { TerminalEvent, TerminalInfo } from '../../shared/types'
import type { ApiRegistry, Caller } from '../api/registry'
import type { TerminalManager } from '../terminalManager'
import type { AgentManager } from './agentManager'
import type { AgentRemoteAccess } from './agentApi'
import { assertAgentOperation, runAgentBackground } from './agentOperationLease'

export interface AgentTerminalApiDependencies {
  api: ApiRegistry
  manager(): Promise<AgentManager>
  /** Source of attachment tokens; must not repeat. */
  id(): string
  /** Throws unless the caller is the main frame of a live application window on this computer. */
  requireLocal(caller: Caller): void
  emitLocal(caller: Caller, channel: string, payload: unknown, lease?: () => boolean): void
  remote?: AgentRemoteAccess
  /** Called at most once, on the first open. This service owns the returned instance. */
  createTerminals(emit: (owner: string, event: TerminalEvent) => void): TerminalManager
}

/** One PTY, bound to one generation and a window/device owner. Remote attachment may move between its connections. */
interface Slot {
  /** TerminalManager's map key. Never reused, so a late completion cannot address a replacement. */
  readonly key: string
  readonly target: AgentSessionTarget
  readonly manager: AgentManager
  readonly owner: string
  caller: Caller
  detached?: boolean
  token: string
  /** Absent only while the PTY is being spawned. */
  terminalId?: string
  off?: () => void
}
type EventBody =
  | { type: 'data'; seq: number; data: string }
  | { type: 'exit'; exitCode?: number; reason: AgentTerminalExitReason }
  | { type: 'error'; message: AgentOperationErrorCode }

type Parser = (value: unknown) => any
const codes: readonly AgentOperationErrorCode[] = ['unsupported', 'unavailable', 'conflict', 'invalid-request', 'delivery-uncertain']
const invalid = (): never => { throw new AgentOperationError('invalid-request') }
const text: Parser = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0') ? value : invalid()
const positive: Parser = value => Number.isSafeInteger(value) && (value as number) > 0 ? value : invalid()
const size: Parser = value => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 1000 ? value : invalid()
const input: Parser = value => typeof value === 'string' && value.length > 0 && value.length <= AGENT_TERMINAL_INPUT_LIMIT ? value : invalid()
function strict(fields: Record<string, Parser>): Parser {
  return value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
    const source = value as Record<string, unknown>
    if (Object.keys(source).some(key => !Object.hasOwn(fields, key))) return invalid()
    return Object.fromEntries(Object.entries(fields).map(([key, parse]) => [key, parse(Object.hasOwn(source, key) ? source[key] : undefined)]))
  }
}
const target = strict({ sessionId: text, generation: positive })
const attached = { target, terminalId: text, attachmentToken: text }
const requests: Record<keyof AgentTerminalApiCalls | keyof AgentTerminalSendCalls, Parser> = {
  open: strict({ target, cols: size, rows: size }),
  attach: strict({ target, terminalId: text }),
  get: strict({ target }),
  close: strict({ target, terminalId: text }),
  write: strict({ ...attached, data: input }),
  resize: strict({ ...attached, cols: size, rows: size }),
  acknowledge: strict({ ...attached, seq: positive })
}

export function agentTerminalRequest(method: string, args: unknown[]): any {
  if (!Object.hasOwn(requests, method) || args.length !== 1) return invalid()
  return requests[method as keyof typeof requests](args[0])
}

/** Every channel is registered remote:false unless the prepared host explicitly supplies its reviewed port. */
export function registerAgentTerminalApi(deps: AgentTerminalApiDependencies) {
  let disposed = false, sequence = 0
  let terminals: TerminalManager | undefined
  const slots = new Map<string, Slot>(), keys = new Map<string, Slot>()
  const incarnations = new Map<string, object>()
  const managers = new Map<AgentManager, () => void>()

  function qualify(caller: Caller): void {
    if (disposed) throw new AgentOperationError('unavailable')
    assertAgentOperation()
    try {
      if (caller.kind === 'remote') { if (!deps.remote) throw new AgentOperationError('unavailable'); deps.remote.qualify(caller) }
      else deps.requireLocal(caller)
    } catch { throw new AgentOperationError('unavailable') }
  }
  /** The host binding of a target that may currently use a terminal; recovering/failed/closing may not. */
  function active(manager: AgentManager, wanted: AgentSessionTarget) {
    const binding = manager.sessionBinding(wanted)
    if (manager.sessionMode(wanted) !== 'active') throw new AgentOperationError('conflict')
    return binding
  }
  function deliver(slot: Slot, body: EventBody): void {
    if (!slot.terminalId) return
    const payload: AgentTerminalEvent = { ...slot.target, terminalId: slot.terminalId, attachmentToken: slot.token, ...body }
    // An undelivered data packet stays unacknowledged; a later attach replaces it with a snapshot.
    const caller = slot.caller, token = slot.token
    const lease = () => {
      try {
        qualify(caller)
        if (slot.caller !== caller || slot.token !== token || slot.detached) return false
        if (body.type !== 'exit') { if (keys.get(slot.key) !== slot) return false; active(slot.manager, slot.target) }
        return true
      } catch { return false }
    }
    runAgentBackground(() => { try { if (lease()) deps.emitLocal(caller, AGENT_TERMINAL_EVENT, payload, lease) } catch { /* Lost attachment. */ } })
  }
  function forget(slot: Slot): boolean {
    if (keys.get(slot.key) !== slot) return false
    keys.delete(slot.key)
    if (slots.get(slot.target.sessionId) === slot) slots.delete(slot.target.sessionId)
    try { slot.off?.() } catch { /* The projection is already gone. */ }
    return true
  }
  /** Invalidates first, then cleans up: nothing the old PTY does afterwards can reach a window or a new slot. */
  function terminate(slot: Slot, reason: AgentTerminalExitReason, options: { force?: boolean; silent?: boolean } = {}): void {
    if (!forget(slot) || !slot.terminalId) return
    try { terminals!.close(slot.key, slot.terminalId, undefined, options.force) }
    catch (error) { console.error('[sPi agent terminal] cleanup:', error) }
    if (!options.silent) deliver(slot, { type: 'exit', reason })
  }
  function receive(owner: string, event: TerminalEvent): void {
    const slot = keys.get(event.sessionId)
    if (!slot || slot.owner !== owner) return
    if (!slot.terminalId) { if (event.type === 'exit') forget(slot); return }
    if (slot.terminalId !== event.terminalId) return
    if (event.type === 'exit') { if (forget(slot)) deliver(slot, { type: 'exit', exitCode: event.exitCode, reason: event.reason }); return }
    if (event.type === 'error') { deliver(slot, { type: 'error', message: 'unavailable' }); return }
    try { active(slot.manager, slot.target) } catch { return }
    deliver(slot, { type: 'data', seq: event.seq, data: event.data })
  }
  function bind(manager: AgentManager): void {
    if (managers.has(manager)) return
    const retire = (sessionId: string, generation: number) => {
      const slot = slots.get(sessionId)
      if (slot?.manager === manager && slot.target.generation === generation) terminate(slot, 'session-recovering')
    }
    // Synchronous prefix of recovery: input, ACK and attach are dead before the native owner is touched.
    const offRecovery = manager.onBeforeRecovery(wanted => retire(wanted.sessionId, wanted.generation))
    const offReplaced = manager.onBindingReplaced(event => retire(event.sessionId, event.oldGeneration))
    managers.set(manager, () => { offRecovery(); offReplaced() })
  }
  function watch(slot: Slot): () => void {
    return slot.manager.subscribeSession(slot.target.sessionId, event => {
      if (event.generation !== slot.target.generation) return
      const change = event.change
      const lifecycle = change.type === 'lifecycle' ? change.lifecycle : change.type === 'snapshot' ? change.snapshot.state.lifecycle : undefined
      if (lifecycle === 'recovering') terminate(slot, 'session-recovering')
      else if (lifecycle === 'closing' || lifecycle === 'deleting' || lifecycle === 'closed') terminate(slot, 'closed')
    })
  }
  function owner(caller: Caller): string {
    if (caller.kind === 'local') return caller.owner
    if (!caller.deviceOwner) throw new AgentOperationError('unavailable')
    return caller.deviceOwner
  }
  function owned(manager: AgentManager, caller: Caller, wanted: AgentSessionTarget, terminalId: string): Slot {
    const slot = slots.get(wanted.sessionId)
    if (!slot || slot.manager !== manager || slot.target.generation !== wanted.generation || slot.terminalId !== terminalId || slot.owner !== owner(caller)) throw new AgentOperationError('conflict')
    return slot
  }
  function describe(slot: Slot, info: TerminalInfo): AgentTerminalInfo {
    return { ...slot.target, terminalId: info.terminalId, attachmentToken: slot.token, cwd: info.cwd, shell: info.shell, pid: info.pid, cols: info.cols, rows: info.rows }
  }
  function open(manager: AgentManager, caller: Caller, wanted: AgentSessionTarget, cols: number, rows: number): AgentTerminalInfo {
    const binding = active(manager, wanted)
    const existing = slots.get(wanted.sessionId)
    if (existing) {
      if (existing.manager !== manager || existing.target.generation !== wanted.generation) terminate(existing, 'closed')
      else {
        // Reopening a hidden terminal keeps both the PTY and the current attachment.
        if (existing.caller.owner !== caller.owner || existing.detached || !existing.terminalId) throw new AgentOperationError('conflict')
        const live = terminals!.get(existing.key, existing.owner)
        if (live) return describe(existing, live)
        forget(existing)
      }
    }
    terminals ??= deps.createTerminals((owner, event) => runAgentBackground(() => receive(owner, event)))
    const slot: Slot = { key: 'agent-terminal-' + ++sequence, target: { ...wanted }, manager, owner: owner(caller), caller, token: deps.id() }
    // Registered before spawning so that a synchronous exit, release or recovery is observed.
    slots.set(wanted.sessionId, slot); keys.set(slot.key, slot)
    try {
      slot.off = watch(slot)
      const info = runAgentBackground(() => terminals!.open(slot.key, binding.cwd, slot.owner, cols, rows))
      if (keys.get(slot.key) !== slot) {
        terminals.close(slot.key, info.terminalId, undefined, true)
        throw new AgentOperationError('conflict')
      }
      slot.terminalId = info.terminalId
      active(manager, wanted); qualify(caller)
      return describe(slot, info)
    } catch (error) {
      terminate(slot, 'closed', { force: true, silent: true })
      throw error
    }
  }

  async function invoke(method: keyof AgentTerminalApiCalls, caller: Caller, args: unknown[]): Promise<AgentApiResult<unknown>> {
    try {
      qualify(caller)
      if (args.length !== 1) invalid()
      const r = requests[method](args[0])
      const wanted: AgentSessionTarget = r.target
      if (method === 'close') {
        // Needs no manager: the host slot is authoritative, and a late close is a no-op.
        const slot = slots.get(wanted.sessionId)
        if (slot && slot.target.generation === wanted.generation && slot.terminalId === r.terminalId) {
          if (slot.owner !== owner(caller)) throw new AgentOperationError('conflict')
          terminate(slot, 'closed')
        }
        return { ok: true, value: undefined }
      }
      let incarnation = incarnations.get(caller.owner)
      if (!incarnation) incarnations.set(caller.owner, incarnation = {})
      const manager = await deps.manager()
      if (incarnations.get(caller.owner) !== incarnation) throw new AgentOperationError('unavailable')
      qualify(caller); bind(manager)
      let value: unknown
      if (method === 'open') value = open(manager, caller, wanted, r.cols, r.rows)
      else if (method === 'attach') {
        active(manager, wanted)
        const slot = owned(manager, caller, wanted, r.terminalId)
        // Replaced before attaching, so output released by resume already carries the new token.
        slot.caller = caller; slot.detached = false; slot.token = deps.id()
        const snapshot = terminals!.attach(slot.key, r.terminalId, slot.owner)
        if (keys.get(slot.key) !== slot) throw new AgentOperationError('conflict')
        value = { ...describe(slot, snapshot), history: snapshot.history, seq: snapshot.seq }
      } else {
        manager.sessionBinding(wanted) // A stale generation is a conflict, not an empty result.
        const slot = manager.sessionMode(wanted) === 'active' ? slots.get(wanted.sessionId) : undefined
        value = null
        if (slot?.terminalId && slot.manager === manager && slot.target.generation === wanted.generation) {
          if (slot.owner !== owner(caller)) throw new AgentOperationError('conflict')
          const snapshot = terminals!.get(slot.key, slot.owner)
          if (snapshot) value = { ...describe(slot, snapshot), history: snapshot.history, seq: snapshot.seq }
        }
      }
      return { ok: true, value }
    } catch (error) {
      const known = error as { name?: unknown; code?: unknown }
      const code = known?.name === 'AgentOperationError' && codes.includes(known.code as AgentOperationErrorCode) ? known.code as AgentOperationErrorCode : 'unavailable'
      // Never forward native error text: it can contain local paths.
      return { ok: false, error: { code } }
    }
  }
  /** One-way input is synchronous end to end: there is no await in which its qualification could go stale. */
  function send(method: keyof AgentTerminalSendCalls, caller: Caller, args: unknown[]): void {
    let slot: Slot | undefined, r: any
    try {
      qualify(caller)
      if (args.length !== 1) invalid()
      r = requests[method](args[0])
      slot = slots.get(r.target.sessionId)
      if (!slot || slot.target.generation !== r.target.generation || slot.terminalId !== r.terminalId || slot.token !== r.attachmentToken || slot.detached || slot.caller.owner !== caller.owner) return
      active(slot.manager, slot.target)
    } catch { return }
    try {
      if (method === 'write') terminals!.write(slot.key, r.terminalId, slot.owner, r.data)
      else if (method === 'resize') terminals!.resize(slot.key, r.terminalId, slot.owner, r.cols, r.rows)
      else terminals!.ack(slot.key, r.terminalId, slot.owner, r.seq)
    } catch { if (keys.get(slot.key) === slot) deliver(slot, { type: 'error', message: 'unavailable' }) }
  }

  for (const method of Object.keys(AGENT_TERMINAL_CHANNELS) as Array<keyof AgentTerminalApiCalls>) deps.api.handle(AGENT_TERMINAL_CHANNELS[method], (caller, ...args) => invoke(method, caller, args), { remote: deps.remote?.channels.has(AGENT_TERMINAL_CHANNELS[method]) ?? false })
  for (const method of Object.keys(AGENT_TERMINAL_SENDS) as Array<keyof AgentTerminalSendCalls>) deps.api.on(AGENT_TERMINAL_SENDS[method], (caller, ...args) => send(method, caller, args), { remote: deps.remote?.channels.has(AGENT_TERMINAL_SENDS[method]) ?? false })

  return {
    /** Remote loss retains device grace but revokes its stream and token synchronously. */
    detach(connectionOwner: string): void {
      incarnations.delete(connectionOwner)
      for (const slot of keys.values()) if (slot.caller.owner === connectionOwner) {
        slot.detached = true; slot.token = deps.id()
        if (slot.terminalId) { try { terminals!.detach(slot.key, slot.terminalId, slot.owner) } catch {} }
      }
    },
    ownerGone(deviceOwner: string): void { for (const slot of [...keys.values()]) if (slot.owner === deviceOwner) terminate(slot, 'closed', { force: true, silent: true }) },
    /** The window is gone: its PTYs are killed immediately and nothing is sent to it. */
    release(owner: string): void {
      incarnations.delete(owner)
      for (const slot of [...keys.values()]) if (slot.caller.owner === owner) terminate(slot, 'closed', { force: true, silent: true })
    },
    close(): void {
      if (disposed) return
      disposed = true
      for (const slot of [...keys.values()]) terminate(slot, 'closed', { force: true, silent: true })
      incarnations.clear()
      for (const off of managers.values()) off()
      managers.clear()
      terminals?.closeAll() // Also flushes the bounded delayed kills of earlier closes.
    }
  }
}
