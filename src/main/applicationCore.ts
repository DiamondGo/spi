import { isAbsolute } from 'path'
import { createPiDiscoveryCache } from './agents/backends/pi/discoveryCache'
import type { BrowserWindow } from 'electron'
import type { AgentManager } from './agents/agentManager'
import type { YoloPolicy } from './pi/yolo'
import type { AppSettings, RemoteStatusSnapshot, RemoteWindowInfo } from '../shared/types'
import type { SettingsStore } from './settings'
import type { AppUpdates } from './updates'
import type { Caller } from './api/registry'
import type { RemoteBackend } from './remote/backend'
import type { SecretStorage } from './remote/identity'
import type { RemoteHostService } from './remote/hostService'
import type { RemoteClientService, RemoteConnection } from './remote/clientService'
import type { KeyPair } from './remote/noise'
import type { ApplicationServices } from './applicationServices'

const QUIT_CLEANUP_TIMEOUT_MS = 5000

export interface ApplicationCorePaths {
  userData: string
  /** GUI/application metadata, not a replacement for the native process HOME. */
  home: string
  dataHome: string
  mainDirectory: string
  resourcesDirectory: string
}
export interface ApplicationCoreEnvironment {
  platform: NodeJS.Platform
  arch: string
  execPath: string
  argv: readonly string[]
  cwd: string
  hostName: string
  traceLifecycle?: boolean
  remoteTestMode?: 'loopback' | 'devtunnels' | null
  updateHelper?: string
  /** Unpackaged test builds only: a synthetic adapter replaces the bundled claude-agent-acp. */
  claudeAdapter?: string
  devServerUrl?: string
}
export interface ApplicationCoreDependencies {
  electron: Pick<typeof import('electron'), 'app' | 'BrowserWindow' | 'dialog' | 'ipcMain' | 'nativeTheme' | 'safeStorage' | 'screen' | 'shell'>
  paths: ApplicationCorePaths
  environment: ApplicationCoreEnvironment
  createServices(paths: Readonly<ApplicationCorePaths>): ApplicationServices
  onProcessExit(listener: () => void): () => void
}
export interface ApplicationCore {
  readonly state: 'created' | 'started' | 'disposed'
  start(): void
  handleLaunch(argv: string[], cwd: string): void
  dispose(): Promise<void>
}

/** No Electron, config or service initialization on import/create. The entry selects identity/lock first. */
export function createApplicationCore(dependencies: ApplicationCoreDependencies): ApplicationCore {
  const paths = Object.freeze({ ...dependencies.paths })
  for (const value of Object.values(paths)) if (!isAbsolute(value)) throw new Error('Application core paths must be absolute')
  const environment = Object.freeze({ ...dependencies.environment, argv: [...dependencies.environment.argv] })
  let state: ApplicationCore['state'] = 'created'
  let active: ReturnType<typeof startApplicationCore> | undefined
  let cleanup = async (): Promise<void> => { }
  let disposing: Promise<void> | undefined
  const options = { ...dependencies, paths, environment }
  function dispose(): Promise<void> {
    if (disposing) return disposing
    state = 'disposed'; active = undefined
    let resolve!: () => void, reject!: (error: unknown) => void
    disposing = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    try { void cleanup().then(resolve, reject) } catch (error) { reject(error) }
    return disposing
  }
  return {
    get state() { return state },
    start() {
      if (state === 'disposed') throw new Error('Application core is disposed')
      if (state === 'started') return
      state = 'started'
      try { active = startApplicationCore(options, dependencies.createServices(paths), dispose => { cleanup = dispose }) }
      catch (error) { void dispose().catch(() => { }); throw error }
    },
    handleLaunch(argv, cwd) {
      if (state === 'disposed') return
      if (state !== 'started' || !active) throw new Error('Application core is not started')
      active.handleLaunch(argv, cwd)
    },
    dispose
  }
}

function startApplicationCore(dependencies: ApplicationCoreDependencies, services: ApplicationServices, registerDispose: (dispose: () => Promise<void>) => void) {
  const { app, BrowserWindow, dialog, ipcMain, nativeTheme, safeStorage, screen, shell } = dependencies.electron
  const { findPi, loadManualPiPath, saveManualPiPath, loadManualNodePath, saveManualNodePath, createPiSessionHistory,
    join, resolve, realpathSync, mkdirSync, readdir, randomUUID, PiAgentBackend, CursorAgentBackend, AgyAgentBackend, ClaudeAgentBackend, AgentManager, YoloPolicy, SettingsStore, themeChrome, QuitController, AppUpdates, installerRunner,
    trackManagedRuntime, updateRoot, translate, TerminalManager, launchDirectory, loadWindowState, trackWindowState,
    ApiRegistry, DevTunnelsBackend, LoopbackBackend, electronSecretStorage, loadOrCreateIdentity, RemoteHostService, createAgentRemoteClient,
    registerAgentWorkspace, createAgentHostProtocol, createAgentStateStore, createAgentBootstrap, createAgentRemoteMetadata, AGENT_STATE_CHANGED, AGENT_STATE_CHANNELS, decodeAgentCall, remoteFailure } = services
  const paths = dependencies.paths, environment = dependencies.environment
  const history = createPiSessionHistory({ trash: file => shell.trashItem(file) })
  const cleanupListeners: Array<() => void> = [], ownedWindows = new Set<BrowserWindow>()
  let disposed = false, shutdownStarted = false, stopping: Promise<void> | undefined
  let updateTimer: ReturnType<typeof setInterval> | undefined, quitImmediate: ReturnType<typeof setImmediate> | undefined
  let quitDeadline: ReturnType<typeof setTimeout> | undefined
  const pendingCleanup = new Set<string>()
  // GUI composition metadata, NOT the native Pi environment. Production Pi inherits HOME and
  // Agent directory variables verbatim; only an explicitly injected test host may override them.
  const process = {
    platform: environment.platform, arch: environment.arch, execPath: environment.execPath,
    resourcesPath: paths.resourcesDirectory, argv: [...environment.argv], cwd: () => environment.cwd,
    env: {
      SPI_TEST_LIFECYCLE: environment.traceLifecycle ? '1' : undefined, SPI_TEST_REMOTE: environment.remoteTestMode ?? undefined,
      SPI_TEST_UPDATE_HELPER: environment.updateHelper, ELECTRON_VITE_DEV_SERVER_URL: environment.devServerUrl
    }
  }
  const os = { homedir: () => paths.home, hostname: () => environment.hostName }
  const __dirname = paths.mainDirectory
  const appIcon = app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(__dirname, '../../build/icons/icon.png')
  function ensureRunning(): void { if (disposed || shutdownStarted) throw new Error('Application core is disposed') }
  function onApp(event: string, listener: (...args: any[]) => void): void { app.on(event as 'activate', listener); cleanupListeners.push(() => app.removeListener(event as 'activate', listener)) }
  function ownWindow(win: BrowserWindow): BrowserWindow { ownedWindows.add(win); win.once('closed', () => ownedWindows.delete(win)); return win }

  // ---- Windows: local windows show this computer; remote windows show a paired host ----
  interface RemoteWindow { hostId: string; win: BrowserWindow; connection: RemoteConnection; resync: boolean }
  const remoteWindows = new Map<number, RemoteWindow>()
  function ownedWindowCount(): number { return [...ownedWindows].filter(win => !win.isDestroyed()).length }
  function liveWindows(): BrowserWindow[] { return [...ownedWindows].filter(w => !w.isDestroyed() && !w.webContents.isDestroyed()) }
  function localWindows(): BrowserWindow[] { return liveWindows().filter(w => !remoteWindows.has(w.webContents.id)) }
  function sendLocal(channel: string, payload?: unknown): void { if (!disposed) for (const win of localWindows()) win.webContents.send(channel, payload) }
  let launchRequest: { id: string; cwd: string } | null = null
  function queueLaunch(argv: string[], cwd: string): void {
    try {
      const directory = launchDirectory(argv, cwd)
      if (directory) {
        launchRequest = { id: randomUUID(), cwd: directory }
        sendLocal('app:launch-directory')
      }
    } catch { console.error('[sPi] Invalid directory request; use --cwd=DIR with an existing directory') }
  }
  function handleLaunch(argv: string[], cwd: string): void {
    // A second instance can arrive after Quit is committed but before will-quit.
    if (disposed || shutdownStarted) return
    queueLaunch(argv, cwd)
    const win = localWindows()[0] ?? liveWindows()[0]
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus() }
  }

  let agentManager: AgentManager | null = null
  let agentRemote: ReturnType<typeof createAgentHostProtocol> | undefined
  let workspace: ReturnType<typeof registerAgentWorkspace> | undefined
  let settingsStore: SettingsStore | null = null
  function getSettings(): SettingsStore {
    if (!settingsStore) settingsStore = new SettingsStore(join(paths.userData, 'spi-settings.json'))
    return settingsStore
  }
  function applyWindowTheme(settings: AppSettings): void {
    nativeTheme.themeSource = settings.theme === 'light' ? 'light' : 'dark'
    const chrome = themeChrome[settings.theme]
    for (const win of liveWindows()) {
      win.setBackgroundColor(chrome.background)
      if (process.platform !== 'darwin') win.setTitleBarOverlay({ color: chrome.color, symbolColor: chrome.symbolColor, height: 40 })
    }
  }
  function traceLifecycle(event: string): void {
    if (process.env.SPI_TEST_LIFECYCLE === '1') console.log('[sPi lifecycle] ' + event)
  }
  let updates: AppUpdates | null = null
  let restartTarget: string | null = null
  let restartPending = false
  function getUpdates(): AppUpdates {
    updates ??= new AppUpdates({
      version: app.getVersion(), target: process.platform + '-' + process.arch,
      root: updateRoot(process.execPath, process.platform, paths.home, paths.dataHome), home: paths.home,
      run: installerRunner(process.execPath, !app.isPackaged && process.env.SPI_TEST_UPDATE_HELPER
        ? resolve(process.env.SPI_TEST_UPDATE_HELPER)
        : app.isPackaged ? join(process.resourcesPath, 'spi-installer.cjs') : join(__dirname, '../../dist/release/spi-installer.cjs')),
      changed: state => sendLocal('updates:changed', state)
    })
    return updates
  }
  const quitting = new QuitController(
    () => !!restartTarget || getSettings().get().confirmOnExit,
    async () => {
      const language = getSettings().get().language
      const t = (text: string, params = {}) => translate(text, language, params)
      const options: Electron.MessageBoxOptions = {
        type: 'warning', title: t(restartTarget ? '重启并更新 sPi' : '退出 sPi'), message: t(restartTarget ? '确定重启以使用新版本吗？' : '确定退出 sPi 吗？'),
        detail: agentManager?.ownedSessionCount ? t('还有 {count} 个已打开的会话。退出将中止这些会话，已产生的内容会保存在会话文件中。', { count: agentManager.ownedSessionCount }) : t('应用程序将关闭。'),
        buttons: [t(restartTarget ? '重启生效' : '退出'), t('取消')], defaultId: 1, cancelId: 1, noLink: true
      }
      if (restartTarget) options.detail += '\n' + t('请先保存草稿并结束任务；重启会关闭所有本机窗口、Agent 会话和终端，未发送的草稿会丢失。已保存的历史、设置及配对保留。')
      if (agentManager?.pendingMessageCount) options.detail += '\n' + t('另有 {count} 条未交付消息仅缓存在内存中，退出将丢失。', { count: agentManager.pendingMessageCount })
      if (remoteHost?.connectedDevices) options.detail += '\n' + t('{count} 台远程设备已连接，退出后将断开。', { count: remoteHost.connectedDevices })
      const focused = BrowserWindow.getFocusedWindow()
      const owner = focused && ownedWindows.has(focused) ? focused : liveWindows()[0]
      const result = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options)
      return result.response === 0
    },
    () => {
      if (disposed) return
      if (restartTarget) app.relaunch({ execPath: restartTarget, args: ['--user-data-dir=' + paths.userData] })
      const closing = stopOwnedServices()
      // Let a prevented native close/before-quit event unwind before re-entering
      // Cocoa's termination path (notably when confirmation is disabled).
      traceLifecycle('quit-committed')
      quitImmediate = setImmediate(() => {
        quitImmediate = undefined
        if (disposed) return
        let dispatched = false
        const dispatch = (timedOut = false) => {
          if (dispatched) return
          dispatched = true
          clearTimeout(quitDeadline); quitDeadline = undefined
          if (disposed) return
          if (timedOut) console.error(`[sPi] Quit cleanup timed out after ${QUIT_CLEANUP_TIMEOUT_MS}ms; pending: ${[...pendingCleanup].join(', ')}`)
          traceLifecycle('quit-dispatched'); app.quit()
        }
        // Bound only an already-confirmed Quit/restart. dispose() retains the complete cleanup result.
        quitDeadline = setTimeout(() => dispatch(true), QUIT_CLEANUP_TIMEOUT_MS)
        void closing.then(() => dispatch(), () => dispatch()).catch(() => console.error('[sPi] Quit dispatch failed'))
      })
    }
  )
  async function requestApplicationQuit(): Promise<boolean> {
    ensureRunning()
    if (updates?.busy) {
      await dialog.showMessageBox({ type: 'info', message: translate('正在安装更新，请完成后再退出。', getSettings().get().language), buttons: ['OK'] })
      return false
    }
    return quitting.request()
  }
  function requestQuit(): void { void requestApplicationQuit().catch(error => console.error('[sPi quit]', error)) }
  let yoloPolicy: YoloPolicy | null = null

  function getYoloPolicy(): YoloPolicy {
    if (!yoloPolicy) yoloPolicy = new YoloPolicy(() => {})
    return yoloPolicy
  }

  let selectionRevision = 0
  const piDiscovery = createPiDiscoveryCache(findPi, () => {
    ensureRunning()
    return { revision: selectionRevision, manualPiPath: loadManualPiPath(), nodePath: loadManualNodePath() }
  })
  function getAgentManager(): AgentManager {
    ensureRunning()
    if (agentManager) return agentManager
    const owner = new AgentManager()
    owner.automationPersistence = {
      read: () => getSettings().get().yoloSelections,
      write: record => { getSettings().update({ yoloSelections: record }) }
    }
    const hasUi = (id?: string) => localWindows().some(w => !w.webContents.isCrashed() && w.webContents.getOSProcessId() > 0) ||
      !!(id && agentRemote && owner.listSessionBindings().some(binding => binding.sessionId === id && agentRemote!.hasLiveUi(binding)))
    new PiAgentBackend({
      manager: owner, piPath: '',
      resolveLauncher: async () => {
        const revision = selectionRevision, before = [loadManualPiPath(), loadManualNodePath()]
        const piPath = await piDiscovery.find(); ensureRunning()
        if (!piPath || revision !== selectionRevision || before[0] !== loadManualPiPath() || before[1] !== loadManualNodePath()) throw new Error('Pi launcher is unavailable or changed')
        return { piPath, nodePath: before[1], validate() {
          ensureRunning()
          if (revision !== selectionRevision || before[0] !== loadManualPiPath() || before[1] !== loadManualNodePath()) throw new Error('Pi launcher changed before spawn')
        } }
      },
      yolo: getYoloPolicy(), history,
      extensionPath: app.isPackaged ? join(paths.resourcesDirectory, 'spi-permission-extension.mjs') : join(__dirname, 'permissionExtension.js'),
      hasUi,
      nodePath: loadManualNodePath
    })
    new CursorAgentBackend({ manager: owner, hasUi })
    new AgyAgentBackend({ manager: owner, hasUi, settingsFile: join(paths.userData, 'agy-sessions.json') })
    new ClaudeAgentBackend({ manager: owner, hasUi, adapterPath: app.isPackaged ? join(paths.resourcesDirectory, 'spi-claude-agent-acp.mjs') : environment.claudeAdapter ? resolve(environment.claudeAdapter) : join(__dirname, 'claudeAgentAcp.mjs') })
    agentManager = owner
    return owner
  }

  // ---- Remote access (off until enabled; never contacts any service before that) ----
  // Dev builds only: 'loopback' replaces the relay with 127.0.0.1; 'devtunnels' keeps the real relay.
  // Both keep keys in plain text inside the throwaway test profile instead of the OS keyring.
  const remoteTestMode = !app.isPackaged && ['loopback', 'devtunnels'].includes(process.env.SPI_TEST_REMOTE ?? '') ? process.env.SPI_TEST_REMOTE : null
  let remoteBackend: RemoteBackend | null = null
  let secretStorage: SecretStorage | null = null
  let identity: KeyPair | null = null
  let remoteHost: RemoteHostService | null = null
  let remoteClient: RemoteClientService | null = null
  let remoteChangeTimer: ReturnType<typeof setTimeout> | null = null
  function getBackend(): RemoteBackend {
    remoteBackend ??= remoteTestMode === 'loopback' ? new LoopbackBackend() : new DevTunnelsBackend(app.getVersion())
    return remoteBackend
  }
  function getSecretStorage(): SecretStorage {
    secretStorage ??= electronSecretStorage(safeStorage, process.platform, remoteTestMode !== null)
    return secretStorage
  }
  function getIdentity(): KeyPair {
    identity ??= loadOrCreateIdentity(join(paths.userData, 'spi-remote-identity.json'), getSecretStorage())
    return identity
  }
  function remoteLog(message: string): void { console.error('[sPi remote] ' + message) }
  function remoteChanged(): void {
    if (disposed || shutdownStarted || remoteChangeTimer) return
    remoteChangeTimer = setTimeout(() => {
      remoteChangeTimer = null
      if (remoteHost && remoteClient) sendLocal('remote:changed', remoteStatus())
      for (const remote of remoteWindows.values()) sendRemoteWindowInfo(remote)
    }, 50)
  }
  function getRemoteHost(): RemoteHostService {
    remoteHost ??= new RemoteHostService({
      dataDir: paths.userData, backend: getBackend(), identity: getIdentity, hostName: () => os.hostname(),
      ownerGone: owner => { workspace?.remoteOwnerGone(owner) },
      changed: remoteChanged, log: remoteLog
    }, agentRemote!.protocol)
    return remoteHost
  }
  function getRemoteClient(): RemoteClientService {
    remoteClient ??= createAgentRemoteClient({ dataDir: paths.userData, backend: getBackend(), identity: getIdentity, deviceName: () => os.hostname(), changed: remoteChanged, log: remoteLog }, {
      metadata: remoteMetadata, state: agentState,
      closeHost: hostId => { for (const remote of [...remoteWindows.values()]) if (remote.hostId === hostId) remote.win.destroy() },
      forgotten: hostId => bootstrap.dropHost(hostId)
    })
    return remoteClient
  }
  let remoteStorageProblem: string | undefined
  /** Keychain access may require human OS approval. Never probe it merely to draw a badge. */
  function checkRemoteStorage(): string | null {
    const problem = getSecretStorage().problem()
    remoteStorageProblem = problem ?? undefined
    remoteChanged()
    return problem
  }
  function remoteStatus(): RemoteStatusSnapshot {
    return { relay: getBackend().kind, storageProblem: remoteStorageProblem, host: getRemoteHost().snapshot(), hosts: getRemoteClient().hosts() }
  }
  function remoteWindowInfo(remote: RemoteWindow): RemoteWindowInfo {
    const { connection } = remote
    return { hostId: remote.hostId, hostName: connection.hostName, state: connection.state, access: connection.access, detail: connection.detail, reason: connection.reason, resync: remote.resync || undefined }
  }
  function sendRemoteWindowInfo(remote: RemoteWindow): void {
    if (!disposed && !remote.win.webContents.isDestroyed()) remote.win.webContents.send('remote:window-changed', remoteWindowInfo(remote))
    remote.resync = false
  }

  function windowOptions(title?: string): Electron.BrowserWindowConstructorOptions {
    const settings = getSettings().get()
    nativeTheme.themeSource = settings.theme === 'light' ? 'light' : 'dark'
    const chrome = themeChrome[settings.theme]
    return {
      show: false,
      title,
      icon: appIcon,
      backgroundColor: chrome.background,
      // 自定义标题栏：隐藏原生标题栏，Win/Linux 用 overlay 保留最小化/最大化/关闭
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
      titleBarOverlay:
        process.platform === 'darwin'
          ? undefined
          : { color: chrome.color, symbolColor: chrome.symbolColor, height: 40 },
      webPreferences: {
        preload: join(__dirname, '../preload/index.cjs'),
        contextIsolation: true,
        nodeIntegration: false
      }
    }
  }
  function loadRenderer(win: BrowserWindow): void {
    const devServerUrl = process.env['ELECTRON_VITE_DEV_SERVER_URL']
    if (devServerUrl) win.loadURL(devServerUrl)
    else win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  function confirmLastWindowClose(win: BrowserWindow): void {
    win.on('close', event => {
      traceLifecycle('close')
      // Prevent destruction first: Cancel must leave the current window and sessions usable.
      if (!disposed && !quitting.allowed && ownedWindowCount() === 1) { event.preventDefault(); requestQuit() }
    })
  }

  function createWindow(): void {
    mkdirSync(paths.userData, { recursive: true, mode: 0o700 })
    const windowFile = join(paths.userData, 'spi-window.json')
    const placement = loadWindowState(windowFile, screen.getAllDisplays().map(display => display.workArea))
    const win = ownWindow(new BrowserWindow({ ...placement.bounds, ...windowOptions() }))
    trackWindowState(win, windowFile)
    win.on('ready-to-show', () => { if (placement.maximized) win.maximize(); win.show() })
    const owner = 'local:' + win.webContents.id
    win.on('closed', () => { traceLifecycle('closed'); workspace?.release(owner) })
    win.webContents.on('render-process-gone', () => { workspace?.release(owner) })
    confirmLastWindowClose(win)
    loadRenderer(win)
  }

  const openingRemote = new Map<string, Promise<void>>()
  function openRemoteWindow(hostId: string): Promise<void> {
    const existing = [...remoteWindows.values()].find(remote => remote.hostId === hostId)
    if (existing) { if (existing.win.isMinimized()) existing.win.restore(); existing.win.show(); existing.win.focus(); return Promise.resolve() }
    const pending = openingRemote.get(hostId)
    if (pending) return pending
    const request = (async () => {
      const client = getRemoteClient()
      const connection = await client.connect(hostId)
      if (disposed || shutdownStarted) { await client.disconnect(hostId).catch(() => { }); throw new Error('Application core is disposed') }
      const win = ownWindow(new BrowserWindow({ width: 1200, height: 800, ...windowOptions('sPi — ' + connection.hostName) }))
      const id = win.webContents.id
      const remote: RemoteWindow = { hostId, win, connection, resync: false }
      remoteWindows.set(id, remote)
      const offEvent = connection.onEvent((channel, payload) => {
        if (disposed || win.webContents.isDestroyed()) return
        let forwarded = payload
        if (channel === 'agent:catalog-changed' && (payload as any)?.kind === 'deleted') {
          const event = payload as import('../shared/agent/metadata').AgentCatalogChanged & { kind: 'deleted' }
          // The backend does not have to repeat event.reference inside affectedReferences, so merge both.
          // A pending receipt is a real outcome: keep the original text and tell this window to re-read,
          // never silently reset or replay the deletion.
          const references = [event.reference, ...event.affectedReferences]
          if (bootstrap.removeReferences({ kind: 'remote', hostId }, references).status === 'pending') {
            // The host proved its own deletion; only THIS client's state is behind. Downgrade the copy
            // so the renderer cannot claim a completed cleanup it has not performed.
            win.webContents.send(AGENT_STATE_CHANGED)
            forwarded = { ...event, cleanup: 'pending' as const }
          }
        }
        win.webContents.send(channel, forwarded)
      })
      const offState = connection.onState(resync => { if (resync) remote.resync = true; sendRemoteWindowInfo(remote) })
      let detached = false
      const detach = () => { if (!detached) { detached = true; offEvent(); offState() } }
      cleanupListeners.push(detach)
      win.on('ready-to-show', () => win.show())
      win.on('closed', () => {
        workspace?.release('local:' + id); remoteWindows.delete(id); detach()
        const index = cleanupListeners.indexOf(detach); if (index >= 0) cleanupListeners.splice(index, 1)
        if (!disposed) void client.disconnect(hostId).catch(() => { })
      })
      // A crashed remote renderer must release its local bootstrap scope too, exactly like a local window.
      win.webContents.on('render-process-gone', () => { workspace?.release('local:' + id) })
      confirmLastWindowClose(win)
      loadRenderer(win)
    })().finally(() => openingRemote.delete(hostId))
    openingRemote.set(hostId, request)
    return request
  }

  // ---- Handler table: local windows and paired remote devices share it ----
  const api = new ApiRegistry()
  const localOnly = { remote: false }
  function localSender(caller: Caller): Electron.WebContents {
    if (caller.kind !== 'local' || !caller.sender || caller.sender.isDestroyed() || !localWindows().some(win => win.webContents === caller.sender)) throw new Error('Application window is closed')
    return caller.sender
  }
  function requireAppWindow(caller: Caller): void {
    if (caller.kind === 'remote') return
    if (!caller.sender || caller.sender.isDestroyed() || !localWindows().some(win => win.webContents === caller.sender) || !caller.mainFrame) throw new Error('Session operation requires the application window')
  }

  const agentState = createAgentStateStore(paths.userData)
  const remoteMetadata = createAgentRemoteMetadata(paths.userData)
  const bootstrap = createAgentBootstrap(paths.userData, { store: agentState, isPairedHost: hostId => {
    try { return remoteMetadata.hosts().some(host => host.id === hostId) } catch { return false }
  } })
  const hostEpoch = Date.now()
  agentRemote = createAgentHostProtocol({ api, manager: getAgentManager(), hostEpoch,
    release: owner => workspace?.releaseRemote(owner), detachTerminal: owner => workspace?.detachRemote(owner), uiChanged: remoteChanged })
  workspace = registerAgentWorkspace({ api, manager: getAgentManager(), bootstrap, store: agentState, hostEpoch, id: randomUUID, remote: agentRemote,
    requireLocal: caller => {
      ensureRunning()
      if (caller.kind !== 'local' || !caller.mainFrame || caller.sender.isDestroyed() || caller.sender.isCrashed() || !liveWindows().some(win => win.webContents === caller.sender)) throw new Error('Agent API requires its live application window')
    },
    windowHost: caller => {
      const remote = caller.kind === 'local' ? remoteWindows.get(caller.sender.id) : undefined
      return remote ? { kind: 'remote', hostId: remote.hostId } : { kind: 'local' }
    },
    emitLocal: (caller, channel, payload) => { if (caller.kind === 'local' && !caller.sender.isDestroyed()) caller.sender.send(channel, payload) },
    createTerminals: emit => new TerminalManager(emit)
  })
  cleanupListeners.push(() => { agentRemote?.close(); workspace?.close() })

  api.handle('app:quit', caller => { localSender(caller); return requestApplicationQuit() }, localOnly)
  for (const operation of ['get', 'check', 'install', 'restart'] as const) {
    api.handle('updates:' + operation, async caller => {
      localSender(caller)
      if (caller.kind !== 'local' || !caller.mainFrame) throw new Error('Updates require the local application window')
      if (operation === 'get') return getUpdates().snapshot()
      if (operation === 'check') return getUpdates().check()
      if (operation === 'install') return getUpdates().install()
      // Never change the intent of an existing plain Quit confirmation in another window.
      if (restartPending || quitting.inProgress) return false
      restartPending = true
      try {
        restartTarget = getUpdates().restartExecutable()
        const accepted = await requestApplicationQuit()
        if (!accepted) restartTarget = null
        return accepted
      } catch (error) { restartTarget = null; throw error }
      finally { restartPending = false }
    }, localOnly)
  }
  api.handle('app:launch-request', () => launchRequest, localOnly)
  api.handle('app:ack-launch', (_caller, id: string) => { if (launchRequest?.id === id) launchRequest = null }, localOnly)
  api.handle('settings:get', () => getSettings().get(), localOnly)
  api.handle('settings:update', (_caller, patch: Partial<AppSettings>) => {
    const settings = getSettings().update(patch)
    applyWindowTheme(settings)
    // Appearance is per computer, so remote windows on this computer follow it too.
    for (const win of liveWindows()) win.webContents.send('settings:changed', settings)
    return settings
  }, localOnly)
  api.handle('app:home', () => os.homedir())
  api.handle('pi:find', () => findPi(), localOnly) // Explicit GUI discovery/retry stays fresh; automatic spawns use the cache.
  api.handle('pi:set-path', (_caller, p: string) => { saveManualPiPath(p); selectionRevision++; piDiscovery.invalidate() }, localOnly)
  api.handle('node:get-path', () => loadManualNodePath(), localOnly)
  api.handle('node:set-path', (_caller, p: unknown) => { saveManualNodePath(p); selectionRevision++; piDiscovery.invalidate() }, localOnly)
  api.handle('node:choose-path', async caller => {
    const owner = BrowserWindow.fromWebContents(localSender(caller))
    if (!owner || owner.isDestroyed()) throw new Error('Node.js file selection requires its owning sPi window')
    const result = await dialog.showOpenDialog(owner, { title: 'Select Node.js executable', properties: ['openFile'], ...(process.platform === 'win32' ? { filters: [{ name: 'Node.js', extensions: ['exe'] }] } : {}) })
    return result.canceled ? null : result.filePaths[0] || null
  }, localOnly)

  api.handle('fs:list-dirs', async (_caller, path: string) => {
    const entries = await readdir(path, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort().slice(0, 10000)
  })
  api.handle('fs:list-files', async (_caller, path: string) => {
    const entries = await readdir(path, { withFileTypes: true })
    return entries
      .filter((e) => !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, isDir: e.isDirectory() }))
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
      .slice(0, 200)
  })

  api.handle('remote:status', () => remoteStatus(), localOnly)
  api.handle('remote:check-account', () => getBackend().account(), localOnly)
  api.handle('remote:check-storage', () => checkRemoteStorage(), localOnly)
  api.handle('remote:host-enable', async (_caller, enabled: unknown) => { await getRemoteHost().setEnabled(enabled === true); return remoteStatus() }, localOnly)
  api.handle('remote:pairing-code-get', () => getRemoteHost().getPairingCode(), localOnly)
  api.handle('remote:pairing-code', (_e, ttlMs: unknown) => getRemoteHost().createPairingCode(ttlMs), localOnly)
  api.handle('remote:cancel-pairing', () => getRemoteHost().cancelPairing(), localOnly)
  api.handle('remote:revoke', (_caller, deviceId: unknown) => { if (typeof deviceId !== 'string') throw new Error('Invalid device'); getRemoteHost().revoke(deviceId) }, localOnly)
  api.handle('remote:pair', (_caller, code: unknown) => getRemoteClient().pair(code), localOnly)
  api.handle('remote:connect', (_caller, hostId: unknown) => { if (typeof hostId !== 'string') throw new Error('Invalid host'); return openRemoteWindow(hostId) }, localOnly)
  api.handle('remote:forget', async (_caller, hostId: unknown) => {
    if (typeof hostId !== 'string') throw new Error('Invalid host')
    return getRemoteClient().forget(hostId)
  }, localOnly)
  api.handle('remote:window-info', () => null, localOnly)

  // ---- ipcMain binding: remote windows are answered by their host, except per-computer calls ----
  function localCaller(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent | undefined): Caller {
    const sender = event?.sender
    return { kind: 'local', owner: 'local:' + sender?.id, sender: sender!, mainFrame: !!sender && event!.senderFrame === sender.mainFrame }
  }
  async function remoteWindowInvoke(remote: RemoteWindow, event: Electron.IpcMainInvokeEvent, channel: string, args: unknown[]): Promise<unknown> {
    if (event.senderFrame !== event.sender.mainFrame) return remoteFailure()
    if (channel === 'remote:window-info') return remoteWindowInfo(remote)
    if ((Object.values(AGENT_STATE_CHANNELS) as string[]).includes(channel)) return api.invoke(channel, localCaller(event), args)
    switch (channel) {
      case 'settings:get': case 'settings:update': return api.invoke(channel, localCaller(event), args)
      case 'app:launch-request': return null
      case 'app:ack-launch': return undefined
      case 'app:quit': remote.win.close(); return true
    }
    // A remote window forwards only reviewed v3 calls. Auxiliary host reads carry a raw value, so their
    // failure must reject; every enveloped Agent call keeps its controlled {ok:false} result.
    const auxiliary = channel === 'app:home' || channel === 'fs:list-dirs' || channel === 'fs:list-files'
    try { decodeAgentCall(channel, args); return await remote.connection.invoke(channel, args) }
    catch (error) { if (auxiliary) throw error; return remoteFailure() }
  }
  function stopOwnedServices(): Promise<void> {
    if (stopping) return stopping
    shutdownStarted = true
    let resolve!: () => void, reject!: (error: unknown) => void
    stopping = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    const work: Promise<unknown>[] = []
    const attempt = (name: string, action: () => unknown) => {
      pendingCleanup.add(name)
      let result: Promise<unknown>
      try { result = Promise.resolve(action()) } catch (error) { result = Promise.reject(error) }
      work.push(result.then(value => { pendingCleanup.delete(name); return value }, error => { pendingCleanup.delete(name); throw error }))
    }
    agentRemote?.close(); workspace?.close()
    attempt('agent-manager', () => agentManager?.closeAll())
    attempt('remote-host', () => remoteHost?.stop()); attempt('remote-client', () => remoteClient?.closeAll())
    void Promise.allSettled(work).then(results => { if (results.some(result => result.status === 'rejected')) reject(new Error('Application core cleanup failed')); else resolve() })
    return stopping
  }
  async function dispose(): Promise<void> {
    if (disposed) return stopping
    disposed = true
    if (remoteChangeTimer) clearTimeout(remoteChangeTimer)
    clearInterval(updateTimer); clearImmediate(quitImmediate)
    clearTimeout(quitDeadline); quitDeadline = undefined
    for (const cleanup of cleanupListeners.reverse()) { try { cleanup() } catch { } }
    cleanupListeners.length = 0
    const closingServices = stopOwnedServices() // Freeze execution/replies before window close callbacks can re-enter.
    let windowFailure = false
    for (const win of [...ownedWindows]) if (!win.isDestroyed()) {
      try { win.close() } catch { /* Still destroy this instance's window and release all services. */ }
      try { if (!win.isDestroyed()) win.destroy() } catch { windowFailure = true }
    }
    ownedWindows.clear(); remoteWindows.clear()
    await closingServices
    if (windowFailure) throw new Error('Application core window cleanup failed')
  }
  // Registered before the first external binding/window/service starts, so partial start failures unwind.
  registerDispose(dispose)
  for (const channel of api.invokeChannels) {
    ipcMain.handle(channel, (event, ...args) => {
      ensureRunning()
      const remote = event?.sender && remoteWindows.get(event.sender.id)
      return remote ? remoteWindowInvoke(remote, event, channel, args) : api.invoke(channel, localCaller(event), args)
    })
    cleanupListeners.push(() => ipcMain.removeHandler(channel))
  }
  for (const channel of api.sendChannels) {
    const listener = (event: Electron.IpcMainEvent, ...args: unknown[]) => {
      if (disposed || shutdownStarted) return
      const remote = event?.sender && remoteWindows.get(event.sender.id)
      if (remote) {
        if (event.senderFrame === event.sender.mainFrame) { try { decodeAgentCall(channel, args, true); remote.connection.send(channel, args) } catch {} }
        return
      }
      try { api.send(channel, localCaller(event), args) } catch (error) { console.error('[sPi ipc]', error) }
    }
    ipcMain.on(channel, listener)
    cleanupListeners.push(() => ipcMain.removeListener(channel, listener))
  }
  onApp('window-all-closed', () => {
    traceLifecycle('window-all-closed')
    if (process.platform !== 'darwin') app.quit()
  })
  onApp('before-quit', (event: Electron.Event) => {
    traceLifecycle('before-quit')
    if (!quitting.allowed) { event.preventDefault(); requestQuit() }
  })
  onApp('activate', () => { if (!disposed && !shutdownStarted && !ownedWindowCount()) createWindow() })
  queueLaunch(process.argv, process.cwd())
  if (process.platform === 'darwin') app.dock?.setIcon(appIcon)
  getAgentManager() // Passive registration: availability is an explicit read, never a startup prerequisite.
  createWindow()
  // Silent failures stay in Settings; never interrupt a session with an update prompt.
  if (app.isPackaged) {
    const root = updateRoot(process.execPath, process.platform, paths.home, paths.dataHome)
    const untrack = trackManagedRuntime(process.execPath, root)
    const offExit = dependencies.onProcessExit(untrack)
    cleanupListeners.push(() => { offExit(); untrack() })
    void getUpdates().check()
    updateTimer = setInterval(() => { if (!disposed && !shutdownStarted) void getUpdates().check() }, 6 * 60 * 60 * 1000)
    updateTimer.unref()
  }
  try {
    const host = getRemoteHost()
    if (host.snapshot().enabled && !checkRemoteStorage()) host.resume()
  } catch (error) { remoteLog(String(error)) }
  return { dispose, handleLaunch }
}
