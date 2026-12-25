import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppSettings, RemoteStatusSnapshot } from '../../shared/types'
import { createAgentStore, useAgentStore, type AgentStore } from './agentStore'
import { drainLaunchRequests } from './launchRequests'
import { AgentBootstrapGate } from './components/agent/AgentBootstrapGate'
import { AgentChatView } from './components/agent/AgentChatView'
import {
  AgentContextMenu,
  agentMenuPosition,
  type AgentMenuPosition,
} from './components/agent/AgentIcons'
import { AgentInputBar } from './components/agent/AgentInputBar'
import { AgentSessionActionsProvider } from './components/agent/AgentSessionActions'
import { AgentSessionHealthBanner } from './components/agent/AgentSessionHealthBanner'
import { AgentSessionTabs } from './components/agent/AgentSessionTabs'
import { AgentSettingsDialog } from './components/agent/AgentSettingsDialog'
import { AgentSidebar } from './components/agent/AgentSidebar'
import { AgentTerminalDock } from './components/agent/AgentTerminalDock'
import { AgentTitleBar } from './components/agent/AgentTitleBar'
import {
  DEFAULT_APP_SETTINGS,
  type AgentAppPorts,
} from './components/agent/agentContracts'
import {
  AgentHomeDirectoryContext,
  AgentI18nProvider,
  agentTranslate,
  localizeAgentError,
  useAgentT,
} from './components/agent/agentI18n'

export interface AgentAppProps {
  ports: AgentAppPorts
  store?: AgentStore
  initialSettings?: AppSettings
}

export default function AgentApp({
  ports,
  store: injectedStore,
  initialSettings,
}: AgentAppProps): React.JSX.Element {
  const storeRef = useRef<AgentStore | null>(injectedStore ?? null)
  if (!storeRef.current) {
    storeRef.current = createAgentStore({
      host: ports.host,
      api: ports.api,
      bootstrap: ports.bootstrap,
      terminal: ports.terminal,
      terminalApi: ports.terminalApi,
      preferences: ports.preferences,
      getRemoteWindow: ports.remote ? () => ports.remote!.getWindow() : undefined,
      onWindowChanged: ports.remote?.onWindowChanged ? listener => ports.remote!.onWindowChanged!(listener) : undefined,
    })
  }
  const store = storeRef.current
  const state = useAgentStore(store)

  const [settings, setSettings] = useState<AppSettings>(initialSettings ?? DEFAULT_APP_SETTINGS)
  const remoteWindow = state.remoteWindow
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatusSnapshot | null>(null)
  const [homeDir, setHomeDir] = useState('')
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [copyMenu, setCopyMenu] = useState<{ position: AgentMenuPosition; text: string } | null>(
    null
  )
  const [renameRequest, setRenameRequest] = useState<string | null>(null)

  const language = settings.language
  const t = useCallback(
    (text: string, params?: Record<string, string | number>) => agentTranslate(text, language, params),
    [language]
  )

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = settings.theme
      document.documentElement.lang = settings.language === 'zh' ? 'zh-CN' : 'en'
    }
  }, [settings.theme, settings.language])

  useEffect(() => {
    let active = true
    void ports.preferences
      .get()
      .then(s => {
        if (active) setSettings(s)
      })
      .catch(() => {})
    const offPrefs = ports.preferences.onChanged?.(s => {
      if (active) setSettings(s)
    })

    void ports.fs
      .getHome()
      .then(dir => {
        if (active) setHomeDir(dir)
      })
      .catch(() => {})

    void store.initialize()

    return () => {
      active = false
      offPrefs?.()
      if (!injectedStore) store.dispose()
    }
  }, [ports, store, injectedStore])

  useEffect(() => {
    if (!ports.remote) return
    let active = true
    void ports.remote
      .getStatus?.()
      .then(status => {
        if (active) setRemoteStatus(status)
      })
      .catch(() => {})
    const offStatus = ports.remote.onStatusChanged?.(status => {
      if (active) setRemoteStatus(status)
    })
    return () => {
      active = false
      offStatus?.()
    }
  }, [ports.remote])

  // Persist layout only after bootstrap is ready and never in read-only viewer mode.
  const tabSignature = state.tabOrder
    .map(key => {
      const tab = state.tabs[key]
      const ref = tab?.binding?.identity.reference ?? tab?.restoreReference
      return `${key}:${ref?.locator ?? ''}`
    })
    .join('|')

  useEffect(() => {
    if (state.bootstrap.phase !== 'ready' || state.readOnly) return
    const timer = setTimeout(() => {
      void store.persistLayout().catch(() => {})
    }, 150)
    return () => clearTimeout(timer)
  }, [
    state.bootstrap.phase,
    state.readOnly,
    state.viewMode,
    state.selectedDir,
    state.sidebarSplit,
    tabSignature,
    store,
  ])

  // Local launch requests only after bootstrap is ready and not read-only.
  const launchBackendReady = store.hasOpenableBackend()
  useEffect(() => {
    const launch = ports.launchRequests
    if (!launch?.get || !launch?.acknowledge) return
    if (state.bootstrap.phase !== 'ready' || state.readOnly) return
    let cancelled = false
    let busy = false
    let rerun = false

    async function drain(): Promise<void> {
      if (busy) {
        rerun = true
        return
      }
      busy = true
      try {
        // A request left pending without a backend is retried when this effect reruns on
        // launchBackendReady, e.g. after Pi is configured in Settings.
        await drainLaunchRequests({ get: () => launch!.get!(), acknowledge: id => launch!.acknowledge!(id) }, store, () => cancelled)
      } finally {
        busy = false
        if (rerun && !cancelled) {
          rerun = false
          void drain()
        }
      }
    }

    const off = launch.onLaunchDirectory?.(() => void drain())
    void drain()
    return () => {
      cancelled = true
      off?.()
    }
  }, [ports.launchRequests, state.bootstrap.phase, state.readOnly, launchBackendReady, store])

  const activeTab = state.activeTabKey ? state.tabs[state.activeTabKey] ?? null : null
  const activeTerminalKey = activeTab?.binding
    ? `${activeTab.binding.sessionId}:${activeTab.binding.generation}`
    : null
  const terminalOpen = Boolean(
    activeTerminalKey &&
      state.terminals.terminals[activeTerminalKey] &&
      !state.terminals.terminals[activeTerminalKey].hidden
  )
  const terminalOpening = Boolean(
    activeTerminalKey && state.terminals.opening[activeTerminalKey]
  )

  const readOnly = state.readOnly || remoteWindow?.access === 'read-only'
  const effectiveRemoteWindow = remoteWindow ?? state.remoteWindow
  const hasDisconnectedBanner = Boolean(
    effectiveRemoteWindow && effectiveRemoteWindow.state !== 'connected'
  )
  const hasAvailableBackend = useMemo(
    () => state.backends.some(b => b.availability?.status !== 'unavailable'),
    [state.backends]
  )

  function onMainContextMenu(event: React.MouseEvent<HTMLElement>): void {
    if (event.target instanceof Element && event.target.closest('.terminal-body')) return
    const selection = typeof document !== 'undefined' ? document.getSelection()?.toString() : ''
    if (!selection) return
    event.preventDefault()
    setCopyMenu({ position: agentMenuPosition(event), text: selection })
  }

  return (
    <AgentI18nProvider language={settings.language}>
      <AgentHomeDirectoryContext.Provider value={homeDir}>
        <AgentSessionActionsProvider store={store} api={ports.api} readOnly={readOnly}>
          <div
            className="app-root"
            data-host-kind={state.host.kind}
            data-read-only={String(readOnly)}
          >
            <AgentTitleBar
              updates={ports.updates}
              store={store}
              activeTab={activeTab}
              remoteWindow={effectiveRemoteWindow}
              remoteStatus={remoteStatus}
              sidebarOpen={sidebarOpen}
              readOnly={readOnly}
              onToggleSidebar={() => setSidebarOpen(o => !o)}
              onOpenSettings={() => setSettingsOpen(true)}
            />

            {effectiveRemoteWindow && (
              <div
                className="remote-banner"
                role="status"
                data-remote-access={effectiveRemoteWindow.access}
              >
                {t(
                  readOnly
                    ? '只读模式：当前由另一远程连接控制。可查看已打开会话，不能发送消息、操作终端或回应审批。控制端断开后自动接替。'
                    : '控制模式：此远程连接拥有控制权，其他远程连接只能查看。'
                )}
              </div>
            )}

            {hasDisconnectedBanner && effectiveRemoteWindow && (
              <div
                className="remote-banner"
                role="status"
                data-remote-banner={effectiveRemoteWindow.state}
              >
                {effectiveRemoteWindow.state === 'rejected'
                  ? t(
                      effectiveRemoteWindow.reason === 'key_changed'
                        ? '{name} 的密钥变了：可能重装过系统，也可能是攻击。只有确认可信时才重新配对。'
                        : effectiveRemoteWindow.reason === 'incompatible'
                          ? '{name} 上的 sPi 版本不兼容，请把两台电脑都更新到最新版。'
                          : '{name} 不再接受此设备（已被撤销或远程访问被重置）。请在那台电脑上生成新的配对码重新配对。',
                      { name: effectiveRemoteWindow.hostName }
                    )
                  : t(
                      '与 {name} 的连接已断开，正在重新连接…期间的操作不会执行；连上后会自动刷新。',
                      { name: effectiveRemoteWindow.hostName }
                    )}
              </div>
            )}

            {(state.globalError || state.cleanupPendingNotice || state.pendingCleanups.length > 0) && (
              <div className="session-error" role="alert" data-global-error="true">
                <span>
                  {state.globalError
                    ? localizeAgentError(state.globalError, settings.language)
                    : t('历史记录已从磁盘删除，但清理快捷引用失败，可在状态恢复后重试。')}
                </span>
                {state.pendingCleanups.map(item => (
                  <button
                    key={item.cleanupId}
                    type="button"
                    data-action="retry-cleanup"
                    data-cleanup-id={item.cleanupId}
                    onClick={() => void store.retryPendingCleanup(item.cleanupId)}
                  >
                    {t('重试清理')}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    store.dismissPendingCleanups()
                    store.clearGlobalError()
                  }}
                >
                  {t('关闭提示')}
                </button>
              </div>
            )}

            <AgentBootstrapGate
              bootstrap={state.bootstrap}
              readOnly={readOnly}
              store={store}
              onOpenSettings={() => setSettingsOpen(true)}
            />

            {(state.bootstrap.phase === 'ready' || readOnly && (state.bootstrap.phase === 'initialized' || state.bootstrap.phase === 'restoring')) && (
              <div className="layout">
                {sidebarOpen && (
                  <AgentSidebar
                    state={state}
                    store={store}
                    api={ports.api}
                    fs={ports.fs}
                    homeDir={homeDir}
                    settings={settings}
                    readOnly={readOnly}
                    onPersistLayout={() => void store.persistLayout().catch(() => {})}
                  />
                )}
                <main className="chat" onContextMenu={onMainContextMenu}>
                  {state.backendsLoaded && !hasAvailableBackend && !activeTab ? (
                    <div className="pi-missing" data-backends-unavailable="true">
                      <div>
                        {t('没有可用的 Agent 后端。你仍可打开设置配置路径或远程访问。')}
                      </div>
                      <button
                        type="button"
                        data-action="open-settings-unavailable"
                        onClick={() => setSettingsOpen(true)}
                      >
                        {t('打开设置')}
                      </button>
                    </div>
                  ) : (
                    <>
                      <AgentSessionTabs
                        state={state}
                        store={store}
                        readOnly={readOnly}
                        onActivate={tab => {
                          if (state.viewMode === 'dir') store.setSelectedDir(tab.cwd)
                        }}
                        onRenameTab={tab => setRenameRequest(tab.key)}
                      />
                      {activeTab ? (
                        <>
                          <AgentSessionHealthBanner
                            key={'health:' + activeTab.key}
                            tab={activeTab}
                            store={store}
                            readOnly={readOnly}
                            suppressDisconnectSync={hasDisconnectedBanner}
                          />
                          <AgentChatView tab={activeTab} store={store} readOnly={readOnly} />
                          <AgentTerminalDock store={store} activeTab={activeTab} />
                          {!readOnly && (
                            <AgentInputBar
                              key={'input:' + activeTab.key}
                              tab={activeTab}
                              store={store}
                              fs={ports.fs}
                              readOnly={readOnly}
                              hasTerminalPort={Boolean(ports.terminal || ports.terminalApi)}
                              terminalOpen={terminalOpen}
                              terminalOpening={terminalOpening}
                            />
                          )}
                        </>
                      ) : (
                        <div className="chat-messages">
                          <div className="placeholder">
                            {readOnly
                              ? t('只读：等待 host 打开会话。')
                              : t('从左侧选择会话或新建会话。')}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </main>
              </div>
            )}

            {renameRequest && state.tabs[renameRequest]?.binding && (
              <QuickRenameDialog
                tabKey={renameRequest}
                initialName={state.tabs[renameRequest]!.snapshot?.state.displayName ?? ''}
                store={store}
                onClose={() => setRenameRequest(null)}
              />
            )}

            {copyMenu && (
              <AgentContextMenu
                position={copyMenu.position}
                onClose={() => setCopyMenu(null)}
                items={[
                  {
                    label: t('复制'),
                    action: () => {
                      navigator.clipboard?.writeText(copyMenu.text).catch(() => {})
                    },
                  },
                ]}
              />
            )}

            {settingsOpen && (
              <AgentSettingsDialog
                store={store}
                state={state}
                settings={settings}
                preferences={ports.preferences}
                launcher={ports.launcher}
                remote={ports.remote}
                updates={ports.updates}
                remoteWindow={effectiveRemoteWindow}
                onSettingsChange={setSettings}
                onClose={() => setSettingsOpen(false)}
              />
            )}
          </div>
        </AgentSessionActionsProvider>
      </AgentHomeDirectoryContext.Provider>
    </AgentI18nProvider>
  )
}

function QuickRenameDialog({
  tabKey,
  initialName,
  store,
  onClose,
}: {
  tabKey: string
  initialName: string
  store: AgentStore
  onClose: () => void
}): React.JSX.Element {
  const t = useAgentT()
  const [name, setName] = useState(initialName)
  const [busy, setBusy] = useState(false)
  return (
    <dialog open className="session-action-dialog">
      <form
        onSubmit={async e => {
          e.preventDefault()
          if (!name.trim()) return
          setBusy(true)
          const ok = await store.renameLiveSession(tabKey, name.trim())
          setBusy(false)
          if (ok) onClose()
        }}
      >
        <h2>{t('重命名当前运行会话')}</h2>
        <input
          autoFocus
          maxLength={120}
          value={name}
          disabled={busy}
          onChange={e => setName(e.target.value)}
        />
        <div className="session-action-buttons">
          <button type="button" disabled={busy} onClick={onClose}>
            {t('取消')}
          </button>
          <button type="submit" disabled={busy || !name.trim()}>
            {t('保存名称')}
          </button>
        </div>
      </form>
    </dialog>
  )
}
