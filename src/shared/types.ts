// 主进程 / preload / 渲染进程共用的类型
import type { ContextUsage } from './contextUsage'
export type { ContextUsage } from './contextUsage'

export interface PiModel {
  id: string
  name: string
  api: string
  provider: string
  baseUrl?: string
  reasoning: boolean
  input: string[]
  contextWindow?: number
  maxTokens?: number
  cost?: Record<string, number>
}

export interface PiState {
  model?: PiModel
  thinkingLevel?: string
  isStreaming: boolean
  isCompacting?: boolean
  sessionFile?: string
  sessionId?: string
  sessionName?: string
  messageCount?: number
  pendingMessageCount?: number
  /** Pi's native in-flight steering queue (messages injected into the live run). */
  steering?: string[]
  /** Pi's native follow-up queue. sPi keeps its own editable outbox separately. */
  followUp?: string[]
}

export interface SessionHealth {
  status: 'healthy' | 'unresponsive' | 'exited' | 'recovering'
  checkedAt: number
  /** Monotonic owner-issued ordering; optional for older remote hosts. */
  revision?: number
  stalled?: boolean
}

export interface SessionRecoveryResult {
  state: PiState
  messages: unknown[]
  /** Replayable owner snapshot if the one-way recovery event was missed. */
  health?: SessionHealth
}

export type SessionNameErrorCode = 'not_ready' | 'no_model' | 'unsupported' | 'busy' | 'empty_history'
  | 'timeout' | 'cancelled' | 'auth' | 'rate_limit' | 'context_limit' | 'request_options'
  | 'model_unavailable' | 'network' | 'output_limit' | 'empty_response' | 'provider_error'

export interface SessionTarget { sessionId?: string; path?: string }
export interface SessionCatalogChange { path?: string; name?: string }

export interface SessionMeta {
  path: string
  id: string
  cwd: string
  createdAt: string
  mtime: number
  name?: string
  title?: string
}

// pi 的原始 JSONL 记录（事件或响应）
export type PiRecord = { type: string; [key: string]: unknown }

export interface PiEventPayload {
  sessionId: string
  event: PiRecord
}

export interface ImageRef {
  data: string // base64
  mimeType: string
}

export interface PiQueue {
  steering: string[]
  followUp: string[]
}

export interface PendingMessage {
  id: string
  revision: number
  text: string
  images: ImageRef[]
  priority: boolean
  status: 'pending' | 'editing' | 'dispatching' | 'failed'
  error?: string
}
export interface PendingMessagesSnapshot { sessionId: string; version: number; paused: boolean; items: PendingMessage[] }
export interface MessageSubmission { clientId: string; text: string; images?: ImageRef[]; priority?: boolean }

export interface LayoutState {
  viewMode?: string
  selectedDir?: string | null
  sidebarSplit?: number
  sessions?: Array<{ cwd: string; sessionPath?: string }>
}

export interface YoloSnapshot {
  sessions: Record<string, { enabled: boolean; ready: boolean }>
}

export type AppTheme = 'dark' | 'light' | 'high-contrast'
export type AppLanguage = 'en' | 'zh'
export interface AppSettings {
  theme: AppTheme
  language: AppLanguage
  confirmOnExit: boolean
  /** Backend and profile used when a new session is created (sidebar or launch). Unset = first available backend's first profile. */
  defaultBackendId?: string
  defaultProfileId?: string
  /** Per-session YOLO selection, keyed by JSON.stringify([backendId, sessionId]); restored when a session is reopened. */
  yoloSelections?: Record<string, boolean>
}

export interface AppUpdateState {
  phase: 'idle' | 'checking' | 'current' | 'available' | 'installing' | 'ready' | 'error'
  currentVersion: string
  target: string
  installRoot: string
  commandPath?: string
  version?: string
  available?: boolean
  supported?: boolean
  size?: number
  checkedAt?: number
  progress?: string
  percent?: number
  error?: string
}

export interface TerminalInfo {
  sessionId: string
  terminalId: string
  cwd: string
  shell: string
  pid: number
  cols: number
  rows: number
}
export interface TerminalSnapshot extends TerminalInfo { history: string; seq: number }
export type TerminalEvent =
  | { type: 'data'; sessionId: string; terminalId: string; seq: number; data: string }
  | { type: 'exit'; sessionId: string; terminalId: string; exitCode?: number; reason: 'exit' | 'closed' }
  | { type: 'error'; sessionId: string; terminalId: string; message: string }

export type RemoteAccountState = 'ready' | 'missing' | 'logged_out' | 'failed'
export interface RemoteAccountStatus { state: RemoteAccountState; message?: string }
export type RemoteHostState = 'off' | 'starting' | 'online' | 'reconnecting' | 'error'
export type RemoteAccessRole = 'control' | 'read-only'
export interface RemoteDeviceInfo { id: string; name: string; pairedAt: number; lastSeenAt?: number; connected: boolean; access?: RemoteAccessRole }
export interface RemoteHostSnapshot {
  enabled: boolean
  state: RemoteHostState
  error?: string
  devices: RemoteDeviceInfo[]
  pairingExpiresAt?: number
}
export type RemoteConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'rejected' | 'closed'
/** Why a host stopped accepting this device; set only in the rejected state. */
export type RemoteRejectReason = 'revoked' | 'key_changed' | 'incompatible'
export interface RemoteHostEntry { id: string; name: string; pairedAt: number; connection?: RemoteConnectionState; detail?: string; reason?: RemoteRejectReason }
export interface RemoteStatusSnapshot {
  relay: 'devtunnels' | 'loopback'
  /** Set when keys cannot be protected on this computer; remote access is then unavailable. */
  storageProblem?: string
  host: RemoteHostSnapshot
  hosts: RemoteHostEntry[]
}
export interface RemoteWindowInfo { hostId: string; hostName: string; state: RemoteConnectionState; access: RemoteAccessRole; detail?: string; reason?: RemoteRejectReason; resync?: boolean }

// 渲染进程可调用的 API（preload 暴露）
export interface IpcApi {
  agentState: import('./agent/bootstrap').AgentStateLocalApi
  agentTerminal: import('./agent/terminal').AgentTerminalLocalApi
  agent: import('./agent/api').AgentLocalApi
  getLaunchRequest(): Promise<{ id: string; cwd: string } | null>
  acknowledgeLaunchRequest(id: string): Promise<void>
  onLaunchDirectory(cb: () => void): () => void
  getAppSettings(): Promise<AppSettings>
  updateAppSettings(patch: Partial<AppSettings>): Promise<AppSettings>
  quitApp(): Promise<boolean>
  getAppUpdate(): Promise<AppUpdateState>
  checkAppUpdate(): Promise<AppUpdateState>
  installAppUpdate(): Promise<AppUpdateState>
  restartForUpdate(): Promise<boolean>
  onAppUpdateChanged(cb: (state: AppUpdateState) => void): () => void
  onAppSettingsChanged(cb: (settings: AppSettings) => void): () => void
  getHome(): Promise<string>
  findPi(): Promise<string | null>
  setPiPath(p: string): Promise<void>
  getNodePath(): Promise<string | null>
  setNodePath(path: string | null): Promise<void>
  chooseNodePath(): Promise<string | null>
  listDirs(path: string): Promise<string[]>
  listFiles(path: string): Promise<Array<{ name: string; isDir: boolean }>>
  getRemoteStatus(): Promise<RemoteStatusSnapshot>
  checkRemoteAccount(): Promise<RemoteAccountStatus>
  checkRemoteStorage(): Promise<string | null>
  setRemoteHostEnabled(enabled: boolean): Promise<RemoteStatusSnapshot>
  createPairingCode(ttlMs?: number): Promise<{ code: string; expiresAt: number }>
  getPairingCode(): Promise<{ code: string; expiresAt: number } | null>
  cancelPairingCode(): Promise<void>
  revokeRemoteDevice(deviceId: string): Promise<void>
  pairRemoteHost(code: string): Promise<RemoteHostEntry>
  connectRemoteHost(hostId: string): Promise<void>
  forgetRemoteHost(hostId: string): Promise<import('./agent/bootstrap').AgentForgetResult | undefined>
  onRemoteStatusChanged(cb: (status: RemoteStatusSnapshot) => void): () => void
  /** Null in a local window; the connected host in a remote window. */
  getRemoteWindow(): Promise<RemoteWindowInfo | null>
  onRemoteWindowChanged(cb: (info: RemoteWindowInfo) => void): () => void
}
