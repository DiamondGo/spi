import type { PendingMessagesSnapshot, PiState } from '../../../../shared/types'
import { AgentOutboxDispatchingError } from '../../messageQueue'
import type { AgentOutboxDelivery, AgentOutboxRunState, AgentOutboxSnapshot } from '../../messageQueue'

export function piOutboxEdit<T>(invoke: () => T): T {
  try { return invoke() } catch (error) { if (error instanceof AgentOutboxDispatchingError) throw new Error('消息已交付 Pi，不能再修改或取消'); throw error }
}
export function piOutboxState(state: PiState): AgentOutboxRunState { return { busy: !!state.isStreaming || !!state.isCompacting, activeRun: !!state.isStreaming } }
/** Legacy successful RPCs may lack disposition. That is NOT an invented handled/settled receipt. */
export function piOutboxAccepted(value: unknown): AgentOutboxDelivery {
  const disposition = value && typeof value === 'object' ? (value as { disposition?: unknown }).disposition : undefined
  if (disposition === undefined) return { status: 'accepted', disposition: 'acknowledged' }
  return disposition === 'started' || disposition === 'queued' || disposition === 'handled' ? { status: 'accepted', disposition } : { status: 'uncertain' }
}
export function piOutboxSnapshot(snapshot: AgentOutboxSnapshot): PendingMessagesSnapshot {
  return { sessionId: snapshot.sessionId, version: snapshot.version, paused: snapshot.paused, items: snapshot.items.map(item => ({
    id: item.id, revision: item.revision, text: item.text, images: item.images.map(image => ({ ...image })), priority: item.priority, status: item.status,
    ...(item.error === 'delivery-uncertain' ? { error: '交付未确认，请查看对话后再决定是否重试' } : {})
  })) }
}
