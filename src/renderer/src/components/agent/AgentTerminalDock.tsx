import type { AgentStore, AgentTabState } from '../../agentStore'
import { AgentTerminalViews } from '../AgentTerminalPanel'

/** Adapts the terminal worker's AgentTerminalViews + AgentTerminalController (packet-counter ACK). */
export function AgentTerminalDock({
  store,
  activeTab,
}: {
  store: AgentStore
  activeTab: AgentTabState | null
}): React.JSX.Element | null {
  const controller = store.terminalController
  if (!controller) return null

  const activeTarget = activeTab?.binding
    ? { sessionId: activeTab.binding.sessionId, generation: activeTab.binding.generation }
    : null

  return <AgentTerminalViews controller={controller} activeTarget={activeTarget} />
}
