import { AGENT_HISTORY_FORGET_SCOPE, type AgentCapabilities, type AgentCapability } from '../../../../shared/agent/types'
import type { AgentProtectionRequirement } from '../../executionCapabilities'
export const CURSOR_BACKEND_ID = 'cursor'
export const CURSOR_ACP_PROFILE = 'acp'
export const CURSOR_ACP_APPROVAL = 'cursor.acp.request-permission'
export const CURSOR_PROTECTION: AgentProtectionRequirement = { scope: 'cursor-cli.native-policy', hooks: ['tool-call'] }
export function cursorCapability(scope: string, level: AgentCapability['level'] = 'unsupported'): AgentCapability {
  return { level, scope: [scope], evidence: [{ kind: 'native-api', reference: 'Cursor ACP v1 via `cursor-agent acp` (2026.09.02-c22c1a3)' }, { kind: 'contract-test', reference: 'scripts/cursor-backend.test.cjs' }] }
}
/** options/commands/contextUsage start unknown: they are proven per session by the native session result and updates.
 * Model selection remains unsupported because Cursor ACP's model switch rewrites Cursor's global default model;
 * the active model name is displayed read-only in state.selectedModelKey.
 */
export function cursorCapabilities(): AgentCapabilities {
  const noGate = () => cursorCapability(CURSOR_PROTECTION.scope)
  return {
    core: { submit: cursorCapability('cursor.acp.prompt', 'supported'), cancel: { ...cursorCapability('cursor.acp.session-cancel', 'supported'), confirmation: 'request-only' }, interactions: cursorCapability(CURSOR_ACP_APPROVAL, 'partial'), snapshots: cursorCapability('cursor.acp.observed-session', 'supported') },
    optional: {
      images: cursorCapability('cursor.acp.prompt-image', 'supported'), models: cursorCapability('acp.model-selection-is-global'), options: cursorCapability('cursor.acp.session-mode', 'unknown'),
      history: cursorCapability('cursor.acp.session-load-replay', 'supported'), steering: cursorCapability('acp.no-steer'), followUp: cursorCapability('acp.no-native-follow-up'), nativeQueue: cursorCapability('acp.no-native-queue'),
      returnQueuedMessagesOnCancel: cursorCapability('acp.no-queue-receipt'), commands: cursorCapability('cursor.acp.available-commands', 'unknown'), contextUsage: cursorCapability('cursor.acp.usage-update', 'unknown'),
      compaction: cursorCapability('acp.no-compact'), naming: cursorCapability('cursor.native-titles'), recovery: cursorCapability('cursor.acp.reload-session', 'supported'),
      historyRename: cursorCapability('acp.no-history-rename'), historyDelete: cursorCapability(AGENT_HISTORY_FORGET_SCOPE, 'partial'), fileChanges: cursorCapability('cursor.acp.diff-content', 'supported')
    },
    safety: { oneShotApproval: cursorCapability(CURSOR_ACP_APPROVAL, 'partial'), preExecutionGate: { ...noGate(), hooks: [] }, gateWhenNotReady: noGate(), gateWithoutLiveUi: noGate(), gateWhileStopped: noGate(), gateDuringTransitions: noGate() }
  }
}
