import { AgentOperationError } from '../../shared/agent/types'

export interface AgentStopResult<Q> { returnedQueue?: Q; acknowledged: boolean; error?: unknown }
export interface AgentStopSteps<Q> {
  /** Must synchronously deny execution/replies before any observer or await. */
  hold(): () => void
  pause(): void
  current(): boolean
  clearNativeQueue(): Promise<Q>
  cancelInteractions(): void
  abort(): Promise<unknown>
}
export interface AgentRecoverySteps<T> {
  /** Includes freezing the outbox; never automatically resumes it. */
  freeze(): void
  current(): boolean
  /** Release the writer AND drain its remaining output before replacement. */
  terminate(): Promise<void>
  retire(): void
  replace(): Promise<T>
  failed(error: unknown): void
}

/** Manager-owned lifecycle coordination. IDs and receipts are opaque, not Pi paths/RPC records.
 * Native health interpretation and actual transport operations remain in the adapter.
 */
export class AgentLifecycle {
  readonly checks = new Map<string, Promise<unknown>>()
  readonly recoveries = new Map<string, Promise<unknown>>()
  private closed = false
  close(): void { this.closed = true }
  private flight<T>(flights: Map<string, Promise<unknown>>, id: string, operation: () => T | Promise<T>): Promise<T> {
    const pending = flights.get(id)
    if (pending) return pending as Promise<T>
    if (this.closed) return Promise.reject(new AgentOperationError('unavailable'))
    let resolve!: (value: T) => void, reject!: (error: unknown) => void
    const request = new Promise<T>((yes, no) => { resolve = yes; reject = no })
    flights.set(id, request)
    const finish = () => { if (flights.get(id) === request) flights.delete(id) }
    // Register before calling injected code: synchronous notifications can re-enter.
    try { Promise.resolve(operation()).then(value => { finish(); resolve(value) }, error => { finish(); reject(error) }) }
    catch (error) { finish(); reject(error) }
    return request
  }
  check<T>(id: string, inspect: () => Promise<T>): Promise<T> { return this.flight(this.checks, id, inspect) }
  async stop<Q>(steps: AgentStopSteps<Q>): Promise<AgentStopResult<Q>> {
    if (this.closed) throw new AgentOperationError('unavailable')
    const release = steps.hold()
    let returnedQueue: Q | undefined, returned = false
    const current = () => !this.closed && steps.current()
    const stale = (): AgentStopResult<Q> => ({ ...(returned ? { returnedQueue } : {}), acknowledged: false, error: new AgentOperationError('unavailable') })
    try {
      steps.pause()
      if (!current()) return stale()
      try { returnedQueue = await steps.clearNativeQueue(); returned = true } catch { /* Abort is still best effort after a failed queue clear. */ }
      if (!current()) return stale()
      steps.cancelInteractions()
      if (!current()) return stale()
      try {
        await steps.abort()
        return current() ? { ...(returned ? { returnedQueue } : {}), acknowledged: true } : stale()
      } catch (error) { return { ...(returned ? { returnedQueue } : {}), acknowledged: false, error } }
    } finally { release() }
  }
  recover<T>(id: string, steps: AgentRecoverySteps<T>): Promise<T> {
    return this.flight(this.recoveries, id, () => {
      // The flight lock exists before freeze publishes anything.
      const current = () => { if (this.closed || !steps.current()) throw new AgentOperationError('unavailable') }
      this.checks.delete(id) // Detach the old generation's probe; its completion cannot erase a new lock.
      try { steps.freeze() } catch (error) { steps.failed(error); throw error }
      return Promise.resolve().then(async () => {
        current()
        await steps.terminate()
        current()
        steps.retire()
        current()
        return steps.replace()
      }).catch(error => { steps.failed(error); throw error })
    })
  }
}
