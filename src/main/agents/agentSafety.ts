import type { AgentExecutionFacts, AgentGateDecision } from '../../shared/agent/types'

export type AgentExecutionFactsReader = () => Readonly<AgentExecutionFacts> | undefined
export interface AgentNativeExecutionRequest { cwd: unknown; tool: unknown; input: unknown }
export interface AgentSafetyDecisions {
  canExecuteNative(read: AgentExecutionFactsReader, request: AgentNativeExecutionRequest): AgentGateDecision
  canAnswerInteraction(read: AgentExecutionFactsReader): AgentGateDecision
  canAutoAnswerTool(read: AgentExecutionFactsReader, enabled: () => boolean): AgentGateDecision
}
const deny = (reason: Extract<AgentGateDecision, { allowed: false }>['reason']): AgentGateDecision => ({ allowed: false, reason })
function readFacts(read: AgentExecutionFactsReader): Readonly<AgentExecutionFacts> | undefined { try { return read() } catch { return undefined } }
function admission(facts: Readonly<AgentExecutionFacts> | undefined): AgentGateDecision {
  if (!facts || !Number.isSafeInteger(facts.generation) || facts.generation < 1 || facts.retired || facts.exited) return deny('stale-runtime')
  // New/unknown states must fail closed instead of being implicitly admitted by a denylist.
  if (facts.lifecycle !== 'opening' && facts.lifecycle !== 'open') return deny('transition')
  // Startup health may be absent, unlike compaction's strictly-healthy rule.
  if (facts.health !== undefined && facts.health !== 'healthy') return deny('unhealthy')
  if (!facts.ready) return deny('not-ready')
  if (!facts.liveUi) return deny('no-live-ui')
  if (facts.stopping) return deny('stopped')
  return { allowed: true }
}
function recheck(read: AgentExecutionFactsReader, generation: number, held: boolean): AgentGateDecision {
  const current = readFacts(read), decision = admission(current)
  if (!decision.allowed) return decision
  if (current!.generation !== generation) return deny('stale-runtime')
  return held && current!.held ? deny('stopped') : decision
}
export function canExecuteNative(read: AgentExecutionFactsReader, request: AgentNativeExecutionRequest): AgentGateDecision {
  const initial = readFacts(read), decision = admission(initial)
  if (!decision.allowed) return decision
  const generation = initial!.generation
  if (initial!.held) return deny('stopped')
  try {
    if (typeof request.cwd !== 'string' || !request.cwd || typeof request.tool !== 'string' || !request.tool ||
      !request.input || typeof request.input !== 'object' || Array.isArray(request.input) || JSON.stringify(request.input).length > 1024 * 1024) return deny('invalid-request')
  } catch { return deny('invalid-request') }
  // Validation can invoke toJSON/getters. Never reuse the earlier ready/owner/hold/UI decision.
  return recheck(read, generation, true)
}
export function canAnswerInteraction(read: AgentExecutionFactsReader): AgentGateDecision {
  const initial = readFacts(read), decision = admission(initial)
  // Hold persists after Stop; it must not prohibit new ordinary manual feedback after Stop finishes.
  return decision.allowed ? recheck(read, initial!.generation, false) : decision
}
export function canAutoAnswerTool(read: AgentExecutionFactsReader, enabled: () => boolean): AgentGateDecision {
  const initial = readFacts(read), decision = admission(initial)
  if (!decision.allowed) return decision
  const generation = initial!.generation
  if (initial!.held) return deny('stopped')
  try { if (!enabled()) return deny('automation-disabled') } catch { return deny('automation-disabled') }
  const current = recheck(read, generation, true)
  if (!current.allowed) return current
  try { return enabled() ? current : deny('automation-disabled') } catch { return deny('automation-disabled') }
}
export const agentSafetyDecisions: AgentSafetyDecisions = Object.freeze({ canExecuteNative, canAnswerInteraction, canAutoAnswerTool })
