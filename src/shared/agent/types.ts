// Agent-neutral DTOs. No Pi/provider/transport DTOs or runtime dependencies belong here.
export type AgentBackendId = string
export type AgentProfileId = string
export type AgentSessionId = string
// One rule for registration and persistence, so a usable backend/profile is always storable.
export function isAgentBackendId(value: unknown): value is AgentBackendId { return typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) }
/** Profile IDs are opaque values chosen by the backend, never object keys: any non-empty string. */
export function isAgentProfileId(value: unknown): value is AgentProfileId { return typeof value === 'string' && value.length > 0 }

export interface AgentPersistentReference {
  agentBackendId: AgentBackendId
  profileId: AgentProfileId
  /** Opaque to the GUI and manager; only the owning backend may interpret it. */
  locator: string
}
export interface AgentSessionIdentity {
  sessionId: AgentSessionId
  agentBackendId: AgentBackendId
  profileId: AgentProfileId
  /** Absent until a new session has a durable native identity. cwd is never that identity. */
  reference?: AgentPersistentReference
}
export type AgentHost = { kind: 'local' } | { kind: 'remote'; hostId: string }
export interface AgentSessionAddress { host: AgentHost; sessionId: AgentSessionId }

export type AgentCapabilityLevel = 'supported' | 'partial' | 'unsupported' | 'unknown'
export interface AgentCapabilityEvidence {
  kind: 'native-api' | 'contract-test' | 'integration-test' | 'manual-check'
  /** Documentation/test identifier, not user content, credentials or a command body. */
  reference: string
}
export interface AgentCapability {
  level: AgentCapabilityLevel
  /** Explicit verified formats/actions/hooks; partial support is usable only within this scope. */
  scope: readonly string[]
  evidence: readonly AgentCapabilityEvidence[]
  reason?: string
}
/** historyDelete scope: removes sPi tabs/pins/layout references and closes the live session; native history is kept. */
export const AGENT_HISTORY_FORGET_SCOPE = 'spi.forget-references'
/** historyDelete scope: the backend deletes its own history immediately, without a recoverable trash. */
export const AGENT_HISTORY_PERMANENT_DELETE_SCOPE = 'native.permanent-delete'
export interface AgentCapabilities {
  core: {
    submit: AgentCapability
    cancel: AgentCapability & { confirmation: 'request-only' | 'task-settled' | 'unknown' }
    interactions: AgentCapability
    snapshots: AgentCapability
  }
  optional: {
    images: AgentCapability
    models: AgentCapability
    options: AgentCapability
    history: AgentCapability
    steering: AgentCapability
    followUp: AgentCapability
    nativeQueue: AgentCapability
    returnQueuedMessagesOnCancel: AgentCapability
    commands: AgentCapability
    contextUsage: AgentCapability
    compaction: AgentCapability
    naming: AgentCapability
    recovery: AgentCapability
    historyRename: AgentCapability
    historyDelete: AgentCapability
    fileChanges: AgentCapability
  }
  safety: {
    oneShotApproval: AgentCapability
    preExecutionGate: AgentCapability & { hooks: readonly ('tool-call' | 'user-bash' | 'approval-required')[] }
    gateWhenNotReady: AgentCapability
    gateWithoutLiveUi: AgentCapability
    gateWhileStopped: AgentCapability
    gateDuringTransitions: AgentCapability
  }
}
export interface AgentModelDescriptor {
  /** Opaque key: it need not contain a provider or match a model ID. */
  key: string
  label: string
  description?: string
}
export interface AgentOptionChoice { id: string; label: string }
export type AgentOptionDescriptor = {
  id: string; label: string; description?: string; editable: boolean; unavailableReason?: string
} & (
  | { kind: 'choice'; choices: readonly AgentOptionChoice[]; value?: string }
  | { kind: 'boolean'; value?: boolean }
  | { kind: 'text'; value?: string; multiline?: boolean }
  // Unknown native options are display-only, never guessed editable controls.
  | { kind: 'unknown'; editable: false; displayValue?: string }
)
export type AgentOptionValue = string | boolean
export interface AgentContextUsage { tokens: number | null; contextWindow: number; percent: number | null }

export type AgentLifecycle = 'opening' | 'open' | 'closing' | 'deleting' | 'recovering' | 'closed'
export type AgentExecutionPhase = 'idle' | 'running' | 'waiting-approval' | 'waiting-feedback' | 'stopping'
export type AgentTaskState =
  | { id: string; status: 'active' }
  | { id: string; status: 'settled'; outcome: 'completed' | 'failed' | 'cancelled' | 'unknown' }
export interface AgentTransportHealth {
  status: 'connecting' | 'healthy' | 'unresponsive' | 'exited' | 'recovering'
  checkedAt?: number
  stalled?: boolean
}
/** Orthogonal to execution/task state: native auto-compaction can occur inside an active task. */
export type AgentCompactionState =
  | { status: 'idle' | 'unknown' }
  | { status: 'compacting'; trigger: 'manual' | 'automatic' | 'unknown' }
export interface AgentBackendState {
  ready: boolean
  execution: AgentExecutionPhase
  compaction: AgentCompactionState
  /** Absent means unavailable/unknown, not an authoritatively empty native queue. */
  nativeQueue?: AgentNativeQueueSnapshot
  task?: AgentTaskState
  transport: AgentTransportHealth
  selectedModelKey?: string
  displayName?: string
  /** Observed native retry progress, independent of task settlement; no provider error text. */
  retry?: { kind: 'model' | 'summary'; status: 'waiting' | 'running'; attempt?: number; maxAttempts?: number }
  options: readonly AgentOptionDescriptor[]
  contextUsage?: AgentContextUsage | null
}
export interface AgentSessionState extends AgentBackendState { lifecycle: AgentLifecycle }

export interface AgentImage { mimeType: string; data: string }
export interface AgentMessageSubmission { clientId: string; text: string; images?: readonly AgentImage[]; priority?: boolean }
export interface AgentPendingMessage {
  id: string; revision: number; text: string; images: readonly AgentImage[]; priority: boolean
  status: 'pending' | 'editing' | 'dispatching' | 'failed'
  /** A safe, classified error only; not a native provider response. */
  error?: string
}
/** GUI-owned editable outbox, never the backend's already accepted queue. */
export interface AgentQueueSnapshot { version: number; paused: boolean; items: readonly AgentPendingMessage[] }
export interface AgentNativeQueuedMessage {
  /** Only set when the backend supplies a stable ID; never deduplicate repeated text. */
  readonly id?: string
  readonly kind: 'steer' | 'follow-up' | 'other'
  readonly text: string
  /** Only actual backend content. A text-only native response does not imply returned images. */
  readonly images?: readonly AgentImage[]
}
/** Read-only native queue view; ordering and duplicates are significant. It grants no edit/retry operation. */
export interface AgentNativeQueueSnapshot { readonly items: readonly AgentNativeQueuedMessage[] }

export interface AgentExecutionFacts {
  generation: number
  lifecycle: AgentLifecycle
  health: AgentTransportHealth['status'] | undefined
  ready: boolean
  liveUi: boolean
  stopping: boolean
  held: boolean
  retired: boolean
  exited: boolean
}
export type AgentGateDecision =
  | { allowed: true }
  | { allowed: false; reason: 'not-ready' | 'no-live-ui' | 'transition' | 'unhealthy' | 'stopped' | 'stale-runtime' | 'invalid-request' | 'unknown-safety' | 'confirmation-required' | 'automation-disabled' | 'unsupported' }
/** In-memory, generation-scoped informed consent. It must never be persisted as backend permission. */
export interface AgentUnprotectedExecutionAcknowledgement { sessionId: string; generation: number; scope: 'unprotected-execution' }
export type AgentCancellationResult = (
  | { status: 'requested'; taskId?: string }
  | { status: 'confirmed'; taskId?: string }
  | { status: 'unconfirmed'; taskId?: string }
) & {
  /** Only content actually removed and returned by the backend in this call, never copied from a prior snapshot.
   * Absent means no return confirmation; [] means confirmed no returned content. Neither confirms task stop.
   * This one-call receipt must not be replayed through snapshots/resync or automatically resubmitted.
   */
  returnedMessages?: readonly AgentNativeQueuedMessage[]
}

export type AgentOperationErrorCode = 'unsupported' | 'unavailable' | 'conflict' | 'invalid-request' | 'delivery-uncertain'
const errorMessages: Record<AgentOperationErrorCode, string> = {
  unsupported: 'This operation is not supported in the current session.',
  unavailable: 'This operation is not currently available.',
  conflict: 'The session changed; refresh before trying again.',
  'invalid-request': 'The request does not match the current session contract.',
  'delivery-uncertain': 'Delivery was not confirmed. Check the conversation before retrying.'
}
/** Never accepts an arbitrary native error body. Adapters classify errors before crossing this boundary. */
export class AgentOperationError extends Error {
  /** blockedBy: the public session ID of another live session that prevented this operation. */
  constructor(readonly code: AgentOperationErrorCode, readonly blockedBy?: string) { super(errorMessages[code]); this.name = 'AgentOperationError' }
}
