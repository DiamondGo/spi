import { compactionInstructions } from '../../shared/agent/compaction'
import { agentOperationPolicies, type AgentCompactionFacts, type AgentOperationDecision } from './agentOperationPolicies'

export type AgentCompactionFailure = 'conflict' | 'unavailable' | 'busy' | 'no-model'
export class AgentCompactionError extends Error {
  constructor(readonly reason: AgentCompactionFailure) { super('Agent compaction ' + reason); this.name = 'AgentCompactionError' }
}
export interface AgentCompactionSteps<S, H> {
  /** Pure owner/generation + lifecycle check, not a fresh UI callback. */
  current(): boolean
  /** Re-evaluate execution protection BEFORE taking the final facts snapshot. */
  assertExecution(): void
  /** Pure snapshot AFTER assertExecution's injected callbacks. compacting describes OTHER/native
   * compaction, excluding this reservation; reuse its last UI observation, do not invoke UI again.
   */
  facts(): AgentCompactionFacts
  block(): void
  state(): Promise<S>
  inspect(state: S): { busy: boolean; hasModel: boolean }
  compact(instructions: string | undefined): Promise<unknown>
  history(): Promise<H>
  publish(state: S, history: H): void
  /** Wake only; never Resume or overwrite paused work/drafts/attachments. */
  wake(): void
  failure?(reason: AgentCompactionFailure): Error
}
interface Reservation { instructions: string | undefined; promise: Promise<void> }

/** Manager-owned manual compaction. No native handles, commands, model/provider DTOs or I/O.
 * Adapters supply observational reads, native execution and private result/error conversion.
 */
export class AgentCompaction {
  private readonly reservations = new Map<string, Reservation>()
  private closed = false
  constructor(private readonly admission: (facts: AgentCompactionFacts) => AgentOperationDecision = agentOperationPolicies.canStartCompaction) {}
  has(id: string): boolean { return this.reservations.has(id) }
  /** Native owner retirement. Late completions can neither delete a replacement lock nor wake it. */
  forget(id: string): void { this.reservations.delete(id) }
  close(): void { this.closed = true }
  run<S, H>(id: string, value: unknown, steps: AgentCompactionSteps<S, H>): Promise<void> {
    let instructions: string | undefined
    try { instructions = compactionInstructions(value) } catch (error) { return Promise.reject(error) }
    const failure = (reason: AgentCompactionFailure) => steps.failure?.(reason) ?? new AgentCompactionError(reason)
    const pending = this.reservations.get(id)
    if (pending) return pending.instructions === instructions ? pending.promise : Promise.reject(failure('conflict'))
    if (this.closed) return Promise.reject(failure('unavailable'))
    let resolve!: () => void, reject!: (error: unknown) => void
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    const reservation = { instructions, promise }
    this.reservations.set(id, reservation)
    const owns = () => this.reservations.get(id) === reservation
    const current = () => !this.closed && owns() && steps.current()
    const assertCurrent = () => { if (!current()) throw failure('unavailable') }
    const admit = (initial: boolean) => {
      assertCurrent()
      steps.assertExecution()
      const facts = steps.facts()
      assertCurrent() // Injected safety/UI readers may re-enter or retire this reservation.
      const decision = this.admission(initial ? facts : { ...facts, hasPendingMessages: false })
      assertCurrent()
      if (!decision.allowed) throw failure(decision.reason)
    }
    let blocked = false
    const finish = (failed: boolean, error?: unknown) => {
      const owned = owns()
      if (owned) this.reservations.delete(id)
      // Delete before waking, but never wake another generation or a newer reservation.
      if (owned && blocked && !this.closed) {
        try { if (steps.current() && !this.has(id)) steps.wake() }
        catch (cleanupError) { if (!failed) { failed = true; error = cleanupError } }
      }
      if (failed) reject(error); else resolve()
    }
    try {
      // Register BEFORE all injected callbacks. Reentrant identical calls share this Promise.
      admit(true)
      blocked = true; steps.block(); assertCurrent()
      void (async () => {
        const state = await steps.state()
        admit(false)
        const status = steps.inspect(state)
        assertCurrent()
        if (status.busy) throw failure('busy')
        if (!status.hasModel) throw failure('no-model')
        await steps.compact(instructions)
        assertCurrent()
        // Wrap reads separately so a synchronous retirement/throw in one cannot leak the other.
        const [nextState, history] = await Promise.all([
          (async () => { assertCurrent(); return steps.state() })(),
          (async () => { assertCurrent(); return steps.history() })()
        ])
        assertCurrent()
        steps.publish(nextState, history)
      })().then(() => finish(false), error => finish(true, error))
    } catch (error) { finish(true, error) }
    return promise
  }
}
