import type { IpcApi } from '../shared/types'
import { contextBridge, ipcRenderer } from 'electron'
import { createAgentPreparationPreload } from './agentPreparation'
import { AGENT_CATALOG_CHANGED, AGENT_PINS_CHANGED } from '../shared/agent/metadata'
import { AGENT_CHANNELS, AGENT_EVENT, AGENT_UNSUBSCRIBE, AGENT_BINDING_REPLACED, type AgentLocalApi } from '../shared/agent/api'

const agent = Object.fromEntries(Object.entries(AGENT_CHANNELS).map(([method, channel]) => [method, (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)])) as unknown as AgentLocalApi
agent.unsubscribe = target => ipcRenderer.send(AGENT_UNSUBSCRIBE, target)
agent.onEvent = callback => {
  const listener = (_event: unknown, value: unknown) => callback(value as never)
  ipcRenderer.on(AGENT_EVENT, listener)
  return () => { ipcRenderer.removeListener(AGENT_EVENT, listener) }
}
agent.onBindingReplaced = callback => {
  const listener = (_event: unknown, value: unknown) => callback(value as never)
  ipcRenderer.on(AGENT_BINDING_REPLACED, listener)
  return () => { ipcRenderer.removeListener(AGENT_BINDING_REPLACED, listener) }
}
agent.onCatalogChanged = callback => {
  const listener = (_event: unknown, value: unknown) => callback(value as never)
  ipcRenderer.on(AGENT_CATALOG_CHANGED, listener)
  return () => { ipcRenderer.removeListener(AGENT_CATALOG_CHANGED, listener) }
}
agent.onPinsChanged = callback => {
  const listener = (_event: unknown, value: unknown) => callback(value as never)
  ipcRenderer.on(AGENT_PINS_CHANGED, listener)
  return () => { ipcRenderer.removeListener(AGENT_PINS_CHANGED, listener) }
}
const api: IpcApi = {
  ...createAgentPreparationPreload(ipcRenderer), agent,
  getLaunchRequest: () => ipcRenderer.invoke('app:launch-request'),
  acknowledgeLaunchRequest: id => ipcRenderer.invoke('app:ack-launch', id),
  onLaunchDirectory: cb => {
    const listener = () => cb()
    ipcRenderer.on('app:launch-directory', listener)
    return () => ipcRenderer.removeListener('app:launch-directory', listener)
  },
  getAppSettings: () => ipcRenderer.invoke('settings:get'),
  updateAppSettings: patch => ipcRenderer.invoke('settings:update', patch),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  getAppUpdate: () => ipcRenderer.invoke('updates:get'),
  checkAppUpdate: () => ipcRenderer.invoke('updates:check'),
  installAppUpdate: () => ipcRenderer.invoke('updates:install'),
  restartForUpdate: () => ipcRenderer.invoke('updates:restart'),
  onAppUpdateChanged: cb => {
    const listener = (_e: unknown, state: unknown) => cb(state as never)
    ipcRenderer.on('updates:changed', listener)
    return () => ipcRenderer.removeListener('updates:changed', listener)
  },
  onAppSettingsChanged: cb => {
    const listener = (_e: unknown, settings: unknown) => cb(settings as never)
    ipcRenderer.on('settings:changed', listener)
    return () => ipcRenderer.removeListener('settings:changed', listener)
  },
  getHome: () => ipcRenderer.invoke('app:home'),
  findPi: () => ipcRenderer.invoke('pi:find'),
  setPiPath: (p) => ipcRenderer.invoke('pi:set-path', p),
  getNodePath: () => ipcRenderer.invoke('node:get-path'),
  setNodePath: p => ipcRenderer.invoke('node:set-path', p),
  chooseNodePath: () => ipcRenderer.invoke('node:choose-path'),
  listDirs: (path) => ipcRenderer.invoke('fs:list-dirs', path),
  listFiles: (path) => ipcRenderer.invoke('fs:list-files', path),
  getRemoteStatus: () => ipcRenderer.invoke('remote:status'),
  checkRemoteAccount: () => ipcRenderer.invoke('remote:check-account'),
  checkRemoteStorage: () => ipcRenderer.invoke('remote:check-storage'),
  setRemoteHostEnabled: enabled => ipcRenderer.invoke('remote:host-enable', enabled),
  createPairingCode: (ttlMs?: number) => ipcRenderer.invoke('remote:pairing-code', ttlMs),
  getPairingCode: () => ipcRenderer.invoke('remote:pairing-code-get'),
  cancelPairingCode: () => ipcRenderer.invoke('remote:cancel-pairing'),
  revokeRemoteDevice: id => ipcRenderer.invoke('remote:revoke', id),
  pairRemoteHost: code => ipcRenderer.invoke('remote:pair', code),
  connectRemoteHost: id => ipcRenderer.invoke('remote:connect', id),
  forgetRemoteHost: id => ipcRenderer.invoke('remote:forget', id),
  onRemoteStatusChanged: cb => {
    const listener = (_e: unknown, status: unknown) => cb(status as never)
    ipcRenderer.on('remote:changed', listener)
    return () => ipcRenderer.removeListener('remote:changed', listener)
  },
  getRemoteWindow: () => ipcRenderer.invoke('remote:window-info'),
  onRemoteWindowChanged: cb => {
    const listener = (_e: unknown, info: unknown) => cb(info as never)
    ipcRenderer.on('remote:window-changed', listener)
    return () => ipcRenderer.removeListener('remote:window-changed', listener)
  }
}

contextBridge.exposeInMainWorld('spi', api)
