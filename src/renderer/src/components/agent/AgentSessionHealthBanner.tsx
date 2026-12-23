import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AgentStore, AgentTabState } from '../../agentStore'
import { localizeAgentError, localizeSyncReason, useAgentLanguage, useAgentT } from './agentI18n'

export function AgentSessionHealthBanner({
  tab,
  store,
  readOnly,
  suppressDisconnectSync,
}: {
  tab: AgentTabState
  store: AgentStore
  readOnly: boolean
  suppressDisconnectSync?: boolean
}): React.JSX.Element | null {
  const t = useAgentT()
  const language = useAgentLanguage()
  const [confirmingRecover, setConfirmingRecover] = useState(false)

  const snapshot = tab.snapshot
  const transport = snapshot?.state.transport.status
  const stalled = Boolean(snapshot?.state.transport.stalled)
  const mode = tab.healthMode
  const sync = tab.synchronization

  const hasHealthWarning =
    mode !== 'active' ||
    (transport !== undefined && transport !== 'healthy' && transport !== 'connecting') ||
    stalled ||
    tab.unavailableReason !== undefined

  const showConnecting = mode === 'active' && transport === 'connecting' && !tab.unavailableReason
  const showHealthBanner = hasHealthWarning
  const showSyncBanner =
    sync.status === 'resync-required' &&
    sync.reason !== 'initializing' &&
    !(suppressDisconnectSync && sync.reason === 'disconnected') &&
    !hasHealthWarning

  const operationErrorText = tab.ui.operationError
    ? localizeAgentError(tab.ui.operationError, language)
    : undefined
  const healthErrorText = tab.ui.healthError
    ? localizeAgentError(tab.ui.healthError, language)
    : undefined
  const syncErrorText = tab.ui.syncError
    ? localizeAgentError(tab.ui.syncError, language)
    : undefined

  if (
    !showHealthBanner &&
    !showConnecting &&
    !showSyncBanner &&
    !operationErrorText &&
    !healthErrorText &&
    !syncErrorText &&
    !confirmingRecover
  ) {
    return null
  }

  let healthLabel = ''
  if (tab.unavailableReason === 'missing-on-host') {
    healthLabel = t('主机上的会话已关闭或不可用；你的草稿和图片已保留。')
  } else if (tab.unavailableReason === 'restore-failed') {
    healthLabel = t('恢复保存的会话引用失败；该标签未当作新会话重开。')
  } else if (mode === 'closing') {
    healthLabel = t('会话正在关闭…')
  } else if (mode === 'recovering' || transport === 'recovering') {
    healthLabel = t('正在恢复会话…')
  } else if (mode === 'recovery-failed') {
    healthLabel = t('会话恢复失败，可重试恢复或关闭会话。')
  } else if (transport === 'exited') {
    healthLabel = t(tab.agentBackendId === 'pi' ? 'Pi 进程已退出，可恢复原会话。' : '后端进程已退出，可恢复原会话。')
  } else if (transport === 'unresponsive') {
    healthLabel = t('Pi RPC 未响应，待发送队列已暂停。请检查或恢复会话。')
  } else if (stalled) {
    healthLabel = t(
      'Pi RPC 正常，但任务已超过两分钟没有新事件。可能在等待网络或工具；不会自动重启。'
    )
  }

  const busyRecovering = mode === 'recovering' || tab.ui.recovering || mode === 'closing'
  const canRecover =
    Boolean(tab.binding) &&
    !readOnly &&
    !busyRecovering &&
    !tab.ui.submitting &&
    (mode === 'recovery-failed' || transport === 'exited' || transport === 'unresponsive' || stalled)

  return (
    <>
      {confirmingRecover && (
        <AgentRecoveryDialog
          tab={tab}
          store={store}
          readOnly={readOnly}
          onClose={() => setConfirmingRecover(false)}
        />
      )}

      {showConnecting && (
        <div className="session-health info" role="status" data-health-status="connecting">
          <span>{t('正在连接后端…')}</span>
        </div>
      )}

      {showHealthBanner && (
        <div
          className={`session-health ${mode === 'recovery-failed' || transport === 'exited' || transport === 'unresponsive' ? 'warning' : 'info'}`}
          role={busyRecovering ? 'status' : 'alert'}
          data-health-mode={mode}
          data-transport-status={transport ?? 'unknown'}
        >
          <div>{healthLabel}</div>
          <div className="session-health-actions">
            {tab.binding && mode !== 'closing' && (
              <button
                type="button"
                data-action="check-health"
                disabled={tab.ui.checkingHealth || busyRecovering}
                onClick={() => void store.checkHealth(tab.key)}
              >
                {t(tab.ui.checkingHealth ? '检查中…' : '检查连接')}
              </button>
            )}
            {mode === 'recovery-failed' && tab.binding && !readOnly && (
              <>
                <button
                  type="button"
                  data-action="retry-recover"
                  disabled={busyRecovering}
                  onClick={() => setConfirmingRecover(true)}
                >
                  {t('重试恢复')}
                </button>
                <button
                  type="button"
                  className="danger"
                  data-action="close-failed-session"
                  disabled={busyRecovering}
                  onClick={() => void store.closeTab(tab.key)}
                >
                  {t('放弃并关闭')}
                </button>
              </>
            )}
            {mode !== 'recovery-failed' && canRecover && (
              <button
                type="button"
                data-action="recover-session"
                disabled={busyRecovering}
                onClick={() => setConfirmingRecover(true)}
              >
                {t(busyRecovering ? '正在恢复会话…' : '恢复会话')}
              </button>
            )}
            {!tab.binding && (
              <>
                {tab.unavailableItemId && !readOnly && (
                  <button
                    type="button"
                    data-action="retry-unavailable-tab"
                    onClick={() => void store.retryUnavailableTab(tab.key)}
                  >
                    {t('重试恢复标签')}
                  </button>
                )}
                <button
                  type="button"
                  data-action="remove-unavailable-tab"
                  onClick={() => void store.closeTab(tab.key)}
                >
                  {t('移除标签')}
                </button>
              </>
            )}
          </div>
          {healthErrorText && (
            <div className="session-health-error" role="alert">
              {healthErrorText}
            </div>
          )}
        </div>
      )}

      {showSyncBanner && (
        <div className="session-health info" role="status" data-sync-reason={sync.reason}>
          <div>
            {t('状态同步已中断（{reason}）', {
              reason: localizeSyncReason(sync.reason, language),
            })}
          </div>
          <div className="session-health-actions">
            {tab.binding && (
              <button
                type="button"
                data-action="manual-resync"
                onClick={() => void store.manualResync(tab.key)}
              >
                {t('刷新快照')}
              </button>
            )}
          </div>
          {syncErrorText && <div className="session-health-error">{syncErrorText}</div>}
        </div>
      )}

      {(operationErrorText || (!showHealthBanner && healthErrorText) || (!showSyncBanner && syncErrorText)) && (
        <div className="session-error session-error-notice" role="alert" data-error-notice="true">
          <div>
            {operationErrorText && <div data-error-kind="operation">{operationErrorText}</div>}
            {!showHealthBanner && healthErrorText && (
              <div data-error-kind="health">{healthErrorText}</div>
            )}
            {!showSyncBanner && syncErrorText && <div data-error-kind="sync">{syncErrorText}</div>}
          </div>
          <button
            type="button"
            aria-label={t('关闭提示')}
            onClick={() => store.clearTabErrors(tab.key)}
          >
            {t('关闭提示')}
          </button>
        </div>
      )}
    </>
  )
}

export function AgentRecoveryDialog({
  tab,
  store,
  readOnly,
  onClose,
}: {
  tab: AgentTabState
  store: AgentStore
  readOnly: boolean
  onClose: () => void
}): React.JSX.Element | null {
  const t = useAgentT()
  const language = useAgentLanguage()
  const heading = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState('')

  useEffect(() => {
    const dialog = ref.current
    if (dialog && typeof dialog.showModal === 'function' && !dialog.open) {
      dialog.showModal()
    }
  }, [])

  async function confirm(): Promise<void> {
    if (busy || readOnly || !tab.binding) return
    setBusy(true)
    setErrorText('')
    try {
      const res = await store.recoverSession(tab.key)
      if (res.ok) {
        onClose()
      } else {
        setErrorText(localizeAgentError({ kind: 'operation', code: res.error.code }, language))
      }
    } finally {
      setBusy(false)
    }
  }

  if (typeof document === 'undefined') return null
  return createPortal(
    <dialog
      ref={ref}
      className="session-action-dialog session-recovery-dialog"
      aria-labelledby={heading}
      aria-busy={busy}
      onCancel={e => {
        e.preventDefault()
        if (!busy) onClose()
      }}
    >
      <form
        onSubmit={e => {
          e.preventDefault()
          void confirm()
        }}
      >
        <h2 id={heading}>{t('恢复会话')}</h2>
        <p>
          {t(
            tab.agentBackendId === 'pi'
              ? '恢复将终止当前 Pi 进程并重新加载已保存的会话。草稿和待发送消息会保留，队列保持暂停，不会自动重发。外部工具可能仍在运行，请先检查。继续？'
              : '恢复将终止当前后端进程并重新加载已保存的会话。草稿和待发送消息会保留，队列保持暂停，不会自动重发。外部工具可能仍在运行，请先检查。继续？'
          )}
        </p>
        {errorText && (
          <div className="session-error" role="alert">
            {errorText}
          </div>
        )}
        <div className="session-action-buttons">
          <button type="button" autoFocus disabled={busy} onClick={onClose}>
            {t('取消')}
          </button>
          <button type="submit" className="danger" disabled={busy || readOnly}>
            {t(busy ? '正在恢复会话…' : '确定恢复')}
          </button>
        </div>
      </form>
    </dialog>,
    document.body
  )
}
