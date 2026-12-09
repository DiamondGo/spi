// Local-only bootstrap/layout contract for spi-agent-state.json. Renderer-safe: types and pure presentation only.
import type { AgentApiResult, AgentSessionTarget } from './api'
import type { AgentLayoutSession, AgentLayoutState } from './layout'
import type { LegacyAgentNotice, LegacyAgentSource } from './persistence'
import type { AgentOperationErrorCode } from './types'

export type AgentBootstrapPhase = 'checking' | 'needs-user-decision' | 'blocked' | 'initialized' | 'restoring' | 'ready'
/** Which layout a window owns. Main binds the paired host; the renderer never names one. */
export type AgentStateScope = 'local' | 'remote'
export interface AgentLegacySourceProblem { source: LegacyAgentSource; status: 'invalid' | 'unreadable' }

export type AgentStateProblem = 'state-invalid' | 'state-unreadable' | 'state-unsupported-version' | 'state-initialization-required'
export type AgentStateBlockReason = AgentStateProblem | 'initialization-failed' | 'host-not-paired'
export type AgentBootstrapNotice =
  | LegacyAgentNotice
  | { code: 'legacy-sources-skipped' | 'legacy-skip-not-applicable'; sources: readonly LegacyAgentSource[]; blocking: false }

export type AgentRestoreItem = {
  itemId: string
  entry: AgentLayoutSession
  /** Claimed by a window that has not reported yet; nobody else may open it. */
  busy: boolean
} & (
  | { status: 'pending' }
  /** Already live in this process. Without a target, attach through the Agent session list; never open it again. */
  | { status: 'restored'; target?: AgentSessionTarget }
  /** Failed, or deliberately not opened automatically ('delivery-uncertain': an abandoned open may have run).
   * The saved entry is kept on disk until it is restored by an explicit retry or explicitly discarded.
   */
  | { status: 'unavailable'; code: AgentOperationErrorCode }
)
export type AgentRestoreOutcome = { status: 'restored'; target: AgentSessionTarget } | { status: 'unavailable'; code: AgentOperationErrorCode }

export type AgentBootstrapView = { scope: AgentStateScope; notices: readonly AgentBootstrapNotice[] } & (
  | { phase: 'checking' }
  | { phase: 'needs-user-decision'; decisionId: number; canDecide: boolean; problems: readonly AgentLegacySourceProblem[] }
  | { phase: 'blocked'; reason: AgentStateBlockReason }
  | { phase: 'initialized'; version: number; layout: AgentLayoutState }
  /** held: this window owns the restore transaction. */
  | { phase: 'restoring'; version: number; layout: AgentLayoutState; held: boolean; items: readonly AgentRestoreItem[] }
  | { phase: 'ready'; version: number; layout: AgentLayoutState; items: readonly AgentRestoreItem[] }
)

export type AgentStateRejectReason = 'not-ready' | 'stale-lease' | 'stale-version' | 'state-unavailable' | 'host-not-paired' | 'write-failed' | 'incomplete' | 'not-claimable'
export type AgentStateDecisionResult = { status: 'applied'; view: AgentBootstrapView } | { status: 'rejected'; reason: 'stale-decision' | 'not-permitted' | 'invalid-selection' }
export type AgentRestoreBeginResult =
  | { status: 'granted'; lease: string; layout: AgentLayoutState; items: readonly AgentRestoreItem[] }
  | { status: 'held' | 'ready' }
  | { status: 'refused'; reason: AgentStateRejectReason }
export type AgentRestoreClaimResult = { status: 'claimed'; item: AgentRestoreItem } | { status: 'refused'; reason: AgentStateRejectReason }
export type AgentRestoreReportResult = { status: 'recorded' } | { status: 'refused'; reason: AgentStateRejectReason }
export type AgentRestoreCompleteResult = { status: 'ready' } | { status: 'refused'; reason: AgentStateRejectReason }
export type AgentAutosaveLeaseResult = { status: 'granted'; lease: string; version: number } | { status: 'rejected'; reason: AgentStateRejectReason }
/** A rejection deliberately carries no new version: drop the snapshot, read again, and never replay it. */
export type AgentLayoutSaveResult = { status: 'saved'; version: number } | { status: 'rejected'; reason: AgentStateRejectReason }

/** Marks the position of an unavailable saved tab. Omitted unavailable tabs are kept at the end, never deleted. */
export interface AgentUnavailableTab { unavailableItemId: string }
export interface AgentLayoutSnapshot extends Omit<AgentLayoutState, 'sessions'> { sessions?: readonly (AgentLayoutSession | AgentUnavailableTab)[] }

export interface AgentForgetNotice { code: 'layout-cleanup-skipped'; reason: AgentStateProblem | 'write-failed' }
/** Pairing removal is committed. Notices only describe the optional new-state cleanup that followed. */
export interface AgentForgetResult { status: 'forgotten'; notices: readonly AgentForgetNotice[] }

interface Call<R, V> { request: R; value: V }
type Leased<T> = { lease: string } & T
export interface AgentStateApiCalls {
  get: Call<void, AgentBootstrapView>
  retry: Call<void, AgentBootstrapView>
  skipSources: Call<{ decisionId: number; sources: readonly LegacyAgentSource[] }, AgentStateDecisionResult>
  dismissNotice: Call<{ source: LegacyAgentSource }, AgentBootstrapView>
  beginRestore: Call<void, AgentRestoreBeginResult>
  claimRestore: Call<Leased<{ itemId: string }>, AgentRestoreClaimResult>
  reportRestore: Call<Leased<{ itemId: string; outcome: AgentRestoreOutcome }>, AgentRestoreReportResult>
  completeRestore: Call<Leased<{}>, AgentRestoreCompleteResult>
  acquireAutosave: Call<{ version: number }, AgentAutosaveLeaseResult>
  saveLayout: Call<Leased<{ version: number; layout: AgentLayoutSnapshot }>, AgentLayoutSaveResult>
  discardUnavailable: Call<Leased<{ version: number; itemId: string }>, AgentLayoutSaveResult>
}
export const AGENT_STATE_CHANNELS = Object.freeze({
  get: 'agent-state:get', retry: 'agent-state:retry', skipSources: 'agent-state:skip-sources', dismissNotice: 'agent-state:dismiss-notice',
  beginRestore: 'agent-state:restore-begin', claimRestore: 'agent-state:restore-claim', reportRestore: 'agent-state:restore-report', completeRestore: 'agent-state:restore-complete',
  acquireAutosave: 'agent-state:autosave-acquire', saveLayout: 'agent-state:layout-save', discardUnavailable: 'agent-state:unavailable-discard'
} as const satisfies Record<keyof AgentStateApiCalls, `agent-state:${string}`>)
/** Payload-free invalidation: read again with get(). */
export const AGENT_STATE_CHANGED = 'agent-state:changed'
export type AgentStateLocalApi = { [K in keyof AgentStateApiCalls]: (...args: AgentStateApiCalls[K]['request'] extends void ? [] : [request: AgentStateApiCalls[K]['request']]) => Promise<AgentApiResult<AgentStateApiCalls[K]['value']>> } & {
  onChanged(listener: () => void): () => void
}

export type AgentBootstrapTextCode = AgentStateBlockReason | AgentBootstrapNotice['code'] | AgentForgetNotice['code']
const text: Record<AgentBootstrapTextCode, readonly [string, string]> = {
  'state-invalid': ['新版会话状态文件已损坏，原文件未改动。', 'The new session state file is damaged. It was not changed.'],
  'state-unreadable': ['无法读取新版会话状态文件，原文件未改动。', 'The new session state file cannot be read. It was not changed.'],
  'state-unsupported-version': ['会话状态由更新版本的 sPi 写入，原文件未改动。', 'A newer sPi wrote the session state. It was not changed.'],
  'state-initialization-required': ['会话状态文件缺少初始化记录，原文件未改动。', 'The session state file has no initialization record. It was not changed.'],
  'initialization-failed': ['初始化会话状态失败，请重试。', 'Session state initialization failed. Try again.'],
  'host-not-paired': ['这台主机已不在配对列表中。', 'This host is no longer paired.'],
  'legacy-source-changed': ['旧版设置在导入后发生了变化；这些修改没有导入。', 'Old settings changed after import. Those edits were NOT imported.'],
  'legacy-source-missing': ['导入时使用的旧版设置现在已缺失；继续使用新版状态。', 'An old settings source is now missing. The new state is still used.'],
  'legacy-source-skipped-missing': ['之前跳过、从未导入的旧版设置已被删除；没有数据受影响，继续使用新版状态。', 'A previously skipped old settings source was deleted. It was never imported, so nothing is affected.'],
  'legacy-source-invalid': ['旧版设置已损坏；继续使用新版状态。', 'An old settings source is damaged. The new state is still used.'],
  'legacy-source-unreadable': ['无法读取旧版设置；继续使用新版状态。', 'An old settings source cannot be read. The new state is still used.'],
  'legacy-source-not-imported': ['之前跳过的旧版设置现在可读，但没有导入。', 'A previously skipped source is readable now, but it was NOT imported.'],
  'legacy-sources-skipped': ['已按你的选择跳过无法使用的旧版设置。', 'The unusable old settings were skipped as you chose.'],
  'legacy-skip-not-applicable': ['要跳过的旧版设置状态已变化，已重新检查。', 'The source you chose to skip has changed, so it was checked again.'],
  'layout-cleanup-skipped': ['已忘记该主机，但未能清理它保存的布局。', 'The host was forgotten, but its saved layout could not be cleaned up.']
}
/** Presentation stays local; main only ever sends codes. */
export function agentBootstrapText(code: AgentBootstrapTextCode, language: 'zh' | 'en'): string { return text[code][language === 'en' ? 1 : 0] }
