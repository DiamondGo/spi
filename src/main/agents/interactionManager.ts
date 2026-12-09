import { AgentOperationError } from '../../shared/agent/types'
import type { AgentInteractionResolution } from '../../shared/agent/interactions'
export type InteractionResolution = AgentInteractionResolution['resolution']
export interface InteractionClock {
  now(): number
  schedule(callback: () => void, delay: number): () => void
}
const clock: InteractionClock = {
  now: () => performance.now(),
  schedule(callback, delay) { const timer = setTimeout(callback, delay); timer.unref?.(); return () => clearTimeout(timer) }
}
export interface InteractionDependencies<Request extends { id: string }, Answer> {
  /** Standard hosts use the shared validators; adapters retain their native validation privately. */
  validateRequest(request: Request): void
  validateAnswer(request: Request, answer: Answer): void
  canAnswer(sessionId: string, owner?: object): boolean
  automatic(sessionId: string, request: Request, owner?: object): Answer | null
  cancellation(): Answer
  isCancellation(answer: Answer): boolean
  /** Synchronous first-write closure only. null is known not-written: preserve inquiry/timer.
   * No admission callback after consumption; asynchronous write adapters need an explicit receipt contract.
   */
  prepare(sessionId: string, request: Request, answer: Answer, owner: object | undefined, automatic: boolean): (() => void) | null
  publish(sessionId: string, request: Request): void
  resolved(sessionId: string, request: Request, result: { id: string; resolution: InteractionResolution }): void
  clock?: InteractionClock
}
export interface InteractionTiming { timeoutMs?: number; automaticForMs?: number }
export interface InteractionOwner { closeAll(): void; hasPending(sessionId: string): boolean }
export interface InteractionFactory {
  createInteractions<R extends { id: string }, A>(backendId: string, deps: InteractionDependencies<R, A>): InteractionManager<R, A>
}
interface Pending<R> {
  request: R
  /** Opaque runtime/generation lease, never part of a request, snapshot or resolution. */
  owner?: object
  deadline?: number
  autoDeadline?: number
  timer?: () => void
  preparing?: boolean
  cancelResolution?: 'cancelled' | 'expired'
}
/** Transport-neutral, instance-owned single-use arbitration. No import/create clock or timer calls.
 * Request/answer type parameters are PRIVATE host payloads, not an IPC/native command tunnel.
 * All state lives here; adapters may translate but must not maintain another pending/recent map.
 */
export class InteractionManager<R extends { id: string }, A> implements InteractionOwner {
  private readonly pending = new Map<string, Map<string, Pending<R>>>()
  private readonly recent = new Map<string, Set<string>>()
  private closed = false
  private readonly clock: InteractionClock
  constructor(private readonly deps: InteractionDependencies<R, A>) { this.clock = deps.clock ?? clock }
  receive(sessionId: string, request: R, owner?: object, timing: InteractionTiming = {}): boolean {
    if (this.closed) return false
    if (typeof request.id !== 'string' || !request.id || request.id.length > 256) throw new AgentOperationError('invalid-request')
    for (const value of [timing.timeoutMs, timing.automaticForMs]) if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new AgentOperationError('invalid-request')
    this.deps.validateRequest(request)
    const id = request.id, entries = this.pending.get(sessionId) ?? new Map<string, Pending<R>>()
    if (entries.has(id) || this.recent.get(sessionId)?.has(id)) return false
    const p: Pending<R> = { request: structuredClone(request), owner }
    const now = this.clock.now()
    if (this.closed) return false
    if (timing.timeoutMs !== undefined) p.deadline = now + Math.min(timing.timeoutMs, 2147483647)
    if (timing.automaticForMs !== undefined) p.autoDeadline = now + timing.automaticForMs
    this.pending.set(sessionId, entries); entries.set(id, p)
    if (timing.timeoutMs !== undefined) p.timer = this.clock.schedule(() => this.finish(sessionId, id, p, this.deps.cancellation(), 'expired'), Math.min(timing.timeoutMs, 2147483647))
    if (entries.size > 128) this.finish(sessionId, id, p, this.deps.cancellation(), 'cancelled')
    else if (this.expired(p)) this.finish(sessionId, id, p, this.deps.cancellation(), 'expired')
    else if (!this.automatic(sessionId, id, p) && this.pending.get(sessionId)?.get(id) === p) {
      try { this.deps.publish(sessionId, structuredClone(p.request)) } catch { /* Observers cannot alter ownership. */ }
    }
    return true
  }
  hasPending(sessionId: string): boolean { return !!this.pending.get(sessionId)?.size }
  pendingRequests(sessionId: string): R[] { return [...(this.pending.get(sessionId)?.values() ?? [])].map(p => structuredClone(p.request)) }
  refresh(): void { if (!this.closed) for (const [sessionId, entries] of [...this.pending]) for (const [id, p] of [...entries]) this.automatic(sessionId, id, p) }
  private expired(p: Pending<R>): boolean { return p.deadline !== undefined && p.deadline <= this.clock.now() }
  private automatic(sessionId: string, id: string, p: Pending<R>): boolean {
    if (this.closed || p.preparing || p.autoDeadline !== undefined && p.autoDeadline <= this.clock.now()) return false
    let answer: A | null
    try { answer = this.deps.automatic(sessionId, structuredClone(p.request), p.owner) } catch { return false }
    if (answer === null) return false
    if (p.autoDeadline !== undefined && p.autoDeadline <= this.clock.now()) return false
    if (this.expired(p)) return this.finish(sessionId, id, p, this.deps.cancellation(), 'expired')
    try { this.deps.validateAnswer(p.request, answer) } catch { return false }
    return this.finish(sessionId, id, p, answer, 'auto-allow-once')
  }
  answer(sessionId: string, id: string, answer: A): void {
    const p = this.pending.get(sessionId)?.get(id)
    if (this.closed || !p || p.preparing) throw new AgentOperationError('conflict')
    if (!this.deps.canAnswer(sessionId, p.owner)) throw new AgentOperationError('unavailable')
    if (this.expired(p)) { this.finish(sessionId, id, p, this.deps.cancellation(), 'expired'); throw new AgentOperationError('conflict') }
    this.deps.validateAnswer(p.request, answer)
    if (!this.finish(sessionId, id, p, answer, this.deps.isCancellation(answer) ? 'cancelled' : 'manual', true)) throw new AgentOperationError('unavailable')
  }
  cancel(sessionId: string): void { for (const [id, p] of [...(this.pending.get(sessionId) ?? [])]) this.finish(sessionId, id, p, this.deps.cancellation(), 'cancelled') }
  forget(sessionId: string): void {
    for (const p of this.pending.get(sessionId)?.values() ?? []) p.timer?.()
    this.pending.delete(sessionId); this.recent.delete(sessionId)
  }
  closeAll(): void {
    if (this.closed) return
    this.closed = true
    for (const id of [...this.pending.keys()]) { this.cancel(id); this.forget(id) }
    this.recent.clear()
  }
  private finish(sessionId: string, id: string, p: Pending<R>, answer: A, resolution: InteractionResolution, rethrow = false): boolean {
    const entries = this.pending.get(sessionId)
    if (entries?.get(id) !== p) return false
    if (p.preparing) {
      if (this.deps.isCancellation(answer) && (resolution === 'cancelled' || resolution === 'expired')) {
        if (!p.cancelResolution || resolution === 'expired') p.cancelResolution = resolution
      }
      return false
    }
    const current = () => this.pending.get(sessionId) === entries && entries.get(id) === p
    const requested = resolution
    let write: (() => void) | null = null, failed = false
    p.preparing = true
    try {
      write = this.deps.prepare(sessionId, structuredClone(p.request), answer, p.owner, resolution === 'auto-allow-once')
      if (!current()) return false
      const cancellation = p.cancelResolution ?? (this.expired(p) ? 'expired' : undefined)
      if (cancellation && !this.deps.isCancellation(answer)) {
        answer = this.deps.cancellation(); resolution = cancellation
        write = this.deps.prepare(sessionId, structuredClone(p.request), answer, p.owner, false)
      }
    } catch { failed = true }
    finally { p.preparing = false }
    if (!current() || !failed && write === null) return false
    if (!failed && resolution === 'auto-allow-once' && p.autoDeadline !== undefined && p.autoDeadline <= this.clock.now()) return false
    entries.delete(id); if (!entries.size) this.pending.delete(sessionId)
    p.timer?.()
    const recent = this.recent.get(sessionId) ?? new Set<string>(); recent.add(id)
    if (recent.size > 2048) recent.delete(recent.values().next().value!)
    this.recent.set(sessionId, recent)
    if (!failed) try {
      const result: unknown = write!()
      // TypeScript permits async functions in void-returning slots. Do not misreport such a
      // misconfigured adapter as delivered or leave its eventual rejection unobserved.
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') { void Promise.resolve(result).catch(() => {}); failed = true }
    } catch { failed = true }
    try { this.deps.resolved(sessionId, structuredClone(p.request), { id, resolution: failed ? 'failed' : resolution }) } catch { /* No replay or raw error leakage from observers. */ }
    if (failed && rethrow) throw new AgentOperationError('delivery-uncertain')
    if (rethrow && requested === 'manual' && resolution !== 'manual') throw new AgentOperationError('conflict')
    return true
  }
}
