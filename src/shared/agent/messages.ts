import type { AgentImage } from './types'

interface BlockIdentity { id: string; messageId: string }
export type AgentMessageBlock = BlockIdentity & (
  | { kind: 'text' | 'thinking'; text: string; complete: boolean }
  | { kind: 'image'; image: AgentImage; alt?: string }
  | { kind: 'tool-call'; toolCallId: string; name: string; inputText: string; complete: boolean }
)
const messageErrorCodes = ['auth', 'rate-limit', 'context-limit', 'request-options', 'model-unavailable', 'network', 'timeout', 'provider-error', 'unknown'] as const
export type AgentMessageErrorCode = typeof messageErrorCodes[number]
/** Code-only wire DTO. The renderer selects Chinese source text and translates it locally via i18n.
 * No display text, native error body, URL, credentials, headers or arbitrary metadata belong here.
 */
export interface AgentMessageError { code: AgentMessageErrorCode }
/** Normalize a locally classified code and construct a fresh allowlisted DTO; never spread native errors. */
export function createAgentMessageError(code: unknown): AgentMessageError {
  return { code: messageErrorCodes.find(known => known === code) ?? 'unknown' }
}
export type AgentMessageEnding =
  | { reason: 'stop' | 'tool-use' | 'length' | 'aborted' | 'unknown' }
  | { reason: 'error'; error: AgentMessageError }
export interface AgentMessage {
  id: string
  role: 'user' | 'assistant' | 'system' | 'summary'
  blocks: readonly AgentMessageBlock[]
  complete: boolean
  /** Message completion is NOT task settlement; retries/tools/compaction may still follow. */
  ending?: AgentMessageEnding
  createdAt?: number
}
export interface AgentFileChange {
  id: string
  toolCallId: string
  kind: 'create' | 'modify' | 'delete' | 'rename'
  /** Display/native backend paths, not permission for the public layer to open these files. */
  path: string
  previousPath?: string
  beforeText?: string
  afterText?: string
  diff?: string
  binary?: boolean
}
export type AgentToolOutputBlock = { id: string; toolCallId: string } & (
  | { kind: 'text'; text: string }
  | { kind: 'image'; image: AgentImage }
)
export interface AgentToolCall {
  id: string
  messageId: string
  blockId: string
  name: string
  input: unknown
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  output: readonly AgentToolOutputBlock[]
  fileChanges: readonly AgentFileChange[]
  startedAt?: number
  endedAt?: number
}
// Each delta identifies its parent and target. Never implicitly change the last block/message.
export type AgentContentChange =
  | { type: 'message'; operation: 'replace'; message: AgentMessage }
  | { type: 'block'; operation: 'replace'; messageId: string; block: AgentMessageBlock; /** Position among currently visible standard blocks. */ index?: number }
  | { type: 'block'; operation: 'append'; messageId: string; blockId: string; text: string }
  | { type: 'tool'; operation: 'replace'; tool: AgentToolCall }
  | { type: 'tool-output'; operation: 'append'; toolCallId: string; blockId: string; text: string }
