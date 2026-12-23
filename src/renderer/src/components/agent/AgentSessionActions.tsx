import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { AgentSessionTarget } from '../../../../shared/agent/api'
import { AGENT_HISTORY_FORGET_SCOPE, AGENT_HISTORY_PERMANENT_DELETE_SCOPE, type AgentPersistentReference } from '../../../../shared/agent/types'
import type { AgentStore, AgentTabState } from '../../agentStore'
import { localizeAgentError, useAgentLanguage, useAgentT } from './agentI18n'
import { AgentContextMenu, agentMenuPosition, type AgentMenuPosition } from './AgentIcons'
import { AgentRecoveryDialog } from './AgentSessionHealthBanner'

import type { AgentExtendedApi } from './agentContracts'

export interface AgentActionTarget {
  tab?: AgentTabState
  reference?: AgentPersistentReference
  cwd: string
  label: string
}

interface ActionsContextValue {
  rename(target: AgentActionTarget): void
  menu(event: React.MouseEvent<HTMLElement>, target: AgentActionTarget): void
  menuMulti(event: React.MouseEvent<HTMLElement>, targets: AgentActionTarget[]): void
}

const Context = createContext<ActionsContextValue>({
  rename() {},
  menu() {},
  menuMulti() {},
})

export function useAgentSessionActions(): ActionsContextValue {
  return useContext(Context)
}

export function AgentSessionActionsProvider({
  store,
  api,
  readOnly,
  onCatalogMutated,
  children,
}: {
  store: AgentStore
  api: AgentExtendedApi
  readOnly: boolean
  onCatalogMutated?: () => void
  children: ReactNode
}): React.JSX.Element {
  const t = useAgentT()
  const [menu, setMenu] = useState<{
    position: AgentMenuPosition
    target: AgentActionTarget
    targets?: AgentActionTarget[]
  } | null>(null)
  const [dialog, setDialog] = useState<{
    mode: 'rename' | 'delete'
    targets: AgentActionTarget[]
    ai?: boolean
    key: number
  } | null>(null)
  const [recoverKey, setRecoverKey] = useState<string | null>(null)
  const recoveryTab = recoverKey ? store.getState().tabs[recoverKey] : undefined
  const nextKey = useRef(0)
  const closeMenu = useCallback(() => setMenu(null), [])

  const rename = useCallback((target: AgentActionTarget) => {
    setDialog({ mode: 'rename', targets: [target], key: ++nextKey.current })
  }, [])

  const multiTargets = menu?.targets && menu.targets.length > 1 ? menu.targets : null
  const liveTab = menu?.target.tab
  const liveBinding = liveTab?.binding

  const menuItems = menu
    ? multiTargets
      ? [
          {
            label: t('删除 {count} 个会话', { count: multiTargets.length }),
            danger: true,
            disabled: readOnly || multiTargets.some(item => !item.reference),
            action: () =>
              setDialog({ mode: 'delete', targets: multiTargets, key: ++nextKey.current }),
          },
        ]
      : [
          {
            label: t('重命名会话'),
            disabled: readOnly || (!liveBinding && !menu.target.reference),
            action: () => rename(menu.target),
          },
          {
            label: t('AI 生成名称'),
            disabled: readOnly || (!liveBinding && !menu.target.reference),
            action: () =>
              setDialog({ mode: 'rename', targets: [menu.target], ai: true, key: ++nextKey.current }),
          },
          {
            label: t('删除会话'),
            danger: true,
            disabled: readOnly || !menu.target.reference,
            action: () =>
              setDialog({ mode: 'delete', targets: [menu.target], key: ++nextKey.current }),
          },
          ...(liveTab && liveBinding
            ? [
                {
                  label: t('检查连接'),
                  disabled: liveTab.healthMode === 'recovering',
                  action: () => void store.checkHealth(liveTab.key),
                },
                {
                  label: t('恢复会话'),
                  danger: true,
                  disabled:
                    readOnly ||
                    liveTab.healthMode === 'recovering' ||
                    liveTab.ui.submitting,
                  action: () => setRecoverKey(liveTab.key),
                },
              ]
            : []),
        ]
    : []

  return (
    <Context.Provider
      value={{
        rename,
        menu: (event, target) => {
          event.preventDefault()
          event.stopPropagation()
          setMenu({ position: agentMenuPosition(event), target })
        },
        menuMulti: (event, targets) => {
          event.preventDefault()
          event.stopPropagation()
          setMenu({ position: agentMenuPosition(event), target: targets[0], targets })
        },
      }}
    >
      {children}
      {menu && (
        <AgentContextMenu position={menu.position} onClose={closeMenu} items={menuItems} />
      )}
      {recoveryTab && <AgentRecoveryDialog key={recoveryTab.key} tab={recoveryTab} store={store} readOnly={readOnly} onClose={() => setRecoverKey(null)} />}
      {dialog && (
        <AgentSessionActionDialog
          key={dialog.key}
          store={store}
          api={api}
          mode={dialog.mode}
          targets={dialog.targets}
          autoGenerate={dialog.ai}
          onClose={() => setDialog(null)}
          onDone={onCatalogMutated}
        />
      )}
    </Context.Provider>
  )
}

interface PendingCleanupEntry {
  key: string
  cleanupId: string
  label: string
}

function refKey(ref: AgentActionTarget['reference']): string {
  return ref ? JSON.stringify([ref.agentBackendId, ref.profileId, ref.locator]) : ''
}

export function AgentSessionActionDialog({
  store,
  api,
  targets,
  mode,
  autoGenerate,
  onClose,
  onDone,
}: {
  store: AgentStore
  api: AgentExtendedApi
  targets: AgentActionTarget[]
  mode: 'rename' | 'delete'
  autoGenerate?: boolean
  onClose: () => void
  onDone?: () => void
}): React.JSX.Element | null {
  const t = useAgentT()
  const language = useAgentLanguage()
  const target = targets[0]
  const multi = targets.length > 1
  const backends = store.getState().backends
  const forgetBackends = new Set<string>()
  const permanentBackends = new Set<string>()
  let trashes = false
  for (const item of targets) {
    if (!item.reference) continue
    const backend = backends.find(b => b.agentBackendId === item.reference!.agentBackendId)
    const scope = backend?.capabilities.optional.historyDelete.scope
    if (scope?.includes(AGENT_HISTORY_FORGET_SCOPE)) forgetBackends.add(backend!.label)
    else if (scope?.includes(AGENT_HISTORY_PERMANENT_DELETE_SCOPE)) permanentBackends.add(backend!.label)
    else trashes = true
  }
  const ref = useRef<HTMLDialogElement>(null)
  const alive = useRef(true)
  const [name, setName] = useState(target.label.slice(0, 120))
  const [errorText, setErrorText] = useState('')
  const [busy, setBusy] = useState(false)
  const [trashedKeys, setTrashedKeys] = useState<string[]>([])
  const [pendingCleanups, setPendingCleanups] = useState<PendingCleanupEntry[]>([])
  const [pendingNoticeWithoutId, setPendingNoticeWithoutId] = useState(false)

  useEffect(() => {
    alive.current = true
    const dialog = ref.current
    if (dialog && typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal()
    return () => {
      alive.current = false
    }
  }, [])

  async function generate(): Promise<void> {
    setBusy(true)
    setErrorText('')
    try {
      let sessionTarget: AgentSessionTarget | undefined = target.tab?.binding
        ? {
            sessionId: target.tab.binding.sessionId,
            generation: target.tab.binding.generation,
          }
        : undefined
      if (!sessionTarget && target.reference) {
        const opened = await store.openSession(
          {
            agentBackendId: target.reference.agentBackendId,
            profileId: target.reference.profileId,
            cwd: target.cwd,
            reference: target.reference,
          },
          false
        )
        if (opened?.binding) {
          sessionTarget = {
            sessionId: opened.binding.sessionId,
            generation: opened.binding.generation,
          }
        }
      }
      if (!sessionTarget) {
        setErrorText(localizeAgentError({ kind: 'operation', code: 'unavailable' }, language))
        return
      }
      const res = await api.suggestName({ target: sessionTarget, language })
      if (!alive.current) return
      if (!res.ok) {
        setErrorText(localizeAgentError({ kind: 'operation', code: res.error.code }, language))
        return
      }
      setName(res.value)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  useEffect(() => {
    if (autoGenerate) void generate()
  }, [])

  async function retryCleanup(entry: PendingCleanupEntry): Promise<void> {
    setBusy(true)
    setErrorText('')
    try {
      const status = await store.retryPendingCleanup(entry.cleanupId)
      if (!alive.current) return
      if (status === 'complete') {
        const remaining = pendingCleanups.filter(p => p.cleanupId !== entry.cleanupId)
        setPendingCleanups(remaining)
        if (remaining.length === 0 && !pendingNoticeWithoutId) {
          onDone?.()
          onClose()
        }
        return
      }
      if (status === 'failed') {
        setErrorText(
          t('历史记录已从磁盘删除，但清理快捷引用失败，可在状态恢复后重试。')
        )
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function save(): Promise<void> {
    setBusy(true)
    setErrorText('')
    try {
      if (mode === 'delete') {
        const trashed = new Set(trashedKeys)
        const nextPending = [...pendingCleanups]
        let sawPendingWithoutId = pendingNoticeWithoutId
        const failed: string[] = []
        for (const item of targets) {
          if (!item.reference) continue
          const key = refKey(item.reference)
          // Never re-trash sessions whose history file was already moved to trash.
          if (trashed.has(key)) continue
          const res = await api.historyDelete(item.reference)
          if (!res.ok) {
            failed.push(
              `${item.label || item.cwd}: ${localizeAgentError(store.operationFailure(res.error), language)}`
            )
            continue
          }
          trashed.add(key)
          if (res.value.cleanup === 'pending') {
            if (res.value.cleanupId) {
              const entry: PendingCleanupEntry = {
                key,
                cleanupId: res.value.cleanupId,
                label: item.label || item.cwd,
              }
              nextPending.push(entry)
              store.recordPendingCleanup({
                cleanupId: res.value.cleanupId,
                reference: res.value.reference,
                label: entry.label,
              })
            } else {
              sawPendingWithoutId = true
            }
          }
        }
        if (alive.current) {
          setTrashedKeys([...trashed])
          setPendingCleanups(nextPending)
          setPendingNoticeWithoutId(sawPendingWithoutId)
        }
        if (failed.length && alive.current) {
          setErrorText(
            failed.slice(0, 3).join('；') +
              (failed.length > 3 ? ` (+${failed.length - 3})` : '')
          )
          setBusy(false)
          return
        }
        if (nextPending.length > 0 || sawPendingWithoutId) {
          onDone?.()
          if (alive.current) setBusy(false)
          return
        }
      } else {
        const trimmed = name.trim()
        if (target.tab?.binding) {
          const ok = await store.renameLiveSession(target.tab.key, trimmed)
          if (!ok && alive.current) {
            setErrorText(localizeAgentError({ kind: 'operation', code: 'unavailable' }, language))
            setBusy(false)
            return
          }
        } else if (target.reference) {
          const res = await api.historyRename({ reference: target.reference, name: trimmed })
          if (!res.ok && alive.current) {
            setErrorText(localizeAgentError(store.operationFailure(res.error), language))
            setBusy(false)
            return
          }
        }
      }
      onDone?.()
      onClose()
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  if (typeof document === 'undefined') return null
  return createPortal(
    <dialog
      ref={ref}
      className="session-action-dialog"
      aria-labelledby="agent-session-action-heading"
      onCancel={event => {
        event.preventDefault()
        if (!busy) onClose()
      }}
    >
      <form
        onSubmit={event => {
          event.preventDefault()
          void save()
        }}
      >
        <h2 id="agent-session-action-heading">
          {t(mode === 'delete' ? '删除会话' : '重命名会话')}
        </h2>
        {mode === 'rename' ? (
          <>
            <label>
              {t('会话名称')}
              <input
                autoFocus
                maxLength={120}
                value={name}
                disabled={busy}
                onChange={event => setName(event.target.value)}
              />
            </label>
            <p>
              {t(
                'AI 命名使用该会话当前模型和对话摘要，产生一次模型请求，不执行工具、不写入聊天；生成后可修改再保存。历史会话会先打开。'
              )}
            </p>
            <button type="button" disabled={busy} onClick={() => void generate()}>
              {t(busy ? '处理中…' : 'AI 生成名称')}
            </button>
          </>
        ) : (
          <>
            {multi ? (
              <>
                <p>{t('确定删除 {count} 个会话？', { count: targets.length })}</p>
                <ul className="session-delete-list">
                  {targets.slice(0, 5).map((item, i) => (
                    <li key={item.reference?.locator ?? item.tab?.key ?? i}>
                      {item.label || t('(无标题)')}
                    </li>
                  ))}
                  {targets.length > 5 && (
                    <li>{t('… 等 {count} 个会话', { count: targets.length })}</li>
                  )}
                </ul>
              </>
            ) : (
              <p>{t('确定删除会话“{name}”？', { name: target.label || t('(无标题)') })}</p>
            )}
            {trashes && (
              <p>
                {t(
                  '会话历史将移入系统回收站；正在运行的 Pi 和终端会关闭，草稿及待发送消息将丢弃。项目文件不会删除。'
                )}
              </p>
            )}
            {[...forgetBackends].map(backend => (
              <p key={backend} data-delete-scope="forget">
                {t(
                  '{backend} 会话只从 sPi 中移除（标签页、固定和布局记录），正在运行的任务会停止，草稿及待发送消息将丢弃；{backend} 自己保存的聊天记录不会删除。',
                  { backend }
                )}
              </p>
            ))}
            {[...permanentBackends].map(backend => (
              <p key={backend} data-delete-scope="permanent">
                {t(
                  '{backend} 会话将被永久删除，不经过回收站，无法恢复；正在运行的任务会停止，草稿及待发送消息将丢弃。项目文件不会删除。',
                  { backend }
                )}
              </p>
            ))}
          </>
        )}
        {(pendingCleanups.length > 0 || pendingNoticeWithoutId) && (
          <div className="session-error" role="alert" data-pending-cleanup="true">
            {pendingCleanups.map(entry => (
              <div key={entry.cleanupId} className="pending-cleanup-row">
                <span>
                  {t('清理快捷引用仍未完成（{name}），请重试清理，无需再次移入回收站。', {
                    name: entry.label,
                  })}
                </span>
                <button
                  type="button"
                  data-action="retry-cleanup"
                  data-cleanup-id={entry.cleanupId}
                  disabled={busy}
                  onClick={() => void retryCleanup(entry)}
                >
                  {t('重试清理')}
                </button>
              </div>
            ))}
            {pendingNoticeWithoutId && pendingCleanups.length === 0 && (
              <span>{t('历史记录已从磁盘删除，但清理快捷引用失败，可在状态恢复后重试。')}</span>
            )}
          </div>
        )}
        {errorText && (
          <div className="session-error" role="alert">
            {errorText}
          </div>
        )}
        <div className="session-action-buttons">
          <button type="button" disabled={busy} onClick={onClose}>
            {t(
              mode === 'delete' && (pendingCleanups.length > 0 || pendingNoticeWithoutId)
                ? '关闭'
                : '取消'
            )}
          </button>
          {!(mode === 'delete' && targets.every(item => !item.reference || trashedKeys.includes(refKey(item.reference)))) && (
            <button
              type="submit"
              className={mode === 'delete' ? 'danger' : undefined}
              disabled={busy || (mode === 'rename' && !name.trim())}
            >
              {t(busy ? '处理中…' : mode === 'rename' ? '保存名称' : permanentBackends.size ? '永久删除' : trashes ? '移入回收站' : '从 sPi 移除')}
            </button>
          )}
        </div>
      </form>
    </dialog>,
    document.body
  )
}
