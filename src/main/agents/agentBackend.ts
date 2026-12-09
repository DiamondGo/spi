import { AgentOperationError } from '../../shared/agent/types'
import type { AgentBackendSnapshot, AgentBackendEvent } from '../../shared/agent/events'
import type { AgentInteractionAnswer } from '../../shared/agent/interactions'
import type { AgentBackendId, AgentCapabilities, AgentCapability, AgentCancellationResult, AgentContextUsage, AgentImage, AgentModelDescriptor, AgentOptionValue, AgentPersistentReference, AgentProfileId, AgentSessionIdentity } from '../../shared/agent/types'

export interface AgentBackendProfile { id: AgentProfileId; label: string }
export type AgentBackendAvailability = { status: 'available'; version?: string } | { status: 'unavailable' | 'unknown'; reason: string }
export interface AgentBackendSubmission { id: string; text: string; images: readonly AgentImage[] }
export interface AgentBackendSubmissionResult { disposition: 'started' | 'queued' | 'handled'; taskId?: string }
export interface AgentBackendCommand { id: string; label: string; description?: string }
export interface AgentHistoryEntry { reference: AgentPersistentReference; label?: string; cwd?: string; updatedAt?: number }

export interface AgentBackendSessionContext {
  identity: AgentSessionIdentity
  cwd: string
  /** The manager captures runtime/generation in this callback; stale owners cannot choose a generation.
   * Adapters validateAgentInteraction before storing/emitting interactions; the manager must revalidate
   * ingress/snapshots and again before a manual/automatic answer, without trusting native action labels.
   */
  emit(event: AgentBackendEvent): void
}
export interface AgentBackendOptionalOperations {
  models?: { list(): Promise<readonly AgentModelDescriptor[]>; select(key: string): Promise<void> }
  options?: { set(id: string, value: AgentOptionValue): Promise<void> }
  steering?: { submit(message: AgentBackendSubmission): Promise<AgentBackendSubmissionResult> }
  followUp?: { submit(message: AgentBackendSubmission): Promise<AgentBackendSubmissionResult> }
  commands?: { list(): Promise<readonly AgentBackendCommand[]>; invoke(id: string, argumentsText: string): Promise<AgentBackendSubmissionResult> }
  contextUsage?: { get(): Promise<AgentContextUsage | null> }
  compaction?: { compact(instructions?: string): Promise<void> }
  naming?: { suggest(language: string): Promise<string> }
}
/** Operations are semantic, not an arbitrary command/RPC tunnel. Native APIs stay in the adapter. */
export interface AgentBackendSession {
  readonly identity: AgentSessionIdentity
  readonly capabilities: AgentCapabilities
  readonly operations: AgentBackendOptionalOperations
  /** Pure bound-writer identity/lifetime check. No RPC/probe or caller-selected native generation. */
  validateOwner(): void
  getSnapshot(): Promise<AgentBackendSnapshot>
  submit(message: AgentBackendSubmission): Promise<AgentBackendSubmissionResult>
  /** Returned native queue content is an independent, one-call receipt, not confirmation of task stop. */
  cancel(): Promise<AgentCancellationResult>
  answer(interactionId: string, answer: AgentInteractionAnswer): Promise<void>
  /** Must release the native writer before resolving; recovery must never create a second writer. */
  dispose(): Promise<void>
}
export interface AgentHistoryQuery { cwd?: string; limit?: number }
export interface AgentCatalogMutation {
  readonly reference: AgentPersistentReference
  rename(name: string): Promise<void>
  delete(): Promise<void>
}
export interface AgentBackendCatalog {
  /** Backend owns one file mutation lease throughout host bookkeeping and native mutation. */
  mutate?<T>(reference: AgentPersistentReference, action: (mutation: AgentCatalogMutation) => Promise<T>): Promise<T>
  list(profileId: AgentProfileId, query?: AgentHistoryQuery): Promise<readonly AgentHistoryEntry[]>
  /** Canonicalize an opaque saved reference without opening a session; only its owner interprets aliases. */
  resolve?(reference: AgentPersistentReference): Promise<AgentPersistentReference>
  rename?(reference: AgentPersistentReference, name: string): Promise<void>
  delete?(reference: AgentPersistentReference): Promise<void>
}
export interface AgentBackendManagement {
  checkHealth(): Promise<import('../../shared/agent/types').AgentTransportHealth>
  /** Call committed synchronously after native protective freeze, before destructive teardown. */
  recover(context: AgentBackendSessionContext, committed: () => void): Promise<AgentBackendBinding>
  rename(name: string): Promise<void>
  close(): Promise<void>
}
export interface AgentBackendBinding { session: AgentBackendSession; management: AgentBackendManagement }
export interface AgentBackendDefinition {
  readonly agentBackendId: AgentBackendId
  readonly label: string
  readonly profiles: readonly AgentBackendProfile[]
  readonly capabilities: AgentCapabilities
  /** Pure ownership observation, including starting/exited retained writers; no discovery/probes. */
  ownsSession?(sessionId: string): boolean
  ownedSessionIds?(): readonly string[]
  readonly executionProtection?: import('./executionCapabilities').AgentProtectionRequirement
  executionContext?(sessionId: string): { context: import('./executionCapabilities').AgentCapabilityContext; read: import('./agentSafety').AgentExecutionFactsReader }
  ownerForReference?(reference: AgentPersistentReference): Promise<string | undefined>
  resolveOpenReference?(reference: AgentPersistentReference, cwd: string): Promise<AgentPersistentReference>
  /** Managed creation keeps cleanup/recovery ownership independently of the active execution handle. */
  createBinding?(context: AgentBackendSessionContext): Promise<AgentBackendBinding>
  readonly catalog?: AgentBackendCatalog
  /** Static, code-owned verified API scopes; never taken from an IPC caller/native request. */
  readonly operationScopes?: Partial<Record<keyof AgentCapabilities['core'] | keyof AgentCapabilities['optional'], string>>
  /** Observational discovery only: no task, login, install or settings modification. */
  detect(): Promise<AgentBackendAvailability>
  createSession(context: AgentBackendSessionContext): Promise<AgentBackendSession>
}
/** Check current capabilities AND the operation. Partial support needs an explicitly verified scope. */
export function requireAgentOperation<T>(capability: AgentCapability, operation: T | undefined, scope?: string): T {
  if (capability.level === 'unsupported' || capability.level === 'unknown' || operation === undefined ||
    (capability.level === 'partial' && scope === undefined) || (scope !== undefined && !capability.scope.includes(scope))) throw new AgentOperationError('unsupported')
  return operation
}
