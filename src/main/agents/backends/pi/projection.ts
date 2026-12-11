import type { PiRecord, PiState } from '../../../../shared/types'
import type { AgentBackendChange } from '../../../../shared/agent/events'
import { AgentOperationError, type AgentBackendState } from '../../../../shared/agent/types'
import type { AgentMessage, AgentMessageBlock, AgentToolCall } from '../../../../shared/agent/messages'
import type { AgentInteraction, AgentInteractionResolution } from '../../../../shared/agent/interactions'
import { approvalDisplayKey } from './approvals'
import { PI_APPROVAL_SCOPE } from './capabilities'
import { piFileChanges, piInteraction, piMessage, piModel, piNativeQueue, piState, piToolOutput, record, stableId, text } from './conversion'

/** Pi-only native conversion state, not the application SessionProjection or a second queue. */
export class PiProjection {
  state: AgentBackendState = { ready: false, execution: 'idle', compaction: { status: 'unknown' }, transport: { status: 'connecting' }, options: [] }
  readonly messages = new Map<string, AgentMessage>()
  readonly tools = new Map<string, AgentToolCall>()
  readonly interactions = new Map<string, AgentInteraction>()
  private occurrences = new Map<string, number>()
  private serial = 0
  private nativeKeys = new Map<string, string>()
  private inFlightTools = new Set<string>()
  private active = new Map<string, string>()
  private assistantId?: string
  private position = 0
  private tasks = 0
  private notifications = 0
  private lastError = false
  private diagnostics = new Set<string>()
  historyUncertain = false
  constructor(private prefix: string, private publish: (change: AgentBackendChange) => void) {}
  private key(native: Record<string, unknown>, position: number): string {
    return JSON.stringify([native.role, typeof native.id === 'string' ? native.id : typeof native.timestamp === 'number' ? native.timestamp : 'slot:' + position])
  }
  private id(native: Record<string, unknown>, position: number, counts: Map<string, number>): string {
    const key = this.key(native, position), occurrence = counts.get(key) ?? 0
    counts.set(key, occurrence + 1)
    const id = stableId(this.prefix + ':message', key + ':' + this.serial++)
    this.nativeKeys.set(id, key)
    return id
  }
  emitState(): void { this.publish({ type: 'state', state: structuredClone(this.state) }) }
  diagnostic(code: string, category: 'unsupported-event' | 'malformed-event' | 'transport' = 'unsupported-event'): void {
    if (category === 'malformed-event') this.historyUncertain = true
    if (this.diagnostics.has(code)) return
    this.diagnostics.add(code); this.publish({ type: 'diagnostic', code, category })
  }
  updateState(state: PiState, ready: boolean): void { this.state = piState(state, this.state, ready) }
  private save(message: AgentMessage, emit: boolean): void {
    this.messages.set(message.id, message)
    for (const block of message.blocks) if (block.kind === 'tool-call') {
      let input: unknown = {}
      try { input = JSON.parse(block.inputText) } catch {}
      for (const [id, tool] of this.tools) if (tool.messageId === message.id && tool.blockId === block.id && id !== block.toolCallId && tool.status === 'pending') this.tools.delete(id)
      const previous = this.tools.get(block.toolCallId)
      this.tools.set(block.toolCallId, { id: block.toolCallId, messageId: message.id, blockId: block.id, name: block.name, input,
        status: previous?.status ?? 'pending', output: previous?.output ?? [], fileChanges: previous?.fileChanges ?? [],
        ...(previous?.startedAt !== undefined ? { startedAt: previous.startedAt } : {}), ...(previous?.endedAt !== undefined ? { endedAt: previous.endedAt } : {}) })
    }
    if (emit) this.publish({ type: 'message', operation: 'replace', message: structuredClone(message) })
  }
  private ensureTool(id: string, name: string, input: unknown, emit: boolean): AgentToolCall {
    const previous = this.tools.get(id)
    if (previous) return previous
    // Native results may survive a compaction boundary without their original assistant call.
    // This is a standard association placeholder, never a synthetic native Pi event.
    const parent = stableId(this.prefix + ':tool-parent', id), blockId = parent + ':block:0'
    const tool: AgentToolCall = { id, messageId: parent, blockId, name, input, status: 'pending', output: [], fileChanges: [] }
    this.save({ id: parent, role: 'system', complete: true, blocks: [{ id: blockId, messageId: parent, kind: 'tool-call', toolCallId: id, name, inputText: JSON.stringify(input ?? {}), complete: true }] }, emit)
    this.tools.set(id, tool); return tool
  }
  /** Display association only. Never pick the last/name-only call in a parallel batch. */
  private interactionTool(title: unknown, displayKey?: unknown): string | undefined {
    const active = [...this.inFlightTools].map(id => this.tools.get(id)).filter((tool): tool is AgentToolCall => tool?.status === 'running')
    if (active.length === 1) return active[0].id
    if (typeof title !== 'string' && typeof displayKey !== 'string') return undefined
    const matchesTitle = (candidate: string) => title === candidate || typeof displayKey === 'string' && approvalDisplayKey(candidate) === displayKey
    const matches = active.filter(tool => {
      const input = record(tool.input)
      if (tool.name === 'bash' && typeof input.command === 'string') return matchesTitle(`Allow bash? "${input.command}"`) || matchesTitle('Allow bash? ' + JSON.stringify(input.command))
      return typeof input.path === 'string' && matchesTitle(`Allow ${tool.name} on ${input.path}?`)
    })
    return matches.length === 1 ? matches[0].id : undefined
  }
  resetContext(): void {
    this.messages.clear(); this.tools.clear(); this.interactions.clear(); this.active.clear(); this.nativeKeys.clear(); this.inFlightTools.clear(); this.occurrences.clear()
    this.assistantId = undefined; this.position = 0; this.lastError = false; this.historyUncertain = false
    this.state = { ...this.state, execution: 'idle', compaction: { status: 'unknown' }, options: [], task: undefined, retry: undefined, nativeQueue: undefined, selectedModelKey: undefined, displayName: undefined, contextUsage: undefined }
  }
  loadHistory(values: unknown[], emit = false): void {
    this.mergeHistory(values)
    if (emit) this.publish({ type: 'history', operation: 'replace', messages: structuredClone([...this.messages.values()]), tools: structuredClone([...this.tools.values()]) })
  }
  /** Called synchronously INSIDE the get_messages response frame; never text-based de-duplication. */
  mergeHistory(values: unknown[], completedDuringRead: ReadonlySet<string> = new Set()): void {
    const previous = new Map(this.messages), previousTools = new Map(this.tools), active = new Set([...this.active.values(), ...completedDuringRead])
    const keys = values.map((value, index) => this.key(record(value), index))
    // A committed message with the same native identity might be an older occurrence, not
    // the active one. Without a completion boundary it is unsafe to guess. Retry READ only.
    for (const id of active) if (previous.has(id) && keys.includes(this.nativeKeys.get(id)!)) throw new AgentOperationError('conflict')
    const candidates = [...previous.values()].filter(message => message.complete && !active.has(message.id))
    const countsByKey = new Map<string, number>(), historyCounts = new Map<string, number>()
    for (const candidate of candidates) { const key = this.nativeKeys.get(candidate.id); if (key !== undefined) countsByKey.set(key, (countsByKey.get(key) ?? 0) + 1) }
    for (const key of keys) historyCounts.set(key, (historyCounts.get(key) ?? 0) + 1)
    // Native timestamp collisions across a shortened/branched history cannot identify which
    // occurrence survived. Retire those IDs at this authoritative replacement, never alias it.
    const ambiguous = new Set([...countsByKey].filter(([key, count]) => count > 1 && count > (historyCounts.get(key) ?? 0)).map(([key]) => key))
    const ids = new Map<number, string>(); let end = candidates.length - 1
    for (let index = values.length - 1; index >= 0; index--) {
      if (ambiguous.has(keys[index])) continue
      for (let at = end; at >= 0; at--) if (this.nativeKeys.get(candidates[at].id) === keys[index]) { ids.set(index, candidates[at].id); end = at - 1; break }
    }
    this.messages.clear(); this.tools.clear()
    const counts = new Map<string, number>(), results = new Set<string>()
    values.forEach((value, index) => {
      const native = record(value), id = ids.get(index) ?? this.id(native, index, counts)
      this.nativeKeys.set(id, keys[index])
      const message = piMessage(native, id, native.stopReason !== 'pending')
      if (message) this.save(message, false)
      if (native.role === 'toolResult' && typeof native.toolCallId === 'string') {
        results.add(native.toolCallId)
        const tool = this.ensureTool(native.toolCallId, text(native.toolName), {}, false)
        tool.status = native.isError ? 'failed' : 'succeeded'; tool.output = piToolOutput(native, tool.id); tool.fileChanges = piFileChanges(tool, native)
      }
    })
    for (const id of active) { const message = previous.get(id); if (message) this.save(message, false) }
    for (const [id, tool] of previousTools) {
      if (!results.has(id) && (this.inFlightTools.has(id) || active.has(tool.messageId))) {
        if (!this.messages.has(tool.messageId)) { const parent = previous.get(tool.messageId); if (parent) this.save(parent, false) }
        this.tools.set(id, tool)
      } else {
        const current = this.tools.get(id)
        if (current) this.tools.set(id, { ...current, ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}), ...(tool.endedAt !== undefined ? { endedAt: tool.endedAt } : {}) })
      }
    }
    this.position = values.length + active.size; this.occurrences = counts
    if (this.state.execution === 'idle') this.historyUncertain = false
    const retained = new Set([...this.messages.keys(), ...active])
    for (const id of this.nativeKeys.keys()) if (!retained.has(id)) this.nativeKeys.delete(id)
    for (const id of this.inFlightTools) if (!this.tools.has(id)) this.inFlightTools.delete(id)
  }
  private messageEvent(event: PiRecord): void {
    const native = record(event.message), role = text(native.role)
    if (!role) { this.diagnostic('pi-malformed-message', 'malformed-event'); return }
    const complete = event.type === 'message_end'
    let id = complete ? this.active.get(role) : undefined
    if (!id) id = this.id(native, this.position++, this.occurrences)
    if (!complete) { this.active.set(role, id); if (role === 'assistant') this.assistantId = id }
    const message = piMessage(native, id, complete)
    if (message) {
      if (native.content === undefined && !['compactionSummary', 'branchSummary'].includes(role)) message.blocks = this.messages.get(id)?.blocks ?? message.blocks
      this.save(message, true)
      if (role === 'assistant' && complete) this.lastError = message.ending?.reason === 'error'
    } else if (role !== 'toolResult' && !(role === 'custom' && native.display !== true)) this.diagnostic('pi-unsupported-message-role')
    if (role === 'toolResult' && typeof native.toolCallId === 'string') {
      const tool = this.ensureTool(native.toolCallId, text(native.toolName), {}, true)
      tool.status = native.isError ? 'failed' : complete ? 'succeeded' : 'running'; tool.output = piToolOutput(native, tool.id); tool.fileChanges = piFileChanges(tool, native)
      this.publish({ type: 'tool', operation: 'replace', tool: structuredClone(tool) })
    }
    if (complete) {
      if (typeof native.timestamp === 'number' || typeof native.id === 'string') this.nativeKeys.set(id, this.key(native, this.position - 1))
      if (role === 'toolResult' && typeof native.toolCallId === 'string') this.inFlightTools.delete(native.toolCallId)
      this.active.delete(role); if (role === 'assistant' && this.assistantId === id) this.assistantId = undefined
    }
  }
  private delta(event: PiRecord): void {
    const full = record(event.message ?? record(event.assistantMessageEvent).partial)
    if (full.role === 'assistant' && Array.isArray(full.content)) {
      if (!this.assistantId) this.messageEvent({ type: 'message_start', message: full })
      else { const message = piMessage(full, this.assistantId, false); if (message) this.save(message, true) }
      return // Native full partial already includes this delta; do not append it twice.
    }
    const value = record(event.assistantMessageEvent), type = text(value.type), index = value.contentIndex
    if (type === 'start' || type === 'done' || type === 'error') return
    const message = this.assistantId ? this.messages.get(this.assistantId) : undefined
    if (!message || !Number.isSafeInteger(index) || (index as number) < 0) { this.diagnostic('pi-unmatched-block', 'malformed-event'); return }
    const blockId = message.id + ':block:' + index, blocks = [...message.blocks]
    const at = blocks.findIndex(block => block.id === blockId), previous = blocks[at]
    let block: AgentMessageBlock
    if (type.startsWith('toolcall_')) {
      const call = record(value.toolCall)
      block = { id: blockId, messageId: message.id, kind: 'tool-call', toolCallId: text(call.id) || text(value.id) || (previous?.kind === 'tool-call' ? previous.toolCallId : blockId + ':tool'),
        name: text(call.name) || text(value.toolName) || (previous?.kind === 'tool-call' ? previous.name : ''),
        inputText: type === 'toolcall_end' ? JSON.stringify(call.arguments ?? {}) : (previous?.kind === 'tool-call' ? previous.inputText : '') + (type === 'toolcall_delta' ? text(value.delta) : ''), complete: type === 'toolcall_end' }
    } else if (type.startsWith('text_') || type.startsWith('thinking_')) {
      const kind = type.startsWith('text_') ? 'text' : 'thinking', prior = previous?.kind === kind ? previous.text : ''
      block = { id: blockId, messageId: message.id, kind, text: type.endsWith('_end') ? typeof value.content === 'string' ? value.content : prior : prior + (type.endsWith('_delta') ? text(value.delta) : ''), complete: type.endsWith('_end') }
    } else { this.diagnostic('pi-unsupported-block'); return }
    if (at < 0) blocks.push(block); else blocks[at] = block
    // Block identity uses contentIndex, not whichever block was updated last.
    blocks.sort((a, b) => Number(a.id.slice(a.id.lastIndexOf(':') + 1)) - Number(b.id.slice(b.id.lastIndexOf(':') + 1)))
    this.save({ ...message, blocks }, false)
    if (type.endsWith('_delta') && block.kind !== 'tool-call' && previous?.kind === block.kind) this.publish({ type: 'block', operation: 'append', messageId: message.id, blockId, text: text(value.delta) })
    else this.publish({ type: 'block', operation: 'replace', messageId: message.id, block: structuredClone(block), index: blocks.findIndex(value => value.id === blockId) })
  }
  receive(event: PiRecord): void {
    const type = event.type
    if (type === 'message_start' || type === 'message_end') { this.messageEvent(event); return }
    if (type === 'message_update') { this.delta(event); return }
    if (type === 'agent_start') {
      if (!this.state.task || this.state.task.status === 'settled') { this.state.task = { id: this.prefix + ':task:' + ++this.tasks, status: 'active' }; this.lastError = false }
      this.state.execution = 'running'; this.emitState(); return
    }
    if (type === 'agent_settled') {
      this.inFlightTools.clear()
      this.state.execution = 'idle'; delete this.state.retry
      if (this.state.task) this.state.task = { id: this.state.task.id, status: 'settled', outcome: event.aborted === true ? 'cancelled' : this.lastError ? 'failed' : 'completed' }
      this.emitState(); return
    }
    if (type === 'compaction_start' || type === 'compaction_end') {
      this.state.compaction = type === 'compaction_start' ? { status: 'compacting', trigger: event.reason === 'manual' ? 'manual' : ['threshold', 'overflow', 'auto'].includes(text(event.reason)) ? 'automatic' : 'unknown' } : { status: 'idle' }
      if (typeof event.errorMessage === 'string') this.diagnostic('pi-compaction-failed', 'transport')
      this.emitState(); return
    }
    if (type === 'auto_retry_start' || type === 'summarization_retry_scheduled' || type === 'summarization_retry_attempt_start') {
      this.state.retry = { kind: type === 'auto_retry_start' ? 'model' : 'summary', status: type.endsWith('attempt_start') ? 'running' : 'waiting', ...(typeof event.attempt === 'number' ? { attempt: event.attempt } : {}), ...(typeof event.maxAttempts === 'number' ? { maxAttempts: event.maxAttempts } : {}) }
      this.emitState(); return
    }
    if (type === 'auto_retry_end' || type === 'summarization_retry_finished') { delete this.state.retry; if (event.success === true) this.lastError = false; this.emitState(); return }
    if (type === 'queue_update') { const queue = piNativeQueue(event); if (queue) { this.state.nativeQueue = queue; this.emitState() } else this.diagnostic('pi-malformed-queue', 'malformed-event'); return }
    if (type === 'thinking_level_changed') { this.state.options = [{ id: 'thinking-level', label: '思考级别', kind: 'unknown', editable: false, displayValue: text(event.level) }]; this.emitState(); return }
    if (type === 'model_changed') { const model = piModel(event.model); if (model) this.state.selectedModelKey = model.descriptor.key; this.emitState(); return }
    if (type === 'session_info_changed') { this.state.displayName = typeof event.name === 'string' ? event.name : undefined; this.emitState(); return }
    if (type.startsWith('tool_execution_')) {
      if (typeof event.toolCallId !== 'string') { this.diagnostic('pi-malformed-tool', 'malformed-event'); return }
      const tool = this.ensureTool(event.toolCallId, text(event.toolName), event.args ?? {}, true)
      if (type === 'tool_execution_start') { this.inFlightTools.add(tool.id); tool.name = text(event.toolName); tool.input = event.args ?? {}; tool.status = 'running'; tool.startedAt = Date.now() }
      else {
        const result = type === 'tool_execution_end' ? event.result : event.partialResult
        if (Array.isArray(record(result).content)) tool.output = piToolOutput(result, tool.id)
        if (type === 'tool_execution_end') { tool.status = event.isError ? 'failed' : 'succeeded'; tool.endedAt = typeof event.durationMs === 'number' && tool.startedAt !== undefined ? tool.startedAt + event.durationMs : Date.now(); tool.fileChanges = piFileChanges(tool, result) }
      }
      this.publish({ type: 'tool', operation: 'replace', tool: structuredClone(tool) }); return
    }
    if (type === 'extension_ui_request') {
      const method = text(event.method)
      if ((method === 'notify' && /^(spi-permission-ready:|spi-title-result:)/.test(text(event.message))) || (method === 'select' && text(event.title).startsWith('spi-permission:'))) return
      if (method === 'notify') { this.publish({ type: 'notification', notification: { id: typeof event.id === 'string' ? event.id : this.prefix + ':notification:' + ++this.notifications, level: event.notifyType === 'warning' || event.notifyType === 'error' ? event.notifyType : 'info', message: text(event.message) } }); return }
      if (['setStatus', 'setWidget', 'setTitle', 'set_editor_text'].includes(method)) return
      const interaction = piInteraction(event)
      if (interaction) {
        const toolCallId = this.interactionTool(event.title)
        if (toolCallId) interaction.toolCallId = toolCallId
        this.interactions.set(interaction.id, interaction); this.publish({ type: 'interaction', operation: 'replace', interaction })
        if (this.state.execution !== 'stopping') this.state.execution = interaction.kind === 'tool-approval' ? 'waiting-approval' : 'waiting-feedback'
        this.emitState()
      } else this.diagnostic('pi-unsupported-ui')
      return
    }
    if (type === 'spi_extension_ui_result') {
      const id = text(event.id), interaction = this.interactions.get(id)
      const compatible = event.adapter === 'permission-modes' && /^(bash|read|write|edit|grep|find|ls)$/.test(text(event.tool))
      if (!id || !['manual', 'auto-allow', 'cancelled', 'expired', 'failed'].includes(text(event.resolution)) || !interaction && !compatible) return
      const status = event.resolution === 'expired' ? 'expired' as const : event.resolution === 'cancelled' ? 'cancelled' as const : event.resolution === 'failed' ? 'failed' as const : 'answered' as const
      const approval = interaction?.kind === 'tool-approval' ? interaction.approval : compatible ? { scope: PI_APPROVAL_SCOPE, toolName: text(event.tool) } : undefined
      const toolCallId = interaction?.toolCallId ?? this.interactionTool(undefined, event.displayKey)
      const result: AgentInteractionResolution = {
        ...(toolCallId ? { toolCallId } : {}),
        id, resolution: event.resolution === 'auto-allow' && approval ? 'auto-allow-once' : status === 'answered' ? 'manual' : status,
        ...(approval ? { approvalScope: approval.scope, ...(approval.toolName ? { toolName: approval.toolName } : {}) } : {})
      }
      // Future YOLO requests can finish in the native arbiter without ever publishing a pending UI.
      this.publish({ type: 'interaction-result', result })
      if (interaction) {
        this.interactions.delete(id); this.publish({ type: 'interaction', operation: 'replace', interaction: { ...interaction, status } })
        if (this.state.execution !== 'stopping') this.state.execution = this.state.task?.status === 'active' ? 'running' : 'idle'
        this.emitState()
      }
      return
    }
    if (type === 'spi_session_health') {
      const health = record(event.health), status = health.status
      if (status === 'healthy' || status === 'unresponsive' || status === 'recovering' || status === 'exited') this.state.transport = { status, ...(typeof health.checkedAt === 'number' ? { checkedAt: health.checkedAt } : {}), ...(typeof health.stalled === 'boolean' ? { stalled: health.stalled } : {}) }
      if (status === 'exited') this.state.ready = false
      if (event.state) this.updateState(event.state as PiState, this.state.ready)
      if (Array.isArray(event.messages)) this.loadHistory(event.messages, true)
      this.emitState(); return
    }
    if (type === 'spi_session_compacted') { if (event.state) this.updateState(event.state as PiState, this.state.ready); if (Array.isArray(event.messages)) this.loadHistory(event.messages, true); this.emitState(); return }
    if (['agent_end', 'turn_start', 'turn_end', 'entry_appended', 'spi_pending_messages'].includes(type)) return
    if (type === 'extension_error') {
      const source = text(event.extensionPath).split(/[\\/]/).pop(), detail = text(event.error)
      if (detail) { this.publish({ type: 'notification', notification: { id: this.prefix + ':notification:' + ++this.notifications, level: 'error', message: (source ? source + ': ' + detail : detail).slice(0, 4000) } }); return }
      this.diagnostic('pi-extension-error'); return
    }
    this.diagnostic('pi-unknown-event')
  }
}
