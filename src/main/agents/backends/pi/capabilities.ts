import type { AgentCapabilities, AgentCapability } from '../../../../shared/agent/types'
import type { AgentProtectionRequirement } from '../../executionCapabilities'
export const PI_APPROVAL_SCOPE = 'permission-modes.select.allow-once'
export const PI_EXECUTION_PROTECTION: AgentProtectionRequirement = Object.freeze({ scope: 'temporary-bridge.tool_call+user_bash', hooks: ['tool-call', 'user-bash'] as const })
export function piCapability(scope: string, level: AgentCapability['level'] = 'partial'): AgentCapability {
  return { level, scope: [scope], evidence: [{ kind: 'native-api', reference: 'Pi RPC protocol; runtime unsupported detection' }, { kind: 'contract-test', reference: 'scripts/pi-backend.test.cjs' }] }
}
export function piCapabilities(): AgentCapabilities {
  const gate = () => piCapability(PI_EXECUTION_PROTECTION.scope)
  return {
    core: { submit: piCapability('native-prompt'), cancel: { ...piCapability('native-abort'), confirmation: 'request-only' }, interactions: piCapability('select+confirm+input+editor'), snapshots: piCapability('response-boundary-native-read') },
    optional: { images: piCapability('native-inline-images'), models: piCapability('configured-models', 'unknown'), options: piCapability('native-thinking-levels', 'unknown'),
      history: piCapability('native-session-messages'), steering: piCapability('native-steer'), followUp: piCapability('native-follow-up'), nativeQueue: piCapability('queue_update'), returnQueuedMessagesOnCancel: piCapability('clear_queue.text-only'),
      commands: piCapability('discovered-commands', 'unknown'), contextUsage: piCapability('session-stats', 'unknown'), compaction: piCapability('native-compact'), naming: piCapability('temporary-title-bridge', 'unknown'),
      recovery: piCapability('explicit-owner-recovery'), historyRename: piCapability('legacy-live+offline-name'), historyDelete: piCapability('legacy-checked-trash'), fileChanges: piCapability('successful-edit+write-input') },
    safety: { oneShotApproval: piCapability(PI_APPROVAL_SCOPE), preExecutionGate: { ...gate(), hooks: ['tool-call', 'user-bash'] }, gateWhenNotReady: gate(), gateWithoutLiveUi: gate(), gateWhileStopped: gate(), gateDuringTransitions: gate() }
  }
}
