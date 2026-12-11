import type { AgentContentChange, AgentMessage, AgentToolCall } from './messages'
import type { AgentInteraction, AgentInteractionResolution } from './interactions'
import type { AgentBackendState, AgentCapabilities, AgentLifecycle, AgentQueueSnapshot, AgentSessionIdentity, AgentSessionState } from './types'

/** code is an optional sPi-owned display key, not a native event/permission payload.
 * message remains the readable fallback for old peers and unknown display keys. */
export interface AgentNotification { id: string; level: 'info' | 'warning' | 'error'; message: string; code?: string }
export type AgentBackendChange = AgentContentChange
  /** Authoritative native context replacement, captured at a response-frame boundary. */
  | { type: 'context'; snapshot: Omit<AgentBackendSnapshot, 'sequence'> }
  | { type: 'invalidated'; reason: 'history-changed' }
  | { type: 'history'; operation: 'replace'; messages: readonly AgentMessage[]; tools: readonly AgentToolCall[] }
  | { type: 'state'; state: AgentBackendState }
  | { type: 'identity'; identity: AgentSessionIdentity }
  | { type: 'capabilities'; capabilities: AgentCapabilities }
  | { type: 'interaction'; operation: 'replace'; interaction: AgentInteraction }
  | { type: 'interaction-result'; result: AgentInteractionResolution }
  | { type: 'notification'; notification: AgentNotification }
  | { type: 'diagnostic'; code: string; category: 'unsupported-event' | 'malformed-event' | 'transport' }
/** Backend cursor is distinct from the manager's generation/revision. Progress may be coalesced. */
export interface AgentBackendEvent {
  sequence: number
  /** Explicit coverage for a contiguous run of cumulative running-tool snapshots only. */
  previousSequence?: number
  coalesced?: 'tool-progress'
  change: AgentBackendChange
}
export interface AgentBackendSnapshot {
  sequence: number
  cwd?: string
  identity: AgentSessionIdentity
  state: AgentBackendState
  capabilities: AgentCapabilities
  messages: readonly AgentMessage[]
  tools: readonly AgentToolCall[]
  interactions: readonly AgentInteraction[]
}
export type AgentSyncReason = 'initializing' | 'gap' | 'overflow' | 'conflict' | 'disconnected' | 'malformed' | 'history-changed'
export type AgentSynchronization = { status: 'ready' } | { status: 'resync-required'; reason: AgentSyncReason }
export interface AgentAutomationState {
  /** User opt-in is not an execution grant. Per-request UI/Stop/health/generation gates remain authoritative. */
  enabled: boolean
  available: boolean
  effective: boolean
  reason?: 'unsupported' | 'unknown-safety'
}
export type AgentSessionChange = AgentBackendChange
  | { type: 'snapshot'; snapshot: AgentSessionSnapshot }
  | { type: 'synchronization'; synchronization: AgentSynchronization }
  | { type: 'automation'; automation: AgentAutomationState }
  | { type: 'lifecycle'; lifecycle: AgentLifecycle }
  | { type: 'queue'; queue: AgentQueueSnapshot }
export interface AgentSessionEvent {
  agentBackendId: string
  profileId: string
  sessionId: string
  generation: number
  revision: number
  previousRevision: number
  coalesced?: 'tool-progress'
  /** Owner metadata applied atomically with change at this revision, never a transcript copy. */
  automation?: AgentAutomationState
  synchronization?: AgentSynchronization
  change: AgentSessionChange
}
/** Atomic owner view, including GUI-owned outbox and pending native/user interactions. */
export interface AgentSessionSnapshot {
  identity: AgentSessionIdentity
  generation: number
  revision: number
  cwd: string
  state: AgentSessionState
  capabilities: AgentCapabilities
  messages: readonly AgentMessage[]
  tools: readonly AgentToolCall[]
  interactions: readonly AgentInteraction[]
  queue: AgentQueueSnapshot
  automation: AgentAutomationState
  synchronization: AgentSynchronization
  /** Bounded recent public notifications, not transcript entries or native control records. */
  notifications: readonly AgentNotification[]
}
