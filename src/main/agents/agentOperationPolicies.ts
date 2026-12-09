import type { AgentTransportHealth } from '../../shared/agent/types'

/** Owner-supplied facts only. No native handle, command, model/provider or persistent locator. */
export interface AgentOperationFacts {
  exists: boolean
  current: boolean
  closing: boolean
  deleting: boolean
  recovering: boolean
  compacting: boolean
  exited: boolean
  shuttingDown: boolean
  ready: boolean
  stopping: boolean
  running: boolean
  naming: boolean
  health: AgentTransportHealth['status'] | undefined
}
export interface AgentUiOperationFacts extends AgentOperationFacts { liveUi: boolean }
export interface AgentCompactionFacts extends AgentUiOperationFacts { hasPendingInteractions: boolean; hasPendingMessages: boolean }
export type AgentOperationDecision = { allowed: true } | { allowed: false; reason: 'unavailable' | 'busy' }
export interface AgentOperationPolicies {
  canSubmitMessage(facts: AgentUiOperationFacts): AgentOperationDecision
  canDeliverQueuedMessage(facts: AgentUiOperationFacts): AgentOperationDecision
  canStartCompaction(facts: AgentCompactionFacts): AgentOperationDecision
  canSendLegacyPrompt(facts: AgentOperationFacts): AgentOperationDecision
  canHandoffBackendMessage(facts: AgentUiOperationFacts): AgentOperationDecision
  canSelectModel(facts: AgentOperationFacts): AgentOperationDecision
  canSetSessionOption(facts: AgentOperationFacts): AgentOperationDecision
  canRenameSession(facts: AgentOperationFacts): AgentOperationDecision
  canSuggestSessionName(facts: AgentOperationFacts): AgentOperationDecision
  canGetContextUsage(facts: AgentOperationFacts): AgentOperationDecision
  canResumePendingMessages(facts: AgentOperationFacts): AgentOperationDecision
}
const decision = (allowed: boolean): AgentOperationDecision => allowed ? { allowed: true } : { allowed: false, reason: 'unavailable' }
// Deliberately independent policies. In particular, do NOT replace these with execution safety,
// a strictly-healthy session predicate, or a single sessionAvailable/canSubmit check.
export const agentOperationPolicies: AgentOperationPolicies = Object.freeze({
  canSubmitMessage: f => decision(f.exists && f.current && !f.closing && f.ready && f.liveUi && !f.deleting && !f.recovering && f.health !== 'unresponsive' && f.health !== 'exited'),
  canDeliverQueuedMessage: f => decision(f.exists && f.current && !f.closing && f.liveUi),
  canStartCompaction: f => {
    if (!f.exists || !f.current || f.exited || f.closing || f.deleting || f.recovering || f.compacting || f.shuttingDown || !f.ready || !f.liveUi || f.health !== 'healthy') return { allowed: false, reason: 'unavailable' }
    if (f.running || f.stopping || f.naming || f.hasPendingInteractions || f.hasPendingMessages) return { allowed: false, reason: 'busy' }
    return { allowed: true }
  },
  // Exact old prompt admission: no new ready/live-UI/Stop/closing requirement here.
  canSendLegacyPrompt: f => decision(f.exists && f.current && !f.compacting && !f.recovering && !f.deleting && f.health === 'healthy'),
  canHandoffBackendMessage: f => decision(f.exists && f.current && !f.closing && f.ready && f.liveUi && !f.stopping && !f.shuttingDown),
  canSelectModel: f => decision(f.exists && f.current && !f.compacting && !f.recovering),
  canSetSessionOption: f => decision(f.exists && f.current && !f.compacting && !f.recovering),
  canRenameSession: f => decision(f.exists && f.current && !f.recovering && !f.deleting && !f.closing),
  canSuggestSessionName: f => decision(f.exists && f.current && !f.compacting && !f.recovering && !f.deleting && !f.closing && !f.shuttingDown),
  canGetContextUsage: f => decision(f.exists && f.current && !f.exited && !f.closing && !f.recovering),
  canResumePendingMessages: f => decision(f.exists && f.current && !f.recovering && f.health === 'healthy')
} satisfies AgentOperationPolicies)
