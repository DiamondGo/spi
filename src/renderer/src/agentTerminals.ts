// Standard Agent terminal controller. Everything goes through the injected client; no window globals,
// no legacy store. Prepared module: the production entry does not use it before the cutover.
import type { AgentApiResult, AgentSessionTarget } from '../../shared/agent/api'
import {
  AGENT_TERMINAL_INPUT_LIMIT,
  type AgentTerminalClient, type AgentTerminalEvent, type AgentTerminalInfo, type AgentTerminalLocalApi
} from '../../shared/agent/terminal'
import { AgentOperationError, type AgentOperationErrorCode } from '../../shared/agent/types'

/** Adapts the preload's agentTerminal API (result envelopes) to the positional, throwing client. */
export function createAgentTerminalClient(api: AgentTerminalLocalApi): AgentTerminalClient {
  async function unwrap<T>(result: Promise<AgentApiResult<T>>): Promise<T> {
    const value = await result
    if (!value.ok) throw new AgentOperationError(value.error.code)
    return value.value
  }
  return {
    open: (target, cols, rows) => unwrap(api.open({ target, cols, rows })),
    attach: (target, terminalId) => unwrap(api.attach({ target, terminalId })),
    get: target => unwrap(api.get({ target })),
    close: (target, terminalId) => unwrap(api.close({ target, terminalId })),
    write: (target, terminalId, attachmentToken, data) => api.write({ target, terminalId, attachmentToken, data }),
    resize: (target, terminalId, attachmentToken, cols, rows) => api.resize({ target, terminalId, attachmentToken, cols, rows }),
    acknowledge: (target, terminalId, attachmentToken, seq) => api.acknowledge({ target, terminalId, attachmentToken, seq }),
    onEvent: listener => api.onEvent(listener)
  }
}

export interface AgentTerminalView extends AgentTerminalInfo {
  hidden: boolean
  focusRequest: number
  /** Bumped by reattach(): connections of an older value are dead and the view must connect again. */
  attachment: number
}
/** All records are keyed by agentTerminalKey(target). */
export interface AgentTerminalState {
  terminals: Record<string, AgentTerminalView>
  opening: Record<string, boolean>
  errors: Record<string, AgentOperationErrorCode>
}
export interface AgentTerminalSink {
  /** Call done once the data was consumed; it releases the host's backpressure. */
  write(data: string, done: () => void): void
  /** History was replayed and input is now accepted. */
  ready?(): void
}
export interface AgentTerminalConnection {
  input(data: string): void
  resize(cols: number, rows: number): void
  dispose(): void
}
type DataEvent = Extract<AgentTerminalEvent, { type: 'data' }>
interface Link extends AgentTerminalConnection { receive(event: DataEvent): void }

export const agentTerminalKey = (target: AgentSessionTarget): string => `${target.sessionId}:${target.generation}`
const targetOf = (value: AgentSessionTarget): AgentSessionTarget => ({ sessionId: value.sessionId, generation: value.generation })
const errorCode = (error: unknown): AgentOperationErrorCode => error instanceof AgentOperationError ? error.code : 'unavailable'
const inert: AgentTerminalConnection = { input() {}, resize() {}, dispose() {} }
const INPUT_CHUNK = Math.min(16 * 1024, AGENT_TERMINAL_INPUT_LIMIT)
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) return record
  const next = { ...record }; delete next[key]; return next
}

export function createAgentTerminalController(client: AgentTerminalClient) {
  let state: AgentTerminalState = { terminals: {}, opening: {}, errors: {} }
  let disposed = false
  const listeners = new Set<() => void>()
  const flights = new Map<string, Promise<void>>()
  const links = new Map<string, Link>()
  /** Terminals that ended, possibly before their open call returned. */
  const ended = new Map<string, Extract<AgentTerminalEvent, { type: 'exit' }>['reason']>()

  function update(patch: Partial<AgentTerminalState>): void {
    if (disposed) return
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }
  function put(key: string, view: AgentTerminalView): void { update({ terminals: { ...state.terminals, [key]: view } }) }
  function fail(key: string, code: AgentOperationErrorCode): void { update({ errors: { ...state.errors, [key]: code } }) }
  function drop(key: string): void {
    links.get(key)?.dispose()
    update({ terminals: without(state.terminals, key), errors: without(state.errors, key) })
  }
  const off = client.onEvent(event => {
    if (disposed) return
    const key = agentTerminalKey(event), view = state.terminals[key]
    if (event.type === 'exit') {
      ended.set(event.terminalId, event.reason)
      if (ended.size > 100) ended.delete(ended.keys().next().value!)
      // Never reopens: after recovery a new PTY exists only if the user asks for one.
      if (view?.terminalId === event.terminalId) drop(key)
    } else if (view?.terminalId !== event.terminalId) return
    else if (event.type === 'error') fail(key, event.message)
    else links.get(key)?.receive(event)
  })

  /** Explicit user action only. Shows an existing (possibly hidden) terminal without asking the host. */
  function open(target: AgentSessionTarget, cols = 80, rows = 12): Promise<void> {
    if (disposed) return Promise.resolve()
    const wanted = targetOf(target), key = agentTerminalKey(wanted), view = state.terminals[key]
    if (view) { put(key, { ...view, hidden: false, focusRequest: view.focusRequest + 1 }); return Promise.resolve() }
    const pending = flights.get(key)
    if (pending) return pending
    let settle!: () => void
    const flight = new Promise<void>(resolve => { settle = resolve })
    flights.set(key, flight)
    update({ opening: { ...state.opening, [key]: true }, errors: without(state.errors, key) })
    const current = () => !disposed && flights.get(key) === flight
    void (async () => {
      try {
        const info = await client.open(wanted, cols, rows)
        if (!current()) {
          // Invalidated while opening. Do not close a terminal that a newer request may be sharing.
          if (!disposed && !flights.has(key) && !state.terminals[key]) void client.close(wanted, info.terminalId).catch(() => {})
          return
        }
        if (agentTerminalKey(info) !== key) throw new AgentOperationError('conflict')
        const reason = ended.get(info.terminalId)
        if (reason === 'exit') throw new AgentOperationError('unavailable')
        if (!reason) put(key, { ...info, hidden: false, focusRequest: 1, attachment: 1 })
      } catch (error) {
        if (current()) fail(key, errorCode(error))
      } finally {
        if (flights.get(key) === flight) { flights.delete(key); update({ opening: without(state.opening, key) }) }
        settle()
      }
    })()
    return flight
  }
  /** Hiding keeps the view mounted, so the PTY, its output and ACKs continue. */
  function hide(target: AgentSessionTarget): void {
    const key = agentTerminalKey(target), view = state.terminals[key]
    if (view && !view.hidden) put(key, { ...view, hidden: true })
  }
  function toggle(target: AgentSessionTarget): Promise<void> {
    const view = state.terminals[agentTerminalKey(target)]
    if (view && !view.hidden) { hide(target); return Promise.resolve() }
    return open(target)
  }
  async function close(target: AgentSessionTarget): Promise<void> {
    const key = agentTerminalKey(target), view = state.terminals[key]
    if (!view) return
    try {
      await client.close(targetOf(view), view.terminalId)
      if (state.terminals[key]?.terminalId === view.terminalId) drop(key)
    } catch (error) { if (state.terminals[key]?.terminalId === view.terminalId) fail(key, errorCode(error)) }
  }
  /**
   * Call synchronously when a target stops being usable (recovery start, binding replaced, session closed).
   * It only forgets local state and cancels a pending open; the host closes the PTY itself.
   */
  function invalidate(target: AgentSessionTarget): void {
    const key = agentTerminalKey(target)
    flights.delete(key)
    update({ opening: without(state.opening, key) })
    drop(key)
  }
  /** After a reconnect: read-only check, then mounted views attach again. Never opens a terminal. */
  async function reattach(): Promise<void> {
    for (const [key, view] of Object.entries(state.terminals)) {
      let live: Awaited<ReturnType<AgentTerminalClient['get']>>
      try { live = await client.get(targetOf(view)) }
      catch (error) { if (errorCode(error) !== 'conflict') continue; live = null }
      const current = state.terminals[key]
      if (disposed || !current || current.terminalId !== view.terminalId) continue
      if (!live || live.terminalId !== view.terminalId || agentTerminalKey(live) !== key) { drop(key); continue }
      links.get(key)?.dispose()
      put(key, { ...current, attachmentToken: live.attachmentToken, attachment: current.attachment + 1, cols: live.cols, rows: live.rows })
    }
  }
  /** Binds one mounted view to its PTY. A newer connection, reattach or invalidation disables it. */
  function connect(target: AgentSessionTarget, sink: AgentTerminalSink): AgentTerminalConnection {
    const wanted = targetOf(target), key = agentTerminalKey(wanted), view = state.terminals[key]
    if (disposed || !view) return inert
    links.get(key)?.dispose()
    const { terminalId, attachment } = view
    let dead = false, ready = false, token = '', seq = 0
    let size: [number, number] | undefined
    const queued: DataEvent[] = []
    const live = () => {
      const current = state.terminals[key]
      return !dead && !disposed && current?.terminalId === terminalId && current.attachment === attachment
    }
    const acknowledge = (value: number) => { if (live()) client.acknowledge(wanted, terminalId, token, value) }
    const consume = (event: DataEvent) => {
      if (!live() || event.attachmentToken !== token) return
      if (event.seq <= seq) { acknowledge(event.seq); return }
      seq = event.seq
      sink.write(event.data, () => acknowledge(event.seq))
    }
    const link: Link = {
      receive(event) {
        if (!live() || event.terminalId !== terminalId) return
        if (ready) consume(event)
        else { queued.push(event); if (queued.length > 64) queued.shift() }
      },
      input(data) {
        if (!ready) return
        for (let offset = 0; offset < data.length && live();) {
          let end = Math.min(data.length, offset + INPUT_CHUNK)
          const last = data.charCodeAt(end - 1)
          if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--
          client.write(wanted, terminalId, token, data.slice(offset, end))
          offset = end
        }
      },
      resize(cols, rows) {
        size = [cols, rows]
        if (ready && live()) client.resize(wanted, terminalId, token, cols, rows)
      },
      dispose() {
        dead = true; queued.length = 0
        if (links.get(key) === link) links.delete(key)
      }
    }
    links.set(key, link)
    void (async () => {
      try {
        const snapshot = await client.attach(wanted, terminalId)
        if (!live()) return
        if (snapshot.terminalId !== terminalId || agentTerminalKey(snapshot) !== key) throw new AgentOperationError('conflict')
        token = snapshot.attachmentToken; seq = snapshot.seq
        const initialized = () => {
          if (!live()) return
          ready = true
          for (const event of queued.splice(0)) consume(event)
          if (size) link.resize(...size)
          sink.ready?.()
        }
        if (snapshot.history) sink.write(snapshot.history, initialized)
        else initialized()
      } catch (error) { if (live()) fail(key, errorCode(error)) }
    })()
    return link
  }
  return {
    getState: (): AgentTerminalState => state,
    subscribe(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener) } },
    open, hide, toggle, close, invalidate, reattach, connect,
    clearError(target: AgentSessionTarget): void { update({ errors: without(state.errors, agentTerminalKey(target)) }) },
    /** Detaches the window state only; host PTYs are left to the window release. */
    dispose(): void {
      if (disposed) return
      for (const link of [...links.values()]) link.dispose()
      disposed = true; off(); flights.clear(); listeners.clear()
    }
  }
}
export type AgentTerminalController = ReturnType<typeof createAgentTerminalController>
