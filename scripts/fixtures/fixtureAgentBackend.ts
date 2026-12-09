// Test-only in-memory backend. Never import from src/, never register in the production entry.
import type { AgentBackendDefinition, AgentBackendProfile, AgentBackendOptionalOperations, AgentBackendSession, AgentBackendSessionContext, AgentBackendSubmission, AgentBackendSubmissionResult } from '../../src/main/agents/agentBackend'
import { AgentOperationError } from '../../src/shared/agent/types'
import type { AgentBackendState, AgentCapabilities, AgentCapability, AgentCancellationResult, AgentCompactionState, AgentNativeQueueSnapshot, AgentSessionIdentity } from '../../src/shared/agent/types'
import type { AgentBackendChange, AgentBackendSnapshot } from '../../src/shared/agent/events'
import type { AgentMessage, AgentMessageBlock, AgentToolCall } from '../../src/shared/agent/messages'
import { validateAgentInteraction, validateAgentInteractionAnswer } from '../../src/shared/agent/interactions'
import type { AgentInteraction, AgentInteractionAnswer } from '../../src/shared/agent/interactions'

function capability(scope: string, level: AgentCapability['level'] = 'supported'): AgentCapability {
  return { level, scope: [scope], evidence: [{ kind: 'contract-test', reference: 'scripts/fixtures/agent-contract.test.ts' }] }
}
export function fixtureCapabilities(): AgentCapabilities {
  return {
    core: { submit: capability('message'), cancel: { ...capability('cancel'), confirmation: 'request-only' }, interactions: capability('form'), snapshots: capability('snapshot') },
    optional: {
      images: capability('inline-image'), models: capability('model-list'), options: capability('options'), history: capability('catalog', 'unsupported'),
      steering: capability('steer', 'unsupported'), followUp: capability('follow-up', 'unsupported'), nativeQueue: capability('native-queue', 'unsupported'),
      returnQueuedMessagesOnCancel: capability('return-queue-on-cancel', 'unsupported'), commands: capability('commands', 'unsupported'),
      contextUsage: capability('context', 'unknown'), compaction: capability('compact', 'unsupported'), naming: capability('naming', 'unsupported'),
      recovery: capability('recovery', 'unsupported'), historyRename: capability('history-rename', 'unsupported'), historyDelete: capability('history-delete', 'unsupported'),
      fileChanges: capability('standard-file-change')
    },
    safety: {
      oneShotApproval: capability('fixture.allow-once', 'partial'),
      preExecutionGate: { ...capability('fixture-gate'), hooks: ['tool-call', 'user-bash'] },
      gateWhenNotReady: capability('not-ready'), gateWithoutLiveUi: capability('no-ui'), gateWhileStopped: capability('stop'), gateDuringTransitions: capability('transitions')
    }
  }
}
export class FixtureAgentSession implements AgentBackendSession {
  readonly identity: AgentSessionIdentity
  readonly operations: AgentBackendOptionalOperations
  readonly submissions: AgentBackendSubmission[] = []
  readonly answers: Array<{ id: string; answer: AgentInteractionAnswer }> = []
  private currentCapabilities: AgentCapabilities
  private sequence = 0
  private disposed = false
  private nextCancellationResult: AgentCancellationResult = { status: 'requested' }
  private state: AgentBackendState = { ready: true, execution: 'idle', compaction: { status: 'idle' }, transport: { status: 'healthy' }, selectedModelKey: 'balanced', options: [{ id: 'style', label: 'Style', kind: 'choice', editable: true, choices: [{ id: 'brief', label: 'Brief' }], value: 'brief' }] }
  private messages: AgentMessage[] = []
  private tools: AgentToolCall[] = []
  private interactions: AgentInteraction[] = []

  constructor(private context: AgentBackendSessionContext, capabilities: AgentCapabilities) {
    this.identity = structuredClone(context.identity)
    this.currentCapabilities = structuredClone(capabilities)
    this.operations = {
      models: {
        list: async () => { this.live(); return [{ key: 'balanced', label: 'Balanced' }, { key: 'fast', label: 'Fast' }] },
        select: async key => { this.live(); if (!['balanced', 'fast'].includes(key)) throw new AgentOperationError('invalid-request'); this.state.selectedModelKey = key; this.publishState() }
      },
      options: { set: async (id, value) => {
        this.live(); if (id !== 'style' || value !== 'brief') throw new AgentOperationError('invalid-request')
        this.publishState()
      } }
    }
  }
  get capabilities(): AgentCapabilities { return structuredClone(this.currentCapabilities) }
  private live(): void { if (this.disposed) throw new AgentOperationError('unavailable') }
  private emit(change: AgentBackendChange): void {
    if (change.type === 'interaction') validateAgentInteraction(change.interaction)
    this.context.emit({ sequence: ++this.sequence, change: structuredClone(change) })
  }
  validateOwner(): void { this.live() }
  private publishState(): void { this.emit({ type: 'state', state: this.state }) }
  async getSnapshot(): Promise<AgentBackendSnapshot> {
    this.live()
    return structuredClone({ sequence: this.sequence, identity: this.identity, state: this.state, capabilities: this.currentCapabilities, messages: this.messages, tools: this.tools, interactions: this.interactions })
  }
  async submit(message: AgentBackendSubmission): Promise<AgentBackendSubmissionResult> {
    this.live(); this.submissions.push(structuredClone(message))
    const record: AgentMessage = { id: message.id, role: 'user', blocks: [{ id: message.id + ':text', messageId: message.id, kind: 'text', text: message.text, complete: true }], complete: true }
    this.messages.push(record); this.emit({ type: 'message', operation: 'replace', message: record })
    this.state.execution = 'running'; this.state.task = { id: 'task:' + message.id, status: 'active' }; this.publishState()
    return { disposition: 'started', taskId: this.state.task.id }
  }
  async cancel(): Promise<AgentCancellationResult> {
    this.live(); this.state.execution = 'stopping'; this.publishState()
    const result = structuredClone(this.nextCancellationResult)
    this.nextCancellationResult = { status: 'requested' }
    return { ...result, taskId: result.taskId ?? this.state.task?.id }
  }
  setCancellationResult(result: AgentCancellationResult): void { this.live(); this.nextCancellationResult = structuredClone(result) }
  setCompaction(compaction: AgentCompactionState): void { this.live(); this.state.compaction = structuredClone(compaction); this.publishState() }
  setNativeQueue(queue: AgentNativeQueueSnapshot | undefined): void {
    this.live()
    if (queue === undefined) delete this.state.nativeQueue
    else this.state.nativeQueue = structuredClone(queue)
    this.publishState()
  }
  settle(outcome: 'completed' | 'failed' | 'cancelled' | 'unknown'): void {
    this.live(); this.state.execution = 'idle'
    if (this.state.task) this.state.task = { id: this.state.task.id, status: 'settled', outcome }
    this.publishState()
  }
  request(interaction: AgentInteraction): void {
    this.live()
    const request = structuredClone(interaction)
    validateAgentInteraction(request)
    this.interactions.push(request)
    this.state.execution = request.kind === 'tool-approval' ? 'waiting-approval' : 'waiting-feedback'
    this.emit({ type: 'interaction', operation: 'replace', interaction: request }); this.publishState()
  }
  async answer(id: string, answer: AgentInteractionAnswer): Promise<void> {
    this.live()
    const interaction = this.interactions.find(item => item.id === id)
    if (!interaction) throw new AgentOperationError('conflict')
    if (interaction.status === 'pending' && interaction.deadline !== undefined && interaction.deadline <= Date.now()) {
      interaction.status = 'expired'; this.emit({ type: 'interaction', operation: 'replace', interaction })
      throw new AgentOperationError('conflict')
    }
    validateAgentInteractionAnswer(interaction, answer)
    // No await between validation and consumption: duplicate answers cannot both win.
    interaction.status = answer.kind === 'cancel' ? 'cancelled' : 'answered'
    this.answers.push({ id, answer: structuredClone(answer) })
    this.emit({ type: 'interaction', operation: 'replace', interaction })
  }
  replaceCapabilities(capabilities: AgentCapabilities): void {
    this.live(); this.currentCapabilities = structuredClone(capabilities); this.emit({ type: 'capabilities', capabilities })
  }
  replaceMessage(message: AgentMessage): void {
    this.live(); const index = this.messages.findIndex(item => item.id === message.id)
    if (index < 0) this.messages.push(structuredClone(message)); else this.messages[index] = structuredClone(message)
    this.emit({ type: 'message', operation: 'replace', message })
  }
  appendText(messageId: string, blockId: string, text: string): void {
    this.live(); const message = this.messages.find(item => item.id === messageId)
    const block = message?.blocks.find(item => item.id === blockId)
    if (!block || (block.kind !== 'text' && block.kind !== 'thinking')) throw new AgentOperationError('invalid-request')
    block.text += text; this.emit({ type: 'block', operation: 'append', messageId, blockId, text })
  }
  replaceBlock(messageId: string, block: AgentMessageBlock): void {
    this.live(); const message = this.messages.find(item => item.id === messageId)
    if (!message || block.messageId !== messageId) throw new AgentOperationError('invalid-request')
    const blocks = [...message.blocks], index = blocks.findIndex(item => item.id === block.id)
    if (index < 0) blocks.push(structuredClone(block)); else blocks[index] = structuredClone(block)
    message.blocks = blocks; this.emit({ type: 'block', operation: 'replace', messageId, block })
  }
  replaceTool(tool: AgentToolCall): void {
    this.live(); const index = this.tools.findIndex(item => item.id === tool.id)
    if (index < 0) this.tools.push(structuredClone(tool)); else this.tools[index] = structuredClone(tool)
    this.emit({ type: 'tool', operation: 'replace', tool })
  }
  async dispose(): Promise<void> { this.disposed = true }
}
export class FixtureAgentBackend implements AgentBackendDefinition {
  readonly executionProtection = { scope: 'fixture-gate', hooks: ['tool-call', 'user-bash'] as const, gates: { gateWhenNotReady: 'not-ready', gateWithoutLiveUi: 'no-ui', gateWhileStopped: 'stop', gateDuringTransitions: 'transitions' } }
  readonly label = 'In-memory contract fixture'
  readonly capabilities = fixtureCapabilities()
  readonly sessions: FixtureAgentSession[] = []
  constructor(readonly agentBackendId = 'fixture-memory',
    readonly profiles: readonly AgentBackendProfile[] = [{ id: 'test-profile', label: 'Test profile' }, { id: 'other-profile', label: 'Other profile' }]) {}
  async detect(): Promise<{ status: 'available' }> { return { status: 'available' } }
  async createSession(context: AgentBackendSessionContext): Promise<FixtureAgentSession> {
    const { identity } = context
    if (identity.agentBackendId !== this.agentBackendId || !this.profiles.some(profile => profile.id === identity.profileId) ||
      (identity.reference && (identity.reference.agentBackendId !== identity.agentBackendId || identity.reference.profileId !== identity.profileId))) throw new AgentOperationError('invalid-request')
    const session = new FixtureAgentSession(context, this.capabilities); this.sessions.push(session); return session
  }
}
