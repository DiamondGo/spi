import { AGENT_STATE_CHANNELS, AGENT_STATE_CHANGED, type AgentStateLocalApi } from '../shared/agent/bootstrap'
import { createAgentTerminalPreload, type AgentTerminalIpc } from '../shared/agent/terminal'
/** Pure bridge construction, shared by formal preload and prepared fixture hosts. No initializer or side effects. */
export function createAgentPreparationPreload(ipc: AgentTerminalIpc) {
  const agentState = Object.fromEntries(Object.entries(AGENT_STATE_CHANNELS).map(([method, channel]) => [method, (...args: unknown[]) => ipc.invoke(channel, ...args)])) as unknown as AgentStateLocalApi
  agentState.onChanged = callback => {
    const listener = () => callback()
    ipc.on(AGENT_STATE_CHANGED, listener)
    return () => { ipc.removeListener(AGENT_STATE_CHANGED, listener) }
  }
  return { agentState, agentTerminal: createAgentTerminalPreload(ipc) }
}
