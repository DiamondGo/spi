import type {
  AgentApiResult,
  AgentBackendDescriptor,
  AgentBindingReplaced,
  AgentHealth,
  AgentLocalApi,
  AgentManagementMode,
  AgentSessionTarget,
} from '../../../../shared/agent/api'
import type {
  AgentAutosaveLeaseResult,
  AgentBootstrapNotice,
  AgentBootstrapPhase,
  AgentBootstrapView,
  AgentLayoutSaveResult,
  AgentLayoutSnapshot,
  AgentLegacySourceProblem,
  AgentRestoreBeginResult,
  AgentRestoreClaimResult,
  AgentRestoreCompleteResult,
  AgentRestoreItem,
  AgentRestoreOutcome,
  AgentRestoreReportResult,
  AgentStateBlockReason,
  AgentStateDecisionResult,
  AgentStateLocalApi,
} from '../../../../shared/agent/bootstrap'
import type { LegacyAgentSource } from '../../../../shared/agent/persistence'
import type {
  AgentTerminalClient,
  AgentTerminalEvent,
  AgentTerminalInfo,
  AgentTerminalLocalApi,
  AgentTerminalSnapshot,
} from '../../../../shared/agent/terminal'
import type {
  AgentHost,
  AgentOperationErrorCode,
  AgentPersistentReference,
} from '../../../../shared/agent/types'
import type {
  AppSettings,
  AppUpdateState,
  RemoteAccountStatus,
  RemoteHostEntry,
  RemoteStatusSnapshot,
  RemoteWindowInfo,
} from '../../../../shared/types'

export type AgentSessionMode = AgentManagementMode
export type AgentSessionHealthCheck = AgentHealth
export type AgentBindingReplacedEvent = AgentBindingReplaced
export type AgentExtendedBackendDescriptor = AgentBackendDescriptor

export type {
  AgentAutosaveLeaseResult,
  AgentBootstrapNotice,
  AgentBootstrapPhase,
  AgentBootstrapView,
  AgentLayoutSaveResult,
  AgentLayoutSnapshot,
  AgentLegacySourceProblem,
  AgentRestoreBeginResult,
  AgentRestoreClaimResult,
  AgentRestoreCompleteResult,
  AgentRestoreItem,
  AgentRestoreOutcome,
  AgentRestoreReportResult,
  AgentStateBlockReason,
  AgentStateDecisionResult,
  AgentStateLocalApi,
  AgentTerminalClient,
  AgentTerminalEvent,
  AgentTerminalInfo,
  AgentTerminalLocalApi,
  AgentTerminalSnapshot,
}

export type AgentCatalogChangedEvent = { hostEpoch: number; revision: number } & (
  | {
      kind: 'renamed'
      reference: AgentPersistentReference
      displayName: string
      affectedReferences?: readonly AgentPersistentReference[]
    }
  | {
      kind: 'deleted'
      reference: AgentPersistentReference
      affectedReferences: readonly AgentPersistentReference[]
      cleanup: 'complete' | 'pending'
    }
  | { kind: 'invalidated'; agentBackendId: string; profileId?: string }
)

export interface AgentPinsChangedEvent {
  hostEpoch: number
  revision: number
  agentBackendId?: string
  profileId?: string
}

export interface AgentExecutionConsentChallenge {
  challengeId: string
}

/** Narrow local extension over AgentLocalApi until shared/agent/api.ts adds these methods. */
export interface AgentExtendedApi extends AgentLocalApi {
  onCatalogChanged?(listener: (event: AgentCatalogChangedEvent) => void): () => void
  onPinsChanged?(listener: (event: AgentPinsChangedEvent) => void): () => void
}

/** Narrow leased bootstrap port implemented by agentBootstrapAdapter.ts over AgentStateLocalApi. */
export interface AgentBootstrapPort {
  getView(): Promise<AgentBootstrapView>
  skipSources(
    decisionId: number,
    sources: readonly LegacyAgentSource[]
  ): Promise<AgentStateDecisionResult>
  retry(): Promise<AgentBootstrapView>
  dismissNotice(source: LegacyAgentSource): Promise<AgentBootstrapView>
  beginRestore(): Promise<AgentRestoreBeginResult>
  claimRestore(lease: string, itemId: string): Promise<AgentRestoreClaimResult>
  reportRestore(
    lease: string,
    itemId: string,
    outcome: AgentRestoreOutcome
  ): Promise<AgentRestoreReportResult>
  completeRestore(lease: string): Promise<AgentRestoreCompleteResult>
  acquireAutosave(version: number): Promise<AgentAutosaveLeaseResult>
  saveLayout(
    lease: string,
    version: number,
    layout: AgentLayoutSnapshot
  ): Promise<AgentLayoutSaveResult>
  discardUnavailable(
    lease: string,
    version: number,
    itemId: string
  ): Promise<AgentLayoutSaveResult>
  onChanged?(listener: () => void): () => void
}

export interface AgentFsPort {
  getHome(): Promise<string>
  listDirs(path: string): Promise<readonly string[]>
  listFiles(path: string): Promise<readonly { name: string; isDir: boolean }[]>
}

export interface AgentPreferencesPort {
  get(): Promise<AppSettings>
  update(patch: Partial<AppSettings>): Promise<AppSettings>
  onChanged?(listener: (settings: AppSettings) => void): () => void
}

export interface AgentLauncherPort {
  getPiPath?(): Promise<string | null>
  setPiPath?(path: string): Promise<void>
  getNodePath?(): Promise<string | null>
  setNodePath?(path: string | null): Promise<void>
  chooseNodePath?(): Promise<string | null>
}

export interface AgentRemotePort {
  getWindow(): Promise<RemoteWindowInfo | null>
  onWindowChanged?(listener: (info: RemoteWindowInfo | null) => void): () => void
  getStatus?(): Promise<RemoteStatusSnapshot>
  onStatusChanged?(listener: (status: RemoteStatusSnapshot) => void): () => void
  checkAccount?(): Promise<RemoteAccountStatus>
  checkStorage?(): Promise<string | null>
  setHostEnabled?(enabled: boolean): Promise<RemoteStatusSnapshot>
  createPairingCode?(ttlMs?: number): Promise<{ code: string; expiresAt: number }>
  getPairingCode?(): Promise<{ code: string; expiresAt: number } | null>
  cancelPairingCode?(): Promise<void>
  revokeDevice?(deviceId: string): Promise<void>
  pairHost?(code: string): Promise<RemoteHostEntry>
  connectHost?(hostId: string): Promise<void>
  forgetHost?(hostId: string): Promise<{ layoutCleanupSkipped?: boolean } | void>
}

export interface AgentUpdatesPort {
  get?(): Promise<AppUpdateState>
  check?(): Promise<AppUpdateState>
  install?(): Promise<AppUpdateState>
  restart?(): Promise<boolean>
  onChanged?(listener: (state: AppUpdateState) => void): () => void
}

export interface AgentLaunchRequestsPort {
  get?(): Promise<{ id: string; cwd: string } | null>
  acknowledge?(id: string): Promise<void>
  onLaunchDirectory?(listener: () => void): () => void
}

export interface AgentAppPorts {
  host: AgentHost
  api: AgentExtendedApi
  bootstrap: AgentBootstrapPort
  fs: AgentFsPort
  preferences: AgentPreferencesPort
  terminal?: AgentTerminalClient
  terminalApi?: AgentTerminalLocalApi
  launcher?: AgentLauncherPort
  remote?: AgentRemotePort
  updates?: AgentUpdatesPort
  launchRequests?: AgentLaunchRequestsPort
}

export type AgentUiErrorCode =
  | 'compact-with-images'
  | 'compact-gated'
  | 'compact-instructions-invalid'
  | 'readonly-cannot-open'
  | 'missing-on-host'
  | 'restore-failed'
  | 'dir-open-failed'
  | 'validation-failed'
  | 'unprotected-consent-required'
  | 'cleanup-pending'
  | 'backend-unavailable'
  | 'backend-switch-session-used'
  | 'backend-switch-source-not-ready'
  | 'backend-switch-target-not-ready'
  | 'terminal-start-failed'
  | 'diagnostic-malformed'
  | 'diagnostic-unsupported'
  | 'diagnostic-transport'

export type AgentLocalizedError =
  /** blockedBy: another live session prevented the operation; label is absent when it has no tab here. */
  | { kind: 'operation'; code: AgentOperationErrorCode; blockedBy?: { label?: string } }
  | { kind: 'ui'; code: AgentUiErrorCode; params?: Record<string, string | number> }
  | { kind: 'custom'; zh: string; en: string }

export const DEFAULT_APP_SETTINGS: AppSettings = {
  theme: 'dark',
  language: 'en',
  confirmOnExit: true,
}
