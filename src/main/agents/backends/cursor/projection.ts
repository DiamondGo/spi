import { CursorLimitError, CURSOR_TOOL_CALL_LIMIT } from './limits'
import type { AgentBackendChange } from '../../../../shared/agent/events'
import type { AgentMessage, AgentMessageBlock, AgentMessageErrorCode, AgentToolCall } from '../../../../shared/agent/messages'

export const cursorChatId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
const object = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {}
const string = (v: unknown): string => typeof v === 'string' ? v : ''
export function cursorError(value: string): AgentMessageErrorCode {
  if (/auth|log.?in|api.?key|401|403/i.test(value)) return 'auth'
  if (/429|rate.?limit|quota/i.test(value)) return 'rate-limit'
  if (/context.{0,20}(?:limit|length)|too many tokens/i.test(value)) return 'context-limit'
  if (/timeout|timed out/i.test(value)) return 'timeout'
  if (/network|fetch failed|ECONN|ENOTFOUND/i.test(value)) return 'network'
  return 'unknown'
}
/** Native ACP updates stay private; only deliberate message/tool content crosses into standard DTOs. */
export class CursorProjection {
  readonly messages: AgentMessage[] = []
  readonly tools: AgentToolCall[] = []
  private assistant?: AgentMessage
  private activeBlock?: string
  private run = 0
  private block = 0
  private contentCharacters = 0
  private calls = new Map<string, string>()
  private notices = new Set<string>()
  sawResult = false
  resultSucceeded = false
  resultError: AgentMessageErrorCode = 'unknown'
  constructor(private prefix: string, private emit: (change: AgentBackendChange) => void, private nativeId: (id: string) => void) {}
  private publish(message: AgentMessage): void { this.emit({ type: 'message', operation: 'replace', message: structuredClone(message) }) }
  private diagnostic(code: string): void {
    if (this.notices.has(code)) return
    this.notices.add(code); this.emit({ type: 'diagnostic', category: 'unsupported-event', code })
  }
  begin(text: string): void {
    this.run++; this.block = 0; this.assistant = undefined; this.activeBlock = undefined; this.contentCharacters = 0; this.calls.clear(); this.sawResult = false; this.resultSucceeded = false; this.resultError = 'unknown'
    const message: AgentMessage = { id: `${this.prefix}:user:${this.run}`, role: 'user', complete: true, blocks: [{ id: `${this.prefix}:user:${this.run}:text`, messageId: `${this.prefix}:user:${this.run}`, kind: 'text', text, complete: true }] }
    this.messages.push(message); this.publish(message)
  }
  private message(): AgentMessage {
    if (!this.assistant) {
      this.assistant = { id: `${this.prefix}:assistant:${this.run}`, role: 'assistant', complete: false, blocks: [] }
      this.messages.push(this.assistant); this.publish(this.assistant)
    }
    return this.assistant
  }
  private add(block: AgentMessageBlock): void {
    const message = this.message()
    if (message.blocks.length >= 4096) throw new CursorLimitError('block-count-limit')
    message.blocks = [...message.blocks, block]
    this.emit({ type: 'block', operation: 'replace', messageId: message.id, block: structuredClone(block) })
  }
  private text(text: string, kind: 'text' | 'thinking'): void {
    if (!text) return
    if (text.length > 1024 * 1024 || this.contentCharacters + text.length > 2 * 1024 * 1024) throw new CursorLimitError('content-limit')
    this.contentCharacters += text.length
    const message = this.message(), last = message.blocks.find(block => block.id === this.activeBlock)
    if (last?.kind === kind && !last.complete) {
      if (last.text.length + text.length > 1024 * 1024) throw new CursorLimitError('block-limit')
      message.blocks = message.blocks.map(block => block === last ? { ...last, text: last.text + text } : block)
      this.emit({ type: 'block', operation: 'append', messageId: message.id, blockId: last.id, text })
    } else {
      const id = `${message.id}:block:${++this.block}`; this.activeBlock = id
      this.add({ id, messageId: message.id, kind, text, complete: false })
    }
  }
  private boundary(): void {
    const message = this.assistant
    if (message) for (const value of message.blocks) if (value.kind !== 'image' && !value.complete) {
      const block = { ...value, complete: true }; message.blocks = message.blocks.map(item => item.id === block.id ? block : item)
      this.emit({ type: 'block', operation: 'replace', messageId: message.id, block })
    }
    this.activeBlock = undefined
  }
  session(id: string): void { this.nativeId(id) }
  update(value: Record<string, unknown>): void {
    if (this.sawResult) throw new Error('late-update')
    const kind = value.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = object(value.content)
      if (content.type === 'text' && typeof content.text === 'string') this.text(content.text, kind === 'agent_message_chunk' ? 'text' : 'thinking')
      else this.diagnostic('cursor-acp-unsupported-content')
      return
    }
    // Command lists, plans, mode/config/session-info updates are native UI hints with no standard projection.
    if (kind === 'tool_call' || kind === 'tool_call_update') this.tool(value)
  }
  private tool(value: Record<string, unknown>): void {
    const nativeId = value.toolCallId
    if (typeof nativeId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(nativeId)) { this.diagnostic('cursor-acp-invalid-tool'); return }
    let tool = this.tools.find(item => item.id === this.calls.get(nativeId))
    if (!tool) {
      if (this.calls.size >= CURSOR_TOOL_CALL_LIMIT) throw new CursorLimitError('tool-count-limit')
      this.boundary()
      const name = typeof value.kind === 'string' && /^[a-zA-Z][a-zA-Z0-9]{0,30}$/.test(value.kind) ? value.kind : 'tool', input = object(value.rawInput)
      if (JSON.stringify(input).length > 1024 * 1024) throw new CursorLimitError('tool-input-limit')
      const message = this.message(), id = `${message.id}:tool:${nativeId}`, blockId = `${message.id}:block:${++this.block}`
      this.calls.set(nativeId, id)
      tool = { id, messageId: message.id, blockId, name, input, status: 'running', output: [], fileChanges: [], startedAt: Date.now() }
      this.tools.push(tool); this.add({ id: blockId, messageId: message.id, kind: 'tool-call', toolCallId: id, name, inputText: JSON.stringify(input), complete: true })
      this.emit({ type: 'tool', operation: 'replace', tool: structuredClone(tool) })
    }
    if ((value.status !== 'completed' && value.status !== 'failed') || tool.status !== 'running') return
    this.boundary()
    const text = Array.isArray(value.content) ? value.content.map(entry => object(object(entry).content)).filter(content => content.type === 'text').map(content => string(content.text)).join('\n') : ''
    if (text.length > 1024 * 1024) throw new CursorLimitError('tool-output-limit')
    tool.status = value.status === 'completed' ? 'succeeded' : 'failed'; tool.endedAt = Date.now()
    if (text) tool.output = [{ id: tool.id + ':output', toolCallId: tool.id, kind: 'text', text }]
    this.emit({ type: 'tool', operation: 'replace', tool: structuredClone(tool) })
  }
  result(success: boolean, error = ''): void {
    if (this.sawResult) throw new Error('duplicate-result')
    this.resultSucceeded = success; this.resultError = cursorError(error); this.sawResult = true; this.boundary()
  }
  finish(outcome: 'completed' | 'failed' | 'cancelled', error: AgentMessageErrorCode = 'unknown'): void {
    if (outcome !== 'completed' && !this.assistant) this.message()
    this.boundary()
    if (this.assistant) {
      this.assistant.complete = true
      this.assistant.ending = outcome === 'completed' ? { reason: 'stop' } : outcome === 'cancelled' ? { reason: 'aborted' } : { reason: 'error', error: { code: error } }
      this.publish(this.assistant)
    }
    for (const tool of this.tools) if (tool.status === 'running') { tool.status = 'failed'; this.emit({ type: 'tool', operation: 'replace', tool: structuredClone(tool) }) }
  }
}
