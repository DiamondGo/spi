import type { AgentStore, AgentStoreState, AgentTabState } from '../../agentStore'
import { useAgentPathFormatter, useAgentT } from './agentI18n'
import { useAgentSessionActions } from './AgentSessionActions'

export function AgentSessionTabs({
  state,
  store,
  readOnly,
  onActivate,
  onRenameTab,
  onContextMenuTab,
}: {
  state: AgentStoreState
  store: AgentStore
  readOnly: boolean
  onActivate?: (tab: AgentTabState) => void
  onRenameTab?: (tab: AgentTabState) => void
  onContextMenuTab?: (event: React.MouseEvent<HTMLElement>, tab: AgentTabState) => void
}): React.JSX.Element | null {
  const t = useAgentT()
  const actions = useAgentSessionActions()
  const formatPath = useAgentPathFormatter()
  if (state.tabOrder.length === 0) return null

  return (
    <div className="session-tabs" role="tablist">
      {state.tabOrder.map(key => {
        const tab = state.tabs[key]
        if (!tab) return null
        const snap = tab.snapshot
        const label =
          snap?.state.displayName?.trim() ||
          formatPath(tab.cwd).split(/[/\\]/).filter(Boolean).slice(-2).join('/') ||
          tab.cwd
        const transport = snap?.state.transport.status
        const stalled = Boolean(snap?.state.transport.stalled)
        const hasWarning =
          tab.unavailableReason !== undefined ||
          tab.healthMode !== 'active' ||
          (transport !== undefined && transport !== 'healthy' && transport !== 'connecting') ||
          stalled ||
          (tab.synchronization.status === 'resync-required' &&
            tab.synchronization.reason !== 'initializing')
        const isRunning = Boolean(snap && snap.state.execution !== 'idle')
        const isActive = state.activeTabKey === key

        return (
          <div
            key={key}
            role="tab"
            aria-selected={isActive}
            data-tab-key={key}
            data-session-id={tab.sessionId}
            data-backend-id={tab.agentBackendId}
            data-profile-id={tab.profileId}
            data-generation={tab.binding?.generation ?? ''}
            className={`session-tab ${isActive ? 'active' : ''}`}
            title={
              snap?.state.displayName
                ? `${label}\n${formatPath(tab.cwd)}`
                : formatPath(tab.cwd)
            }
            onContextMenu={event => {
              if (onContextMenuTab) onContextMenuTab(event, tab)
              else actions.menu(event, { tab, reference: tab.binding?.identity.reference ?? tab.restoreReference, cwd: tab.cwd, label })
            }}
            onClick={() => {
              store.setActiveTab(key)
              onActivate?.(tab)
            }}
          >
            <span
              className={`state-dot ${hasWarning ? 'warning' : isRunning ? 'running' : ''}`}
              title={
                stalled
                  ? t(
                      'Pi RPC 正常，但任务已超过两分钟没有新事件。可能在等待网络或工具；不会自动重启。'
                    )
                  : undefined
              }
            />
            <span
              className="session-tab-label"
              onDoubleClick={event => {
                if (readOnly || !tab.binding) return
                event.stopPropagation()
                onRenameTab?.(tab)
              }}
            >
              {label}
            </span>
            {!readOnly && (
              <button
                type="button"
                className="session-tab-close"
                disabled={tab.healthMode === 'recovering' || tab.ui.backendSwitching}
                onClick={e => {
                  e.stopPropagation()
                  const pendingCount = snap?.queue.items.length ?? 0
                  if (
                    !pendingCount ||
                    typeof window === 'undefined' ||
                    window.confirm(
                      t('关闭会话将丢弃 {count} 条待执行消息，确定关闭？', {
                        count: pendingCount,
                      })
                    )
                  ) {
                    void store.closeTab(key)
                  }
                }}
                title={t('关闭会话')}
                aria-label={t('关闭会话')}
              >
                ×
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}
