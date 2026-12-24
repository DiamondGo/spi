import { useSyncExternalStore } from 'react'
import {
  AGENT_CHANNELS,
  type AgentApiError,
  type AgentApiResult,
  type AgentCommandDescriptor,
  type AgentOpenRequest,
  type AgentSessionBinding,
  type AgentSessionTarget,
} from '../../shared/agent/api'
import type {
  AgentBootstrapView,
  AgentLayoutSnapshot,
  AgentRestoreItem,
} from '../../shared/agent/bootstrap'
import { compactionInstructions } from '../../shared/agent/compaction'
import { agentCommandName } from '../../shared/agent/commands'
import type {
  AgentSessionEvent,
  AgentSessionSnapshot,
  AgentSynchronization,
} from '../../shared/agent/events'
import type { AgentInteractionAnswer, AgentInteractionResolution } from '../../shared/agent/interactions'
import type { AgentLayoutSession, AgentLayoutState } from '../../shared/agent/layout'
import type { LegacyAgentSource } from '../../shared/agent/persistence'
import { AgentSessionReplica } from '../../shared/agent/synchronization'
import type { AgentTerminalClient, AgentTerminalLocalApi } from '../../shared/agent/terminal'
import {
  AgentOperationError,
  type AgentCapability,
  type AgentContextUsage,
  type AgentHost,
  type AgentImage,
  type AgentModelDescriptor,
  type AgentOptionValue,
  type AgentPersistentReference,
} from '../../shared/agent/types'
import type { RemoteWindowInfo } from '../../shared/types'
import {
  createAgentTerminalClient,
  createAgentTerminalController,
  type AgentTerminalController,
  type AgentTerminalState,
} from './agentTerminals'
import type {
  AgentBindingReplacedEvent,
  AgentBootstrapPort,
  AgentCatalogChangedEvent,
  AgentExtendedApi,
  AgentExtendedBackendDescriptor,
  AgentLocalizedError,
  AgentPinsChangedEvent,
  AgentSessionHealthCheck,
  AgentSessionMode,
} from './components/agent/agentContracts'

export type AgentSendMode = 'normal' | 'priority' | 'steer' | 'followUp'

export type AgentInteractionAnchor = { kind: 'tool' | 'message'; id: string } | { kind: 'start' }

export interface AgentTabUiState {
  draft: string
  draftRevision: number
  pendingImages: AgentImage[]
  sendMode: AgentSendMode
  pendingPanelCollapsed: boolean
  collapsedThinking: Record<string, boolean>
  expandedTools: Record<string, boolean>
  scrollState: { autoScroll: boolean; scrollTop: number }
  submitting: boolean
  cancelling: boolean
  recovering: boolean
  checkingHealth: boolean
  acknowledgingConsent: boolean
  unprotectedConsentGeneration?: number
  needsUnprotectedConfirmation: boolean
  operationError?: AgentLocalizedError
  healthError?: AgentLocalizedError
  syncError?: AgentLocalizedError
  interactionResolutions: Record<string, AgentInteractionResolution>
  interactionAnchors: Record<string, AgentInteractionAnchor>
  models: readonly AgentModelDescriptor[]
  modelsLoading: boolean
  /** Only sessions created here without a history reference may replace their empty backend. */
  backendSelectable?: boolean
  backendSwitching?: boolean
  commands: readonly AgentCommandDescriptor[]
  contextUsage: AgentContextUsage | null
}

export interface AgentTabState {
  key: string
  host: AgentHost
  agentBackendId: string
  profileId: string
  sessionId: string
  cwd: string
  binding: AgentSessionBinding | null
  snapshot: AgentSessionSnapshot | null
  synchronization: AgentSynchronization
  healthMode: AgentSessionMode
  unavailableReason?: 'missing-on-host' | 'restore-failed' | 'closed' | 'disconnected'
  unavailableItemId?: string
  restoreReference?: AgentPersistentReference
  ui: AgentTabUiState
}

export interface AgentPendingCleanup {
  cleanupId: string
  reference?: AgentPersistentReference
  label?: string
  errorCode?: string
}

export interface AgentStoreState {
  host: AgentHost
  backends: readonly AgentExtendedBackendDescriptor[]
  backendsLoaded: boolean
  tabs: Record<string, AgentTabState>
  tabOrder: readonly string[]
  activeTabKey: string | null
  pins: readonly AgentPersistentReference[]
  catalogRevision: number
  pinsRevision: number
  bootstrap: AgentBootstrapView
  remoteWindow: RemoteWindowInfo | null
  connected: boolean
  readOnly: boolean
  viewMode: 'dir' | 'recent'
  selectedDir: string | null
  sidebarSplit: number
  terminals: AgentTerminalState
  globalError?: AgentLocalizedError
  cleanupPendingNotice: boolean
  pendingCleanups: readonly AgentPendingCleanup[]
}

export interface AgentStorePorts {
  host: AgentHost
  api: AgentExtendedApi
  bootstrap: AgentBootstrapPort
  terminal?: AgentTerminalClient
  terminalApi?: AgentTerminalLocalApi
  remoteWindow?: RemoteWindowInfo | null
  getRemoteWindow?(): Promise<RemoteWindowInfo | null>
  onWindowChanged?: (listener: (info: RemoteWindowInfo | null) => void) => () => void
}

export function agentHostKey(host: AgentHost): string {
  return host.kind === 'local' ? 'local' : `remote:${host.hostId}`
}

export function agentTabKey(
  host: AgentHost,
  agentBackendId: string,
  profileId: string,
  sessionId: string
): string {
  return JSON.stringify([agentHostKey(host), agentBackendId, profileId, sessionId])
}

export function samePersistentReference(
  a: AgentPersistentReference | undefined,
  b: AgentPersistentReference | undefined
): boolean {
  return Boolean(
    a &&
      b &&
      a.agentBackendId === b.agentBackendId &&
      a.profileId === b.profileId &&
      a.locator === b.locator
  )
}

function defaultUiState(): AgentTabUiState {
  return {
    draft: '',
    draftRevision: 0,
    pendingImages: [],
    sendMode: 'normal',
    pendingPanelCollapsed: false,
    collapsedThinking: {},
    expandedTools: {},
    scrollState: { autoScroll: true, scrollTop: 0 },
    submitting: false,
    cancelling: false,
    recovering: false,
    checkingHealth: false,
    acknowledgingConsent: false,
    needsUnprotectedConfirmation: false,
    interactionResolutions: {},
    interactionAnchors: {},
    models: [],
    modelsLoading: false,
    commands: [],
    contextUsage: null,
  }
}

/** Observed use is permanent; readiness/transport/synchronization are only temporary gates. */
function hasSessionUsage(snapshot: AgentSessionSnapshot | null): boolean {
  return Boolean(snapshot && (
    snapshot.state.execution !== 'idle' || snapshot.state.task || snapshot.messages.length ||
    snapshot.tools.length || snapshot.interactions.length || snapshot.queue.items.length ||
    snapshot.state.nativeQueue?.items.length
  ))
}

function isEmptyNewSession(tab: AgentTabState): boolean {
  const snapshot = tab.snapshot
  // A backend that connects in the background (agy) is replaceable while still connecting: nothing ran yet.
  const transport = snapshot?.state.transport.status
  const live = snapshot?.state.ready ? transport === 'healthy' : transport === 'connecting'
  return Boolean(
    tab.ui.backendSelectable && tab.binding && tab.healthMode === 'active' &&
    tab.synchronization.status === 'ready' && snapshot && !hasSessionUsage(snapshot) &&
    snapshot.state.lifecycle === 'open' && live &&
    (snapshot.state.compaction.status === 'idle' ||
      snapshot.state.compaction.status === 'unknown' && snapshot.capabilities.optional.compaction.level === 'unsupported')
  )
}

/** A tab losing its live binding keeps the history reference, so a saved layout restores the same
 * conversation instead of a new session in the same directory. */
function detachedReference(tab: AgentTabState): AgentPersistentReference | undefined {
  const reference = tab.binding?.identity.reference ?? tab.restoreReference
  return reference ? structuredClone(reference) : undefined
}

// Linked audit lives as long as its transcript item. Only unplaced/start-of-chat
// outcomes need a separate cap; never discard the first of 100 visible executions.
const MAX_SETTLED_RESOLUTIONS = 50
function capResolutions(resolutions: Record<string, AgentInteractionResolution>, pending: readonly { id: string }[], anchors: Record<string, AgentInteractionAnchor>): Record<string, AgentInteractionResolution> {
  const live = new Set(pending.map(item => item.id))
  const unplaced = Object.keys(resolutions).filter(id => !live.has(id) && (!anchors[id] || anchors[id].kind === 'start'))
  const dropped = new Set(unplaced.slice(0, Math.max(0, unplaced.length - MAX_SETTLED_RESOLUTIONS)))
  return dropped.size ? Object.fromEntries(Object.entries(resolutions).filter(([id]) => !dropped.has(id))) : resolutions
}

function anchorInteractions(ui: AgentTabUiState, snapshot: AgentSessionSnapshot, items: readonly { id: string; toolCallId?: string }[]): AgentTabUiState {
  let anchors = ui.interactionAnchors
  for (const item of items) {
    const previous = Object.hasOwn(anchors, item.id) ? anchors[item.id] : undefined
    if (previous && (!item.toolCallId || previous.kind === 'tool')) continue
    const last = snapshot.messages.at(-1)
    const anchor: AgentInteractionAnchor = item.toolCallId ? { kind: 'tool', id: item.toolCallId } : last ? { kind: 'message', id: last.id } : { kind: 'start' }
    anchors = { ...anchors, [item.id]: anchor }
  }
  return anchors === ui.interactionAnchors ? ui : { ...ui, interactionAnchors: anchors }
}

function pruneDisplayCaches(ui: AgentTabUiState, snapshot: AgentSessionSnapshot, previous?: AgentSessionSnapshot | null): AgentTabUiState {
  ui = anchorInteractions(ui, snapshot, snapshot.interactions)
  if (previous && previous.messages === snapshot.messages && previous.tools === snapshot.tools && previous.interactions === snapshot.interactions) return ui
  const validBlocks = new Set<string>()
  const validInteractions = new Set<string>(snapshot.interactions.map(item => item.id))
  for (const message of snapshot.messages) {
    for (const block of message.blocks) validBlocks.add(block.id)
  }
  const validTools = new Set<string>(snapshot.tools.map(tool => tool.id))
  const validMessages = new Set(snapshot.messages.map(message => message.id))

  let changed = false
  const collapsedThinking: Record<string, boolean> = {}
  for (const [id, value] of Object.entries(ui.collapsedThinking)) {
    if (validBlocks.has(id)) collapsedThinking[id] = value
    else changed = true
  }
  const expandedTools: Record<string, boolean> = {}
  for (const [id, value] of Object.entries(ui.expandedTools)) {
    if (validTools.has(id)) expandedTools[id] = value
    else changed = true
  }
  const interactionResolutions: Record<string, AgentInteractionResolution> = {}
  for (const [id, value] of Object.entries(ui.interactionResolutions)) {
    const anchor = ui.interactionAnchors[id]
    if (validInteractions.has(id) || (anchor?.kind === 'tool' ? validTools.has(anchor.id) : anchor?.kind === 'message' ? validMessages.has(anchor.id) : snapshot.messages.length > 0)) {
      interactionResolutions[id] = value
    } else {
      changed = true
    }
  }
  const interactionAnchors = Object.fromEntries(Object.entries(ui.interactionAnchors).filter(([id]) => {
    if (validInteractions.has(id) || Object.hasOwn(interactionResolutions, id)) return true
    changed = true
    return false
  }))
  return changed ? { ...ui, collapsedThinking, expandedTools, interactionResolutions, interactionAnchors } : ui
}

/** A partial scoped operation may be requested; host validates its exact verified scope at the final boundary. */
export function canRequestAgentCapability(capability: AgentCapability | undefined): boolean {
  return capability?.level === 'supported' || capability?.level === 'partial' && capability.scope.length > 0
}

function canCompactSnapshot(
  snapshot: AgentSessionSnapshot | null,
  healthMode: AgentSessionMode,
  readOnly: boolean
): boolean {
  if (!snapshot || readOnly || healthMode !== 'active') return false
  if (!canRequestAgentCapability(snapshot.capabilities.optional.compaction)) return false
  if (snapshot.state.lifecycle !== 'open' || !snapshot.state.ready) return false
  if (snapshot.state.transport.status !== 'healthy') return false
  if (snapshot.state.compaction.status === 'compacting') return false
  if (snapshot.state.execution !== 'idle') return false
  if (snapshot.interactions.length > 0) return false
  if (snapshot.queue.items.length > 0) return false
  return true
}

function parseCompactCommand(draft: string): { isCompact: boolean; instructions?: string } {
  const trimmed = draft.trim()
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return { isCompact: false }
  return { isCompact: true, instructions: match[1]?.trim() || undefined }
}

// Only presentation progress may wait. Boundaries, controls and safety companions
// must notify immediately, even when content is already waiting for a flush.
function isStreamingProgress(event: AgentSessionEvent, previous: AgentSessionSnapshot | null): boolean {
  if (!previous || previous.synchronization.status !== 'ready') return false
  const automation = event.automation
  if (automation && (['enabled', 'available', 'effective', 'reason'] as const).some(key => automation[key] !== previous.automation[key])) return false
  const change = event.change
  if (change.type === 'block') {
    const message = previous.messages.find(item => item.id === change.messageId)
    if (!message || message.complete) return false
    const id = change.operation === 'append' ? change.blockId : change.block.id
    const index = message.blocks.findIndex(item => item.id === id)
    const block = message.blocks[index]
    if (!block || block.kind === 'image' || block.complete) return false
    if (change.operation === 'append') return block.kind === 'text' || block.kind === 'thinking'
    if (change.index !== undefined && change.index !== index) return false
    if (change.block.kind === 'image' || change.block.complete || change.block.kind !== block.kind) return false
    return change.block.kind !== 'tool-call' || block.kind === 'tool-call' && change.block.toolCallId === block.toolCallId && change.block.name === block.name
  }
  if (change.type === 'tool') {
    return change.tool.status === 'running' && previous.tools.some(tool => tool.id === change.tool.id && tool.status === 'running')
  }
  if (change.type === 'tool-output') {
    return previous.tools.some(tool => tool.id === change.toolCallId && tool.status === 'running' && tool.output.some(block => block.id === change.blockId))
  }
  return false
}

const EMPTY_TERMINAL_STATE: AgentTerminalState = {
  terminals: {},
  opening: {},
  errors: {},
}

export class AgentStore {
  private state: AgentStoreState
  private _terminalController?: AgentTerminalController
  private readonly listeners = new Set<() => void>()
  private progressNotification: ReturnType<typeof setTimeout> | null = null
  private readonly replicas = new Map<string, AgentSessionReplica>()
  private readonly nonces = new Map<
    string,
    {
      text: string
      images: readonly AgentImage[]
      mode: AgentSendMode
      clientId: string
      body: string
    }
  >()
  private readonly submitFlights = new Map<string, Promise<void>>()
  private readonly recoverFlights = new Map<string, Promise<AgentApiResult<AgentSessionBinding>>>()
  private readonly attachFlights = new Map<
    string,
    { generation: number; promise: Promise<AgentTabState> }
  >()
  private readonly openingDirectories = new Map<string, Promise<AgentTabState | null>>()
  private readonly detachedReopens = new Map<string, { activate: boolean; promise: Promise<AgentTabState | null> }>()
  private readonly unsubscribes: Array<() => void> = []
  private restoreFlight: { epoch: number; promise: Promise<void> } | null = null
  private initFlight: { epoch: number; promise: Promise<void> } | null = null
  private initializedEpoch: number | null = null
  private mountEpoch = 0
  private active = false
  private autosaveLease: { lease: string; version: number } | null = null
  private initialLayoutApplied = false
  private initialBootstrapHandled = false
  private readyLayoutAttaching = false
  private disposed = false
  private remoteRevision = 0
  private remoteResolved: boolean
  private reconnectGeneration = 0
  private placeholderCounter = 0

  get terminalController(): AgentTerminalController | undefined {
    return this._terminalController
  }

  constructor(private readonly ports: AgentStorePorts) {
    const remoteWindow = ports.remoteWindow ?? null
    const connected = ports.host.kind === 'local' || remoteWindow?.state === 'connected'
    const readOnly = ports.host.kind === 'remote' ? remoteWindow?.access !== 'control' : remoteWindow?.access === 'read-only'
    this.remoteResolved = ports.host.kind === 'local' || ports.remoteWindow !== undefined

    // Pure construction: do NOT bind IPC/bootstrap/terminal listeners during render.
    this.state = {
      host: structuredClone(ports.host),
      backends: [],
      backendsLoaded: false,
      tabs: {},
      tabOrder: [],
      activeTabKey: null,
      pins: [],
      catalogRevision: 0,
      pinsRevision: 0,
      bootstrap: {
        scope: ports.host.kind === 'local' ? 'local' : 'remote',
        notices: [],
        phase: 'checking',
      },
      remoteWindow,
      connected,
      readOnly,
      viewMode: 'dir',
      selectedDir: null,
      sidebarSplit: 0.5,
      terminals: EMPTY_TERMINAL_STATE,
      cleanupPendingNotice: false,
      pendingCleanups: [],
    }
  }

  getState = (): AgentStoreState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private cancelProgressNotification(): void {
    if (this.progressNotification !== null) clearTimeout(this.progressNotification)
    this.progressNotification = null
  }

  private emit(): void {
    this.cancelProgressNotification()
    for (const listener of [...this.listeners]) listener()
  }

  private setState(updater: (prev: AgentStoreState) => AgentStoreState, progress = false): void {
    const next = updater(this.state)
    if (next !== this.state) {
      // Reads and subsequent operations see every revision immediately. Only
      // React's notification is coalesced; never buffer/drop/replay an event.
      this.state = next
      if (!progress) this.emit()
      else if (this.progressNotification === null) {
        this.progressNotification = setTimeout(() => {
          this.progressNotification = null
          this.emit()
        }, 50)
      }
    }
  }

  private patchTab(tabKey: string, updater: (tab: AgentTabState) => AgentTabState, progress = false): void {
    this.setState(prev => {
      const current = prev.tabs[tabKey]
      if (!current) return prev
      let updated = updater(current)
      if (updated === current) return prev
      // Once activity is observed, becoming idle/empty again must never unlock a used session.
      if (updated.ui.backendSelectable && hasSessionUsage(updated.snapshot)) {
        updated = { ...updated, ui: { ...updated.ui, backendSelectable: false } }
      }
      return { ...prev, tabs: { ...prev.tabs, [tabKey]: updated } }
    }, progress)
  }

  private ensureMounted(): number {
    if (this.active && !this.disposed) return this.mountEpoch
    this.disposed = false
    this.active = true
    this.mountEpoch++
    const terminalClient =
      this.ports.terminal ??
      (this.ports.terminalApi ? createAgentTerminalClient(this.ports.terminalApi) : undefined)
    if (terminalClient && !this._terminalController) {
      this._terminalController = createAgentTerminalController(terminalClient)
      const termState = this._terminalController.getState()
      this.setState(prev => (prev.terminals === termState ? prev : { ...prev, terminals: termState }))
    }
    if (this.unsubscribes.length === 0) {
      this.bindSubscriptions()
    }
    return this.mountEpoch
  }

  /** Idempotently binds external subscriptions and returns an unmount teardown for this mount epoch. */
  mount(): () => void {
    const epoch = this.ensureMounted()
    return () => {
      if (this.active && this.mountEpoch === epoch) {
        this.dispose()
      }
    }
  }

  private bindSubscriptions(): void {
    const { api, bootstrap, onWindowChanged } = this.ports
    this.unsubscribes.push(api.onEvent(event => this.handleSessionEvent(event)))
    if (typeof api.onBindingReplaced === 'function') {
      this.unsubscribes.push(api.onBindingReplaced(event => void this.handleBindingReplaced(event)))
    }
    if (typeof api.onCatalogChanged === 'function') {
      this.unsubscribes.push(api.onCatalogChanged(event => this.handleCatalogChanged(event)))
    }
    if (typeof api.onPinsChanged === 'function') {
      this.unsubscribes.push(api.onPinsChanged(event => void this.handlePinsChanged(event)))
    }
    if (bootstrap.onChanged) {
      this.unsubscribes.push(bootstrap.onChanged(() => void this.refreshBootstrap()))
    }
    if (this._terminalController) {
      this.unsubscribes.push(
        this._terminalController.subscribe(() => {
          const termState = this._terminalController?.getState() ?? EMPTY_TERMINAL_STATE
          this.setState(prev => ({ ...prev, terminals: termState }))
        })
      )
    }
    if (onWindowChanged) {
      this.unsubscribes.push(onWindowChanged(info => void this.handleRemoteWindowChanged(info)))
    }
  }

  dispose(): void {
    if (this.disposed && !this.active) return
    this.disposed = true
    this.active = false
    this.cancelProgressNotification()
    if (this.state.host.kind === 'remote' && this.ports.getRemoteWindow) {
      this.remoteResolved = false
      this.state = { ...this.state, remoteWindow: null, connected: false, readOnly: true }
    }
    this.mountEpoch++
    this.initFlight = null
    this.initializedEpoch = null
    this.restoreFlight = null
    this.autosaveLease = null
    this.initialBootstrapHandled = false
    this.readyLayoutAttaching = false
    this.attachFlights.clear()
    this.openingDirectories.clear()
    this.detachedReopens.clear()
    for (const off of this.unsubscribes) {
      try {
        off()
      } catch {
        // Ignore teardown listener failures.
      }
    }
    this.unsubscribes.length = 0
    this._terminalController?.dispose()
    this._terminalController = undefined
    for (const tab of Object.values(this.state.tabs)) {
      if (tab.binding) {
        try {
          this.ports.api.unsubscribe({
            sessionId: tab.binding.sessionId,
            generation: tab.binding.generation,
          })
        } catch {
          // Ignore teardown unsubscribe failures.
        }
      }
    }
    for (const replica of this.replicas.values()) replica.disconnect()
    this.replicas.clear()
  }

  async initialize(): Promise<void> {
    const epoch = this.ensureMounted()
    if (this.initializedEpoch === epoch) return
    if (this.initFlight && this.initFlight.epoch === epoch) return this.initFlight.promise

    const remoteRevision = this.remoteRevision
    const promise = (async () => {
      const [view, remoteInfo] = await Promise.all([
        this.ports.bootstrap.getView(),
        this.ports.getRemoteWindow ? this.ports.getRemoteWindow().catch(() => null) : Promise.resolve(this.state.remoteWindow),
      ])
      if (!this.active || this.disposed || this.mountEpoch !== epoch) return

      this.remoteResolved = true
      if (this.remoteRevision === remoteRevision) this.setState(prev => ({
        ...prev,
        remoteWindow: remoteInfo,
        connected: prev.host.kind === 'local' || remoteInfo?.state === 'connected',
        readOnly: prev.host.kind === 'remote' ? remoteInfo?.access !== 'control' : remoteInfo?.access === 'read-only',
      }))
      await this.refreshBackends()
      if (!this.active || this.disposed || this.mountEpoch !== epoch) return

      await this.handleBootstrapView(view, epoch)
      if (!this.active || this.disposed || this.mountEpoch !== epoch) return

      if (this.state.connected) {
        await this.refreshPins()
        if (!this.active || this.disposed || this.mountEpoch !== epoch) return
        if (this.state.readOnly) {
          await this.attachAllLiveBindings()
        }
      }
      if (this.active && !this.disposed && this.mountEpoch === epoch) {
        this.initializedEpoch = epoch
      }
    })().finally(() => {
      if (this.initFlight?.epoch === epoch) {
        this.initFlight = null
      }
    })
    this.initFlight = { epoch, promise }
    return promise
  }

  async refreshBootstrap(): Promise<AgentBootstrapView | null> {
    if (this.disposed) return null
    const epoch = this.mountEpoch
    try {
      const view = await this.ports.bootstrap.getView()
      if (!this.disposed && this.active && this.mountEpoch === epoch) {
        await this.handleBootstrapView(view, epoch)
      }
      return view
    } catch {
      return null
    }
  }

  async refreshBackends(): Promise<void> {
    try {
      const result = await this.ports.api.backends()
      if (result.ok) {
        this.setState(prev => ({ ...prev, backends: result.value, backendsLoaded: true }))
      } else {
        this.setState(prev => ({
          ...prev,
          backendsLoaded: true,
          globalError: { kind: 'operation', code: result.error.code },
        }))
      }
    } catch {
      this.setState(prev => ({
        ...prev,
        backendsLoaded: true,
        globalError: { kind: 'ui', code: 'backend-unavailable' },
      }))
    }
  }

  async refreshPins(): Promise<void> {
    if (typeof this.ports.api.pins !== 'function') return
    try {
      const res = await this.ports.api.pins()
      if (res.ok) {
        this.setState(prev => ({ ...prev, pins: res.value, pinsRevision: prev.pinsRevision + 1 }))
      }
    } catch {
      // Ignore passive pins read errors.
    }
  }

  async togglePin(ref: AgentPersistentReference): Promise<boolean> {
    if (this.state.readOnly || typeof this.ports.api.togglePin !== 'function') return false
    const res = await this.ports.api.togglePin(ref)
    if (!res.ok) {
      this.setState(prev => ({ ...prev, globalError: { kind: 'operation', code: res.error.code } }))
      return false
    }
    this.setState(prev => ({ ...prev, pins: res.value, pinsRevision: prev.pinsRevision + 1 }))
    return true
  }

  async skipLegacySources(
    decisionId: number,
    sources: readonly LegacyAgentSource[]
  ): Promise<void> {
    const result = await this.ports.bootstrap.skipSources(decisionId, sources)
    if (result.status === 'applied') {
      await this.handleBootstrapView(result.view)
    } else {
      await this.refreshBootstrap()
    }
  }

  async retryBootstrap(): Promise<void> {
    const next = await this.ports.bootstrap.retry()
    await this.handleBootstrapView(next)
  }

  async dismissBootstrapNotice(source: LegacyAgentSource): Promise<void> {
    const next = await this.ports.bootstrap.dismissNotice(source)
    await this.handleBootstrapView(next)
  }

  private async handleBootstrapView(view: AgentBootstrapView, expectedEpoch = this.mountEpoch): Promise<void> {
    if (!this.remoteResolved) return
    if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) return
    const previous = this.state.bootstrap
    if ('version' in view && 'version' in previous) {
      const rank = { initialized: 0, restoring: 1, ready: 2 }
      if (view.version < previous.version || view.version === previous.version && rank[view.phase] < rank[previous.phase]) return
    }
    if (view.phase !== 'ready') {
      this.autosaveLease = null
    } else if (this.autosaveLease && this.autosaveLease.version !== view.version) {
      this.autosaveLease = null
    }

    const layoutPatch: Partial<AgentStoreState> = {}
    if (!this.initialLayoutApplied && 'layout' in view) {
      this.initialLayoutApplied = true
      if (view.layout.viewMode === 'dir' || view.layout.viewMode === 'recent') {
        layoutPatch.viewMode = view.layout.viewMode
      }
      if (view.layout.selectedDir !== undefined) {
        layoutPatch.selectedDir = view.layout.selectedDir
      }
      if (typeof view.layout.sidebarSplit === 'number') {
        layoutPatch.sidebarSplit = view.layout.sidebarSplit
      }
    }

    this.setState(prev => ({
      ...prev,
      ...layoutPatch,
      bootstrap: view,
    }))

    if (view.phase === 'ready' && !this.state.readOnly && this.state.connected) {
      const firstReadyMount = !this.initialBootstrapHandled
      this.initialBootstrapHandled = true
      if (firstReadyMount) this.readyLayoutAttaching = true
      let readyLayoutRead = false
      const currentMount = () => this.active && !this.disposed && this.mountEpoch === expectedEpoch
      try {
        await this.syncReadyItems(view.items, expectedEpoch)
        if (!currentMount()) return
        // Restore items describe the process's original transaction, not tabs saved afterwards.
        // A fresh renderer may only attach current saved references to already-live owners here.
        // Reconnect/role changes never repeat this path and never issue a hidden open.
        if (firstReadyMount && view.layout.sessions?.some(entry => entry.reference)) {
          const listed = await this.ports.api.list()
          if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) return
          if (!listed.ok) { this.initialBootstrapHandled = false; return }
          for (const entry of view.layout.sessions) {
            if (!entry.reference || Object.values(this.state.tabs).some(tab => samePersistentReference(tab.binding?.identity.reference ?? tab.restoreReference, entry.reference))) continue
            const binding = listed.value.find(b => samePersistentReference(b.identity.reference, entry.reference))
            if (binding) await this.attachBinding(binding, { activate: !this.state.activeTabKey || !this.state.tabs[this.state.activeTabKey]?.binding })
            else this.addUnavailablePlaceholder(entry, undefined, 'unavailable')
            if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) return
          }
        }
        if (!this.state.activeTabKey && this.state.tabOrder.length) this.setState(prev => ({ ...prev, activeTabKey: prev.tabOrder[0] ?? null }))
        readyLayoutRead = true
      } finally {
        if (firstReadyMount && currentMount()) {
          if (readyLayoutRead) this.readyLayoutAttaching = false
          else this.initialBootstrapHandled = false // Retry the read; never save a partially attached layout.
        }
        // A disposed epoch must not clear a new mount's barrier or reset its restore decision.
      }
      return
    }

    if (
      !this.initialBootstrapHandled &&
      (view.phase === 'initialized' || view.phase === 'restoring')
    ) {
      if (!this.state.connected) { this.initialBootstrapHandled = true; return }
      await this.runRestoreTransaction(expectedEpoch, this.state.readOnly)
    }
  }

  private async syncReadyItems(
    items: readonly AgentRestoreItem[],
    expectedEpoch = this.mountEpoch
  ): Promise<void> {
    if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) return
    const hasPendingAttach = items.some(item => {
      if (item.status === 'restored' && item.target) {
        return !Object.values(this.state.tabs).some(
          tab => tab.binding?.sessionId === item.target?.sessionId && this.replicas.has(tab.key)
        )
      }
      if (item.status === 'unavailable') {
        return !Object.values(this.state.tabs).some(
          tab => tab.unavailableItemId === item.itemId
        )
      }
      return false
    })
    if (!hasPendingAttach) return

    const listed = await this.ports.api.list()
    if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) return
    const liveBindings = listed.ok ? listed.value : []

    for (const item of items) {
      if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) return
      if (item.status === 'restored' && item.target) {
        const already = Object.values(this.state.tabs).some(
          tab => tab.binding?.sessionId === item.target?.sessionId && this.replicas.has(tab.key)
        )
        if (!already) {
          const match = liveBindings.find(
            b =>
              b.sessionId === item.target!.sessionId &&
              b.generation === item.target!.generation
          ) ?? liveBindings.find(b => b.sessionId === item.target!.sessionId)
          if (match) await this.attachBinding(match, { activate: !this.state.activeTabKey })
        }
      } else if (item.status === 'unavailable') {
        const already = Object.values(this.state.tabs).some(
          tab => tab.unavailableItemId === item.itemId
        )
        if (!already) {
          this.addUnavailablePlaceholder(item.entry, item.itemId, item.code)
        }
      }
    }
  }

  private runRestoreTransaction(expectedEpoch = this.mountEpoch, attachOnly = false): Promise<void> {
    if (this.restoreFlight && this.restoreFlight.epoch === expectedEpoch) {
      return this.restoreFlight.promise
    }
    const flight = (async () => {
      try {
        if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) return
        const begun = await this.ports.bootstrap.beginRestore()
        if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch || !attachOnly && this.state.readOnly || !this.state.connected) return

        if (begun.status === 'held') {
          // Another window owns the restore transaction; never open entries without claims.
          return
        }
        if (begun.status === 'refused') {
          return
        }
        if (begun.status === 'ready') {
          this.initialBootstrapHandled = true
          const latest = await this.ports.bootstrap.getView()
          if (this.active && !this.disposed && this.mountEpoch === expectedEpoch && latest.phase === 'ready') {
            await this.handleBootstrapView(latest, expectedEpoch)
          }
          return
        }
        if (begun.status !== 'granted') return

        // status === 'granted'
        this.initialBootstrapHandled = true
        const listed = await this.ports.api.list()
        if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch || !attachOnly && this.state.readOnly || !this.state.connected) return
        const liveBindings = listed.ok ? listed.value : []
        let leaseBroken = false

        for (const item of begun.items) {
          if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch || !attachOnly && this.state.readOnly || !this.state.connected) break

          if (item.status === 'restored') {
            if (item.target) {
              const live =
                liveBindings.find(b => b.sessionId === item.target!.sessionId) ??
                (item.entry.reference
                  ? liveBindings.find(b =>
                      samePersistentReference(b.identity.reference, item.entry.reference)
                    )
                  : undefined)
              if (live) await this.attachBinding(live, { activate: !this.state.activeTabKey })
            }
            continue
          }

          if (item.status === 'unavailable') {
            this.addUnavailablePlaceholder(item.entry, item.itemId, item.code)
            continue
          }

          // Only pending items claimed via main may be opened.
          const claim = await this.ports.bootstrap.claimRestore(begun.lease, item.itemId)
          if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) break
          if ((!attachOnly && this.state.readOnly || !this.state.connected) && claim.status === 'claimed') {
            await this.ports.bootstrap.reportRestore(begun.lease, item.itemId, { status: 'unavailable', code: 'unavailable' })
            break
          }
          if (claim.status !== 'claimed') {
            if (claim.reason === 'stale-lease' || claim.reason === 'state-unavailable') {
              leaseBroken = true
              break
            }
            continue
          }

          let match = item.entry.reference ? liveBindings.find(binding => samePersistentReference(binding.identity.reference, item.entry.reference)) : undefined
          if (attachOnly && item.entry.reference && !match) {
            const resolved = await this.ports.api.historyResolve(item.entry.reference)
            if (resolved.ok) match = liveBindings.find(binding => samePersistentReference(binding.identity.reference, resolved.value))
          }
          const opened: AgentApiResult<AgentSessionBinding> = attachOnly
            ? match ? { ok: true, value: match } : { ok: false, error: { code: 'unavailable' } }
            : await this.ports.api.open({
                agentBackendId: item.entry.agentBackendId,
                profileId: item.entry.profileId,
                cwd: item.entry.cwd,
                ...(item.entry.reference ? { reference: item.entry.reference } : {}),
              })
          // A delivered request still needs local bookkeeping after role loss; never send a new open.
          if (!this.active || this.disposed || this.mountEpoch !== expectedEpoch) break

          if (opened.ok) {
            const report = await this.ports.bootstrap.reportRestore(begun.lease, item.itemId, {
              status: 'restored',
              target: {
                sessionId: opened.value.sessionId,
                generation: opened.value.generation,
              },
            })
            if (report.status !== 'recorded') {
              leaseBroken = true
              break
            }
            await this.attachBinding(opened.value, { activate: !this.state.activeTabKey })
          } else {
            const report = await this.ports.bootstrap.reportRestore(begun.lease, item.itemId, {
              status: 'unavailable',
              code: opened.error.code,
            })
            if (report.status !== 'recorded') {
              leaseBroken = true
              break
            }
            this.addUnavailablePlaceholder(item.entry, item.itemId, opened.error.code)
          }
        }

        // A live session claimed activation via attachBinding; if every entry degraded to a
        // placeholder, still hand the UI an active tab instead of a blank one.
        if (this.active && !this.disposed && this.mountEpoch === expectedEpoch && !this.state.activeTabKey && this.state.tabOrder.length) {
          this.setState(prev => ({ ...prev, activeTabKey: prev.activeTabKey ?? prev.tabOrder[0] ?? null }))
        }

        if (!leaseBroken && this.active && !this.disposed && this.mountEpoch === expectedEpoch && (attachOnly || !this.state.readOnly)) {
          await this.ports.bootstrap.completeRestore(begun.lease)
        }
        if (this.active && !this.disposed && this.mountEpoch === expectedEpoch) {
          await this.refreshBootstrap()
        }
      } finally {
        if (this.restoreFlight?.epoch === expectedEpoch) {
          this.restoreFlight = null
        }
      }
    })()
    this.restoreFlight = { epoch: expectedEpoch, promise: flight }
    return flight
  }

  private addUnavailablePlaceholder(
    entry: AgentLayoutSession,
    itemId?: string,
    code: 'unsupported' | 'unavailable' | 'conflict' | 'invalid-request' | 'delivery-uncertain' = 'unavailable'
  ): void {
    const placeholderId = itemId ? `unavailable:${itemId}` : `unavailable:${++this.placeholderCounter}`
    const key = agentTabKey(this.state.host, entry.agentBackendId, entry.profileId, placeholderId)
    if (this.state.tabs[key]) return
    const tab: AgentTabState = {
      key,
      host: structuredClone(this.state.host),
      agentBackendId: entry.agentBackendId,
      profileId: entry.profileId,
      sessionId: placeholderId,
      cwd: entry.cwd,
      binding: null,
      snapshot: null,
      synchronization: { status: 'resync-required', reason: 'disconnected' },
      healthMode: 'active',
      unavailableReason: 'restore-failed',
      unavailableItemId: itemId,
      restoreReference: entry.reference ? structuredClone(entry.reference) : undefined,
      ui: {
        ...defaultUiState(),
        operationError:
          code === 'unavailable'
            ? { kind: 'ui', code: 'restore-failed' }
            : { kind: 'operation', code },
      },
    }
    this.setState(prev => ({
      ...prev,
      tabs: { ...prev.tabs, [key]: tab },
      tabOrder: [...prev.tabOrder, key],
      // A placeholder never claims the initial activation; a live session restored from the same
      // layout must win. The post-restore fallback keeps an all-placeholder layout active.
      activeTabKey: prev.activeTabKey,
    }))
  }

  buildLayoutSnapshot(): AgentLayoutSnapshot {
    const sessions: AgentLayoutSnapshot['sessions'] & unknown[] = []
    for (const key of this.state.tabOrder) {
      const tab = this.state.tabs[key]
      if (!tab) continue
      if (!tab.binding && tab.unavailableItemId) {
        sessions.push({ unavailableItemId: tab.unavailableItemId })
        continue
      }
      const reference = tab.binding?.identity.reference ?? tab.restoreReference
      sessions.push({
        agentBackendId: tab.agentBackendId,
        profileId: tab.profileId,
        cwd: tab.binding?.cwd ?? tab.cwd,
        ...(reference ? { reference: structuredClone(reference) } : {}),
      })
    }
    return {
      viewMode: this.state.viewMode,
      selectedDir: this.state.selectedDir,
      sidebarSplit: this.state.sidebarSplit,
      sessions,
    }
  }

  private async ensureAutosaveLease(version: number): Promise<{ lease: string; version: number } | null> {
    if (this.autosaveLease && this.autosaveLease.version === version) {
      return this.autosaveLease
    }
    const granted = await this.ports.bootstrap.acquireAutosave(version)
    if (granted.status !== 'granted') {
      this.autosaveLease = null
      await this.refreshBootstrap()
      return null
    }
    this.autosaveLease = { lease: granted.lease, version: granted.version }
    return this.autosaveLease
  }

  async persistLayout(): Promise<boolean> {
    if (this.readyLayoutAttaching) return false
    if (this.state.readOnly) return false
    const view = this.state.bootstrap
    if (view.phase !== 'ready') return false

    const snapshot = this.buildLayoutSnapshot()
    const leased = await this.ensureAutosaveLease(view.version)
    if (!leased) return false

    // Stale/rejected snapshots are dropped immediately, never queued or replayed.
    const res = await this.ports.bootstrap.saveLayout(leased.lease, leased.version, snapshot)
    if (res.status === 'saved') {
      this.autosaveLease = { lease: leased.lease, version: res.version }
      this.setState(prev =>
        prev.bootstrap.phase === 'ready'
          ? { ...prev, bootstrap: { ...prev.bootstrap, version: res.version } }
          : prev
      )
      return true
    }

    this.autosaveLease = null
    await this.refreshBootstrap()
    return false
  }

  async retryUnavailableTab(tabKey: string): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    const view = this.state.bootstrap
    if (!tab || tab.binding || !tab.unavailableItemId || this.state.readOnly || view.phase !== 'ready') {
      return false
    }
    const leased = await this.ensureAutosaveLease(view.version)
    if (!leased) return false

    const claim = await this.ports.bootstrap.claimRestore(leased.lease, tab.unavailableItemId)
    if (claim.status !== 'claimed') {
      await this.refreshBootstrap()
      return false
    }

    const opened = await this.ports.api.open({
      agentBackendId: tab.agentBackendId,
      profileId: tab.profileId,
      cwd: tab.cwd,
      ...(tab.restoreReference ? { reference: tab.restoreReference } : {}),
    })
    if (opened.ok) {
      const report = await this.ports.bootstrap.reportRestore(leased.lease, tab.unavailableItemId, {
        status: 'restored',
        target: { sessionId: opened.value.sessionId, generation: opened.value.generation },
      })
      if (report.status === 'recorded') {
        this.removeTabInternal(tabKey)
        await this.attachBinding(opened.value, { activate: true })
        await this.refreshBootstrap()
        return true
      }
    } else {
      await this.ports.bootstrap.reportRestore(leased.lease, tab.unavailableItemId, {
        status: 'unavailable',
        code: opened.error.code,
      })
      this.patchTab(tabKey, current => ({
        ...current,
        ui: { ...current.ui, operationError: { kind: 'operation', code: opened.error.code } },
      }))
    }
    await this.refreshBootstrap()
    return false
  }

  async discardUnavailableTab(tabKey: string): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab || tab.binding) return false
    if (!tab.unavailableItemId) {
      this.removeTabInternal(tabKey)
      return true
    }
    const view = this.state.bootstrap
    if (view.phase !== 'ready' || this.state.readOnly) return false

    const leased = await this.ensureAutosaveLease(view.version)
    if (!leased) return false

    const res = await this.ports.bootstrap.discardUnavailable(
      leased.lease,
      leased.version,
      tab.unavailableItemId
    )
    if (res.status === 'saved') {
      this.autosaveLease = { lease: leased.lease, version: res.version }
      this.removeTabInternal(tabKey)
      await this.refreshBootstrap()
      return true
    }

    this.autosaveLease = null
    await this.refreshBootstrap()
    return false
  }

  setViewMode(viewMode: 'dir' | 'recent'): void {
    this.setState(prev => ({ ...prev, viewMode }))
  }

  setSelectedDir(selectedDir: string | null): void {
    this.setState(prev => ({ ...prev, selectedDir }))
  }

  setSidebarSplit(sidebarSplit: number): void {
    this.setState(prev => ({ ...prev, sidebarSplit }))
  }

  setActiveTab(tabKey: string | null): void {
    if (tabKey !== null && !this.state.tabs[tabKey]) return
    this.setState(prev => ({ ...prev, activeTabKey: tabKey }))
  }

  clearGlobalError(): void {
    this.setState(prev => ({
      ...prev,
      globalError: undefined,
      cleanupPendingNotice: prev.pendingCleanups.length > 0 ? prev.cleanupPendingNotice : false,
    }))
  }

  recordPendingCleanup(item: AgentPendingCleanup): void {
    this.setState(prev => {
      const existing = prev.pendingCleanups.some(c => c.cleanupId === item.cleanupId)
      const pendingCleanups = existing
        ? prev.pendingCleanups.map(c => (c.cleanupId === item.cleanupId ? { ...c, ...item } : c))
        : [...prev.pendingCleanups, item]
      return { ...prev, cleanupPendingNotice: true, pendingCleanups }
    })
  }

  dismissPendingCleanups(): void {
    this.setState(prev => ({ ...prev, cleanupPendingNotice: false, pendingCleanups: [] }))
  }

  async retryPendingCleanup(cleanupId: string): Promise<'complete' | 'pending' | 'failed'> {
    if (this.state.readOnly) return 'failed'
    const res = await this.ports.api.cleanupDeleted({ cleanupId })
    if (!res.ok) {
      this.setState(prev => ({
        ...prev,
        globalError: { kind: 'operation', code: res.error.code },
        pendingCleanups: prev.pendingCleanups.map(c =>
          c.cleanupId === cleanupId ? { ...c, errorCode: res.error.code } : c
        ),
      }))
      return 'failed'
    }
    if (res.value.cleanup === 'complete') {
      this.setState(prev => {
        const pendingCleanups = prev.pendingCleanups.filter(c => c.cleanupId !== cleanupId)
        return {
          ...prev,
          pendingCleanups,
          cleanupPendingNotice: pendingCleanups.length > 0,
        }
      })
      return 'complete'
    }
    const nextId = res.value.cleanupId ?? cleanupId
    this.setState(prev => ({
      ...prev,
      cleanupPendingNotice: true,
      pendingCleanups: prev.pendingCleanups.map(c =>
        c.cleanupId === cleanupId ? { ...c, cleanupId: nextId } : c
      ),
    }))
    return 'pending'
  }

  private async handleRemoteWindowChanged(info: RemoteWindowInfo | null): Promise<void> {
    this.remoteRevision++; this.remoteResolved = true
    const wasConnected = this.state.connected
    const wasReadOnly = this.state.readOnly
    const nextConnected = this.state.host.kind === 'local' || info?.state === 'connected'
    const nextReadOnly = this.state.host.kind === 'remote' ? info?.access !== 'control' : info?.access === 'read-only'

    this.setState(prev => ({
      ...prev,
      remoteWindow: info,
      connected: nextConnected,
      readOnly: nextReadOnly,
    }))

    if (!nextConnected) {
      this.invalidateAllOnDisconnect()
      return
    }

    // initialize owns the first role decision and the only initial restore transaction.
    if (this.initializedEpoch === null) return
    if (!wasConnected || info?.resync || wasReadOnly !== nextReadOnly) {
      this.initialBootstrapHandled = true
      await this.reconnectWithoutOpenOrReplay()
      if (this.state.bootstrap.phase === 'initialized' || this.state.bootstrap.phase === 'restoring') await this.runRestoreTransaction(this.mountEpoch, true)
    }
  }

  invalidateAllOnDisconnect(): void {
    for (const [key, replica] of this.replicas.entries()) {
      replica.disconnect()
      const snap = replica.current() ?? null
      const sync = replica.synchronization
      this.patchTab(key, tab => ({
        ...tab,
        snapshot: snap,
        synchronization: sync,
        ui: {
          ...tab.ui,
          submitting: false,
          cancelling: false,
        },
      }))
    }
  }

  /** Reconnect strictly uses list + subscribe + snapshot. Never calls open, never replays writes. */
  async reconnectWithoutOpenOrReplay(): Promise<void> {
    const gen = ++this.reconnectGeneration
    await this.refreshBackends()
    if (this.disposed || gen !== this.reconnectGeneration || !this.state.connected) return

    const listed = await this.ports.api.list()
    if (this.disposed || gen !== this.reconnectGeneration) return
    if (!listed.ok) {
      this.setState(prev => ({
        ...prev,
        globalError: { kind: 'operation', code: listed.error.code },
      }))
      return
    }

    const byKey = new Map<string, AgentSessionBinding>()
    for (const binding of listed.value) {
      byKey.set(
        agentTabKey(
          this.state.host,
          binding.identity.agentBackendId,
          binding.identity.profileId,
          binding.sessionId
        ),
        binding
      )
    }

    for (const key of [...this.state.tabOrder]) {
      const tab = this.state.tabs[key]
      if (!tab) continue
      const liveBinding = byKey.get(key)
      if (liveBinding) {
        await this.attachBinding(liveBinding, { activate: false })
      } else if (tab.binding) {
        const replica = this.replicas.get(key)
        replica?.disconnect()
        this.terminalController?.invalidate({
          sessionId: tab.binding.sessionId,
          generation: tab.binding.generation,
        })
        this.patchTab(key, current => ({
          ...current,
          binding: null,
          restoreReference: detachedReference(current),
          snapshot: replica?.current() ?? current.snapshot,
          synchronization: { status: 'resync-required', reason: 'disconnected' },
          unavailableReason: 'missing-on-host',
          ui: {
            ...current.ui,
            syncError: { kind: 'ui', code: 'missing-on-host' },
          },
        }))
      }
    }

    if (this.state.readOnly) {
      for (const binding of listed.value) {
        const key = agentTabKey(
          this.state.host,
          binding.identity.agentBackendId,
          binding.identity.profileId,
          binding.sessionId
        )
        if (!this.state.tabs[key]) {
          await this.attachBinding(binding, { activate: !this.state.activeTabKey })
        }
      }
    }

    await this.refreshPins()
    if (!this.state.readOnly) {
      await this.terminalController?.reattach()
    }
  }

  private async attachAllLiveBindings(): Promise<void> {
    const listed = await this.ports.api.list()
    if (!listed.ok) return
    for (const binding of listed.value) {
      await this.attachBinding(binding, { activate: !this.state.activeTabKey })
    }
  }

  async openSession(request: AgentOpenRequest, activate = true): Promise<AgentTabState | null> {
    if (this.state.readOnly) {
      this.setState(prev => ({ ...prev, globalError: { kind: 'ui', code: 'readonly-cannot-open' } }))
      return null
    }
    const res = await this.ports.api.open(request)
    if (!res.ok) {
      const error = this.operationFailure(res.error)
      this.setState(prev => ({ ...prev, globalError: error }))
      return null
    }
    const tab = await this.attachBinding(res.value, { activate })
    if (!request.reference) {
      this.patchTab(tab.key, current => ({
        ...current,
        ui: { ...current.ui, backendSelectable: true },
      }))
    }
    return this.state.tabs[tab.key] ?? null
  }

  canSelectBackend(tabKey: string): boolean {
    const tab = this.state.tabs[tabKey]
    return Boolean(!this.disposed && this.state.connected && !this.state.readOnly && tab &&
      !tab.ui.backendSwitching && !tab.ui.submitting && !tab.ui.acknowledgingConsent &&
      !tab.ui.cancelling && !tab.ui.checkingHealth && isEmptyNewSession(tab))
  }

  /** Replace a never-used session, not its backend identity. No history or permissions cross over. */
  async selectBackend(tabKey: string, agentBackendId: string): Promise<AgentTabState | null> {
    const source = this.state.tabs[tabKey]
    const backend = this.state.backends.find(item => item.agentBackendId === agentBackendId)
    if (!this.canSelectBackend(tabKey) || !source || !backend ||
      backend.availability?.status === 'unavailable' || !backend.profiles.length) return null
    if (source.agentBackendId === agentBackendId) return source
    const epoch = this.mountEpoch
    const generation = source.binding!.generation
    let replacement: AgentTabState | null = null
    let replacementKey: string | null = null
    let committed = false
    this.patchTab(tabKey, tab => ({ ...tab, ui: { ...tab.ui, backendSwitching: true, operationError: undefined } }))
    try {
      const opened = await this.ports.api.open({
        agentBackendId, profileId: backend.profiles[0].id, cwd: source.cwd,
      })
      if (!opened.ok) {
        this.patchTab(tabKey, tab => ({ ...tab, ui: { ...tab.ui, operationError: this.operationFailure(opened.error) } }))
        return null
      }
      replacementKey = agentTabKey(this.state.host, opened.value.identity.agentBackendId, opened.value.identity.profileId, opened.value.sessionId)
      // Keep the replacement blocked until the original has closed successfully.
      replacement = await this.attachBinding(opened.value, { activate: false, backendSwitching: true })
      const current = this.state.tabs[tabKey]
      if (this.disposed || this.mountEpoch !== epoch || !current) return null
      const error: AgentLocalizedError | null = hasSessionUsage(current.snapshot)
        ? { kind: 'ui', code: 'backend-switch-session-used' }
        : !this.state.connected || this.state.readOnly || current.binding?.generation !== generation || !isEmptyNewSession(current)
          ? { kind: 'ui', code: 'backend-switch-source-not-ready' }
          : !isEmptyNewSession({ ...replacement, ui: { ...replacement.ui, backendSelectable: true } })
            ? { kind: 'ui', code: 'backend-switch-target-not-ready' }
            : null
      if (error) {
        this.patchTab(tabKey, tab => ({ ...tab, ui: { ...tab.ui, operationError: error } }))
        return null
      }
      const preserved = current.ui
      const index = this.state.tabOrder.indexOf(tabKey)
      let activate = this.state.activeTabKey === tabKey
      // A user switching to another tab while close is pending must keep that focus.
      let previousActive = this.state.activeTabKey
      const unwatch = this.subscribe(() => {
        const active = this.state.activeTabKey
        if (active !== previousActive && (previousActive !== tabKey || this.state.tabs[tabKey])) activate = false
        previousActive = active
      })
      let closed: boolean
      try { closed = await this.closeTab(tabKey) } finally { unwatch() }
      if (!closed) return null
      const nextKey = replacement.key
      this.patchTab(nextKey, tab => ({
        ...tab,
        ui: {
          ...tab.ui,
          draft: preserved.draft,
          draftRevision: preserved.draftRevision + 1,
          pendingImages: preserved.pendingImages,
          // Native delivery modes belong to the old backend; never silently replay them.
          sendMode: 'normal',
          backendSelectable: true,
          backendSwitching: false,
        },
      }))
      this.setState(prev => {
        const tabOrder = prev.tabOrder.filter(key => key !== nextKey)
        tabOrder.splice(Math.min(index, tabOrder.length), 0, nextKey)
        return { ...prev, tabOrder, activeTabKey: activate ? nextKey : prev.activeTabKey }
      })
      committed = true
      return this.state.tabs[nextKey] ?? null
    } catch {
      this.patchTab(tabKey, tab => ({ ...tab, ui: { ...tab.ui, operationError: { kind: 'operation', code: 'unavailable' } } }))
      return null
    } finally {
      if (replacementKey && !committed) {
        // Also clean up when subscribe/attach throws after publishing the replacement tab.
        // Failed cleanup stays visible as an ordinary tab; never hide a live session.
        try { await this.closeTab(replacementKey) } catch { /* Retain the visible tab on transport failure. */ }
        this.patchTab(replacementKey, tab => ({ ...tab, ui: { ...tab.ui, backendSwitching: false } }))
      }
      this.patchTab(tabKey, tab => ({ ...tab, ui: { ...tab.ui, backendSwitching: false } }))
    }
  }

  /** Names the tab of a blocking session (if this window shows it) so the user knows what to check. */
  operationFailure(error: AgentApiError): AgentLocalizedError {
    if (!error.blockedBy) return { kind: 'operation', code: error.code }
    const tab = Object.values(this.state.tabs).find(item => item?.binding?.sessionId === error.blockedBy!.sessionId)
    const label = tab
      ? tab.snapshot?.state.displayName?.trim() || tab.cwd.split(/[/\\]/).filter(Boolean).slice(-2).join('/') || tab.cwd
      : undefined
    return { kind: 'operation', code: error.code, blockedBy: label ? { label } : {} }
  }

  private openableBackend() {
    return this.state.backends.find(b => b.availability?.status !== 'unavailable' && b.profiles.length > 0)
  }
  /** Launch requests wait (unacknowledged) until a backend can open them, e.g. after Pi is configured. */
  hasOpenableBackend(): boolean {
    return Boolean(this.openableBackend())
  }

  /**
   * Launch / second-instance directory open. A directory that already has a live session is
   * focused instead of spawning a duplicate (active tab first, mirroring the legacy
   * openDirectory dedup); only a directory with no live session opens a new one, on the first
   * available backend's first profile. Concurrent opens for one directory join a single flight.
   */
  async openDirectory(cwd: string): Promise<AgentTabState | null> {
    if (this.state.readOnly) {
      this.setState(prev => ({ ...prev, globalError: { kind: 'ui', code: 'readonly-cannot-open' } }))
      return null
    }
    const live = this.state.tabOrder
      .map(key => this.state.tabs[key])
      .filter((tab): tab is AgentTabState => Boolean(tab?.binding))
    const existing =
      live.find(tab => tab.key === this.state.activeTabKey && tab.cwd === cwd) ??
      live.find(tab => tab.cwd === cwd)
    if (existing) {
      this.setActiveTab(existing.key)
      return existing
    }
    // Single-flight per directory: a concurrent openDirectory (StrictMode double effect, a
    // re-run drain) joins the in-flight open instead of minting a duplicate session.
    const pending = this.openingDirectories.get(cwd)
    if (pending) return pending
    const backend = this.openableBackend()
    if (!backend) {
      this.setState(prev => ({ ...prev, globalError: { kind: 'ui', code: 'backend-unavailable' } }))
      return null
    }
    const request = this.openSession({
      agentBackendId: backend.agentBackendId,
      profileId: backend.profiles[0].id,
      cwd,
    }).finally(() => {
      if (this.openingDirectories.get(cwd) === request) this.openingDirectories.delete(cwd)
    })
    this.openingDirectories.set(cwd, request)
    return request
  }

  /**
   * Viewer history click: matches existing live sessions via list + optional read-only historyResolve.
   * Never calls open() in read-only mode.
   */
  async openHistoryEntry(
    reference: AgentPersistentReference,
    cwd: string,
    activate = true
  ): Promise<AgentTabState | null> {
    if (!this.state.readOnly) {
      return this.openSession(
        {
          agentBackendId: reference.agentBackendId,
          profileId: reference.profileId,
          cwd,
          reference,
        },
        activate
      )
    }

    const listed = await this.ports.api.list()
    if (!listed.ok) {
      this.setState(prev => ({ ...prev, globalError: { kind: 'operation', code: listed.error.code } }))
      return null
    }
    let matched = listed.value.find(b => samePersistentReference(b.identity.reference, reference))
    if (!matched) {
      const resolved = await this.ports.api.historyResolve(reference)
      if (resolved.ok) {
        matched = listed.value.find(b => samePersistentReference(b.identity.reference, resolved.value))
      }
    }
    if (!matched) {
      this.setState(prev => ({
        ...prev,
        globalError: { kind: 'ui', code: 'readonly-cannot-open' },
      }))
      return null
    }
    return this.attachBinding(matched, { activate })
  }

  /**
   * A tab whose session was closed by the host keeps only a restoreReference (so an unsent draft
   * survives). Reopen it from that reference and carry the draft/images/send mode over to the
   * resulting live tab, so a history click is never a dead end and never discards user input.
   */
  reopenDetachedTab(tabKey: string, activate = true): Promise<AgentTabState | null> {
    const pending = this.detachedReopens.get(tabKey)
    if (pending) { pending.activate ||= activate; return pending.promise }
    const dead = this.state.tabs[tabKey]
    if (!dead || dead.binding || !dead.restoreReference || dead.unavailableItemId) return Promise.resolve(null)
    const epoch = this.mountEpoch
    const flight = { activate, promise: undefined as unknown as Promise<AgentTabState | null> }
    flight.promise = Promise.resolve().then(async () => {
      const next = await this.openHistoryEntry(dead.restoreReference!, dead.cwd, false)
      if (!next || this.disposed || this.mountEpoch !== epoch || this.detachedReopens.get(tabKey) !== flight) return null
      // Read after the await: the user may have continued typing or removed the placeholder meanwhile.
      const current = this.state.tabs[tabKey]
      if (next.key !== tabKey && current && !current.binding && samePersistentReference(current.restoreReference, dead.restoreReference)) {
        const preserved = current.ui
        if (preserved.draft.length || preserved.pendingImages.length) {
          this.patchTab(next.key, tab => ({
            ...tab,
            ui: {
              ...tab.ui,
              draft: [preserved.draft, tab.ui.draft].filter(text => text.length).join('\n\n'),
              draftRevision: tab.ui.draftRevision + 1,
              pendingImages: [...preserved.pendingImages, ...tab.ui.pendingImages],
              sendMode: preserved.sendMode,
            },
          }))
        }
        this.removeTabInternal(tabKey)
      }
      if (flight.activate && this.state.tabs[next.key]) this.setActiveTab(next.key)
      return this.state.tabs[next.key] ?? null
    }).finally(() => { if (this.detachedReopens.get(tabKey) === flight) this.detachedReopens.delete(tabKey) })
    this.detachedReopens.set(tabKey, flight)
    return flight.promise
  }

  /** Core attach flow: subscribe BEFORE snapshot, preserving UI state across generation/reconnects. */
  async attachBinding(
    binding: AgentSessionBinding,
    options: { activate?: boolean; backendSwitching?: boolean } = {}
  ): Promise<AgentTabState> {
    const key = agentTabKey(
      this.state.host,
      binding.identity.agentBackendId,
      binding.identity.profileId,
      binding.sessionId
    )
    const inflight = this.attachFlights.get(key)
    if (inflight && inflight.generation === binding.generation) {
      if (options.activate) this.setActiveTab(key)
      return inflight.promise
    }

    const promise = (async () => {
      const existing = this.state.tabs[key]
      const previousBinding = existing?.binding
      const generationChanged = Boolean(
        previousBinding && previousBinding.generation !== binding.generation
      )

      if (generationChanged && previousBinding) {
        try {
          this.ports.api.unsubscribe({
            sessionId: previousBinding.sessionId,
            generation: previousBinding.generation,
          })
        } catch {
          // Ignore unsubscribe error for retired generation.
        }
        this.terminalController?.invalidate({
          sessionId: previousBinding.sessionId,
          generation: previousBinding.generation,
        })
      }

      let replica = this.replicas.get(key)
      if (!replica || generationChanged) {
        replica?.disconnect()
        replica = new AgentSessionReplica(binding.identity)
        this.replicas.set(key, replica)
      }

      const nextUi: AgentTabUiState = existing
        ? {
            ...existing.ui,
            recovering: false,
            healthError: generationChanged ? undefined : existing.ui.healthError,
            syncError: undefined,
            ...(generationChanged
              ? {
                  unprotectedConsentGeneration: undefined,
                  needsUnprotectedConfirmation: false,
                  backendSelectable: false,
                }
              : {}),
          }
        : { ...defaultUiState(), backendSwitching: options.backendSwitching }

      this.setState(prev => {
        const tab: AgentTabState = {
          key,
          host: structuredClone(this.state.host),
          agentBackendId: binding.identity.agentBackendId,
          profileId: binding.identity.profileId,
          sessionId: binding.sessionId,
          cwd: binding.cwd,
          binding: structuredClone(binding),
          snapshot: replica!.current() ?? null,
          synchronization: replica!.synchronization,
          healthMode: 'active',
          unavailableReason: undefined,
          restoreReference: undefined,
          ui: nextUi,
        }
        const tabOrder = prev.tabOrder.includes(key) ? prev.tabOrder : [...prev.tabOrder, key]
        return {
          ...prev,
          tabs: { ...prev.tabs, [key]: tab },
          tabOrder,
          activeTabKey: options.activate ? key : prev.activeTabKey ?? key,
        }
      })

      const target: AgentSessionTarget = {
        sessionId: binding.sessionId,
        generation: binding.generation,
      }
      // 1. Subscribe BEFORE snapshot so no response-boundary event is lost.
      const sub = await this.ports.api.subscribe(target)
      if (!sub.ok) {
        replica.disconnect()
        this.patchTab(key, tab => ({
          ...tab,
          synchronization: replica!.synchronization,
          ui: { ...tab.ui, syncError: { kind: 'operation', code: sub.error.code } },
        }))
        return this.state.tabs[key]!
      }

      // 2. Snapshot via AgentSessionReplica.resync().
      await this.resyncTabSnapshot(key, target, replica)

      // 3. Observational metadata reads (safe for read-only & never triggers side-effect writes).
      void this.refreshSessionMetadata(key, target)
      return this.state.tabs[key]!
    })().finally(() => {
      const current = this.attachFlights.get(key)
      if (current?.promise === promise) this.attachFlights.delete(key)
    })

    this.attachFlights.set(key, { generation: binding.generation, promise })
    return promise
  }

  private async resyncTabSnapshot(
    key: string,
    target: AgentSessionTarget,
    replica: AgentSessionReplica
  ): Promise<boolean> {
    let lastError: AgentLocalizedError | undefined
    const ok = await replica.resync(async () => {
      const snapRes = await this.ports.api.snapshot(target)
      if (!snapRes.ok) {
        lastError = { kind: 'operation', code: snapRes.error.code }
        throw new AgentOperationError(snapRes.error.code)
      }
      return snapRes.value
    })
    const snap = replica.current() ?? null
    const sync = replica.synchronization
    this.patchTab(key, tab => {
      if (!tab.binding || tab.binding.generation !== target.generation) return tab
      const ui = snap ? pruneDisplayCaches(tab.ui, snap, tab.snapshot) : tab.ui
      return {
        ...tab,
        cwd: snap?.cwd ?? tab.cwd,
        binding: snap
          ? {
              sessionId: tab.binding.sessionId,
              generation: snap.generation,
              identity: structuredClone(snap.identity),
              cwd: snap.cwd,
            }
          : tab.binding,
        snapshot: snap,
        synchronization: sync,
        ui: {
          ...ui,
          syncError: ok ? undefined : lastError ?? ui.syncError,
        },
      }
    })
    return ok
  }

  async manualResync(tabKey: string): Promise<void> {
    const tab = this.state.tabs[tabKey]
    const replica = this.replicas.get(tabKey)
    if (!tab?.binding || !replica) return
    await this.ports.api.subscribe({
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    })
    await this.resyncTabSnapshot(
      tabKey,
      { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      replica
    )
  }

  async refreshSessionMetadata(tabKey: string, target: AgentSessionTarget, only?: { models: boolean; commands: boolean }): Promise<void> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || tab.binding.generation !== target.generation) return
    const caps = tab.snapshot?.capabilities

    if ((!only || only.models) && (!caps || canRequestAgentCapability(caps.optional.models) || caps.optional.models.level === 'unknown')) {
      this.patchTab(tabKey, t => ({ ...t, ui: { ...t.ui, modelsLoading: true } }))
      try {
        const res = await this.ports.api.models(target)
        this.patchTab(tabKey, t =>
          t.binding?.generation !== target.generation
            ? t
            : {
                ...t,
                ui: {
                  ...t.ui,
                  modelsLoading: false,
                  ...(res.ok ? { models: res.value } : {}),
                },
              }
        )
      } catch {
        this.patchTab(tabKey, t => ({ ...t, ui: { ...t.ui, modelsLoading: false } }))
      }
    }

    if ((!only || only.commands) && (!caps || caps.optional.commands.level === 'supported' || caps.optional.commands.level === 'unknown')) {
      try {
        const res = await this.ports.api.commands(target)
        if (res.ok) {
          this.patchTab(tabKey, t =>
            t.binding?.generation !== target.generation
              ? t
              : { ...t, ui: { ...t.ui, commands: res.value } }
          )
        }
      } catch {
        // Ignore unsupported/unavailable commands discovery.
      }
    }

    if (!only && (!caps || caps.optional.contextUsage.level === 'supported' || caps.optional.contextUsage.level === 'unknown')) {
      try {
        const res = await this.ports.api.contextUsage(target)
        if (res.ok) {
          this.patchTab(tabKey, t =>
            t.binding?.generation !== target.generation
              ? t
              : { ...t, ui: { ...t.ui, contextUsage: res.value } }
          )
        }
      } catch {
        // Ignore passive context usage failures.
      }
    }
  }

  private handleSessionEvent(event: AgentSessionEvent): void {
    if (this.disposed || !this.state.connected) return
    const key = agentTabKey(this.state.host, event.agentBackendId, event.profileId, event.sessionId)
    const tab = this.state.tabs[key]
    const replica = this.replicas.get(key)
    if (!tab || !replica || !tab.binding || tab.binding.generation !== event.generation) {
      return
    }

    replica.receive(event)
    const snap = replica.current() ?? null
    const sync = replica.synchronization

    let nextResolutions = tab.ui.interactionResolutions
    if (event.change.type === 'interaction-result') {
      nextResolutions = {
        ...nextResolutions,
        [event.change.result.id]: structuredClone(event.change.result),
      }
    } else if (event.change.type === 'interaction' && event.change.interaction.status !== 'pending') {
      const i = event.change.interaction
      if (!nextResolutions[i.id]) {
        nextResolutions = {
          ...nextResolutions,
          [i.id]: {
            id: i.id,
            ...(i.toolCallId ? { toolCallId: i.toolCallId } : {}),
            resolution:
              i.status === 'answered'
                ? 'manual'
                : i.status === 'cancelled'
                  ? 'cancelled'
                  : i.status === 'expired'
                    ? 'expired'
                    : 'failed',
          },
        }
      }
    }
    const observed = event.change.type === 'interaction-result' ? [event.change.result] : event.change.type === 'interaction' ? [event.change.interaction] : []
    const anchoredUi = snap ? anchorInteractions(tab.ui, snap, observed) : tab.ui
    nextResolutions = capResolutions(nextResolutions, snap?.interactions ?? [], anchoredUi.interactionAnchors)

    let diagnosticError = tab.ui.operationError
    if (event.change.type === 'diagnostic') {
      diagnosticError = {
        kind: 'ui',
        code:
          event.change.category === 'malformed-event'
            ? 'diagnostic-malformed'
            : event.change.category === 'unsupported-event'
              ? 'diagnostic-unsupported'
              : 'diagnostic-transport',
      }
    }

    const closedLifecycle =
      (event.change.type === 'lifecycle' && event.change.lifecycle === 'closed') ||
      (event.change.type === 'snapshot' && event.change.snapshot.state.lifecycle === 'closed')

    if (closedLifecycle) {
      this.terminalController?.invalidate({
        sessionId: event.sessionId,
        generation: event.generation,
      })
      if (!this.closingLocally.has(key) && (tab.ui.draft.trim() || tab.ui.pendingImages.length)) {
        // Closed by another window or controller: keep the unsent draft, as a reconnect does.
        replica.disconnect()
        this.patchTab(key, current => ({
          ...current,
          binding: null,
          restoreReference: detachedReference(current),
          snapshot: replica.current() ?? current.snapshot,
          synchronization: { status: 'resync-required', reason: 'disconnected' },
          unavailableReason: 'missing-on-host',
          ui: { ...current.ui, syncError: { kind: 'ui', code: 'missing-on-host' } },
        }))
        return
      }
      this.removeTabInternal(key)
      return
    }

    this.patchTab(key, current => {
      if (current.binding?.generation !== event.generation) return current
      const updatedUiBase: AgentTabUiState = {
        ...current.ui,
        interactionResolutions: nextResolutions,
        interactionAnchors: anchoredUi.interactionAnchors,
        operationError: diagnosticError,
      }
      const updatedUi = snap ? pruneDisplayCaches(updatedUiBase, snap, current.snapshot) : updatedUiBase
      const nextHealthMode: AgentSessionMode =
        snap?.state.lifecycle === 'recovering'
          ? 'recovering'
          : snap?.state.lifecycle === 'closing'
            ? 'closing'
            : current.healthMode === 'recovery-failed'
              ? 'recovery-failed'
              : 'active'
      return {
        ...current,
        cwd: snap?.cwd ?? current.cwd,
        binding: snap
          ? {
              sessionId: current.binding!.sessionId,
              generation: snap.generation,
              identity: structuredClone(snap.identity),
              cwd: snap.cwd,
            }
          : current.binding,
        snapshot: snap,
        synchronization: sync,
        healthMode: nextHealthMode,
        ui: updatedUi,
      }
    }, sync.status === 'ready' && tab.synchronization.status === 'ready' && isStreamingProgress(event, tab.snapshot))

    if (
      event.change.type === 'message' ||
      event.change.type === 'state' ||
      event.change.type === 'history' ||
      event.change.type === 'context'
    ) {
      const shouldRefreshContext =
        (event.change.type === 'message' && event.change.message.complete) ||
        (event.change.type === 'state' && event.change.state.compaction.status === 'idle' && (
          tab.snapshot?.state.execution !== event.change.state.execution ||
          tab.snapshot?.state.compaction.status !== event.change.state.compaction.status ||
          tab.snapshot?.state.selectedModelKey !== event.change.state.selectedModelKey
        )) ||
        event.change.type === 'history' ||
        event.change.type === 'context'
      if (shouldRefreshContext && sync.status === 'ready') {
        void this.refreshContextUsageOnly(key, {
          sessionId: event.sessionId,
          generation: event.generation,
        })
      }
    }

    // Backends that connect asynchronously prove models/commands only after the first metadata read.
    if (event.change.type === 'capabilities' && sync.status === 'ready') {
      const next = event.change.capabilities.optional, previous = tab.snapshot?.capabilities.optional
      const models = canRequestAgentCapability(next.models) && !canRequestAgentCapability(previous?.models)
      const commands = next.commands.level === 'supported' && previous?.commands.level !== 'supported'
      if (models || commands) void this.refreshSessionMetadata(key, { sessionId: event.sessionId, generation: event.generation }, { models, commands })
    }

    if (sync.status === 'resync-required' && event.change.type === 'state' && event.change.state.transport.status === 'healthy' && this.state.connected && (sync.reason === 'disconnected' || sync.reason === 'conflict')) {
      // Fresh proven RPC activity wakes one read-only snapshot after an unresponsive read failed.
      // The replica stays frozen until that snapshot succeeds; never replay user actions.
      void this.manualResync(key)
    }

    if (
      sync.status === 'resync-required' &&
      (sync.reason === 'gap' || sync.reason === 'overflow' || sync.reason === 'history-changed') &&
      this.state.connected
    ) {
      void this.recoverSyncWithEventsOrSnapshot(
        key,
        { sessionId: event.sessionId, generation: event.generation },
        snap?.revision ?? 0,
        sync.reason
      )
    }
  }

  private readonly contextUsageReads = new Set<string>()
  private async refreshContextUsageOnly(tabKey: string, target: AgentSessionTarget): Promise<void> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || tab.binding.generation !== target.generation) return
    const level = tab.snapshot?.capabilities.optional.contextUsage.level
    if (level && level !== 'supported' && level !== 'unknown') return
    const readKey = `${tabKey}:${target.generation}`
    if (this.contextUsageReads.has(readKey)) return
    this.contextUsageReads.add(readKey)
    try {
      const res = await this.ports.api.contextUsage(target)
      if (res.ok) {
        this.patchTab(tabKey, current =>
          current.binding?.generation !== target.generation
            ? current
            : { ...current, ui: { ...current.ui, contextUsage: res.value } }
        )
      }
    } catch {
      // Ignore passive context usage failures.
    } finally {
      this.contextUsageReads.delete(readKey)
    }
  }

  /** One recovery per tab generation; events arriving meanwhile wait in the replica buffer. */
  private readonly syncRecoveries = new Set<string>()
  /** Tabs this window is closing itself; their closed event must not keep a draft placeholder. */
  private readonly closingLocally = new Set<string>()
  private async recoverSyncWithEventsOrSnapshot(
    tabKey: string,
    target: AgentSessionTarget,
    sinceRevision: number,
    reason: string
  ): Promise<void> {
    const replica = this.replicas.get(tabKey)
    if (!replica) return
    const flight = `${tabKey}:${target.generation}`
    if (this.syncRecoveries.has(flight)) return
    this.syncRecoveries.add(flight)
    try {
      if (reason === 'gap') {
        const replay = await this.ports.api.eventsSince({ target, revision: sinceRevision })
        if (replay.ok && 'events' in replay.value && replica.replay(replay.value.events)) {
          const snap = replica.current() ?? null
          this.patchTab(tabKey, tab =>
            tab.binding?.generation !== target.generation
              ? tab
              : { ...tab, snapshot: snap, synchronization: replica.synchronization }
          )
          return
        }
      }
      await this.resyncTabSnapshot(tabKey, target, replica)
    } finally {
      this.syncRecoveries.delete(flight)
    }
  }

  private async handleBindingReplaced(event: AgentBindingReplacedEvent): Promise<void> {
    if (this.disposed || !this.state.connected) return
    if (
      event.binding.identity.agentBackendId !== event.agentBackendId ||
      event.binding.identity.profileId !== event.profileId ||
      event.binding.sessionId !== event.sessionId ||
      event.binding.generation <= event.oldGeneration
    ) {
      return
    }
    const key = agentTabKey(
      this.state.host,
      event.agentBackendId,
      event.profileId,
      event.sessionId
    )
    const tab = this.state.tabs[key]
    if (!tab) return
    const inflight = this.attachFlights.get(key)
    if (inflight && inflight.generation === event.binding.generation) {
      await inflight.promise
      return
    }
    if (tab.binding && tab.binding.generation >= event.binding.generation) return

    this.replicas.get(key)?.disconnect()
    this.terminalController?.invalidate({
      sessionId: event.sessionId,
      generation: event.oldGeneration,
    })
    await this.attachBinding(event.binding, { activate: false })
  }

  private handleCatalogChanged(event: AgentCatalogChangedEvent): void {
    if (event.kind === 'deleted') {
      const references = [event.reference, ...event.affectedReferences]
      for (const tab of Object.values(this.state.tabs)) {
        const reference = tab.binding?.identity.reference ?? tab.restoreReference
        if (!reference || !references.some(value => value.agentBackendId === reference.agentBackendId && value.profileId === reference.profileId && value.locator === reference.locator)) continue
        // A deleted history can arrive BEFORE its closed event. Release the terminal and the content
        // interest here too, so a placeholder tab cannot keep a stale PTY or subscription alive.
        if (tab.binding) {
          const target = { sessionId: tab.binding.sessionId, generation: tab.binding.generation }
          this.terminalController?.invalidate(target)
          this.ports.api.unsubscribe(target)
        }
        this.removeTabInternal(tab.key)
      }
    }
    this.setState(prev => ({
      ...prev,
      catalogRevision: prev.catalogRevision + 1,
      ...(event.kind === 'deleted' && event.cleanup === 'pending'
        ? { cleanupPendingNotice: true }
        : {}),
    }))
    // Catalog metadata invalidates lists only. Active displayName is a backend state delta
    // through the replica; patching its presentation snapshot would be stale and clone history.
  }

  private async handlePinsChanged(_event: AgentPinsChangedEvent): Promise<void> {
    await this.refreshPins()
  }

  // ---- Draft & Submission ----

  setDraft(tabKey: string, draft: string): void {
    this.patchTab(tabKey, tab => ({
      ...tab,
      ui: {
        ...tab.ui,
        draft,
        draftRevision: tab.ui.draftRevision + 1,
        operationError: undefined,
      },
    }))
  }

  setPendingImages(tabKey: string, update: AgentImage[] | ((prev: AgentImage[]) => AgentImage[])): void {
    this.patchTab(tabKey, tab => ({
      ...tab,
      ui: {
        ...tab.ui,
        pendingImages: typeof update === 'function' ? update(tab.ui.pendingImages) : update,
        operationError: undefined,
      },
    }))
  }

  setSendMode(tabKey: string, sendMode: AgentSendMode): void {
    this.patchTab(tabKey, tab => ({ ...tab, ui: { ...tab.ui, sendMode } }))
  }

  setPendingPanelCollapsed(tabKey: string, pendingPanelCollapsed: boolean): void {
    this.patchTab(tabKey, tab => ({ ...tab, ui: { ...tab.ui, pendingPanelCollapsed } }))
  }

  setThinkingCollapsed(tabKey: string, blockId: string, collapsed: boolean): void {
    this.patchTab(tabKey, tab => ({
      ...tab,
      ui: {
        ...tab.ui,
        collapsedThinking: { ...tab.ui.collapsedThinking, [blockId]: collapsed },
      },
    }))
  }

  setToolExpanded(tabKey: string, toolId: string, expanded: boolean): void {
    this.patchTab(tabKey, tab => ({
      ...tab,
      ui: {
        ...tab.ui,
        expandedTools: { ...tab.ui.expandedTools, [toolId]: expanded },
      },
    }))
  }

  setScrollState(tabKey: string, scrollState: { autoScroll: boolean; scrollTop: number }): void {
    this.patchTab(tabKey, tab => ({ ...tab, ui: { ...tab.ui, scrollState } }))
  }

  clearTabErrors(tabKey: string): void {
    this.patchTab(tabKey, tab => ({
      ...tab,
      ui: { ...tab.ui, operationError: undefined, syncError: undefined, healthError: undefined },
    }))
  }

  /**
   * Explicit human confirmation for known unprotected execution:
   * calls server executionConsent(target) -> acknowledgeExecution({ target, challengeId }),
   * setting UI consent ONLY when both succeed and the current generation matches.
   */
  async acknowledgeUnprotectedExecution(tabKey: string): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly || tab.healthMode !== 'active' || tab.ui.backendSwitching) return false
    const safety = tab.snapshot?.capabilities.safety
    if (safety?.preExecutionGate.level !== 'unsupported') return false

    const target: AgentSessionTarget = {
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    }

    if (
      typeof this.ports.api.executionConsent !== 'function' ||
      typeof this.ports.api.acknowledgeExecution !== 'function'
    ) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: 'unsupported' } },
      }))
      return false
    }

    this.patchTab(tabKey, t => ({
      ...t,
      ui: { ...t.ui, acknowledgingConsent: true, operationError: undefined },
    }))

    try {
      const challenge = await this.ports.api.executionConsent(target)
      if (this.disposed) return false
      if (!challenge.ok) {
        this.patchTab(tabKey, t =>
          t.binding?.generation !== target.generation
            ? t
            : { ...t, ui: { ...t.ui, operationError: { kind: 'operation', code: challenge.error.code } } }
        )
        return false
      }

      // Check generation didn't change while awaiting challenge.
      const midTab = this.state.tabs[tabKey]
      if (!midTab?.binding || midTab.binding.generation !== target.generation || midTab.healthMode !== 'active') {
        return false
      }

      const ack = await this.ports.api.acknowledgeExecution({
        target,
        challengeId: challenge.value.challengeId,
      })
      if (this.disposed) return false
      if (!ack.ok) {
        this.patchTab(tabKey, t =>
          t.binding?.generation !== target.generation
            ? t
            : { ...t, ui: { ...t.ui, operationError: { kind: 'operation', code: ack.error.code } } }
        )
        return false
      }

      let committed = false
      this.patchTab(tabKey, t => {
        if (!t.binding || t.binding.generation !== target.generation || t.healthMode !== 'active') {
          return t
        }
        committed = true
        return {
          ...t,
          ui: {
            ...t.ui,
            unprotectedConsentGeneration: target.generation,
            needsUnprotectedConfirmation: false,
            operationError: undefined,
          },
        }
      })
      return committed
    } finally {
      this.patchTab(tabKey, t => ({ ...t, ui: { ...t.ui, acknowledgingConsent: false } }))
    }
  }

  async submitDraft(tabKey: string, imageFallbackLabel = '(Image)'): Promise<void> {
    const existingFlight = this.submitFlights.get(tabKey)
    if (existingFlight) return existingFlight

    const tab = this.state.tabs[tabKey]
    if (!tab || tab.ui.backendSwitching) return
    if (this.state.readOnly) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: 'unsupported' } },
      }))
      return
    }
    if (!tab.binding || tab.healthMode !== 'active') {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: 'unavailable' } },
      }))
      return Promise.reject(new AgentOperationError('unavailable'))
    }
    if (!tab.ui.draft.trim() && tab.ui.pendingImages.length === 0) return

    const target: AgentSessionTarget = {
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    }

    const compact = parseCompactCommand(tab.ui.draft)
    if (compact.isCompact) {
      if (tab.ui.pendingImages.length > 0) {
        this.patchTab(tabKey, t => ({
          ...t,
          ui: { ...t.ui, operationError: { kind: 'ui', code: 'compact-with-images' } },
        }))
        return Promise.reject(new AgentOperationError('invalid-request'))
      }
      let instructions: string | undefined
      try {
        instructions = compactionInstructions(compact.instructions)
      } catch {
        this.patchTab(tabKey, t => ({
          ...t,
          ui: { ...t.ui, operationError: { kind: 'ui', code: 'compact-instructions-invalid' } },
        }))
        return Promise.reject(new AgentOperationError('invalid-request'))
      }
      if (!canCompactSnapshot(tab.snapshot, tab.healthMode, this.state.readOnly)) {
        const code =
          canRequestAgentCapability(tab.snapshot?.capabilities.optional.compaction)
            ? 'compact-gated'
            : 'unsupported'
        this.patchTab(tabKey, t => ({
          ...t,
          ui: {
            ...t.ui,
            operationError:
              code === 'unsupported'
                ? { kind: 'operation', code: 'unsupported' }
                : { kind: 'ui', code: 'compact-gated' },
          },
        }))
        return Promise.reject(
          new AgentOperationError(code === 'unsupported' ? 'unsupported' : 'unavailable')
        )
      }
      const blocked = this.ensureExecutionSafety(tabKey, tab, target)
      if (blocked) return blocked
      return this.runCompactFlight(tabKey, target, instructions, tab.ui.draftRevision)
    }

    const blocked = this.ensureExecutionSafety(tabKey, tab, target)
    if (blocked) return blocked

    const capturedRevision = tab.ui.draftRevision
    const capturedText = tab.ui.draft
    const capturedImages = tab.ui.pendingImages
    const capturedMode = tab.ui.sendMode

    if (capturedImages.length > 0 && tab.snapshot?.capabilities.optional.images.level === 'unsupported') {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: 'unsupported' } },
      }))
      return Promise.reject(new AgentOperationError('unsupported'))
    }

    const slashMatch = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(capturedText.trim())
    const matchedCommand =
      slashMatch && tab.snapshot?.capabilities.optional.commands.level === 'supported'
        ? tab.ui.commands.find(cmd => agentCommandName(cmd) === slashMatch[1])
        : undefined

    const previousNonce = this.nonces.get(tabKey)
    const reuse =
      previousNonce &&
      previousNonce.text === capturedText &&
      previousNonce.images === capturedImages &&
      previousNonce.mode === capturedMode
    const clientId = reuse ? previousNonce.clientId : crypto.randomUUID()
    const body = reuse ? previousNonce.body : capturedText.trim() || imageFallbackLabel
    this.nonces.set(tabKey, {
      text: capturedText,
      images: capturedImages,
      mode: capturedMode,
      clientId,
      body,
    })

    this.patchTab(tabKey, t => ({
      ...t,
      ui: { ...t.ui, submitting: true, backendSelectable: false, operationError: undefined },
    }))

    const flight = (async () => {
      try {
        let res: AgentApiResult<unknown>
        if (matchedCommand && capturedImages.length === 0) {
          res = await this.ports.api.invokeCommand({
            target,
            commandId: matchedCommand.id,
            argumentsText: slashMatch?.[2]?.trim() ?? '',
          })
        } else if (capturedMode === 'steer') {
          res = await this.ports.api.steer({
            target,
            message: { clientId, text: body, images: capturedImages },
          })
        } else if (capturedMode === 'followUp') {
          res = await this.ports.api.followUp({
            target,
            message: { clientId, text: body, images: capturedImages },
          })
        } else {
          res = await this.ports.api.submit({
            target,
            message: {
              clientId,
              text: body,
              images: capturedImages,
              priority: capturedMode === 'priority',
            },
          })
        }

        if (!res.ok) {
          if (res.error.code === 'delivery-uncertain') {
            this.nonces.delete(tabKey)
          }
          this.patchTab(tabKey, t => ({
            ...t,
            ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
          }))
          throw new AgentOperationError(res.error.code)
        }

        this.nonces.delete(tabKey)
        const sentImages = new Set(capturedImages)
        this.patchTab(tabKey, t => ({
          ...t,
          ui: {
            ...t.ui,
            draft: t.ui.draftRevision === capturedRevision ? '' : t.ui.draft,
            draftRevision:
              t.ui.draftRevision === capturedRevision ? t.ui.draftRevision + 1 : t.ui.draftRevision,
            pendingImages: t.ui.pendingImages.filter(img => !sentImages.has(img)),
          },
        }))
      } finally {
        this.submitFlights.delete(tabKey)
        this.patchTab(tabKey, t => ({ ...t, ui: { ...t.ui, submitting: false } }))
      }
    })()

    this.submitFlights.set(tabKey, flight)
    return flight
  }

  private ensureExecutionSafety(
    tabKey: string,
    tab: AgentTabState,
    target: AgentSessionTarget
  ): Promise<never> | null {
    const safety = tab.snapshot?.capabilities.safety
    if (safety?.preExecutionGate.level === 'unknown') {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: 'unavailable' } },
      }))
      return Promise.reject(new AgentOperationError('unavailable'))
    }
    if (
      safety?.preExecutionGate.level === 'unsupported' &&
      tab.ui.unprotectedConsentGeneration !== target.generation
    ) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: {
          ...t.ui,
          needsUnprotectedConfirmation: true,
          operationError: { kind: 'ui', code: 'unprotected-consent-required' },
        },
      }))
      return Promise.reject(new AgentOperationError('unavailable'))
    }
    return null
  }

  private runCompactFlight(
    tabKey: string,
    target: AgentSessionTarget,
    instructions: string | undefined,
    capturedRevision: number | null
  ): Promise<void> {
    this.patchTab(tabKey, t => ({
      ...t,
      ui: { ...t.ui, submitting: true, backendSelectable: false, operationError: undefined },
    }))
    const flight = (async () => {
      try {
        const res = await this.ports.api.compact({ target, instructions })
        if (!res.ok) {
          this.patchTab(tabKey, t => ({
            ...t,
            ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
          }))
          throw new AgentOperationError(res.error.code)
        }
        if (capturedRevision !== null) {
          this.patchTab(tabKey, t => ({
            ...t,
            ui: {
              ...t.ui,
              draft: t.ui.draftRevision === capturedRevision ? '' : t.ui.draft,
              draftRevision:
                t.ui.draftRevision === capturedRevision ? t.ui.draftRevision + 1 : t.ui.draftRevision,
            },
          }))
        }
      } finally {
        this.submitFlights.delete(tabKey)
        this.patchTab(tabKey, t => ({ ...t, ui: { ...t.ui, submitting: false } }))
      }
    })()
    this.submitFlights.set(tabKey, flight)
    return flight
  }

  async triggerCompact(tabKey: string, instructions?: string): Promise<void> {
    const existingFlight = this.submitFlights.get(tabKey)
    if (existingFlight) return existingFlight
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || tab.ui.backendSwitching) return
    let validated: string | undefined
    try {
      validated = compactionInstructions(instructions)
    } catch {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'ui', code: 'compact-instructions-invalid' } },
      }))
      return Promise.reject(new AgentOperationError('invalid-request'))
    }
    if (!canCompactSnapshot(tab.snapshot, tab.healthMode, this.state.readOnly)) {
      const unsupported = !canRequestAgentCapability(tab.snapshot?.capabilities.optional.compaction)
      this.patchTab(tabKey, t => ({
        ...t,
        ui: {
          ...t.ui,
          operationError: unsupported
            ? { kind: 'operation', code: 'unsupported' }
            : { kind: 'ui', code: 'compact-gated' },
        },
      }))
      return Promise.reject(new AgentOperationError(unsupported ? 'unsupported' : 'unavailable'))
    }
    const target: AgentSessionTarget = {
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    }
    const blocked = this.ensureExecutionSafety(tabKey, tab, target)
    if (blocked) return blocked
    return this.runCompactFlight(
      tabKey,
      target,
      validated,
      null
    )
  }

  async cancelSession(tabKey: string): Promise<void> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return
    const target: AgentSessionTarget = {
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    }
    this.patchTab(tabKey, t => ({
      ...t,
      ui: { ...t.ui, cancelling: true, operationError: undefined },
    }))
    try {
      const res = await this.ports.api.cancel(target)
      if (!res.ok) {
        this.patchTab(tabKey, t => ({
          ...t,
          ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
        }))
        return
      }
      const returned = res.value.returnedMessages
      if (returned && returned.length > 0) {
        const texts = returned.map(item => item.text).filter(Boolean)
        const images = returned.flatMap(item => item.images ?? [])
        this.patchTab(tabKey, t => ({
          ...t,
          ui: {
            ...t.ui,
            draft: texts.length ? [t.ui.draft, ...texts].filter(Boolean).join('\n\n') : t.ui.draft,
            draftRevision: texts.length || images.length ? t.ui.draftRevision + 1 : t.ui.draftRevision,
            pendingImages: images.length ? [...t.ui.pendingImages, ...images] : t.ui.pendingImages,
          },
        }))
      }
    } finally {
      this.patchTab(tabKey, t => ({ ...t, ui: { ...t.ui, cancelling: false } }))
    }
  }

  // ---- Interactions, Queue, Model, Options, Automation ----

  async answerInteraction(
    tabKey: string,
    interactionId: string,
    answer: AgentInteractionAnswer
  ): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const target = { sessionId: tab.binding.sessionId, generation: tab.binding.generation }
    const res = await this.ports.api.answer({ target, interactionId, answer })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async setAutomation(tabKey: string, enabled: boolean): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.setAutomation({
      target: { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      enabled,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async selectModel(tabKey: string, key: string): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.selectModel({
      target: { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      key,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async setOption(tabKey: string, optionId: string, value: AgentOptionValue): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.setOption({
      target: { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      optionId,
      value,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async editOutboxMessage(tabKey: string, messageId: string, revision: number): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.editMessage({
      target: { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      messageId,
      revision,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async updateOutboxMessage(
    tabKey: string,
    messageId: string,
    revision: number,
    text: string,
    images: readonly AgentImage[]
  ): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.updateMessage({
      target: { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      messageId,
      revision,
      text,
      images,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async finishEditingOutboxMessage(
    tabKey: string,
    messageId: string,
    revision: number
  ): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.finishEditing({
      target: { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      messageId,
      revision,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async cancelOutboxMessage(tabKey: string, messageId: string, revision: number): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.cancelMessage({
      target: { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      messageId,
      revision,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async resumeOutbox(tabKey: string): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.resumeMessages({
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  // ---- Health, Recovery, Naming, Closing ----

  async checkHealth(tabKey: string): Promise<AgentSessionHealthCheck | null> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding) return null
    const target = { sessionId: tab.binding.sessionId, generation: tab.binding.generation }
    this.patchTab(tabKey, t => ({
      ...t,
      ui: { ...t.ui, checkingHealth: true, healthError: undefined },
    }))
    try {
      const res = await this.ports.api.checkHealth(target)
      if (!res.ok) {
        this.patchTab(tabKey, t => ({
          ...t,
          ui: { ...t.ui, healthError: { kind: 'operation', code: res.error.code } },
        }))
        return null
      }
      this.patchTab(tabKey, t => {
        if (t.binding?.generation !== target.generation) return t
        const nextSnap = t.snapshot ? structuredClone(t.snapshot) : null
        if (nextSnap) nextSnap.state = { ...nextSnap.state, transport: res.value.transport }
        return {
          ...t,
          healthMode: res.value.mode,
          snapshot: nextSnap,
          ui: { ...t.ui, healthError: undefined },
        }
      })
      if (
        res.value.mode === 'active' &&
        res.value.transport.status === 'healthy' &&
        this.replicas.get(tabKey)?.synchronization.status === 'resync-required'
      ) {
        await this.manualResync(tabKey)
      }
      return res.value
    } finally {
      this.patchTab(tabKey, t => ({ ...t, ui: { ...t.ui, checkingHealth: false } }))
    }
  }

  async recoverSession(tabKey: string): Promise<AgentApiResult<AgentSessionBinding>> {
    const existingFlight = this.recoverFlights.get(tabKey)
    if (existingFlight) return existingFlight
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) {
      return { ok: false, error: { code: 'unavailable' } }
    }

    const oldTarget: AgentSessionTarget = {
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    }
    this.terminalController?.invalidate(oldTarget)
    this.patchTab(tabKey, t => ({
      ...t,
      healthMode: 'recovering',
      ui: { ...t.ui, recovering: true, healthError: undefined },
    }))

    const flight = (async () => {
      try {
        const res = await this.ports.api.recover(oldTarget)
        if (!res.ok) {
          let nextMode: AgentSessionMode = 'recovery-failed'
          const check = await this.ports.api.checkHealth(oldTarget).catch(() => null)
          if (check?.ok) nextMode = check.value.mode
          this.patchTab(tabKey, t => ({
            ...t,
            healthMode: nextMode,
            ui: {
              ...t.ui,
              recovering: false,
              healthError: { kind: 'operation', code: res.error.code },
            },
          }))
          return res
        }

        await this.handleBindingReplaced({
          agentBackendId: res.value.identity.agentBackendId,
          profileId: res.value.identity.profileId,
          sessionId: res.value.sessionId,
          oldGeneration: oldTarget.generation,
          binding: res.value,
        })
        return res
      } finally {
        this.recoverFlights.delete(tabKey)
      }
    })()

    this.recoverFlights.set(tabKey, flight)
    return flight
  }

  async renameLiveSession(tabKey: string, name: string): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab?.binding || this.state.readOnly) return false
    const res = await this.ports.api.rename({
      target: { sessionId: tab.binding.sessionId, generation: tab.binding.generation },
      name,
    })
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        ui: { ...t.ui, operationError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    return true
  }

  async closeTab(tabKey: string): Promise<boolean> {
    const tab = this.state.tabs[tabKey]
    if (!tab) return true
    if (!tab.binding) {
      if (tab.unavailableItemId) return this.discardUnavailableTab(tabKey)
      this.removeTabInternal(tabKey)
      return true
    }
    if (this.state.readOnly) return false
    const target = { sessionId: tab.binding.sessionId, generation: tab.binding.generation }
    this.patchTab(tabKey, t => ({ ...t, healthMode: 'closing' }))
    this.terminalController?.invalidate(target)
    this.closingLocally.add(tabKey)
    const res = await this.ports.api.close(target).finally(() => this.closingLocally.delete(tabKey))
    if (!res.ok) {
      this.patchTab(tabKey, t => ({
        ...t,
        healthMode: t.healthMode === 'closing' ? 'recovery-failed' : t.healthMode,
        ui: { ...t.ui, healthError: { kind: 'operation', code: res.error.code } },
      }))
      return false
    }
    this.ports.api.unsubscribe(target)
    this.removeTabInternal(tabKey)
    return true
  }

  private removeTabInternal(tabKey: string): void {
    const replica = this.replicas.get(tabKey)
    replica?.disconnect()
    this.replicas.delete(tabKey)
    this.nonces.delete(tabKey)
    this.setState(prev => {
      if (!prev.tabs[tabKey]) return prev
      const tabs = { ...prev.tabs }
      delete tabs[tabKey]
      const tabOrder = prev.tabOrder.filter(k => k !== tabKey)
      const activeTabKey =
        prev.activeTabKey === tabKey ? (tabOrder.find(key => tabs[key]?.binding) ?? tabOrder[0] ?? null) : prev.activeTabKey
      return { ...prev, tabs, tabOrder, activeTabKey }
    })
  }

  // ---- Terminal Delegation to Real AgentTerminalController ----

  async toggleTerminal(tabKey: string): Promise<void> {
    const tab = this.state.tabs[tabKey]
    if (!this.terminalController || !tab?.binding || this.state.readOnly || tab.healthMode !== 'active') {
      return
    }
    await this.terminalController.toggle({
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    })
  }

  async closeTerminalForTab(tabKey: string): Promise<void> {
    const tab = this.state.tabs[tabKey]
    if (!this.terminalController || !tab?.binding) return
    await this.terminalController.close({
      sessionId: tab.binding.sessionId,
      generation: tab.binding.generation,
    })
  }

  forgetTerminalForTarget(target: AgentSessionTarget): void {
    this.terminalController?.invalidate(target)
  }
}

export function createAgentStore(ports: AgentStorePorts): AgentStore {
  return new AgentStore(ports)
}

export function useAgentStore(store: AgentStore): AgentStoreState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState)
}

export const AGENT_EXTENDED_CHANNELS = AGENT_CHANNELS
