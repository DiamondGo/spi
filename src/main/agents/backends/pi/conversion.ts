import { createHash } from 'crypto'
import type { PiRecord, PiState } from '../../../../shared/types'
import { AgentOperationError } from '../../../../shared/agent/types'
import type { AgentBackendState, AgentModelDescriptor, AgentNativeQueueSnapshot } from '../../../../shared/agent/types'
import { createAgentMessageError } from '../../../../shared/agent/messages'
import type { AgentMessage, AgentMessageBlock, AgentMessageEnding, AgentMessageErrorCode, AgentToolCall } from '../../../../shared/agent/messages'
import { validateAgentInteraction, validateAgentInteractionAnswer } from '../../../../shared/agent/interactions'
import type { AgentInteraction, AgentInteractionAnswer } from '../../../../shared/agent/interactions'
import { recognizeToolApproval } from './approvals'
import { PI_APPROVAL_SCOPE } from './capabilities'

export function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
export const text = (value: unknown): string => typeof value === 'string' ? value : ''
export function stableId(prefix: string, key: string): string { return prefix + ':' + createHash('sha256').update(key).digest('hex').slice(0, 24) }

/** Classify locally. Neither provider bodies nor arbitrary original error codes cross the DTO boundary. */
export function piMessageError(value: unknown): AgentMessageErrorCode {
  const error = record(value), message = typeof value === 'string' ? value.slice(0, 4096) : text(error.message).slice(0, 4096)
  const status = typeof error.status === 'number' ? error.status : Number(/\b(400|401|403|404|413|422|429|500|502|503|504)\b/.exec(message)?.[1])
  if (status === 401 || status === 403 || /authenticat|unauthoriz|forbidden|api.?key|credential/i.test(message)) return 'auth'
  if (status === 429 || /rate.?limit|quota/i.test(message)) return 'rate-limit'
  if (status === 413 || /context.{0,24}(length|window|limit)|too many tokens/i.test(message)) return 'context-limit'
  if (status === 404 || /model.{0,24}(not found|unavailable)/i.test(message)) return 'model-unavailable'
  if (status === 400 || status === 422 || /unsupported.{0,40}(reasoning|parameter)/i.test(message)) return 'request-options'
  if (status === 504 || /timeout|timed out/i.test(message)) return 'timeout'
  if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|socket|certificate|TLS/i.test(message)) return 'network'
  return status >= 500 ? 'provider-error' : 'unknown'
}
export function piOperationFailure(error: unknown, delivery = false): AgentOperationError {
  const message = text(record(error).message)
  if (/Unknown command:|not supported|does not provide|lacks .*API/i.test(message)) return new AgentOperationError('unsupported')
  return new AgentOperationError(delivery ? 'delivery-uncertain' : 'unavailable', error instanceof AgentOperationError ? error.blockedBy : undefined)
}
export function piModel(value: unknown): { descriptor: AgentModelDescriptor; provider: string; modelId: string } | null {
  const model = record(value)
  if (typeof model.id !== 'string' || typeof model.provider !== 'string') return null
  return { descriptor: { key: stableId('pi-model', JSON.stringify([model.provider, model.id])), label: text(model.name) || model.id }, provider: model.provider, modelId: model.id }
}
export function piNativeQueue(value: unknown): AgentNativeQueueSnapshot | undefined {
  const queue = record(value)
  if (!Array.isArray(queue.steering) || !Array.isArray(queue.followUp) || [...queue.steering, ...queue.followUp].some(item => typeof item !== 'string')) return undefined
  return { items: [...queue.steering.map((item: string) => ({ kind: 'steer' as const, text: item })), ...queue.followUp.map((item: string) => ({ kind: 'follow-up' as const, text: item }))] }
}
export function piState(value: PiState, previous: AgentBackendState, ready: boolean): AgentBackendState {
  const model = piModel(value.model)
  const compaction = value.isCompacting === true
    ? previous.compaction.status === 'compacting' ? previous.compaction : { status: 'compacting' as const, trigger: 'unknown' as const }
    : value.isCompacting === false ? { status: 'idle' as const } : previous.compaction
  return { ...previous, ready, execution: value.isStreaming ? previous.execution === 'waiting-approval' || previous.execution === 'waiting-feedback' || previous.execution === 'stopping' ? previous.execution : 'running' : previous.execution === 'stopping' ? 'stopping' : 'idle', compaction,
    ...(model ? { selectedModelKey: model.descriptor.key } : { selectedModelKey: undefined }), displayName: value.sessionName,
    // Legacy getState fills missing native queues with []; only real queue_update observations
    // may establish the standard native queue view, so retain previous.nativeQueue here.
    options: [piThinkingOption(value, previous, model?.descriptor.key)] }
}
/** Keep the already-discovered choice shape (and its editability) across native state refreshes such as
 * spi_session_health/compacted. Only an undiscovered option, or a model change that invalidates the
 * advertised levels, falls back to the read-only unknown display form. */
function piThinkingOption(value: PiState, previous: AgentBackendState, modelKey: string | undefined): AgentBackendState['options'][number] {
  const known = previous.options.find(option => option.id === 'thinking-level')
  if (known?.kind === 'choice' && modelKey !== undefined && modelKey === previous.selectedModelKey) {
    return { ...known, value: typeof value.thinkingLevel === 'string' ? value.thinkingLevel : known.value }
  }
  return { id: 'thinking-level', label: '思考级别', kind: 'unknown', editable: false, displayValue: value.thinkingLevel }
}
export function piMessage(value: unknown, id: string, complete: boolean): AgentMessage | null {
  const native = record(value), role = native.role
  if (!['user', 'assistant', 'system', 'compactionSummary', 'branchSummary', 'custom', 'bashExecution'].includes(String(role))) return null
  if (role === 'custom' && native.display !== true) return null
  const summary = role === 'compactionSummary' || role === 'branchSummary'
  const content = summary ? [{ type: 'text', text: text(native.summary) }] : role === 'bashExecution'
    ? [{ type: 'text', text: text(native.command) + '\n' + text(native.output) }]
    : typeof native.content === 'string' ? [{ type: 'text', text: native.content }] : Array.isArray(native.content) ? native.content : []
  const blocks: AgentMessageBlock[] = []
  content.forEach((raw: unknown, index: number) => {
    const block = record(raw), blockId = id + ':block:' + index
    if (block.type === 'text' || block.type === 'thinking') blocks.push({ id: blockId, messageId: id, kind: block.type, text: text(block.type === 'thinking' ? block.thinking ?? block.text : block.text), complete })
    else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') blocks.push({ id: blockId, messageId: id, kind: 'image', image: { data: block.data, mimeType: block.mimeType } })
    else if (block.type === 'toolCall' && typeof block.id === 'string') blocks.push({ id: blockId, messageId: id, kind: 'tool-call', toolCallId: block.id, name: text(block.name), inputText: JSON.stringify(block.arguments ?? {}), complete })
  })
  let ending: AgentMessageEnding | undefined
  if (role === 'assistant' && complete) {
    const reason = native.stopReason
    ending = reason === 'error' ? { reason: 'error', error: createAgentMessageError(piMessageError(native.errorMessage)) }
      : { reason: reason === 'toolUse' ? 'tool-use' : reason === 'stop' || reason === 'length' || reason === 'aborted' ? reason : 'unknown' }
  }
  return { id, role: summary ? 'summary' : role === 'assistant' ? 'assistant' : role === 'user' ? 'user' : 'system', blocks, complete, ...(ending ? { ending } : {}), ...(typeof native.timestamp === 'number' ? { createdAt: native.timestamp } : {}) }
}
export function piToolOutput(value: unknown, toolCallId: string): AgentToolCall['output'] {
  const content = record(value).content
  if (!Array.isArray(content)) return []
  return content.flatMap((raw, index): AgentToolCall['output'][number][] => {
    const block = record(raw), identity = { id: toolCallId + ':output:' + index, toolCallId }
    if (block.type === 'text' && typeof block.text === 'string') return [{ ...identity, kind: 'text', text: block.text }]
    if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') return [{ ...identity, kind: 'image', image: { data: block.data, mimeType: block.mimeType } }]
    return []
  })
}
type PiEditReplacement = { oldText: string; newText: string }
function isEditReplacement(value: unknown): value is PiEditReplacement {
  const edit = record(value)
  return typeof edit.oldText === 'string' && typeof edit.newText === 'string'
}
/** Mirror Pi prepareEditArguments, but never mutate the native arguments retained by the projection. */
function piEditReplacements(input: Record<string, unknown>): PiEditReplacement[] {
  let value = input.edits
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      if (Array.isArray(parsed) || isEditReplacement(parsed)) value = parsed
    } catch {}
  }
  const edits: unknown[] = Array.isArray(value) ? [...value] : isEditReplacement(value) ? [value] : []
  // Pi accepts the legacy pair too, appending it after the normalized modern replacements.
  if (isEditReplacement(input)) edits.push({ oldText: input.oldText, newText: input.newText })
  if (!edits.every(isEditReplacement)) return []
  return edits.map(edit => ({ oldText: edit.oldText, newText: edit.newText }))
}
export function piFileChanges(tool: AgentToolCall, result: unknown): AgentToolCall['fileChanges'] {
  const input = record(tool.input), path = text(input.path), diff = record(record(result).details).diff
  if (!path || tool.status !== 'succeeded') return []
  if (tool.name === 'edit') {
    const edits = piEditReplacements(input), change = { id: tool.id + ':change', toolCallId: tool.id, kind: 'modify' as const, path }
    // The native diff describes the complete file mutation (including fuzzy/line-ending handling).
    // Keep it once, even when the arguments are unfamiliar; do not repeat it for every replacement
    // or concatenate disjoint fragments into a fabricated whole-file before/after snapshot.
    if (typeof diff === 'string') return [{ ...change, ...(edits.length === 1 ? { beforeText: edits[0].oldText, afterText: edits[0].newText } : {}), diff }]
    return edits.map((edit, index) => ({ ...change, id: change.id + (index ? ':' + index : ''), beforeText: edit.oldText, afterText: edit.newText }))
  }
  // A successful write may overwrite an existing file; never claim it was definitely a creation.
  if (tool.name === 'write' && typeof input.content === 'string') return [{ id: tool.id + ':change', toolCallId: tool.id, kind: 'modify', path, afterText: input.content }]
  return []
}
export function piInteraction(event: PiRecord, observedAt: number | null = Date.now()): AgentInteraction | null {
  if (!['select', 'confirm', 'input', 'editor'].includes(text(event.method)) || typeof event.id !== 'string') return null
  const base = { id: event.id, status: 'pending' as const, title: text(event.title), fields: [] as AgentInteraction['fields'],
    ...(observedAt !== null && typeof event.timeout === 'number' && Number.isFinite(event.timeout) && event.timeout >= 0 ? { deadline: observedAt + Math.min(event.timeout, 2147483647) } : {}) }
  if (event.method === 'select') {
    if (!Array.isArray(event.options) || event.options.some(option => typeof option !== 'string')) throw new AgentOperationError('invalid-request')
    const choices = event.options.map((label, index) => ({ id: 'option:' + index, label: label as string }))
    const approval = event.timeout !== undefined && (typeof event.timeout !== 'number' || !Number.isFinite(event.timeout) || event.timeout < 0) ? null : recognizeToolApproval(event)
    const request: AgentInteraction = { ...base, fields: [{ id: 'answer', label: text(event.title), kind: 'choice', required: true, choices }],
      ...(approval ? { kind: 'tool-approval' as const, approval: { scope: PI_APPROVAL_SCOPE, toolName: approval.tool, actionFieldId: 'answer', actions: choices.map(choice => ({ ...choice, effect: choice.label === 'Allow' ? 'allow-once' as const : choice.label === 'Block' ? 'deny-once' as const : 'persistent' as const })) } } : { kind: 'feedback' as const }) }
    validateAgentInteraction(request); return request
  }
  const request: AgentInteraction = { ...base, kind: 'feedback', fields: [event.method === 'confirm'
    ? { id: 'answer', label: text(event.message) || text(event.title), kind: 'confirm', required: true }
    : { id: 'answer', label: text(event.title), kind: 'text', required: false, multiline: event.method === 'editor', ...(typeof event.prefill === 'string' ? { defaultValue: event.prefill } : {}), ...(typeof event.placeholder === 'string' ? { placeholder: event.placeholder } : {}) }] }
  validateAgentInteraction(request); return request
}
export function piAnswer(interaction: AgentInteraction, answer: AgentInteractionAnswer): { value?: string; confirmed?: boolean; cancelled?: boolean } {
  validateAgentInteractionAnswer(interaction, answer)
  if (answer.kind === 'cancel') return { cancelled: true }
  const field = interaction.fields[0], value = answer.values.answer
  if (field?.kind === 'confirm' && typeof value === 'boolean') return { confirmed: value }
  if (field?.kind === 'choice') {
    const selected = field.choices.find(choice => choice.id === value)
    if (selected) return { value: selected.label }
  } else if (field?.kind === 'text') return { value: typeof value === 'string' ? value : '' }
  throw new AgentOperationError('invalid-request')
}
