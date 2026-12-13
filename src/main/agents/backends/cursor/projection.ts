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
/** Native format stays private; only deliberate message/tool content crosses into standard DTOs. */
export class CursorProjection {
  readonly messages: AgentMessage[] = []
  readonly tools: AgentToolCall[] = []
  private assistant?: AgentMessage
  private activeBlock?: string
  private run = 0
  private block = 0
  private totalText = ''
  private contentCharacters = 0
  private segmentText = ''
  private summaryCandidate?: string
  private calls = new Map<string, string>()
  private acpToolNames = new Map<string, string>()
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
    this.run++; this.block = 0; this.assistant = undefined; this.activeBlock = undefined; this.totalText = ''; this.contentCharacters = 0; this.segmentText = ''; this.summaryCandidate = undefined; this.calls.clear(); this.acpToolNames.clear(); this.sawResult = false; this.resultSucceeded = false; this.resultError = 'unknown'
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
    if (kind === 'text') this.totalText += text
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
  acpSession(id: string): void { this.nativeId(id) }
  acpResult(success: boolean, error = ''): void {
    this.receive({ type: 'result', subtype: success ? 'success' : 'error', is_error: !success, result: this.totalText, error })
  }
  acpUpdate(value: Record<string, unknown>): void {
    const kind = value.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = object(value.content)
      if (content.type === 'text' && typeof content.text === 'string') this.text(content.text, kind === 'agent_message_chunk' ? 'text' : 'thinking')
      else this.diagnostic('cursor-acp-unsupported-content')
      return
    }
    if (kind !== 'tool_call' && kind !== 'tool_call_update') return
    const id = value.toolCallId
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(id)) { this.diagnostic('cursor-acp-invalid-tool'); return }
    let name = this.acpToolNames.get(id)
    if (!name) {
      if (this.acpToolNames.size >= CURSOR_TOOL_CALL_LIMIT) throw new CursorLimitError('tool-count-limit')
      name = typeof value.kind === 'string' && /^[a-zA-Z][a-zA-Z0-9]{0,30}$/.test(value.kind) ? value.kind : 'tool'
      this.acpToolNames.set(id, name)
      this.receive({ type: 'tool_call', subtype: 'started', call_id: id, tool_call: { [`${name}ToolCall`]: { args: object(value.rawInput) } } })
    }
    if (value.status === 'completed' || value.status === 'failed') {
      const tool = this.tools.find(item => item.id === this.calls.get(id))
      if (tool?.status !== 'running') return
      const output = Array.isArray(value.content) ? value.content.map(entry => object(object(entry).content)).filter(content => content.type === 'text').map(content => string(content.text)).join('\n') : ''
      this.receive({ type: 'tool_call', subtype: 'completed', call_id: id, tool_call: { [`${name}ToolCall`]: { result: value.status === 'completed' ? { success: { output } } : { failure: { output } } } } })
    }
  }
  receive(value: unknown): void {
    const event = object(value)
    if (typeof event.type !== 'string') throw new Error('malformed-event')
    // Cursor's --print/stream-json producer emits BOTH text deltas and an Ie()
    // segment summary immediately before these boundaries. This is protocol
    // reconciliation, not generic transcript de-duplication. Equal repeated
    // deltas are retained unless the next frame proves the summary boundary.
    const summaryBoundary = event.type === 'result' || event.type === 'retry' || event.type === 'tool_call' && event.subtype === 'started' || event.type === 'interaction_query' && event.subtype === 'request'
    if (summaryBoundary) {
      const failedResult = event.type === 'result' && (event.subtype !== 'success' || event.is_error !== false)
      if (this.segmentText && this.summaryCandidate !== this.segmentText && !failedResult) throw new Error('missing-or-conflicting-segment-summary')
      this.summaryCandidate = undefined; this.segmentText = ''
    } else if (this.summaryCandidate !== undefined) {
      const text = this.summaryCandidate; this.summaryCandidate = undefined
      this.text(text, 'text'); this.segmentText += text
    }
    if (event.type === 'system' && event.subtype === 'init') {
      if (!cursorChatId(event.session_id)) throw new Error('invalid-chat-id')
      this.nativeId(event.session_id); return
    }
    if (event.type === 'assistant') {
      if (this.sawResult || !Array.isArray(event.message?.content)) throw new Error('malformed-assistant')
      const parts: string[] = []
      for (const block of event.message.content) {
        if (block?.type !== 'text' || typeof block.text !== 'string') throw new Error('unsupported-assistant-block')
        parts.push(block.text)
      }
      const text = parts.join('')
      if (text && text === this.segmentText) this.summaryCandidate = text
      else { this.text(text, 'text'); this.segmentText += text }
      return
    }
    if (event.type === 'thinking') {
      if (this.sawResult) throw new Error('late-thinking')
      if (event.subtype === 'delta' && typeof event.text === 'string') this.text(event.text, 'thinking')
      else if (event.subtype === 'completed') this.boundary()
      else this.diagnostic('cursor-unknown-thinking')
      return
    }
    if (event.type === 'tool_call') {
      if (this.sawResult || typeof event.call_id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(event.call_id) || !['started', 'completed'].includes(event.subtype)) throw new Error('malformed-tool')
      this.boundary()
      const native = object(event.tool_call), keys = Object.keys(native).filter(key => /^[a-zA-Z][a-zA-Z0-9]*ToolCall$/.test(key))
      if (keys.length !== 1) { this.diagnostic('cursor-unknown-tool-format'); return }
      const name = keys[0].replace(/ToolCall$/, ''), payload = object(native[keys[0]])
      let id = this.calls.get(event.call_id), tool = this.tools.find(item => item.id === id)
      if (!tool) {
        if (this.calls.size >= CURSOR_TOOL_CALL_LIMIT) throw new CursorLimitError('tool-count-limit')
        const message = this.message(); id = `${message.id}:tool:${event.call_id}`; this.calls.set(event.call_id, id)
        const blockId = `${message.id}:block:${++this.block}`, input = object(payload.args)
        if (JSON.stringify(input).length > 1024 * 1024) throw new CursorLimitError('tool-input-limit')
        tool = { id, messageId: message.id, blockId, name, input, status: 'running', output: [], fileChanges: [], startedAt: Date.now() }
        this.tools.push(tool); this.add({ id: blockId, messageId: message.id, kind: 'tool-call', toolCallId: id, name, inputText: JSON.stringify(input), complete: true })
      } else if (tool.name !== name || tool.status !== 'running') throw new Error('conflicting-tool')
      if (event.subtype === 'completed') {
        const result = object(payload.result), failed = ['error', 'failure', 'rejected', 'permissionDenied', 'spawnError', 'timeout'].some(key => key in result)
        const output = object(result.success ?? result.failure)
        const text = [output.stdout, output.stderr, output.content, output.output].filter(value => typeof value === 'string').join('\n')
        if (text.length > 1024 * 1024) throw new CursorLimitError('tool-output-limit')
        // An unrecognized completion is not evidence of success.
        const knownSuccess = result.success !== null && typeof result.success === 'object' && !Array.isArray(result.success)
        tool.status = failed || !knownSuccess ? 'failed' : 'succeeded'; tool.endedAt = Date.now()
        if (text) tool.output = [{ id: tool.id + ':output', toolCallId: tool.id, kind: 'text', text }]
      }
      this.emit({ type: 'tool', operation: 'replace', tool: structuredClone(tool) }); return
    }
    if (event.type === 'result') {
      if (this.sawResult) throw new Error('duplicate-result')
      const text = string(event.result)
      if (text.length > 2 * 1024 * 1024) throw new CursorLimitError('result-limit')
      this.resultSucceeded = event.subtype === 'success' && event.is_error === false
      if (this.resultSucceeded) {
        if (typeof event.result !== 'string' || !text.startsWith(this.totalText)) throw new Error('conflicting-result')
        this.text(text.slice(this.totalText.length), 'text')
      }
      this.resultError = cursorError(string(event.error) + string(event.message)); this.sawResult = true; this.boundary(); return
    }
    if (event.type === 'interaction_query') { this.diagnostic('cursor-native-interaction-not-host-controlled'); return }
    if (['user', 'connection', 'retry'].includes(event.type)) return
    this.diagnostic('cursor-unknown-event')
  }
  finish(outcome: 'completed' | 'failed' | 'cancelled', error: AgentMessageErrorCode = 'unknown'): void {
    if (outcome !== 'completed' && !this.assistant) this.message()
    // A truncated/aborted stream cannot prove whether its last candidate was a
    // delta or a summary. Keep proven content; never invent a duplicate tail.
    this.summaryCandidate = undefined; this.segmentText = ''
    this.boundary()
    if (this.assistant) {
      this.assistant.complete = true
      this.assistant.ending = outcome === 'completed' ? { reason: 'stop' } : outcome === 'cancelled' ? { reason: 'aborted' } : { reason: 'error', error: { code: error } }
      this.publish(this.assistant)
    }
    for (const tool of this.tools) if (tool.status === 'running') { tool.status = 'failed'; this.emit({ type: 'tool', operation: 'replace', tool: structuredClone(tool) }) }
  }
}
