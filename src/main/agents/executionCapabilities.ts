import type { AgentCapabilities, AgentCapability, AgentExecutionFacts, AgentGateDecision } from '../../shared/agent/types'
import { validateAgentInteraction, validateAgentInteractionAnswer, type AgentInteraction, type AgentInteractionAnswer } from '../../shared/agent/interactions'
import { agentSafetyDecisions, type AgentExecutionFactsReader, type AgentSafetyDecisions } from './agentSafety'

export type AgentExecutionHook = AgentCapabilities['safety']['preExecutionGate']['hooks'][number]
export type AgentProtectionGate = 'gateWhenNotReady' | 'gateWithoutLiveUi' | 'gateWhileStopped' | 'gateDuringTransitions'
export interface AgentProtectionRequirement { scope: string; hooks: readonly AgentExecutionHook[]; gates?: Partial<Record<AgentProtectionGate, string>> }
/** Bound by trusted host composition, never supplied by an IPC caller or native request. */
export interface AgentCapabilityContext {
  agentBackendId: string
  sessionId: string
  protection: AgentProtectionRequirement
  /** Trusted opt-in: answer an actual pending request without promising global execution gates. */
  nativeConfirmationOnly?: boolean
  /** Side-effect-free current capability declarations; no model tasks or discovery probes. */
  readCapabilities(): AgentCapabilities | undefined
}
export type AgentProtection = { kind: 'protected' | 'unprotected' | 'unknown'; fingerprint: string }
export type AgentExecutionAdmission = 'enqueue' | 'deliver'
export interface AgentCapabilityPolicies {
  canAcceptExecution(read: AgentExecutionFactsReader, context: AgentCapabilityContext, phase: AgentExecutionAdmission): AgentGateDecision
  forgetExecutionAcknowledgement(agentBackendId: string, sessionId: string): void
  canEnableYolo(context: AgentCapabilityContext, approvalScope: string): AgentGateDecision
  getAutoToolAnswer(read: AgentExecutionFactsReader, enabled: () => boolean, context: AgentCapabilityContext, interaction: AgentInteraction): AgentInteractionAnswer | null
}
const hooks = new Set(['tool-call', 'user-bash', 'approval-required'])
const evidenceKinds = new Set(['native-api', 'contract-test', 'integration-test', 'manual-check'])
const denied = (reason: Extract<AgentGateDecision, { allowed: false }>['reason']): AgentGateDecision => ({ allowed: false, reason })
const unknown = (): AgentProtection => ({ kind: 'unknown', fingerprint: '' })
function id(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 512 }
function capability(value: AgentCapability | undefined): boolean {
  return !!value && ['supported', 'partial', 'unsupported'].includes(value.level) && Array.isArray(value.scope) && value.scope.length <= 32 &&
    value.scope.every(id) && new Set(value.scope).size === value.scope.length && Array.isArray(value.evidence) && value.evidence.length > 0 && value.evidence.length <= 32 &&
    value.evidence.every(item => !!item && evidenceKinds.has(item.kind) && id(item.reference))
}
export function inspectExecutionProtection(context: AgentCapabilityContext): AgentProtection {
  try {
    if (!id(context.agentBackendId) || !id(context.sessionId) || !id(context.protection.scope) || !Array.isArray(context.protection.hooks) || !context.protection.hooks.length ||
      !context.protection.hooks.every(hook => hooks.has(hook)) || new Set(context.protection.hooks).size !== context.protection.hooks.length) return unknown()
    const safety = context.readCapabilities()?.safety
    if (!safety) return unknown()
    const gateNames: AgentProtectionGate[] = ['gateWhenNotReady', 'gateWithoutLiveUi', 'gateWhileStopped', 'gateDuringTransitions']
    const scopes = [context.protection.scope, ...gateNames.map(name => context.protection.gates?.[name] ?? context.protection.scope)]
    if (!scopes.every(id)) return unknown()
    const pre = safety.preExecutionGate, declarations = [pre, ...gateNames.map(name => safety[name])]
    if (!declarations.every(capability) || !Array.isArray(pre.hooks) || !pre.hooks.every(hook => hooks.has(hook)) || new Set(pre.hooks).size !== pre.hooks.length) return unknown()
    if (declarations.some((cap, index) => cap.level !== 'unsupported' && !cap.scope.includes(scopes[index]))) return unknown()
    const unprotected = declarations.some(cap => cap.level === 'unsupported') || context.protection.hooks.some(hook => !pre.hooks.includes(hook))
    const fingerprint = JSON.stringify([scopes, [...context.protection.hooks], pre.hooks,
      declarations.map(cap => [cap.level, [...cap.scope], cap.evidence.map(item => [item.kind, item.reference])])])
    return { kind: unprotected ? 'unprotected' : 'protected', fingerprint }
  } catch { return unknown() }
}
export function canEnableYolo(context: AgentCapabilityContext, approvalScope: string): AgentGateDecision {
  const protection = inspectExecutionProtection(context)
  if (protection.kind === 'unknown') return denied('unknown-safety')
  if (protection.kind !== 'protected' && context.nativeConfirmationOnly !== true) return denied('unsupported')
  try {
    const approval = context.readCapabilities()?.safety.oneShotApproval
    if (!approval || approval.level === 'unknown' || !capability(approval)) return denied('unknown-safety')
    if (approval.level === 'unsupported' || !id(approvalScope) || !approval.scope.includes(approvalScope)) return denied('unsupported')
    return { allowed: true }
  } catch { return denied('unknown-safety') }
}
export function capabilityExecutionAdmission(read: AgentExecutionFactsReader, context: AgentCapabilityContext, phase: AgentExecutionAdmission,
  consent: (generation: number, fingerprint: string) => boolean = () => false, protection = inspectExecutionProtection(context)): AgentGateDecision {
  if (protection.kind === 'unknown') return denied('unknown-safety')
  // Keep protected backends' per-operation lifecycle rules: do not borrow tool execution/compaction
  // admission here (e.g. busy/held submit may enqueue, and the old prompt has no new UI condition).
  if (protection.kind === 'protected') return { allowed: true }
  let facts: Readonly<AgentExecutionFacts> | undefined
  try { facts = read() } catch { return denied('stale-runtime') }
  if (!facts || !Number.isSafeInteger(facts.generation) || facts.generation < 1 || facts.retired || facts.exited) return denied('stale-runtime')
  const generation = facts.generation
  if (!consent(generation, protection.fingerprint)) return denied('confirmation-required')
  if (phase === 'deliver') {
    const decision = agentSafetyDecisions.canAnswerInteraction(read)
    if (!decision.allowed) return decision
    try {
      const current = read()
      if (!current || current.generation !== generation || current.retired || current.exited) return denied('stale-runtime')
      // Hold protects the stopped run's tools, not admission of new user work. The next
      // agent_start can only clear it AFTER a prompt reaches the backend.
      if (current.stopping) return denied('stopped')
      const snapshot = agentSafetyDecisions.canAnswerInteraction(() => current)
      if (!snapshot.allowed) return snapshot
    } catch { return denied('stale-runtime') }
  }
  const final = inspectExecutionProtection(context)
  return final.kind === 'unprotected' && final.fingerprint === protection.fingerprint ? { allowed: true } : denied('unknown-safety')
}
/** Selection only: single-use arbitration, deadlines/timers and sending stay with the interaction owner. */
function selectOnce(context: AgentCapabilityContext, interaction: AgentInteraction): AgentInteractionAnswer | null {
  try {
    validateAgentInteraction(interaction)
    if (interaction.kind !== 'tool-approval' || interaction.status !== 'pending' || interaction.fields.length !== 1 ||
      interaction.deadline !== undefined && interaction.deadline <= Date.now() || !canEnableYolo(context, interaction.approval.scope).allowed) return null
    const field = interaction.fields[0]
    if (field.kind !== 'choice' || field.sensitive || field.id !== interaction.approval.actionFieldId) return null
    const once = interaction.approval.actions.filter(action => action.effect === 'allow-once')
    if (once.length !== 1) return null
    const answer: AgentInteractionAnswer = { kind: 'submit', values: { [field.id]: once[0].id } }
    validateAgentInteractionAnswer(interaction, answer)
    return answer
  } catch { return null }
}
export function autoToolAnswer(read: AgentExecutionFactsReader, enabled: () => boolean, context: AgentCapabilityContext, interaction: AgentInteraction,
  runtime: Pick<AgentSafetyDecisions, 'canAutoAnswerTool'> = agentSafetyDecisions): AgentInteractionAnswer | null {
  try {
    const first = selectOnce(context, interaction)
    if (!first || !runtime.canAutoAnswerTool(read, enabled).allowed) return null
    // UI callbacks may mutate capabilities or the request. Repeat selection, not just answer validation.
    const final = selectOnce(context, interaction)
    return final && JSON.stringify(first) === JSON.stringify(final) ? final : null
  } catch { return null }
}
export const agentCapabilityPolicies: AgentCapabilityPolicies = Object.freeze({
  canAcceptExecution: capabilityExecutionAdmission,
  forgetExecutionAcknowledgement() {},
  canEnableYolo,
  getAutoToolAnswer: autoToolAnswer
})
