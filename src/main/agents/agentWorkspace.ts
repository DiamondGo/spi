// Prepared composition, deliberately not imported/activated by the old production App/Core.
import type { Caller, ApiRegistry } from '../api/registry'
import type { AgentManager } from './agentManager'
import type { AgentBootstrap } from '../config/agentBootstrap'
import type { AgentStateStore } from '../config/agentStateStore'
import type { AgentHost } from '../../shared/agent/types'
import type { AgentTerminalApiDependencies } from './agentTerminalApi'
import { AgentOperationError } from '../../shared/agent/types'
import { registerAgentApi } from './agentApi'
import { registerAgentStateApi } from './agentStateApi'
import { registerAgentTerminalApi } from './agentTerminalApi'
import { createAgentCatalogState } from './agentCatalogState'

export interface AgentWorkspaceDependencies {
  api: ApiRegistry
  manager: AgentManager
  bootstrap: AgentBootstrap
  store: AgentStateStore
  hostEpoch: number
  id(): string
  requireLocal(caller: Caller): void
  windowHost(caller: Caller): AgentHost
  emitLocal(caller: Caller, channel: string, payload?: unknown): void
  createTerminals: AgentTerminalApiDependencies['createTerminals']
  remote?: {
    readonly channels: ReadonlySet<string>
    qualify(caller: Caller): void
    qualifyTerminal(caller: Caller): void
    emit(caller: Caller, channel: string, payload: unknown, lease?: () => boolean): void
    broadcast(channel: string, payload: unknown): void
  }
}
/** One per host/userData. A caller never chooses a hostId or supplies a native resource factory. */
export function registerAgentWorkspace(deps: AgentWorkspaceDependencies) {
  let closed = false
  const windows = new Map<string, Caller>()
  const requireLocal = (caller: Caller) => {
    if (closed || caller.kind !== 'local') throw new AgentOperationError('unavailable')
    deps.requireLocal(caller); windows.set(caller.owner, caller)
  }
  const requireHost = (caller: Caller) => {
    requireLocal(caller)
    if (deps.windowHost(caller).kind !== 'local') throw new AgentOperationError('unavailable')
  }
  const emit = (caller: Caller, channel: string, payload: unknown, lease?: () => boolean) => {
    if (caller.kind === 'remote') deps.remote?.emit(caller, channel, payload, lease)
    else deps.emitLocal(caller, channel, payload)
  }
  const catalog = createAgentCatalogState({ ...deps, emit(channel, payload) {
    deps.remote?.broadcast(channel, payload)
    for (const [id, caller] of [...windows]) {
      try { deps.requireLocal(caller); if (deps.windowHost(caller).kind === 'local') deps.emitLocal(caller, channel, payload) }
      catch { release(id) }
    }
  } })
  const agent = registerAgentApi({ ...deps, manager: async () => deps.manager, requireLocal: requireHost, emitLocal: emit, catalog })
  const state = registerAgentStateApi({ ...deps, requireLocal })
  const terminal = registerAgentTerminalApi({ ...deps, manager: async () => deps.manager, requireLocal: requireHost, emitLocal: emit,
    remote: deps.remote ? { channels: deps.remote.channels, qualify: deps.remote.qualifyTerminal } : undefined })
  function release(owner: string): void { windows.delete(owner); agent.release(owner); state.release(owner); terminal.release(owner) }
  return {
    release,
    releaseRemote(owner: string) { agent.release(owner) },
    detachRemote(owner: string) { terminal.detach(owner) },
    remoteOwnerGone(owner: string) { terminal.ownerGone(owner) },
    close() { if (closed) return; closed = true; agent.close(); state.close(); terminal.close(); windows.clear() }
  }
}
