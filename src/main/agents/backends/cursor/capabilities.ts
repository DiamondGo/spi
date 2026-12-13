import type { AgentCapabilities, AgentCapability } from '../../../../shared/agent/types'
import type { AgentProtectionRequirement } from '../../executionCapabilities'
export const CURSOR_BACKEND_ID = 'cursor'
export const CURSOR_PROTECTION: AgentProtectionRequirement = { scope: 'cursor-cli.native-policy', hooks: ['tool-call'] }
export function cursorCapability(scope: string, level: AgentCapability['level'] = 'unsupported'): AgentCapability {
  return { level, scope: [scope], evidence: [{ kind: 'native-api', reference: 'Cursor agent --help / stream-json (2026.09.02-c22c1a3)' }, { kind: 'contract-test', reference: 'scripts/cursor-backend.test.cjs' }] }
}
export function cursorCapabilities(): AgentCapabilities {
  const noGate = () => cursorCapability(CURSOR_PROTECTION.scope)
  return {
    core: { submit: cursorCapability('cursor.submit-text', 'partial'), cancel: { ...cursorCapability('cli.signal-owned-process', 'partial'), confirmation: 'request-only' }, interactions: cursorCapability('cursor.answer-interaction'), snapshots: cursorCapability('cli.observed-output', 'partial') },
    optional: { images: cursorCapability('cli.images-unverified'), models: cursorCapability('cli.list-models', 'unknown'), options: cursorCapability('cli.options-unverified'), history: cursorCapability('cli.no-history-read-api'), steering: cursorCapability('cli.no-steer-api'), followUp: cursorCapability('cli.no-native-follow-up'), nativeQueue: cursorCapability('cli.no-native-queue'), returnQueuedMessagesOnCancel: cursorCapability('cli.no-queue-receipt'), commands: cursorCapability('cli.no-command-discovery'), contextUsage: cursorCapability('cli.no-context-usage'), compaction: cursorCapability('cli.no-compact-api'), naming: cursorCapability('cli.no-naming-api'), recovery: cursorCapability('cli.no-proven-recovery'), historyRename: cursorCapability('cli.no-history-rename'), historyDelete: cursorCapability('cli.no-history-delete'), fileChanges: cursorCapability('cli.file-changes-unverified') },
    safety: { oneShotApproval: cursorCapability('cli.no-host-allow-once'), preExecutionGate: { ...noGate(), hooks: [] }, gateWhenNotReady: noGate(), gateWithoutLiveUi: noGate(), gateWhileStopped: noGate(), gateDuringTransitions: noGate() }
  }
}

export function cursorAcpCapabilities(approvalScope: string): AgentCapabilities {
  const caps = cursorCapabilities()
  const acp = (scope: string): AgentCapability => ({ level: 'partial', scope: [scope], evidence: [{ kind: 'native-api', reference: 'Cursor ACP v1' }, { kind: 'contract-test', reference: 'scripts/cursor-backend.test.cjs' }] })
  caps.core.submit = acp(caps.core.submit.scope[0])
  caps.core.interactions = acp(caps.core.interactions.scope[0])
  caps.safety.oneShotApproval = acp(approvalScope)
  caps.optional.models = cursorCapability('acp.model-selection-unverified')
  return caps
}
