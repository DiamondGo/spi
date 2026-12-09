// One prepared composition. Not imported by the current production Core; no user-selectable mode/fixture switch.
import { registerAgentWorkspace, type AgentWorkspaceDependencies } from '../agents/agentWorkspace'
import { createAgentHostProtocol } from './agentHostProtocol'
import { RemoteHostService, type HostDependencies } from './hostService'

export function createAgentRemoteWorkspace(deps: Omit<AgentWorkspaceDependencies, 'remote'>, host: Omit<HostDependencies, 'ownerGone'>) {
  let workspace: ReturnType<typeof registerAgentWorkspace> | undefined
  const remote = createAgentHostProtocol({ api: deps.api, manager: deps.manager, hostEpoch: deps.hostEpoch,
    release: owner => workspace?.releaseRemote(owner), detachTerminal: owner => workspace?.detachRemote(owner), uiChanged: host.changed })
  workspace = registerAgentWorkspace({ ...deps, remote })
  const service = new RemoteHostService({ ...host,
    ownerGone: owner => workspace?.remoteOwnerGone(owner)
  }, remote.protocol)
  return { host: service, remote, workspace,
    async close() { await service.stop(); remote.close(); workspace!.close() }
  }
}
