import { AGENT_HISTORY_PERMANENT_DELETE_SCOPE, type AgentCapabilities, type AgentCapability } from '../../../../shared/agent/types'
import type { AgentProtectionRequirement } from '../../executionCapabilities'
export const CLAUDE_BACKEND_ID = 'claude'
export const CLAUDE_PROFILE = 'acp'
export const CLAUDE_APPROVAL = 'claude.acp.request-permission'
export const CLAUDE_PROTECTION: AgentProtectionRequirement = { scope: 'claude.native-policy', hooks: ['tool-call'] }
export function claudeCapability(scope: string, level: AgentCapability['level'] = 'unsupported'): AgentCapability {
  return { level, scope: [scope], evidence: [{ kind: 'native-api', reference: 'ACP v1 via the bundled @agentclientprotocol/claude-agent-acp adapter (0.119.2) and Claude Code >= 2.1.327' }, { kind: 'contract-test', reference: 'scripts/claude-backend.test.cjs' }] }
}
/** models/options/commands/usage/compaction start unknown: each session proves them from its native results and updates. */
export function claudeCapabilities(): AgentCapabilities {
  const noGate = () => claudeCapability(CLAUDE_PROTECTION.scope)
  return {
    core: { submit: claudeCapability('claude.acp.prompt', 'supported'), cancel: { ...claudeCapability('claude.acp.session-cancel', 'supported'), confirmation: 'request-only' }, interactions: claudeCapability(CLAUDE_APPROVAL, 'partial'), snapshots: claudeCapability('claude.acp.observed-session', 'supported') },
    optional: {
      images: claudeCapability('claude.acp.prompt-image', 'supported'), models: claudeCapability('claude.acp.model-config-option', 'unknown'), options: claudeCapability('claude.acp.session-config-options', 'unknown'),
      history: claudeCapability('claude.acp.session-load-replay', 'supported'), steering: claudeCapability('claude.acp.session-steering', 'supported'), followUp: claudeCapability('acp.no-native-follow-up'), nativeQueue: claudeCapability('acp.no-native-queue'),
      returnQueuedMessagesOnCancel: claudeCapability('acp.no-queue-receipt'), commands: claudeCapability('claude.acp.available-commands', 'unknown'), contextUsage: claudeCapability('claude.acp.usage-update', 'unknown'),
      compaction: claudeCapability('claude.acp.compact-command', 'unknown'), naming: claudeCapability('claude.native-titles'), recovery: claudeCapability('claude.acp.reload-session', 'supported'),
      historyRename: claudeCapability('claude.acp.session-set-title', 'supported'), historyDelete: claudeCapability(AGENT_HISTORY_PERMANENT_DELETE_SCOPE, 'partial'), fileChanges: claudeCapability('claude.acp.diff-content', 'supported')
    },
    safety: { oneShotApproval: claudeCapability(CLAUDE_APPROVAL, 'partial'), preExecutionGate: { ...noGate(), hooks: [] }, gateWhenNotReady: noGate(), gateWithoutLiveUi: noGate(), gateWhileStopped: noGate(), gateDuringTransitions: noGate() }
  }
}
