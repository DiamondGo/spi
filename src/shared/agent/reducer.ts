import type { AgentBackendChange } from './events'
import { AgentOperationError } from './types'
import { createAgentMessageError, type AgentFileChange, type AgentMessage, type AgentMessageBlock, type AgentToolCall } from './messages'

export interface AgentContent { messages: Map<string, AgentMessage>; tools: Map<string, AgentToolCall> }
export function emptyContent(): AgentContent { return { messages: new Map(), tools: new Map() } }
function id(value: unknown): value is string { return typeof value === 'string' && value.length > 0 }
const conflict = (): never => { throw new AgentOperationError('conflict') }
export function copyMessage(value: AgentMessage): AgentMessage {
  if (!value || !id(value.id) || !['user', 'assistant', 'system', 'summary'].includes(value.role) || typeof value.complete !== 'boolean' || !Array.isArray(value.blocks)) return conflict()
  const seen = new Set<string>()
  const blocks = value.blocks.map((block): AgentMessageBlock => {
    if (!block || !id(block.id) || block.messageId !== value.id || seen.has(block.id)) return conflict()
    seen.add(block.id)
    const identity = { id: block.id, messageId: value.id }
    if (block.kind === 'text' || block.kind === 'thinking') {
      if (typeof block.text !== 'string' || typeof block.complete !== 'boolean') return conflict()
      return { ...identity, kind: block.kind, text: block.text, complete: block.complete }
    }
    if (block.kind === 'tool-call') {
      if (!id(block.toolCallId) || typeof block.name !== 'string' || typeof block.inputText !== 'string' || typeof block.complete !== 'boolean') return conflict()
      return { ...identity, kind: block.kind, toolCallId: block.toolCallId, name: block.name, inputText: block.inputText, complete: block.complete }
    }
    if (block.kind === 'image' && block.image && typeof block.image.data === 'string' && typeof block.image.mimeType === 'string') return { ...identity, kind: 'image', image: { data: block.image.data, mimeType: block.image.mimeType }, ...(typeof block.alt === 'string' ? { alt: block.alt } : {}) }
    return conflict()
  })
  const ending = value.ending?.reason === 'error' ? { reason: 'error' as const, error: createAgentMessageError(value.ending.error?.code) }
    : value.ending ? { reason: ['stop', 'tool-use', 'length', 'aborted', 'unknown'].includes(value.ending.reason) ? value.ending.reason : 'unknown' as const } : undefined
  return { id: value.id, role: value.role, complete: value.complete, blocks, ...(ending ? { ending } : {}), ...(typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? { createdAt: value.createdAt } : {}) }
}
function pendingTools(content: AgentContent, message: AgentMessage): void {
  for (const block of message.blocks) if (block.kind === 'tool-call') {
    // A provisional streamed call ID may become the native ID at the SAME stable block.
    for (const [key, tool] of content.tools) if (tool.messageId === message.id && tool.blockId === block.id && tool.id !== block.toolCallId && tool.status === 'pending') content.tools.delete(key)
    const previous = content.tools.get(block.toolCallId)
    if (!previous || previous.status === 'pending') {
      let input: unknown = previous?.input ?? {}; try { input = JSON.parse(block.inputText) } catch { /* Partial JSON is display-only until replaced. */ }
      content.tools.set(block.toolCallId, previous ? { ...previous, name: block.name, input } : { id: block.toolCallId, messageId: message.id, blockId: block.id, name: block.name, input, status: 'pending', output: [], fileChanges: [] })
    }
  }
}
export function copyTool(value: AgentToolCall, content: AgentContent): AgentToolCall {
  const parent = content.messages.get(value?.messageId), block = parent?.blocks.find(item => item.id === value.blockId)
  if (!value || !id(value.id) || !block || block.kind !== 'tool-call' || block.toolCallId !== value.id || typeof value.name !== 'string' || !['pending', 'running', 'succeeded', 'failed', 'cancelled'].includes(value.status) || !Array.isArray(value.output) || !Array.isArray(value.fileChanges)) return conflict()
  const output = value.output.map(item => {
    if (!item || !id(item.id) || item.toolCallId !== value.id) return conflict()
    if (item.kind === 'text' && typeof item.text === 'string') return { id: item.id, toolCallId: value.id, kind: 'text' as const, text: item.text }
    if (item.kind === 'image' && item.image && typeof item.image.data === 'string' && typeof item.image.mimeType === 'string') return { id: item.id, toolCallId: value.id, kind: 'image' as const, image: { data: item.image.data, mimeType: item.image.mimeType } }
    return conflict()
  })
  const fileChanges = value.fileChanges.map((item): AgentFileChange => {
    if (!item || !id(item.id) || item.toolCallId !== value.id || !['create', 'modify', 'delete', 'rename'].includes(item.kind) || typeof item.path !== 'string') return conflict()
    return { id: item.id, toolCallId: value.id, kind: item.kind, path: item.path,
      ...(typeof item.previousPath === 'string' ? { previousPath: item.previousPath } : {}), ...(typeof item.beforeText === 'string' ? { beforeText: item.beforeText } : {}),
      ...(typeof item.afterText === 'string' ? { afterText: item.afterText } : {}), ...(typeof item.diff === 'string' ? { diff: item.diff } : {}), ...(typeof item.binary === 'boolean' ? { binary: item.binary } : {}) }
  })
  return { id: value.id, messageId: value.messageId, blockId: value.blockId, name: value.name, input: structuredClone(value.input), status: value.status, output, fileChanges,
    ...(typeof value.startedAt === 'number' ? { startedAt: value.startedAt } : {}), ...(typeof value.endedAt === 'number' ? { endedAt: value.endedAt } : {}) }
}
export function replaceContent(messages: readonly AgentMessage[], tools: readonly AgentToolCall[]): AgentContent {
  if (!Array.isArray(messages) || !Array.isArray(tools)) return conflict()
  const content = emptyContent()
  for (const value of messages) { const message = copyMessage(value); if (content.messages.has(message.id)) return conflict(); content.messages.set(message.id, message) }
  for (const message of content.messages.values()) pendingTools(content, message)
  const seen = new Set<string>()
  for (const value of tools) { const tool = copyTool(value, content); if (seen.has(tool.id)) return conflict(); seen.add(tool.id); content.tools.set(tool.id, tool) }
  return content
}
/** Pure ID-addressed updates. No implicit last message, text de-duplication, I/O or operation replay. */
export function applyContent(content: AgentContent, change: AgentBackendChange): boolean {
  if (change.type === 'message') {
    const message = copyMessage(change.message); content.messages.set(message.id, message); pendingTools(content, message); return true
  }
  if (change.type === 'block') {
    const parent = content.messages.get(change.messageId); if (!parent) return conflict()
    const blocks = [...parent.blocks], at = blocks.findIndex(block => block.id === (change.operation === 'append' ? change.blockId : change.block.id))
    if (change.operation === 'append') {
      const block = blocks[at]
      if (!block || (block.kind !== 'text' && block.kind !== 'thinking') || typeof change.text !== 'string') return conflict()
      blocks[at] = { ...block, text: block.text + change.text }
    } else {
      if (change.index !== undefined) {
        if (!Number.isSafeInteger(change.index) || change.index < 0 || change.index > blocks.length - (at < 0 ? 0 : 1)) return conflict()
        if (at >= 0) blocks.splice(at, 1)
        blocks.splice(change.index, 0, change.block)
      } else if (at < 0) blocks.push(change.block); else blocks[at] = change.block
    }
    const message = copyMessage({ ...parent, blocks }); content.messages.set(message.id, message); pendingTools(content, message); return true
  }
  if (change.type === 'tool') { const tool = copyTool(change.tool, content); content.tools.set(tool.id, tool); return true }
  if (change.type === 'tool-output') {
    const tool = content.tools.get(change.toolCallId); if (!tool || !id(change.blockId) || typeof change.text !== 'string') return conflict()
    const output = [...tool.output], at = output.findIndex(block => block.id === change.blockId), previous = output[at]
    if (previous && previous.kind !== 'text') return conflict()
    const block = { id: change.blockId, toolCallId: tool.id, kind: 'text' as const, text: (previous?.kind === 'text' ? previous.text : '') + change.text }
    if (at < 0) output.push(block); else output[at] = block
    content.tools.set(tool.id, { ...tool, output }); return true
  }
  if (change.type === 'history') { const next = replaceContent(change.messages, change.tools); content.messages = next.messages; content.tools = next.tools; return true }
  return false
}
export function contentSnapshot(content: AgentContent) { return structuredClone({ messages: [...content.messages.values()], tools: [...content.tools.values()] }) }
export function cumulativeTool(change: AgentBackendChange): change is Extract<AgentBackendChange, { type: 'tool' }> { return change.type === 'tool' && change.operation === 'replace' && change.tool.status === 'running' }
