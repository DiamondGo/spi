// Production composition, loaded by the entry only AFTER identity/lock/userData selection.
// applicationCore imports this module for types only; tests inject an independent service set.
import { join, resolve } from 'path'
import { realpathSync, mkdirSync } from 'fs'
import { readdir } from 'fs/promises'
import { randomUUID } from 'crypto'
import { createLegacyGuiConfig } from './config/legacyGuiConfig'
import { createPiLauncher } from './agents/backends/pi/launcher'
import { createPiSessionHistory } from './agents/backends/pi/sessionHistory'
import { PiAgentBackend } from './agents/backends/pi/piAgentBackend'
import { CursorAgentBackend } from './agents/backends/cursor/cursorAgentBackend'
import { AgyAgentBackend } from './agents/backends/agy/agyAgentBackend'
import { ClaudeAgentBackend } from './agents/backends/claude/claudeAgentBackend'
import { AgentManager } from './agents/agentManager'
import { YoloPolicy } from './pi/yolo'
import { SettingsStore, themeChrome } from './settings'
import { QuitController } from './quitController'
import { AppUpdates, installerRunner, trackManagedRuntime, updateRoot } from './updates'
import { translate } from '../shared/i18n'
import { TerminalManager } from './terminalManager'
import { launchDirectory } from './launchRequests'
import { loadWindowState, trackWindowState } from './windowState'
import { ApiRegistry } from './api/registry'
import { DevTunnelsBackend, LoopbackBackend } from './remote/backend'
import { electronSecretStorage, loadOrCreateIdentity } from './remote/identity'
import { RemoteHostService } from './remote/hostService'
import { RemoteClientService } from './remote/clientService'
import { registerAgentWorkspace } from './agents/agentWorkspace'
import { createAgentHostProtocol } from './remote/agentHostProtocol'
import { createAgentRemoteClient } from './remote/agentClientProtocol'
import { createAgentStateStore } from './config/agentStateStore'
import { createAgentBootstrap } from './config/agentBootstrap'
import { createAgentRemoteMetadata } from './config/agentRemoteMetadata'
import { AGENT_STATE_CHANGED, AGENT_STATE_CHANNELS } from '../shared/agent/bootstrap'
import { decodeAgentCall, remoteFailure } from './remote/agentProtocol'
import type { ApplicationCorePaths } from './applicationCore'

export function createApplicationServices(paths: Readonly<ApplicationCorePaths>) {
  const legacy = createLegacyGuiConfig(paths.userData)
  return {
    loadManualPiPath: legacy.loadManualPiPath, saveManualPiPath: legacy.saveManualPiPath, ...createPiLauncher(legacy), createPiSessionHistory,
    join, resolve, realpathSync, mkdirSync, readdir, randomUUID, PiAgentBackend, CursorAgentBackend, AgyAgentBackend, ClaudeAgentBackend, AgentManager, YoloPolicy, SettingsStore, themeChrome, QuitController,
    AppUpdates, installerRunner, trackManagedRuntime, updateRoot, translate, TerminalManager, launchDirectory,
    loadWindowState, trackWindowState, ApiRegistry, DevTunnelsBackend, LoopbackBackend, electronSecretStorage,
    loadOrCreateIdentity, RemoteHostService, RemoteClientService, registerAgentWorkspace, createAgentHostProtocol, createAgentRemoteClient,
    createAgentStateStore, createAgentBootstrap, createAgentRemoteMetadata, AGENT_STATE_CHANGED, AGENT_STATE_CHANNELS, decodeAgentCall, remoteFailure
  }
}
export type ApplicationServices = ReturnType<typeof createApplicationServices>
