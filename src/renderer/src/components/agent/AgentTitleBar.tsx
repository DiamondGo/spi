import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MAX_COMPACTION_INSTRUCTION_LENGTH } from '../../../../shared/agent/compaction'
import type { AgentOptionDescriptor } from '../../../../shared/agent/types'
import type { RemoteStatusSnapshot, RemoteWindowInfo } from '../../../../shared/types'
import type { AgentStore, AgentTabState } from '../../agentStore'
import { useAgentPathFormatter, useAgentT } from './agentI18n'
import { AgentUpdateNotice } from './AgentUpdates'
import { canRequestAgentCapability } from '../../agentStore'
import {
  AgentContextMenu,
  AgentTitleSelect,
  AgentTooltipControl,
  Icon,
  agentMenuPosition,
  type AgentMenuPosition,
} from './AgentIcons'

function AgentRemoteBadge({
  remoteWindow,
  remoteStatus,
}: {
  remoteWindow: RemoteWindowInfo | null
  remoteStatus: RemoteStatusSnapshot | null
}): React.JSX.Element | null {
  const t = useAgentT()
  if (remoteWindow) {
    const ok = remoteWindow.state === 'connected'
    return (
      <span
        className={`tb-remote${ok ? '' : ' offline'}`}
        data-remote-window={remoteWindow.state}
        title={remoteWindow.detail || undefined}
      >
        {t(ok ? '远程：{name}' : '远程：{name}（未连接）', {
          name: remoteWindow.hostName,
        })}
      </span>
    )
  }
  const connectedDevices = remoteStatus?.host.devices.filter(d => d.connected) ?? []
  if (!connectedDevices.length) return null
  return (
    <span
      className="tb-remote host"
      data-remote-connected={connectedDevices.length}
      title={connectedDevices.map(d => d.name).join(', ')}
    >
      {t('{count} 台远程设备已连接', { count: connectedDevices.length })}
    </span>
  )
}

export function AgentTitleBar({
  updates,
  store,
  activeTab,
  remoteWindow,
  remoteStatus,
  sidebarOpen,
  readOnly,
  onToggleSidebar,
  onOpenSettings,
}: {
  updates?: import('./agentContracts').AgentUpdatesPort
  store: AgentStore
  activeTab: AgentTabState | null
  remoteWindow: RemoteWindowInfo | null
  remoteStatus: RemoteStatusSnapshot | null
  sidebarOpen: boolean
  readOnly: boolean
  onToggleSidebar: () => void
  onOpenSettings: () => void
}): React.JSX.Element {
  const t = useAgentT()
  const formatPath = useAgentPathFormatter()
  // Busy is scoped to the tab it started on; switching tabs must not show it on another tab.
  const [yoloBusyKeys, setYoloBusyKeys] = useState<ReadonlySet<string>>(() => new Set())
  const yoloBusy = activeTab !== null && yoloBusyKeys.has(activeTab.key)
  const isMac = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')

  const snapshot = activeTab?.snapshot ?? null
  const firstUserText = useMemo(() => {
    const firstUser = snapshot?.messages.find(m => m.role === 'user')
    if (!firstUser) return ''
    const block = firstUser.blocks.find(b => b.kind === 'text')
    return block && block.kind === 'text' ? block.text.replace(/\s+/g, ' ').trim() : ''
  }, [snapshot?.messages])

  const sessionTitle = useMemo(() => {
    if (!activeTab) return ''
    const named = snapshot?.state.displayName?.trim()
    if (named) return named
    if (firstUserText) {
      const chars = Array.from(firstUserText)
      return chars.slice(0, 80).join('') + (chars.length > 80 ? '…' : '')
    }
    const dirName = activeTab.cwd.split(/[/\\]/).filter(Boolean).pop() || activeTab.cwd
    return t('新会话 · {dir}', { dir: dirName })
  }, [activeTab, snapshot?.state.displayName, firstUserText, t])

  const selectedModel = useMemo(() => {
    const key = snapshot?.state.selectedModelKey
    if (!key || !activeTab) return undefined
    return activeTab.ui.models.find(m => m.key === key)
  }, [snapshot?.state.selectedModelKey, activeTab])

  const backends = store.getState().backends
  const selectedBackend = backends.find(backend => backend.agentBackendId === activeTab?.agentBackendId)
  const backendSwitching = Boolean(activeTab?.ui.backendSwitching)
  const backendSelectable = Boolean(activeTab && store.canSelectBackend(activeTab.key))
  const backendDetail = backendSwitching
    ? t('正在切换后端…')
    : backendSelectable
      ? t('发送第一条消息前可以切换后端，草稿和附件会保留。')
      : activeTab?.ui.backendSelectable
        ? t('当前会话暂不可切换后端，请待同步、连接或操作状态恢复后重试。')
        : t('已开始的会话或历史会话不能切换后端。')

  const automation = snapshot?.automation
  const waitingApproval = snapshot?.state.execution === 'waiting-approval'
  const waitingFeedback = snapshot?.state.execution === 'waiting-feedback'
  const isRunning = Boolean(snapshot && snapshot.state.execution !== 'idle')
  const retry = snapshot?.state.retry
  const isHealthyActive = activeTab?.healthMode === 'active'
  const modelsSupported =
    !!snapshot && canRequestAgentCapability(snapshot.capabilities.optional.models) &&
    snapshot.state.compaction.status !== 'compacting' &&
    isHealthyActive && !backendSwitching

  const statusText = !activeTab
    ? ''
    : activeTab.healthMode === 'recovery-failed'
      ? t('失败')
      : waitingApproval
        ? t('等待审批')
        : waitingFeedback
          ? t('扩展询问')
          : retry
            ? retry.attempt !== undefined && retry.maxAttempts !== undefined
              ? t('自动重试 {attempt}/{max}', { attempt: retry.attempt, max: retry.maxAttempts })
              : t('自动重试中')
            : isRunning
              ? t('运行中')
              : t('空闲')

  async function toggleYolo(enabled: boolean): Promise<void> {
    if (!activeTab) return
    const key = activeTab.key
    setYoloBusyKeys(current => new Set(current).add(key))
    try {
      await store.setAutomation(key, enabled)
    } finally {
      setYoloBusyKeys(current => { const next = new Set(current); next.delete(key); return next })
    }
  }

  const yoloTooltip = !automation
    ? t('YOLO 关闭：不自动代答；不修改后端权限。')
    : !automation.available
      ? t('YOLO 已选但当前不可用（{reason}）', {
          reason: t(automation.reason === 'unknown-safety' ? '未知安全策略' : '不支持'),
        })
      : automation.effective
        ? t('YOLO 生效中')
        : automation.enabled
          ? t('YOLO 开启：自动单次允许兼容的工具确认；不修改后端权限，也不覆盖明确拒绝。')
          : t('YOLO 关闭：不自动代答；不修改后端权限。')

  return (
    <header className={`titlebar${isMac ? ' mac' : ''}`} data-tab-key={activeTab?.key ?? ''}>
      <AgentTooltipControl tooltip={t(sidebarOpen ? '收起侧栏' : '展开侧栏')}>
        <button
          type="button"
          className="tb-btn tb-icon-button sidebar-toggle"
          aria-label={t(sidebarOpen ? '收起侧栏' : '展开侧栏')}
          aria-expanded={sidebarOpen}
          disabled={readOnly}
          onClick={onToggleSidebar}
        >
          <Icon name="sidebar" />
        </button>
      </AgentTooltipControl>

      <span className="tb-brand">sPi</span>
      <AgentRemoteBadge remoteWindow={remoteWindow} remoteStatus={remoteStatus} />

      <div className="tb-center">
        {activeTab ? (
          <span
            className="tb-name"
            title={t('会话：{name}\n工作目录：{cwd}', {
              name: sessionTitle,
              cwd: formatPath(activeTab.cwd),
            })}
          >
            {sessionTitle}
          </span>
        ) : (
          <span className="tb-name dim">{t('未打开会话')}</span>
        )}
      </div>

      {activeTab && snapshot && (
        <div className="tb-details">
          <AgentTitleSelect
            label={t('模型')}
            text={t('模型：{name}', {
              name:
                selectedModel?.label ||
                snapshot.state.selectedModelKey ||
                t('未选择'),
            })}
            detail={selectedModel?.description || selectedModel?.label}
            className="tb-model"
            value={snapshot.state.selectedModelKey ?? ''}
            disabled={readOnly || !modelsSupported || !activeTab.ui.models.length}
            onChange={e => void store.selectModel(activeTab.key, e.target.value)}
          >
            {!activeTab.ui.models.length && (
              <option value={snapshot.state.selectedModelKey ?? ''}>
                {snapshot.state.selectedModelKey || t('未提供')}
              </option>
            )}
            {activeTab.ui.models.map(m => (
              <option key={m.key} value={m.key}>
                {m.label}
              </option>
            ))}
          </AgentTitleSelect>

          <AgentTitleSelect
            label={t('后端')}
            text={selectedBackend?.label ?? activeTab.agentBackendId}
            detail={backendDetail}
            className="tb-backend"
            value={activeTab.agentBackendId}
            disabled={readOnly || !backendSelectable}
            onChange={e => void store.selectBackend(activeTab.key, e.target.value)}
          >
            {!selectedBackend && <option value={activeTab.agentBackendId}>{activeTab.agentBackendId}</option>}
            {backends.map(backend => (
              <option
                key={backend.agentBackendId}
                value={backend.agentBackendId}
                disabled={backend.availability?.status === 'unavailable' || !backend.profiles.length}
              >
                {backend.label}{backend.availability?.status === 'unavailable' ? ` (${t('不可用')})` : ''}
              </option>
            ))}
          </AgentTitleSelect>

          {snapshot.state.options.map(option => (
            <AgentOptionControl
              key={option.id}
              option={option}
              disabled={
                readOnly ||
                !option.editable ||
                !isHealthyActive || backendSwitching ||
                snapshot.capabilities.optional.options.level !== 'supported' ||
                snapshot.state.compaction.status === 'compacting'
              }
              onChange={value => void store.setOption(activeTab.key, option.id, value)}
            />
          ))}

          <AgentContextUsageControl key={activeTab.key} tab={activeTab} store={store} readOnly={readOnly || backendSwitching} />

          <label
            className={`tb-yolo${automation?.enabled ? ' enabled' : ''}${automation?.enabled && !automation.effective ? ' inactive' : ''}`}
            data-automation-enabled={String(Boolean(automation?.enabled))}
            data-automation-available={String(Boolean(automation?.available))}
            data-automation-effective={String(Boolean(automation?.effective))}
            title={yoloTooltip}
          >
            <input
              type="checkbox"
              role="switch"
              aria-label="YOLO"
              data-control="yolo"
              checked={automation?.enabled ?? false}
              disabled={readOnly || !automation?.available || yoloBusy || !isHealthyActive || backendSwitching}
              onChange={e => void toggleYolo(e.target.checked)}
            />
            <span>
              YOLO
              {automation?.enabled && !automation.effective ? ` (${t('不可用')})` : ''}
            </span>
          </label>

          <span
            className={`tb-field tb-status${waitingApproval || waitingFeedback ? ' waiting' : isRunning ? ' running' : ''}`}
          >
            {statusText}
          </span>
        </div>
      )}

      {activeTab && (
        <button
          type="button"
          className="tb-btn tb-close-session"
          title={t('关闭当前会话')}
          disabled={readOnly || activeTab.healthMode === 'recovering' || backendSwitching}
          onClick={() => {
            const pendingCount = snapshot?.queue.items.length ?? 0
            if (
              !pendingCount ||
              typeof window === 'undefined' ||
              window.confirm(
                t('关闭会话将丢弃 {count} 条待执行消息，确定关闭？', { count: pendingCount })
              )
            ) {
              void store.closeTab(activeTab.key)
            }
          }}
        >
          {t('关闭')}
        </button>
      )}

      {updates && <AgentUpdateNotice updates={updates} onOpen={onOpenSettings} />}
      <AgentTooltipControl tooltip={t('设置')}>
        <button
          type="button"
          className="tb-btn tb-icon-button app-settings-button"
          aria-label={t('设置')}
          aria-haspopup="dialog"
          onClick={onOpenSettings}
        >
          <Icon name="settings" />
        </button>
      </AgentTooltipControl>
    </header>
  )
}

function AgentOptionControl({
  option,
  disabled,
  onChange,
}: {
  option: AgentOptionDescriptor
  disabled: boolean
  onChange: (value: string | boolean) => void
}): React.JSX.Element {
  const t = useAgentT()
  const [textDraft, setTextDraft] = useState(option.kind === 'text' ? option.value ?? '' : '')

  useEffect(() => {
    if (option.kind === 'text') setTextDraft(option.value ?? '')
  }, [option])

  if (option.kind === 'unknown') {
    return (
      <span
        className="tb-field tb-option-unknown"
        data-option-id={option.id}
        data-option-kind="unknown"
        title={option.unavailableReason ?? t('未知选项（只读）')}
      >
        {option.label}: {option.displayValue ?? t('未知')}
      </span>
    )
  }

  if (option.kind === 'choice') {
    const selectedLabel =
      option.choices.find(c => c.id === option.value)?.label ?? option.value ?? t('未选择')
    return (
      <AgentTitleSelect
        label={option.label}
        text={`${option.label}: ${selectedLabel}`}
        detail={option.unavailableReason ?? option.description}
        className="tb-thinking"
        value={option.value ?? ''}
        disabled={disabled || !option.choices.length}
        onChange={e => onChange(e.target.value)}
      >
        {option.choices.map(c => (
          <option key={c.id} value={c.id}>
            {c.label}
          </option>
        ))}
      </AgentTitleSelect>
    )
  }

  if (option.kind === 'boolean') {
    return (
      <label
        className="tb-yolo"
        data-option-id={option.id}
        data-option-kind="boolean"
        title={option.unavailableReason ?? option.description}
      >
        <input
          type="checkbox"
          checked={Boolean(option.value)}
          disabled={disabled}
          onChange={e => onChange(e.target.checked)}
        />
        <span>{option.label}</span>
      </label>
    )
  }

  return (
    <span
      className="agent-text-option"
      data-option-id={option.id}
      data-option-kind="text"
      title={option.unavailableReason ?? option.description}
    >
      <input
        type="text"
        aria-label={option.label}
        value={textDraft}
        disabled={disabled}
        onChange={e => setTextDraft(e.target.value)}
      />
      <button
        type="button"
        disabled={disabled || textDraft === (option.value ?? '')}
        onClick={() => onChange(textDraft)}
      >
        {t('应用')}
      </button>
    </span>
  )
}

function AgentContextUsageControl({
  tab,
  store,
  readOnly,
}: {
  tab: AgentTabState
  store: AgentStore
  readOnly: boolean
}): React.JSX.Element {
  const t = useAgentT()
  const [busy, setBusy] = useState(false)
  const [menu, setMenu] = useState<AgentMenuPosition | null>(null)
  const [dialog, setDialog] = useState(false)
  const closeMenu = useCallback(() => setMenu(null), [])

  const snapshot = tab.snapshot!
  const usage = tab.ui.contextUsage ?? snapshot.state.contextUsage ?? null
  const compactionSupported = canRequestAgentCapability(snapshot.capabilities.optional.compaction)
  const safetyUnknown = snapshot.capabilities.safety.preExecutionGate.level === 'unknown'
  const waitingInteraction = snapshot.interactions.length > 0
  const unavailable =
    !compactionSupported ||
    readOnly ||
    safetyUnknown ||
    tab.healthMode !== 'active' ||
    !snapshot.state.ready ||
    snapshot.state.transport.status !== 'healthy' ||
    snapshot.state.execution !== 'idle' ||
    snapshot.state.compaction.status === 'compacting' ||
    tab.ui.submitting ||
    waitingInteraction ||
    snapshot.queue.items.length > 0
  const disabled = unavailable || busy

  const percent = usage?.percent
  const label =
    percent === null || percent === undefined ? '—%' : `${Math.round(percent * 10) / 10}%`
  const title =
    t('Context 用量：{used} / {max} tokens（估算）', {
      used: typeof usage?.tokens === 'number' ? usage.tokens.toLocaleString() : t('未知'),
      max:
        typeof usage?.contextWindow === 'number' && usage.contextWindow > 0
          ? usage.contextWindow.toLocaleString()
          : t('未知'),
    }) +
    '\n' +
    t('左键：压缩上下文；右键：输入压缩指令。压缩可能产生模型请求。')

  async function compact(instructions?: string): Promise<void> {
    if (disabled) return
    setBusy(true)
    try {
      await store.triggerCompact(tab.key, instructions)
    } catch {
      // Error displayed in tab health/operation notice.
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <span className="tb-context-wrap" title={title}>
        <button
          type="button"
          className={`tb-context${busy || snapshot.state.compaction.status === 'compacting' ? ' compacting' : ''}`}
          data-control="context"
          data-context-percent={percent ?? ''}
          aria-label={title}
          aria-busy={busy || snapshot.state.compaction.status === 'compacting'}
          disabled={disabled}
          onClick={() => void compact()}
          onContextMenu={event => {
            event.preventDefault()
            if (!disabled) setMenu(agentMenuPosition(event))
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle className="context-track" cx="12" cy="12" r="9" />
            <circle
              className="context-fill"
              cx="12"
              cy="12"
              r="9"
              pathLength="100"
              strokeDasharray={
                typeof percent === 'number'
                  ? `${Math.max(0, Math.min(100, percent))} 100`
                  : '3 5'
              }
              transform="rotate(-90 12 12)"
            />
          </svg>
          <span>{busy || snapshot.state.compaction.status === 'compacting' ? '…' : label}</span>
        </button>
      </span>
      {menu && (
        <AgentContextMenu
          position={menu}
          onClose={closeMenu}
          items={[
            {
              label: t('输入压缩指令…'),
              disabled,
              action: () => setDialog(true),
            },
          ]}
        />
      )}
      {dialog && (
        <AgentCompactionDialog
          disabled={disabled}
          onClose={() => setDialog(false)}
          onConfirm={instructions => {
            setDialog(false)
            void compact(instructions)
          }}
        />
      )}
    </>
  )
}

function AgentCompactionDialog({
  disabled,
  onClose,
  onConfirm,
}: {
  disabled: boolean
  onClose(): void
  onConfirm(instructions: string): void
}): React.JSX.Element | null {
  const t = useAgentT()
  const ref = useRef<HTMLDialogElement>(null)
  const [instructions, setInstructions] = useState('')
  useEffect(() => {
    const dialog = ref.current
    if (dialog && typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal()
  }, [])
  if (typeof document === 'undefined') return null
  return createPortal(
    <dialog
      ref={ref}
      className="session-action-dialog compaction-dialog"
      aria-labelledby="agent-compaction-heading"
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
    >
      <form
        onSubmit={event => {
          event.preventDefault()
          if (!disabled) onConfirm(instructions)
        }}
      >
        <h2 id="agent-compaction-heading">{t('压缩上下文')}</h2>
        <label htmlFor="agent-compaction-instructions">{t('压缩指令（可选）')}</label>
        <textarea
          id="agent-compaction-instructions"
          autoFocus
          rows={5}
          maxLength={MAX_COMPACTION_INSTRUCTION_LENGTH}
          value={instructions}
          onChange={event => setInstructions(event.target.value)}
          placeholder={t('例如：保留当前任务、关键决策和未完成事项。')}
        />
        <p>
          {t(
            '确认后执行 /compact [instruction]。留空则使用默认压缩；可能产生模型请求。不会发送为普通聊天消息。'
          )}
        </p>
        <div className="session-action-buttons">
          <button type="button" onClick={onClose}>
            {t('取消')}
          </button>
          <button type="submit" disabled={disabled}>
            {t('确定压缩')}
          </button>
        </div>
      </form>
    </dialog>,
    document.body
  )
}
