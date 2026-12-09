import type { IpcApi, RemoteWindowInfo } from '../../shared/types'
import type { AgentAppPorts } from './components/agent/agentContracts'
import { createAgentBootstrapPort } from './components/agent/agentBootstrapAdapter'

/** Main owns the window's host. This bridge never interprets a locator or calls a legacy Pi/session/layout API. */
export function createAgentAppPorts(bridge: IpcApi, remoteWindow: RemoteWindowInfo | null): AgentAppPorts {
  const local = remoteWindow === null
  return {
    host: remoteWindow ? { kind: 'remote', hostId: remoteWindow.hostId } : { kind: 'local' },
    api: bridge.agent,
    bootstrap: createAgentBootstrapPort(bridge.agentState),
    terminalApi: bridge.agentTerminal,
    fs: { getHome: () => bridge.getHome(), listDirs: path => bridge.listDirs(path), listFiles: path => bridge.listFiles(path) },
    preferences: { get: () => bridge.getAppSettings(), update: patch => bridge.updateAppSettings(patch), onChanged: listener => bridge.onAppSettingsChanged(listener) },
    launcher: local ? {
      getPiPath: () => bridge.findPi(), setPiPath: path => bridge.setPiPath(path),
      getNodePath: () => bridge.getNodePath(), setNodePath: path => bridge.setNodePath(path), chooseNodePath: () => bridge.chooseNodePath()
    } : undefined,
    remote: {
      getWindow: () => bridge.getRemoteWindow(), onWindowChanged: listener => bridge.onRemoteWindowChanged(listener),
      ...(local ? {
        getStatus: () => bridge.getRemoteStatus(), onStatusChanged: (listener: Parameters<IpcApi['onRemoteStatusChanged']>[0]) => bridge.onRemoteStatusChanged(listener),
        checkAccount: () => bridge.checkRemoteAccount(), checkStorage: () => bridge.checkRemoteStorage(),
        setHostEnabled: (enabled: boolean) => bridge.setRemoteHostEnabled(enabled),
        createPairingCode: (ttl?: number) => bridge.createPairingCode(ttl), getPairingCode: () => bridge.getPairingCode(), cancelPairingCode: () => bridge.cancelPairingCode(),
        revokeDevice: (id: string) => bridge.revokeRemoteDevice(id), pairHost: (code: string) => bridge.pairRemoteHost(code), connectHost: (id: string) => bridge.connectRemoteHost(id),
        forgetHost: async (id: string) => { const result = await bridge.forgetRemoteHost(id); return result?.notices?.length ? { layoutCleanupSkipped: true } : undefined }
      } : {})
    },
    updates: local ? { get: () => bridge.getAppUpdate(), check: () => bridge.checkAppUpdate(), install: () => bridge.installAppUpdate(), restart: () => bridge.restartForUpdate(), onChanged: listener => bridge.onAppUpdateChanged(listener) } : undefined,
    launchRequests: local ? { get: () => bridge.getLaunchRequest(), acknowledge: id => bridge.acknowledgeLaunchRequest(id), onLaunchDirectory: listener => bridge.onLaunchDirectory(listener) } : undefined
  }
}
