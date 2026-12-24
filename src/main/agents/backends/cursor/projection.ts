import type { AgentBackendChange } from '../../../../shared/agent/events'
import type { AgentFileChange, AgentMessage, AgentMessageBlock, AgentMessageEnding, AgentMessageErrorCode, AgentToolCall } from '../../../../shared/agent/messages'
import type { AgentImage } from '../../../../shared/agent/types'

export const cursorChatId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
const object = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {}
const string = (v: unknown): string => typeof v === 'string' ? v : ''
export const CURSOR_TEXT_LIMIT = 1024 * 1024
export const CURSOR_TOOL_TEXT_LIMIT = 64 * 1024
export const CURSOR_TOOL_LIMIT = 4096
const BLOCK_LIMIT = 4096
function clip(text: string, limit: number): string { return text.length > limit ? text.slice(0, limit) + '\n…' : text }
export function cursorError(value: string): AgentMessageErrorCode {
  if (/auth|log.?in|api.?key|credential|unauthenticated|401|403/i.test(value)) return 'auth'
  if (/429|rate.?limit|quota|resource.?exhausted/i.test(value)) return 'rate-limit'
  if (/context.{0,20}(?:limit|length|window)|too many tokens/i.test(value)) return 'context-limit'
  if (/model/i.test(value) && /unknown|not available|unavailable|not specified/i.test(value)) return 'model-unavailable'
  if (/timeout|timed out|deadline exceeded/i.test(value)) return 'timeout'
  if (/network|fetch failed|ECONN|ENOTFOUND|unavailable/i.test(value)) return 'network'
  return 'unknown'
}
type Outcome = 'completed' | 'failed' | 'cancelled'
/** Native ACP updates stay private; only deliberate message/tool content crosses into standard DTOs. */
export class CursorProjection {
  messages: AgentMessage[] = []
  tools: AgentToolCall[] = []
  private assistant?: AgentMessage
  private user?: AgentMessage
  private activeBlock?: string
  private ordinal = 0
  private block = 0
  private calls = new Map<string, string>()
  private notices = new Set<string>()
  private replaying = false
  constructor(private prefix: string, private emit: (change: AgentBackendChange) => void) {}
  private publish(message: AgentMessage): void { if (!this.replaying) this.emit({ type: 'message', operation: 'replace', message: structuredClone(message) }) }
  diagnostic(code: string): void {
    if (this.notices.has(code)) return
    this.notices.add(code); this.emit({ type: 'diagnostic', category: 'unsupported-event', code })
  }
  /** session/load replays the whole conversation; it is published once as a history replacement. */
  beginReplay(): void { this.replaying = true; this.messages = []; this.tools = []; this.assistant = undefined; this.user = undefined; this.activeBlock = undefined; this.calls.clear() }
  endReplay(): void {
    this.boundary(true)
    for (const message of this.messages) if (!message.complete) this.messages[this.messages.indexOf(message)] = { ...message, complete: true, ...(message.role === 'assistant' ? { ending: { reason: 'stop' } } : {}) }
    for (const tool of this.tools) if (tool.status === 'running' || tool.status === 'pending') tool.status = 'cancelled'
    this.replaying = false; this.assistant = undefined; this.user = undefined; this.activeBlock = undefined
    this.emit({ type: 'history', operation: 'replace', messages: structuredClone(this.messages), tools: structuredClone(this.tools) })
  }
  begin(text: string, images: readonly AgentImage[] = []): void {
    this.boundary(); this.assistant = undefined; this.user = undefined; this.activeBlock = undefined; this.calls.clear()
    const id = `${this.prefix}:user:${++this.ordinal}`
    const blocks: AgentMessageBlock[] = images.map((image, index) => ({ id: `${id}:image:${index}`, messageId: id, kind: 'image', image: { ...image } }))
    if (text) blocks.push({ id: `${id}:text`, messageId: id, kind: 'text', text, complete: true })
    const message: AgentMessage = { id, role: 'user', complete: true, blocks, createdAt: Date.now() }
    this.messages.push(message); this.publish(message)
  }
  private message(): AgentMessage {
    if (!this.assistant) {
      this.user = undefined
      this.assistant = { id: `${this.prefix}:assistant:${++this.ordinal}`, role: 'assistant', complete: false, blocks: [] }
      this.messages.push(this.assistant); this.publish(this.assistant)
    }
    return this.assistant
  }
  private add(message: AgentMessage, block: AgentMessageBlock): boolean {
    if (message.blocks.length >= BLOCK_LIMIT) { this.diagnostic('cursor-block-limit'); return false }
    message.blocks = [...message.blocks, block]
    if (!this.replaying) this.emit({ type: 'block', operation: 'replace', messageId: message.id, block: structuredClone(block) })
    return true
  }
  private replayUser(text: string): void {
    if (!this.user) {
      this.boundary(); this.assistant = undefined
      this.user = { id: `${this.prefix}:user:${++this.ordinal}`, role: 'user', complete: true, blocks: [] }
      this.messages.push(this.user)
    }
    this.append(this.user, text, 'text')
  }
  private append(message: AgentMessage, text: string, kind: 'text' | 'thinking'): void {
    if (!text) return
    const last = message.blocks.find(block => block.id === this.activeBlock)
    if (last && last.kind === kind && !last.complete) {
      if (last.text.length >= CURSOR_TEXT_LIMIT) { this.diagnostic('cursor-text-limit'); return }
      const piece = text.slice(0, CURSOR_TEXT_LIMIT - last.text.length)
      message.blocks = message.blocks.map(block => block === last ? { ...last, text: last.text + piece } : block)
      if (!this.replaying) this.emit({ type: 'block', operation: 'append', messageId: message.id, blockId: last.id, text: piece })
    } else {
      const id = `${message.id}:block:${++this.block}`
      if (this.add(message, { id, messageId: message.id, kind, text: text.slice(0, CURSOR_TEXT_LIMIT), complete: false })) this.activeBlock = id
    }
  }
  private boundary(silent = this.replaying): void {
    for (const message of [this.assistant, this.user]) if (message) for (const value of message.blocks) if (value.kind !== 'image' && !value.complete) {
      const block = { ...value, complete: true }; message.blocks = message.blocks.map(item => item.id === block.id ? block : item)
      if (!silent) this.emit({ type: 'block', operation: 'replace', messageId: message.id, block })
    }
    this.activeBlock = undefined
  }
  update(value: Record<string, unknown>): void {
    const kind = value.sessionUpdate
    if (kind === 'user_message_chunk') {
      // Live turns already projected the submitted prompt; only a replay reconstructs user messages.
      if (!this.replaying) return
      const content = object(value.content)
      if (content.type === 'text') this.replayUser(string(content.text))
      else this.diagnostic('cursor-acp-unsupported-content')
      return
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = object(value.content)
      if (content.type === 'text' && typeof content.text === 'string') this.append(this.message(), content.text, kind === 'agent_message_chunk' ? 'text' : 'thinking')
      else this.diagnostic('cursor-acp-unsupported-content')
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') { this.tool(value); return }
    if (kind === 'plan') return
    this.diagnostic('cursor-acp-unsupported-update')
  }
  private tool(value: Record<string, unknown>): void {
    const nativeId = value.toolCallId
    if (typeof nativeId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(nativeId)) { this.diagnostic('cursor-acp-invalid-tool'); return }
    let tool = this.tools.find(item => item.id === this.calls.get(nativeId))
    if (!tool) {
      if (this.tools.length >= CURSOR_TOOL_LIMIT) { this.diagnostic('cursor-tool-limit'); return }
      this.boundary()
      const name = [value.name, value.kind].find((item): item is string => typeof item === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(item)) ?? 'tool'
      const raw = object(value.rawInput), inputText = clip(JSON.stringify(raw), CURSOR_TOOL_TEXT_LIMIT)
      const input = inputText.length < CURSOR_TOOL_TEXT_LIMIT ? raw : { truncated: true }
      const message = this.message(), id = `${message.id}:tool:${nativeId}`, blockId = `${message.id}:block:${++this.block}`
      this.calls.set(nativeId, id)
      tool = { id, messageId: message.id, blockId, name, input, status: 'running', output: [], fileChanges: [], startedAt: Date.now() }
      this.tools.push(tool)
      this.add(message, { id: blockId, messageId: message.id, kind: 'tool-call', toolCallId: id, name, inputText, complete: true })
    }
    const status = value.status === 'pending' ? 'pending' : value.status === 'in_progress' ? 'running' : value.status === 'completed' ? 'succeeded' : value.status === 'failed' ? 'failed' : undefined
    if (tool.status === 'succeeded' || tool.status === 'failed' || tool.status === 'cancelled') { if (!this.replaying) return }
    if (status) tool.status = status
    const content = Array.isArray(value.content) ? value.content.map(object) : []
    const text = content.filter(entry => entry.type === 'content' && object(entry.content).type === 'text').map(entry => string(object(entry.content).text)).join('\n') ||
      (status === 'failed' && typeof value.rawOutput === 'string' ? value.rawOutput : '')
    if (text) tool.output = [{ id: tool.id + ':output', toolCallId: tool.id, kind: 'text', text: clip(text, CURSOR_TOOL_TEXT_LIMIT) }]
    const changes: AgentFileChange[] = content.filter(entry => entry.type === 'diff' && typeof entry.path === 'string' && entry.path).slice(0, 64).map((entry, index) => {
      const before = typeof entry.oldText === 'string' ? entry.oldText : undefined, after = typeof entry.newText === 'string' ? entry.newText : undefined
      const large = (before?.length ?? 0) + (after?.length ?? 0) > CURSOR_TOOL_TEXT_LIMIT * 4
      return { id: `${tool!.id}:change:${index}`, toolCallId: tool!.id, kind: before === undefined ? 'create' : 'modify', path: entry.path.slice(0, 4096),
        ...(large ? {} : { ...(before !== undefined ? { beforeText: before } : {}), ...(after !== undefined ? { afterText: after } : {}) }) }
    })
    if (changes.length) tool.fileChanges = changes
    if (status === 'succeeded' || status === 'failed') tool.endedAt = Date.now()
    if (!this.replaying) this.emit({ type: 'tool', operation: 'replace', tool: structuredClone(tool) })
  }
  /** Settle the live turn. Tools that never reported an end are cancelled, never shown as still running. */
  finish(outcome: Outcome, ending?: AgentMessageEnding, error: AgentMessageErrorCode = 'unknown'): void {
    if (outcome !== 'completed' && !this.assistant) this.message()
    this.boundary()
    if (this.assistant) {
      this.assistant.complete = true
      this.assistant.ending = outcome === 'completed' ? ending ?? { reason: 'stop' } : outcome === 'cancelled' ? { reason: 'aborted' } : { reason: 'error', error: { code: error } }
      this.publish(this.assistant)
    }
    for (const tool of this.tools) if (tool.status === 'running' || tool.status === 'pending') { tool.status = 'cancelled'; tool.endedAt = Date.now(); this.emit({ type: 'tool', operation: 'replace', tool: structuredClone(tool) }) }
    this.assistant = undefined; this.user = undefined
  }
  toolIdFor(nativeId: string): string | undefined { return this.calls.get(nativeId) }
}
