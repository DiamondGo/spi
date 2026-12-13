import { AGENT_HISTORY_FORGET_SCOPE, type AgentCapabilities, type AgentCapability } from '../../../../shared/agent/types'
import type { AgentProtectionRequirement } from '../../executionCapabilities'
export const CURSOR_BACKEND_ID = 'cursor'
export const CURSOR_ACP_PROFILE = 'acp'
export const CURSOR_ACP_APPROVAL = 'cursor.acp.request-permission'
export const CURSOR_PROTECTION: AgentProtectionRequirement = { scope: 'cursor-cli.native-policy', hooks: ['tool-call'] }
export function cursorCapability(scope: string, level: AgentCapability['level'] = 'unsupported'): AgentCapability {
  return { level, scope: [scope], evidence: [{ kind: 'native-api', reference: 'Cursor ACP v1 via `cursor-agent acp` (2026.09.02-c22c1a3)' }, { kind: 'contract-test', reference: 'scripts/cursor-backend.test.cjs' }] }
}
export function cursorCapabilities(): AgentCapabilities {
  const noGate = () => cursorCapability(CURSOR_PROTECTION.scope)
  return {
    core: { submit: cursorCapability('cursor.acp.submit-text', 'partial'), cancel: { ...cursorCapability('acp.signal-owned-process', 'partial'), confirmation: 'request-only' }, interactions: cursorCapability(CURSOR_ACP_APPROVAL, 'partial'), snapshots: cursorCapability('acp.observed-output', 'partial') },
    // Model selection exists natively but rewrites Cursor's global default model, so it is not offered per session.
    optional: { images: cursorCapability('acp.images-unverified'), models: cursorCapability('acp.model-selection-is-global'), options: cursorCapability('acp.options-unverified'), history: cursorCapability('acp.no-history-display'), steering: cursorCapability('acp.no-steer'), followUp: cursorCapability('acp.no-native-follow-up'), nativeQueue: cursorCapability('acp.no-native-queue'), returnQueuedMessagesOnCancel: cursorCapability('acp.no-queue-receipt'), commands: cursorCapability('acp.no-command-discovery'), contextUsage: cursorCapability('acp.no-context-usage'), compaction: cursorCapability('acp.no-compact'), naming: cursorCapability('acp.no-naming'), recovery: cursorCapability('acp.no-proven-recovery'), historyRename: cursorCapability('acp.no-history-rename'), historyDelete: cursorCapability(AGENT_HISTORY_FORGET_SCOPE, 'partial'), fileChanges: cursorCapability('acp.file-changes-unverified') },
    safety: { oneShotApproval: cursorCapability(CURSOR_ACP_APPROVAL, 'partial'), preExecutionGate: { ...noGate(), hooks: [] }, gateWhenNotReady: noGate(), gateWithoutLiveUi: noGate(), gateWhileStopped: noGate(), gateDuringTransitions: noGate() }
  }
}
