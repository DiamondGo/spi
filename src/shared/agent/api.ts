import type { AgentSessionEvent, AgentSessionSnapshot, AgentSyncReason } from './events'
import type { AgentCapabilities, AgentCancellationResult, AgentContextUsage, AgentMessageSubmission, AgentModelDescriptor, AgentOperationErrorCode, AgentOptionValue, AgentPersistentReference, AgentSessionIdentity } from './types'
import type { AgentInteractionAnswer } from './interactions'

export interface AgentSessionTarget { sessionId: string; generation: number }
export interface AgentSessionBinding extends AgentSessionTarget { identity: AgentSessionIdentity; cwd: string }
export interface AgentOpenRequest { agentBackendId: string; profileId: string; cwd: string; reference?: AgentPersistentReference }
export interface AgentBackendDescriptor { agentBackendId: string; label: string; profiles: readonly { id: string; label: string }[]; capabilities: AgentCapabilities; availability?: { status: 'available' | 'unavailable' | 'unknown'; reason?: 'backend-unavailable' } }
export type AgentManagementMode = 'active' | 'recovering' | 'recovery-failed' | 'closing'
export interface AgentHealth { mode: AgentManagementMode; transport: import('./types').AgentTransportHealth }
export interface AgentBindingReplaced { agentBackendId: string; profileId: string; sessionId: string; oldGeneration: number; binding: AgentSessionBinding }
export interface AgentCommandDescriptor { id: string; label: string; description?: string }
export interface AgentHistoryQuery { agentBackendId?: string; profileId?: string; cwd?: string; limit?: number }
export interface AgentHistoryRow { host: { kind: 'local' }; reference: AgentPersistentReference; label?: string; cwd?: string; updatedAt?: number }
export type AgentReplay = { events: readonly AgentSessionEvent[] } | { resync: AgentSyncReason }
export interface AgentApiError { code: AgentOperationErrorCode; blockedBy?: { sessionId: string } }
export type AgentApiResult<T> = { ok: true; value: T } | { ok: false; error: AgentApiError }
type Targeted<T> = { target: AgentSessionTarget } & T
interface Call<R, V> { request: R; value: V }
/** Versioned separately from the legacy Pi API; no native model selection/command/launcher DTOs. */
export interface AgentApiCalls {
  backends: Call<void, readonly AgentBackendDescriptor[]>
  list: Call<void, readonly AgentSessionBinding[]>
  open: Call<AgentOpenRequest, AgentSessionBinding>
  snapshot: Call<AgentSessionTarget, AgentSessionSnapshot>
  eventsSince: Call<Targeted<{ revision: number }>, AgentReplay>
  subscribe: Call<AgentSessionTarget, void>
  close: Call<AgentSessionTarget, void>
  checkHealth: Call<AgentSessionTarget, AgentHealth>
  recover: Call<AgentSessionTarget, AgentSessionBinding>
  rename: Call<Targeted<{ name: string }>, void>
  executionConsent: Call<AgentSessionTarget, { challengeId: string }>
  acknowledgeExecution: Call<Targeted<{ challengeId: string }>, void>
  cleanupDeleted: Call<{ cleanupId: string }, { reference: AgentPersistentReference; cleanup: 'complete' | 'pending'; cleanupId?: string }>
  pins: Call<void, readonly AgentPersistentReference[]>
  togglePin: Call<AgentPersistentReference, readonly AgentPersistentReference[]>
  submit: Call<Targeted<{ message: AgentMessageSubmission }>, { id: string }>
  steer: Call<Targeted<{ message: Omit<AgentMessageSubmission, 'priority'> }>, { disposition: 'started' | 'queued' | 'handled'; taskId?: string }>
  followUp: Call<Targeted<{ message: Omit<AgentMessageSubmission, 'priority'> }>, { disposition: 'started' | 'queued' | 'handled'; taskId?: string }>
  cancel: Call<AgentSessionTarget, AgentCancellationResult>
  answer: Call<Targeted<{ interactionId: string; answer: AgentInteractionAnswer }>, void>
  setAutomation: Call<Targeted<{ enabled: boolean }>, void>
  editMessage: Call<Targeted<{ messageId: string; revision: number }>, void>
  updateMessage: Call<Targeted<{ messageId: string; revision: number; text: string; images: readonly { mimeType: string; data: string }[] }>, void>
  finishEditing: Call<Targeted<{ messageId: string; revision: number }>, void>
  cancelMessage: Call<Targeted<{ messageId: string; revision: number }>, void>
  resumeMessages: Call<AgentSessionTarget, void>
  models: Call<AgentSessionTarget, readonly AgentModelDescriptor[]>
  selectModel: Call<Targeted<{ key: string }>, void>
  setOption: Call<Targeted<{ optionId: string; value: AgentOptionValue }>, void>
  commands: Call<AgentSessionTarget, readonly AgentCommandDescriptor[]>
  invokeCommand: Call<Targeted<{ commandId: string; argumentsText: string }>, { disposition: 'started' | 'queued' | 'handled'; taskId?: string }>
  contextUsage: Call<AgentSessionTarget, AgentContextUsage | null>
  compact: Call<Targeted<{ instructions?: string }>, void>
  suggestName: Call<Targeted<{ language: 'zh' | 'en' }>, string>
  historyList: Call<AgentHistoryQuery, readonly AgentHistoryRow[]>
  historyResolve: Call<AgentPersistentReference, AgentPersistentReference>
  historyRename: Call<{ reference: AgentPersistentReference; name: string }, void>
  historyDelete: Call<AgentPersistentReference, { reference: AgentPersistentReference; cleanup: 'complete' | 'pending'; cleanupId?: string }>
}
export const AGENT_CHANNELS = Object.freeze({
  backends: 'agent:backends', list: 'agent:list', open: 'agent:open', snapshot: 'agent:snapshot', eventsSince: 'agent:events-since', subscribe: 'agent:subscribe', close: 'agent:close',
  submit: 'agent:submit', steer: 'agent:steer', followUp: 'agent:follow-up', cancel: 'agent:cancel', answer: 'agent:answer', setAutomation: 'agent:automation', editMessage: 'agent:messages-edit', updateMessage: 'agent:messages-update',
  finishEditing: 'agent:messages-finish-edit', cancelMessage: 'agent:messages-cancel', resumeMessages: 'agent:messages-resume', models: 'agent:models', selectModel: 'agent:model-select',
  setOption: 'agent:option-set', commands: 'agent:commands', invokeCommand: 'agent:command-invoke', contextUsage: 'agent:context-usage', compact: 'agent:compact', suggestName: 'agent:suggest-name',
  executionConsent: 'agent:execution-consent', acknowledgeExecution: 'agent:execution-acknowledge', cleanupDeleted: 'agent:cleanup-deleted', checkHealth: 'agent:check-health', recover: 'agent:recover', rename: 'agent:rename', pins: 'agent:pins', togglePin: 'agent:pin-toggle',
  historyList: 'agent:history-list', historyResolve: 'agent:history-resolve', historyRename: 'agent:history-rename', historyDelete: 'agent:history-delete'
} as const satisfies Record<keyof AgentApiCalls, `agent:${string}`>)
export const AGENT_UNSUBSCRIBE = 'agent:unsubscribe'
export const AGENT_EVENT = 'agent:event'
export const AGENT_BINDING_REPLACED = 'agent:binding-replaced'
export type AgentLocalApi = { [K in keyof AgentApiCalls]: (...args: AgentApiCalls[K]['request'] extends void ? [] : [request: AgentApiCalls[K]['request']]) => Promise<AgentApiResult<AgentApiCalls[K]['value']>> } & {
  unsubscribe(target: AgentSessionTarget): void
  onEvent(listener: (event: AgentSessionEvent) => void): () => void
  onBindingReplaced(listener: (event: AgentBindingReplaced) => void): () => void
  onCatalogChanged?(listener: (event: import('./metadata').AgentCatalogChanged) => void): () => void
  onPinsChanged?(listener: (event: import('./metadata').AgentPinsChanged) => void): () => void
}
const errorText: Record<AgentOperationErrorCode, readonly [string, string]> = {
  unsupported: ['当前会话不支持此操作。', 'This operation is not supported in the current session.'],
  unavailable: ['当前无法执行此操作。', 'This operation is not currently available.'],
  conflict: ['会话已变化，请刷新后再操作。', 'The session changed; refresh before trying again.'],
  'invalid-request': ['请求不符合当前会话的接口约定。', 'The request does not match the current session contract.'],
  'delivery-uncertain': ['无法确认是否已交付，请检查对话后再决定是否重试。', 'Delivery was not confirmed. Check the conversation before retrying.']
}
/** Presentation stays local. Never translate/display a native Error.message supplied by a backend. */
export function agentErrorText(code: AgentOperationErrorCode, language: 'zh' | 'en'): string { return errorText[code][language === 'en' ? 1 : 0] }
