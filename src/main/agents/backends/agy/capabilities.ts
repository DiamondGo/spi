import { AGENT_HISTORY_PERMANENT_DELETE_SCOPE, type AgentCapabilities, type AgentCapability } from '../../../../shared/agent/types'
import type { AgentProtectionRequirement } from '../../executionCapabilities'
export const AGY_BACKEND_ID = 'agy'
export const AGY_PROFILE = 'acp'
export const AGY_APPROVAL = 'agy.acp.request-permission'
export const AGY_PROTECTION: AgentProtectionRequirement = { scope: 'agy.native-policy', hooks: ['tool-call'] }
export function agyCapability(scope: string, level: AgentCapability['level'] = 'unsupported'): AgentCapability {
  return { level, scope: [scope], evidence: [{ kind: 'native-api', reference: 'Antigravity ACP v1 via `agy acp` (1.6.3)' }, { kind: 'contract-test', reference: 'scripts/agy-backend.test.cjs' }] }
}
/** models/commands/compaction start unknown: they are proven per session by the native session result and command updates. */
export function agyCapabilities(): AgentCapabilities {
  const noGate = () => agyCapability(AGY_PROTECTION.scope)
  return {
    core: { submit: agyCapability('agy.acp.prompt', 'supported'), cancel: { ...agyCapability('agy.acp.session-cancel', 'supported'), confirmation: 'request-only' }, interactions: agyCapability(AGY_APPROVAL, 'partial'), snapshots: agyCapability('agy.acp.observed-session', 'supported') },
    optional: {
      images: agyCapability('agy.acp.prompt-image', 'supported'), models: agyCapability('agy.acp.session-model', 'unknown'), options: agyCapability('agy.acp.session-mode', 'unknown'),
      history: agyCapability('agy.acp.session-load-replay', 'supported'), steering: agyCapability('acp.no-steer'), followUp: agyCapability('acp.no-native-follow-up'), nativeQueue: agyCapability('acp.no-native-queue'),
      returnQueuedMessagesOnCancel: agyCapability('acp.no-queue-receipt'), commands: agyCapability('agy.acp.available-commands', 'unknown'), contextUsage: agyCapability('agy.acp.usage-update', 'unknown'),
      compaction: agyCapability('agy.acp.compact-command', 'unknown'), naming: agyCapability('agy.native-titles'), recovery: agyCapability('agy.acp.reload-session', 'supported'),
      historyRename: agyCapability('agy.no-rename'), historyDelete: agyCapability(AGENT_HISTORY_PERMANENT_DELETE_SCOPE, 'partial'), fileChanges: agyCapability('agy.acp.diff-content', 'supported')
    },
    safety: { oneShotApproval: agyCapability(AGY_APPROVAL, 'partial'), preExecutionGate: { ...noGate(), hooks: [] }, gateWhenNotReady: noGate(), gateWithoutLiveUi: noGate(), gateWhileStopped: noGate(), gateDuringTransitions: noGate() }
  }
}
