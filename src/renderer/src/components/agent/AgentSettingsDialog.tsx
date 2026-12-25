import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  AppLanguage,
  AppSettings,
  AppTheme,
  RemoteAccountStatus,
  RemoteDeviceInfo,
  RemoteHostEntry,
  RemoteStatusSnapshot,
  RemoteWindowInfo,
} from '../../../../shared/types'
import type { AgentStore, AgentStoreState } from '../../agentStore'
import type {
  AgentLauncherPort,
  AgentPreferencesPort,
  AgentRemotePort,
  AgentUpdatesPort,
} from './agentContracts'
import { useAgentT, agentAvailabilityLabel, agentAvailabilityReason } from './agentI18n'
import { AgentTooltipControl, Icon } from './AgentIcons'
import { AgentUpdatesSummary } from './AgentUpdates'
import { PAIRING_TTL_MS, MAX_PAIRING_TTL_MS } from '../../../../shared/pairing'

export function AgentSettingsDialog({
  store,
  state,
  settings,
  preferences,
  launcher,
  remote,
  updates,
  remoteWindow,
  onSettingsChange,
  onClose,
}: {
  store: AgentStore
  state: AgentStoreState
  settings: AppSettings
  preferences: AgentPreferencesPort
  launcher?: AgentLauncherPort
  remote?: AgentRemotePort
  updates?: AgentUpdatesPort
  remoteWindow: RemoteWindowInfo | null
  onSettingsChange: (next: AppSettings) => void
  onClose: () => void
}): React.JSX.Element | null {
  const t = useAgentT()
  const ref = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [remoteOpen, setRemoteOpen] = useState(false)
  const isRemote = state.host.kind === 'remote' || remoteWindow !== null

  useEffect(() => {
    const dialog = ref.current
    if (dialog && typeof dialog.showModal === 'function' && !dialog.open) {
      dialog.showModal()
    }
    return () => {
      if (dialog?.open && typeof dialog.close === 'function') dialog.close()
    }
  }, [])

  async function save(patch: Partial<AppSettings>): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const updated = await preferences.update(patch)
      onSettingsChange(updated)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (typeof document === 'undefined') return null
  return createPortal(
    <dialog
      ref={ref}
      className="app-settings-dialog"
      aria-labelledby="agent-settings-title"
      onCancel={onClose}
      onClick={e => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="app-settings-content">
        <header className="app-settings-header">
          <h2 id="agent-settings-title">{t('设置')}</h2>
          <AgentTooltipControl tooltip={t('关闭设置')}>
            <button
              type="button"
              className="settings-close"
              aria-label={t('关闭设置')}
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </AgentTooltipControl>
        </header>

        <label className="app-settings-row">
          <span>{t('主题')}</span>
          <select
            data-setting="theme"
            aria-label={t('主题')}
            value={settings.theme}
            disabled={busy}
            onChange={e => void save({ theme: e.target.value as AppTheme })}
          >
            <option value="dark">{t('深色')}</option>
            <option value="light">{t('浅色')}</option>
            <option value="high-contrast">{t('高对比度')}</option>
          </select>
        </label>

        <label className="app-settings-row">
          <span>{t('语言')}</span>
          <select
            data-setting="language"
            aria-label={t('语言')}
            value={settings.language}
            disabled={busy}
            onChange={e => void save({ language: e.target.value as AppLanguage })}
          >
            <option value="en">English</option>
            <option value="zh">中文</option>
          </select>
        </label>

        <label className="app-settings-row settings-checkbox-row">
          <span>{t('退出前确认')}</span>
          <input
            type="checkbox"
            data-setting="confirmOnExit"
            aria-label={t('退出前确认')}
            checked={settings.confirmOnExit}
            disabled={busy}
            onChange={e => void save({ confirmOnExit: e.target.checked })}
          />
        </label>
        <p className="settings-help">
          {t('退出时询问是否确认；退出会中止当前打开的会话。')}
        </p>
        <p className="settings-help">
          {busy ? t('保存中…') : t('设置会自动保存，只影响 sPi，不修改 pi 配置。')}
        </p>
        {error && (
          <p role="alert" className="settings-error">
            {error}
          </p>
        )}

        {state.backends.length > 0 && (
          <fieldset className="node-settings" data-section="default-backend">
            <legend>{t('新建会话默认')}</legend>
            <label className="app-settings-row">
              <span>{t('默认后端')}</span>
              <select
                data-setting="defaultBackend"
                aria-label={t('默认后端')}
                value={settings.defaultBackendId ?? ''}
                disabled={busy}
                onChange={e => {
                  const next = state.backends.find(b => b.agentBackendId === e.target.value)
                  void save({ defaultBackendId: e.target.value, defaultProfileId: next?.profiles[0]?.id ?? '' })
                }}
              >
                <option value="">{t('自动（第一个可用）')}</option>
                {state.backends.map(b => (
                  <option key={b.agentBackendId} value={b.agentBackendId}>
                    {b.label}{b.availability?.status === 'unavailable' ? ` (${t('不可用')})` : ''}
                  </option>
                ))}
              </select>
            </label>
            {(() => {
              const backend = state.backends.find(b => b.agentBackendId === (settings.defaultBackendId ?? ''))
                ?? state.backends.find(b => b.profiles.length > 0)
              return backend && backend.profiles.length > 0 ? (
                <label className="app-settings-row">
                  <span>{t('默认配置')}</span>
                  <select
                    data-setting="defaultProfile"
                    aria-label={t('默认配置')}
                    value={settings.defaultProfileId ?? ''}
                    disabled={busy}
                    onChange={e => void save({ defaultProfileId: e.target.value })}
                  >
                    <option value="">{t('自动（第一个）')}</option>
                    {backend.profiles.map(p => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </label>
              ) : null
            })()}
            <p className="settings-help">
              {t('新建会话（侧栏新建、打开目录）默认使用这里选择的后端和配置；不选则用第一个可用后端。已打开的会话不受影响。')}
            </p>
          </fieldset>
        )}

        <fieldset className="node-settings" data-section="backend-availability">
          <legend>{t('后端状态')}</legend>
          <ul className="agent-backend-status-list">
            {state.backends.map(backend => (
              <li key={backend.agentBackendId} data-backend-id={backend.agentBackendId}>
                <strong>{backend.label}</strong>:{' '}
                <span>
                  {agentAvailabilityLabel(backend.availability?.status, settings.language)}
                </span>
                {backend.availability?.reason && (
                  <span className="settings-help"> ({agentAvailabilityReason(backend.availability.reason, settings.language)})</span>
                )}
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => void store.refreshBackends()}>
            {t('重新检查')}
          </button>
        </fieldset>

        {!isRemote && launcher && (
          <AgentLocalLauncherSettings launcher={launcher} onSaved={() => void store.refreshBackends()} />
        )}

        {!isRemote && updates && <AgentUpdatesSummary updates={updates} />}

        {remote && (
          <div className="remote-settings-entry">
            <button
              type="button"
              data-action="remote-settings"
              aria-expanded={remoteOpen}
              aria-controls="agent-remote-settings-content"
              onClick={() => setRemoteOpen(v => !v)}
            >
              {t(remoteOpen ? '收起远程访问设置' : '管理远程访问')}
            </button>
            <p className="settings-help">
              {t('远程访问的凭据检查可能触发系统提示，点击后才检查。')}
            </p>
            {remoteOpen && (
              <div id="agent-remote-settings-content">
                <AgentRemoteSettingsPanel remote={remote} remoteWindow={remoteWindow} />
              </div>
            )}
          </div>
        )}
      </div>
    </dialog>,
    document.body
  )
}

function AgentLocalLauncherSettings({
  launcher,
  onSaved,
}: {
  launcher: AgentLauncherPort
  onSaved: () => void
}): React.JSX.Element {
  const t = useAgentT()
  const [piDraft, setPiDraft] = useState('')
  const [piSaved, setPiSaved] = useState('')
  const [nodeDraft, setNodeDraft] = useState('')
  const [nodeSaved, setNodeSaved] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [piNotice, setPiNotice] = useState(false)
  const [nodeNotice, setNodeNotice] = useState(false)

  useEffect(() => {
    let active = true
    void Promise.all([
      launcher.getPiPath?.().catch(() => null) ?? Promise.resolve(null),
      launcher.getNodePath?.().catch(() => null) ?? Promise.resolve(null),
    ]).then(([piPath, nodePath]) => {
      if (!active) return
      setPiDraft(piPath || '')
      setPiSaved(piPath || '')
      setNodeDraft(nodePath || '')
      setNodeSaved(nodePath || '')
    })
    return () => {
      active = false
    }
  }, [launcher])

  async function savePi(value: string): Promise<void> {
    if (!launcher.setPiPath) return
    setBusy(true)
    setError('')
    setPiNotice(false)
    try {
      await launcher.setPiPath(value)
      setPiDraft(value)
      setPiSaved(value)
      setPiNotice(true)
      onSaved()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function saveNode(value: string): Promise<void> {
    if (!launcher.setNodePath) return
    setBusy(true)
    setError('')
    setNodeNotice(false)
    try {
      await launcher.setNodePath(value || null)
      setNodeDraft(value)
      setNodeSaved(value)
      setNodeNotice(true)
      onSaved()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <fieldset className="node-settings" disabled={busy}>
      <legend>{t('Node.js 运行环境')}</legend>
      {launcher.setPiPath && (
        <>
          <label htmlFor="agent-pi-path">{t('Pi 可执行文件路径')}</label>
          <input
            id="agent-pi-path"
            data-setting="piPath"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={piDraft}
            placeholder={t('留空或指定 pi 可执行文件路径')}
            onChange={e => {
              setPiDraft(e.target.value)
              setPiNotice(false)
              setError('')
            }}
          />
          <div className="node-settings-actions">
            <button
              type="button"
              data-action="save-pi"
              disabled={piDraft === piSaved}
              onClick={() => void savePi(piDraft.trim())}
            >
              {t('保存 Pi 路径')}
            </button>
          </div>
          {piNotice && (
            <p role="status" className="settings-help">
              {t('Pi 路径已保存，将用于之后新建或恢复的会话。')}
            </p>
          )}
        </>
      )}
      {launcher.setNodePath && (
        <>
          <label htmlFor="agent-node-path">{t('Node.js 路径（可选）')}</label>
          <input
            id="agent-node-path"
            data-setting="nodePath"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={nodeDraft}
            placeholder={t('留空时自动查找 Node.js')}
            onChange={e => {
              setNodeDraft(e.target.value)
              setNodeNotice(false)
              setError('')
            }}
          />
          <div className="node-settings-actions">
            {launcher.chooseNodePath && (
              <button
                type="button"
                data-action="browse-node"
                onClick={async () => {
                  const chosen = await launcher.chooseNodePath?.()
                  if (chosen) setNodeDraft(chosen)
                }}
              >
                {t('选择文件…')}
              </button>
            )}
            <button
              type="button"
              data-action="save-node"
              disabled={nodeDraft === nodeSaved}
              onClick={() => void saveNode(nodeDraft.trim())}
            >
              {t('保存 Node 路径')}
            </button>
            <button
              type="button"
              data-action="auto-node"
              disabled={!nodeDraft && !nodeSaved}
              onClick={() => void saveNode('')}
            >
              {t('自动查找')}
            </button>
          </div>
          {nodeNotice && (
            <p role="status" className="settings-help">
              {t('Node 路径已保存，将用于之后打开的会话。')}
            </p>
          )}
        </>
      )}
      <p className="settings-help">
        {t('需要 Node.js ≥22.19。只影响之后新建或重新打开的会话，不重启已有会话。')}
      </p>
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
    </fieldset>
  )
}

function AgentRemoteSettingsPanel({
  remote,
  remoteWindow,
}: {
  remote: AgentRemotePort
  remoteWindow: RemoteWindowInfo | null
}): React.JSX.Element {
  const t = useAgentT()
  const [status, setStatus] = useState<RemoteStatusSnapshot | null>(null)
  const [account, setAccount] = useState<RemoteAccountStatus | null>(null)
  const [storageProblem, setStorageProblem] = useState<string | null>(null)
  const [pairingInput, setPairingInput] = useState('')
  const [pairingHours, setPairingHours] = useState(String(PAIRING_TTL_MS / 3_600_000))
  const [now, setNow] = useState(Date.now())
  const [pairingCode, setPairingCode] = useState<{ code: string; expiresAt: number } | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const refresh = async () => {
    const refreshed = await remote.getStatus?.()
    if (refreshed) setStatus(refreshed)
    return refreshed
  }

  useEffect(() => {
    let active = true
    void remote.getStatus?.().then(s => {
      if (active) setStatus(s)
    })
    // Mount the panel only after an explicit open, so an already generated, still unexpired code is
    // echoed instead of being silently lost behind a closed dialog.
    void remote.getPairingCode?.().then(code => {
      if (active) setPairingCode(code)
    })
    void remote.checkAccount?.().then(a => {
      if (active) setAccount(a)
    })
    // Credentials may need a system prompt, so storage is only probed on an explicit click below.
    const off = remote.onStatusChanged?.(s => {
      if (active) { setStatus(s); if (!s.host.pairingExpiresAt) setPairingCode(null) }
    })
    return () => {
      active = false
      off?.()
    }
  }, [remote])

  useEffect(() => {
    if (!pairingCode && !status?.host.pairingExpiresAt) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pairingCode, status?.host.pairingExpiresAt])
  const pendingPairing = (status?.host.pairingExpiresAt ?? pairingCode?.expiresAt ?? 0) > now
  const visibleCode = pendingPairing && pairingCode && pairingCode.expiresAt > now ? pairingCode : null

  if (remoteWindow) {
    return (
      <div className="remote-settings" data-remote-settings="remote-window">
        <p className="settings-help">
          {t('此窗口连接到 {name}，会话、文件和终端都在那台电脑上运行。请在本机的 sPi 窗口中管理远程访问。', {
            name: remoteWindow.hostName,
          })}
        </p>
        {remote.forgetHost && (
          <button
            type="button"
            className="danger"
            data-action="forget-remote-host"
            onClick={() => void remote.forgetHost?.(remoteWindow.hostId)}
          >
            {t('撤销')}
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="remote-settings" data-remote-settings="local" data-remote-host-state={status?.host.state}>
      {account && <p className="settings-help">{account.message || account.state}</p>}
      {remote.checkStorage && (
        <button
          type="button"
          data-action="check-remote-storage"
          onClick={() => {
            setError('')
            void remote
              .checkStorage!()
              .then(problem => setStorageProblem(problem))
              .catch(() => setError(t('无法检查远程访问的凭据存储。')))
          }}
        >
          {t('检查凭据存储')}
        </button>
      )}
      {storageProblem && (
        <p role="status" className="settings-help" data-remote-storage={storageProblem}>
          {storageProblem}
        </p>
      )}
      {status && (
        <>
          {remote.setHostEnabled && (
            <label className="app-settings-row settings-checkbox-row">
              <span>{t('允许其他设备访问本机')}</span>
              <input
                type="checkbox"
                data-setting="remoteHost"
                checked={status.host.enabled}
                onChange={e =>
                  void remote.setHostEnabled?.(e.target.checked).then(setStatus).catch(err => setError(String(err)))
                }
              />
            </label>
          )}
          <div className="remote-hosts-section">
            <h4>{t('已配对的电脑')}</h4>
            {status.hosts.map(host => (
              <div key={host.id} className="remote-host-row" data-remote-host-id={host.id}>
                <span>{host.name}</span>
                {host.connection && <span className="settings-help"> ({host.connection})</span>}
                {remote.connectHost && (
                  <button
                    type="button"
                    onClick={() =>
                      void remote.connectHost?.(host.id).catch(() => setError(t('无法打开该电脑。')))
                    }
                  >
                    {t('打开')}
                  </button>
                )}
                {remote.forgetHost && (
                  <button
                    type="button"
                    className="danger"
                    data-action="forget-host"
                    onClick={async () => {
                      setError('')
                      setNotice('')
                      try {
                        const result = await remote.forgetHost?.(host.id)
                        if (result && result.layoutCleanupSkipped) setNotice('layout-cleanup-skipped')
                        await refresh()
                      } catch {
                        setError(t('无法移除该电脑。'))
                      }
                    }}
                  >
                    {t('移除')}
                  </button>
                )}
              </div>
            ))}
          </div>
          {/* Paired devices of THIS computer: revoking one drops every connection of that device. */}
          {remote.revokeDevice && status.host.devices.length > 0 && (
            <div className="remote-hosts-section">
              <h4>{t('已配对的设备')}</h4>
              {status.host.devices.map((device: RemoteDeviceInfo) => (
                <div key={device.id} className="remote-host-row" data-remote-device-id={device.id}>
                  <span>{device.name}</span>
                  {device.access && <span className="settings-help"> ({device.access})</span>}
                  {remote.revokeDevice && (
                    <button
                      type="button"
                      className="danger"
                      data-action="revoke-device"
                      onClick={() => {
                        setError('')
                        void remote.revokeDevice!(device.id).then(refresh).catch(() => setError(t('无法撤销该设备。')))
                      }}
                    >
                      {t('撤销')}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {remote.pairHost && (
            <div className="remote-pair-row">
              {/* A generated code is shown for the other device to type; it is never a stored secret.
                  Generation needs an online listener, so the button follows the host state. */}
              {remote.createPairingCode && !pendingPairing && <label className="app-settings-row"><span>{t('配对码有效期（小时）')}</span><input type="number" min={1} max={MAX_PAIRING_TTL_MS / 3_600_000} step={1} data-setting="remotePairingHours" value={pairingHours} onChange={e => setPairingHours(e.target.value)} /></label>}
              {remote.createPairingCode && !pendingPairing && (
                <button
                  type="button"
                  data-action="create-pairing-code"
                  disabled={status.host.state !== 'online' || !Number.isInteger(Number(pairingHours)) || Number(pairingHours) < 1 || Number(pairingHours) > MAX_PAIRING_TTL_MS / 3_600_000}
                  onClick={() => {
                    setError('')
                    void remote
                      .createPairingCode!(Number(pairingHours) * 3_600_000)
                      .then(code => { setNow(Date.now()); setPairingCode(code) })
                      .catch(() => {
                        setPairingCode(null)
                        setError(t('无法生成配对码。'))
                      })
                  }}
                >
                  {t('生成配对码')}
                </button>
              )}
              {status.host.state !== 'online' && (
                <p className="settings-help" data-remote-host-state={status.host.state}>
                  {status.host.error || t('本机尚未在线，配对码需要主机监听就绪。')}
                </p>
              )}
              {visibleCode && (
                <>
                  <code data-remote-pairing-code>{visibleCode.code}</code>
                  {remote.cancelPairingCode && (
                    <button
                      type="button"
                      data-action="cancel-pairing-code"
                      onClick={() => {
                        setPairingCode(null)
                        void remote.cancelPairingCode!().catch(() => setError(t('无法取消配对码。')))
                      }}
                    >
                      {t('取消')}
                    </button>
                  )}
                </>
              )}
              {pendingPairing && !visibleCode && remote.getPairingCode && <button type="button" data-action="view-pairing-code" onClick={() => void remote.getPairingCode!().then(setPairingCode).catch(() => setError(t('无法获取配对码。')))}>{t('查看配对码')}</button>}
              <input
                data-setting="remotePairCode"
                aria-label={t('配对码')}
                placeholder={t('配对码')}
                value={pairingInput}
                onChange={e => setPairingInput(e.target.value)}
              />
              <button
                type="button"
                data-action="pair-and-open"
                disabled={!pairingInput.trim()}
                onClick={async () => {
                  setError('')
                  // "Pair and open" is one intent, but a successful pairing must not be reported as a
                  // pairing failure when only the follow-up connect could not start.
                  let paired: RemoteHostEntry | undefined
                  try {
                    paired = await remote.pairHost?.(pairingInput.trim())
                    setPairingInput('')
                    setPairingCode(null)
                    await refresh()
                  } catch {
                    setError(t('无法配对这台电脑。'))
                    return
                  }
                  if (!paired) return
                  try {
                    await remote.connectHost?.(paired.id)
                  } catch {
                    setError(t('已配对，但无法打开该电脑的窗口。'))
                  }
                }}
              >
                {t('配对并打开')}
              </button>
            </div>
          )}
        </>
      )}
      {notice && (
        <p role="status" className="settings-help" data-forget-notice={notice}>
          {t('该电脑的配对已移除，但新会话状态未能清理快捷引用；原文件未改动，可在状态恢复后重试。')}
        </p>
      )}
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
    </div>
  )
}
