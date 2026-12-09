import { AsyncLocalStorage } from 'node:async_hooks'
import { AgentOperationError } from '../../shared/agent/types'

/** A single invocation, not a queue-item owner. Never persisted or accepted from renderer. */
export interface AgentOperationLease { assertCurrent(): void }
const invocation = new AsyncLocalStorage<AgentOperationLease>()
export function runAgentOperation<T>(lease: AgentOperationLease, action: () => T): T {
  lease.assertCurrent()
  return invocation.run(lease, action)
}
/** Called again at the actual native transport write, including async continuations. */
export function assertAgentOperation(): void { invocation.getStore()?.assertCurrent() }
/** Host-owned drains/automatic answers must obtain their own current session safety facts. */
export function runAgentBackground<T>(action: () => T): T { return invocation.exit(action) }
export function agentCallerLease(valid: () => void): AgentOperationLease {
  const parent = invocation.getStore()
  return { assertCurrent() { try { parent?.assertCurrent(); valid() } catch { throw new AgentOperationError('unavailable') } } }
}
