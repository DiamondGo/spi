import type { AgentBackendChange } from '../../../../shared/agent/events'
import type { AgentFileChange, AgentMessage, AgentMessageBlock, AgentMessageEnding, AgentMessageErrorCode, AgentToolCall } from '../../../../shared/agent/messages'
import type { AgentImage } from '../../../../shared/agent/types'

const object = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {}
const string = (v: unknown): string => typeof v === 'string' ? v : ''
export const CLAUDE_TEXT_LIMIT = 1024 * 1024
export const CLAUDE_TOOL_TEXT_LIMIT = 64 * 1024
export const CLAUDE_TOOL_LIMIT = 4096
const BLOCK_LIMIT = 4096
const IMAGE_LIMIT = 8 * 1024 * 1024
function clip(text: string, limit: number): string { return text.length > limit ? text.slice(0, limit) + '\n…' : text }
export function claudeError(value: string): AgentMessageErrorCode {
  if (/auth|log.?in|credential|unauthenticated|401|403|subscription/i.test(value)) return 'auth'
  if (/429|rate.?limit|quota|usage limit|overloaded/i.test(value)) return 'rate-limit'
  if (/context.{0,20}(?:limit|length|window)|too many tokens|prompt is too long/i.test(value)) return 'context-limit'
  if (/model/i.test(value) && /unknown|not available|unavailable|not found|invalid/i.test(value)) return 'model-unavailable'
  if (/timeout|timed out|deadline exceeded/i.test(value)) return 'timeout'
  if (/network|fetch failed|ECONN|ENOTFOUND|socket hang up/i.test(value)) return 'network'
  return 'unknown'
}
const toolName = (value: Record<string, unknown>): string =>
  [object(object(value._meta).claudeCode).toolName, value.name, value.kind].find((item): item is string => typeof item === 'string' && /^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$/.test(item)) ?? 'tool'
type Outcome = 'completed' | 'failed' | 'cancelled'
/** Native ACP updates stay private; only deliberate message/tool content crosses into standard DTOs. */
export class ClaudeProjection {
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
  private userMessage(text: string, images: readonly AgentImage[]): void {
    const id = `${this.prefix}:user:${++this.ordinal}`
    const blocks: AgentMessageBlock[] = images.map((image, index) => ({ id: `${id}:image:${index}`, messageId: id, kind: 'image', image: { ...image } }))
    if (text) blocks.push({ id: `${id}:text`, messageId: id, kind: 'text', text, complete: true })
    const message: AgentMessage = { id, role: 'user', complete: true, blocks, createdAt: Date.now() }
    this.messages.push(message); this.publish(message)
  }
  begin(text: string, images: readonly AgentImage[]): void {
    this.boundary(); this.assistant = undefined; this.user = undefined; this.activeBlock = undefined; this.calls.clear()
    this.userMessage(text, images)
  }
  /** A message injected into the running turn: the reply so far ends, later output continues in a new reply. */
  steer(text: string, images: readonly AgentImage[]): void {
    this.boundary()
    if (this.assistant) { this.assistant.complete = true; this.assistant.ending = { reason: 'stop' }; this.publish(this.assistant) }
    this.assistant = undefined; this.user = undefined; this.activeBlock = undefined
    this.userMessage(text, images)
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
    if (message.blocks.length >= BLOCK_LIMIT) { this.diagnostic('claude-block-limit'); return false }
    message.blocks = [...message.blocks, block]
    if (!this.replaying) this.emit({ type: 'block', operation: 'replace', messageId: message.id, block: structuredClone(block) })
    return true
  }
  private replayUser(): AgentMessage {
    if (!this.user) {
      this.boundary(); this.assistant = undefined
      this.user = { id: `${this.prefix}:user:${++this.ordinal}`, role: 'user', complete: true, blocks: [] }
      this.messages.push(this.user)
    }
    return this.user
  }
  private append(message: AgentMessage, text: string, kind: 'text' | 'thinking'): void {
    if (!text) return
    const last = message.blocks.find(block => block.id === this.activeBlock)
    if (last && last.kind === kind && !last.complete) {
      if (last.text.length >= CLAUDE_TEXT_LIMIT) { this.diagnostic('claude-text-limit'); return }
      const piece = text.slice(0, CLAUDE_TEXT_LIMIT - last.text.length)
      message.blocks = message.blocks.map(block => block === last ? { ...last, text: last.text + piece } : block)
      if (!this.replaying) this.emit({ type: 'block', operation: 'append', messageId: message.id, blockId: last.id, text: piece })
    } else {
      if (last && last.kind !== 'image' && !last.complete) this.boundary()
      const id = `${message.id}:block:${++this.block}`
      if (this.add(message, { id, messageId: message.id, kind, text: text.slice(0, CLAUDE_TEXT_LIMIT), complete: false })) this.activeBlock = id
    }
  }
  private boundary(silent = this.replaying): void {
    for (const message of [this.assistant, this.user]) if (message) for (const value of message.blocks) if (value.kind !== 'image' && !value.complete) {
      const block = { ...value, complete: true }; message.blocks = message.blocks.map(item => item.id === block.id ? block : item)
      if (!silent) this.emit({ type: 'block', operation: 'replace', messageId: message.id, block })
    }
    this.activeBlock = undefined
  }
  /** Replayed user content: text, images and @-mentioned files; anything else is reported once. */
  private replayContent(content: Record<string, any>): void {
    if (content.type === 'text') this.append(this.replayUser(), string(content.text), 'text')
    else if (content.type === 'image' && typeof content.data === 'string' && content.data.length <= IMAGE_LIMIT && /^image\/(?:png|jpeg|gif|webp)$/i.test(string(content.mimeType))) {
      const message = this.replayUser(), id = `${message.id}:image:${++this.block}`
      this.boundary(); this.add(message, { id, messageId: message.id, kind: 'image', image: { mimeType: content.mimeType, data: content.data } })
    } else if (content.type === 'resource_link' && typeof content.uri === 'string') this.append(this.replayUser(), ` @${string(content.name) || content.uri} `, 'text')
    else if (content.type === 'resource' && typeof object(content.resource).text === 'string') this.append(this.replayUser(), clip(object(content.resource).text, CLAUDE_TOOL_TEXT_LIMIT), 'text')
    else this.diagnostic('claude-acp-unsupported-content')
  }
  update(value: Record<string, unknown>): void {
    const kind = value.sessionUpdate
    if (kind === 'user_message_chunk') {
      // Live turns already projected the submitted prompt; only a replay reconstructs user messages.
      if (this.replaying) this.replayContent(object(value.content))
      return
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = object(value.content)
      if (content.type === 'text' && typeof content.text === 'string') this.append(this.message(), content.text, kind === 'agent_message_chunk' ? 'text' : 'thinking')
      else this.diagnostic('claude-acp-unsupported-content')
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') { this.tool(value); return }
    if (kind === 'plan') return
    this.diagnostic('claude-acp-unsupported-update')
  }
  private tool(value: Record<string, unknown>): void {
    const nativeId = value.toolCallId
    if (typeof nativeId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(nativeId)) { this.diagnostic('claude-acp-invalid-tool'); return }
    let tool = this.tools.find(item => item.id === this.calls.get(nativeId))
    if (!tool) {
      if (this.tools.length >= CLAUDE_TOOL_LIMIT) { this.diagnostic('claude-tool-limit'); return }
      this.boundary()
      const name = toolName(value)
      const message = this.message(), id = `${message.id}:tool:${nativeId}`, blockId = `${message.id}:block:${++this.block}`
      this.calls.set(nativeId, id)
      tool = { id, messageId: message.id, blockId, name, input: {}, status: 'running', output: [], fileChanges: [], startedAt: Date.now() }
      this.tools.push(tool)
      this.add(message, { id: blockId, messageId: message.id, kind: 'tool-call', toolCallId: id, name, inputText: '{}', complete: true })
    }
    const status = value.status === 'pending' ? 'pending' : value.status === 'in_progress' ? 'running' : value.status === 'completed' ? 'succeeded' : value.status === 'failed' ? 'failed' : undefined
    if (tool.status === 'succeeded' || tool.status === 'failed' || tool.status === 'cancelled') { if (!this.replaying) return }
    if (status) tool.status = status
    // Claude streams the tool input after announcing the call; the latest complete input wins.
    const raw = object(value.rawInput)
    if (Object.keys(raw).length) {
      const inputText = clip(JSON.stringify(raw), CLAUDE_TOOL_TEXT_LIMIT)
      tool.input = inputText.length < CLAUDE_TOOL_TEXT_LIMIT ? raw : { truncated: true }
      const message = this.messages.find(item => item.id === tool!.messageId), block = message?.blocks.find(item => item.id === tool!.blockId)
      if (message && block?.kind === 'tool-call' && block.inputText !== inputText) {
        const next = { ...block, inputText }
        message.blocks = message.blocks.map(item => item === block ? next : item)
        if (!this.replaying) this.emit({ type: 'block', operation: 'replace', messageId: message.id, block: structuredClone(next) })
      }
    }
    const content = Array.isArray(value.content) ? value.content.map(object) : []
    const text = content.filter(entry => entry.type === 'content' && object(entry.content).type === 'text').map(entry => string(object(entry.content).text)).join('\n') ||
      ((status === 'succeeded' || status === 'failed') && typeof value.rawOutput === 'string' ? value.rawOutput : '')
    if (text) tool.output = [{ id: tool.id + ':output', toolCallId: tool.id, kind: 'text', text: clip(text, CLAUDE_TOOL_TEXT_LIMIT) }]
    const changes: AgentFileChange[] = content.filter(entry => entry.type === 'diff' && typeof entry.path === 'string' && entry.path).slice(0, 64).map((entry, index) => {
      const before = typeof entry.oldText === 'string' ? entry.oldText : undefined, after = typeof entry.newText === 'string' ? entry.newText : undefined
      const large = (before?.length ?? 0) + (after?.length ?? 0) > CLAUDE_TOOL_TEXT_LIMIT * 4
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
