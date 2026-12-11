import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentHistoryRow } from '../../../../shared/agent/api'
import type { AgentPersistentReference } from '../../../../shared/agent/types'
import {
  samePersistentReference,
  type AgentStore,
  type AgentStoreState,
  type AgentTabState,
} from '../../agentStore'
import { shortenHome, sidebarSplit, splitAtPointer } from '../../pathFormat'
import type { AgentExtendedApi, AgentFsPort } from './agentContracts'
import {
  AgentHomeDirectoryContext,
  localizeAgentError,
  useAgentLanguage,
  useAgentPathFormatter,
  useAgentT,
} from './agentI18n'
import { AgentTooltipControl, Icon } from './AgentIcons'
import { useAgentSessionActions, type AgentActionTarget } from './AgentSessionActions'

export interface MergedSessionRow {
  rowKey: string
  reference?: AgentPersistentReference
  liveTab?: AgentTabState
  cwd: string
  label: string
  updatedAt?: number
}

function isImeComposing(e: React.KeyboardEvent): boolean {
  return Boolean((e.nativeEvent as KeyboardEvent & { isComposing?: boolean }).isComposing) || e.keyCode === 229
}

/**
 * A row backed by a live binding just activates its tab. A tab detached from its host (closed
 * elsewhere and kept only for its unsent draft) is reopened from its reference with the draft
 * migrated, instead of being a dead end. If that fails the tab is still shown so the draft stays reachable.
 */
export async function openSessionRow(
  store: Pick<AgentStore, 'setActiveTab' | 'openHistoryEntry' | 'reopenDetachedTab'>,
  row: Pick<MergedSessionRow, 'liveTab' | 'reference'>,
  cwd: string
): Promise<void> {
  const tab = row.liveTab
  if (tab) {
    if (!tab.binding && tab.restoreReference && !tab.unavailableItemId) {
      const reopened = await store.reopenDetachedTab(tab.key)
      if (reopened) return
    }
    store.setActiveTab(tab.key)
    return
  }
  if (row.reference) await store.openHistoryEntry(row.reference, cwd)
}

function rowReferenceKey(ref: AgentPersistentReference): string {
  return JSON.stringify([ref.agentBackendId, ref.profileId, ref.locator])
}

function mergeRows(
  historyRows: readonly AgentHistoryRow[],
  tabs: Record<string, AgentTabState>,
  tabOrder: readonly string[],
  filterCwd?: string
): MergedSessionRow[] {
  const result: MergedSessionRow[] = []
  const matchedTabs = new Set<string>()

  for (const row of historyRows) {
    const liveTab = Object.values(tabs).find(tab =>
      samePersistentReference(tab.binding?.identity.reference ?? tab.restoreReference, row.reference)
    )
    if (liveTab) matchedTabs.add(liveTab.key)
    const label = liveTab?.snapshot?.state.displayName?.trim() || row.label || ''
    result.push({
      rowKey: rowReferenceKey(row.reference),
      reference: row.reference,
      liveTab,
      cwd: liveTab?.cwd ?? row.cwd ?? filterCwd ?? '',
      label,
      updatedAt: row.updatedAt,
    })
  }

  for (const key of tabOrder) {
    if (matchedTabs.has(key)) continue
    const tab = tabs[key]
    if (!tab) continue
    if (filterCwd && tab.cwd !== filterCwd) continue
    const ref = tab.binding?.identity.reference ?? tab.restoreReference
    result.push({
      rowKey: `tab:${tab.key}`,
      reference: ref,
      liveTab: tab,
      cwd: tab.cwd,
      label: tab.snapshot?.state.displayName?.trim() || '',
    })
  }
  return result
}

export function AgentSidebar({
  state,
  store,
  api,
  fs,
  homeDir,
  readOnly,
  onPersistLayout,
}: {
  state: AgentStoreState
  store: AgentStore
  api: AgentExtendedApi
  fs: AgentFsPort
  homeDir: string
  readOnly: boolean
  onPersistLayout: () => void
}): React.JSX.Element {
  const t = useAgentT()
  const [selectedBackendId, setSelectedBackendId] = useState<string>('')
  const [selectedProfileId, setSelectedProfileId] = useState<string>('')
  const [dirCountByPath, setDirCountByPath] = useState<Record<string, number>>({})

  useEffect(() => {
    if (!state.backends.length) return
    const current = state.backends.find(b => b.agentBackendId === selectedBackendId)
    const chosen = current ?? state.backends.find(b => b.availability?.status !== 'unavailable') ?? state.backends[0]
    if (!chosen) return
    if (chosen.agentBackendId !== selectedBackendId) {
      setSelectedBackendId(chosen.agentBackendId)
    }
    if (!chosen.profiles.some(p => p.id === selectedProfileId)) {
      setSelectedProfileId(chosen.profiles[0]?.id ?? '')
    }
  }, [state.backends, selectedBackendId, selectedProfileId])

  const activeBackend = state.backends.find(b => b.agentBackendId === selectedBackendId)

  async function handleSelectDir(dir: string): Promise<void> {
    store.setSelectedDir(dir)
    try {
      const rows = await api.historyList({ cwd: dir })
      if (rows.ok) {
        setDirCountByPath(prev => ({ ...prev, [dir]: rows.value.length }))
      }
    } catch {
      // Ignore passive dir count read error.
    }
    onPersistLayout()
  }

  return (
    <aside className="sidebar" data-sidebar-mode={state.viewMode}>
      <div className="sidebar-mode-toggle">
        <AgentTooltipControl tooltip={t('目录 · 按工作目录浏览会话')}>
          <button
            type="button"
            className={`sidebar-icon-button${state.viewMode === 'dir' ? ' active' : ''}`}
            aria-label={t('目录')}
            aria-pressed={state.viewMode === 'dir'}
            onClick={() => {
              store.setViewMode('dir')
              onPersistLayout()
            }}
          >
            <Icon name="folder" />
          </button>
        </AgentTooltipControl>
        <AgentTooltipControl tooltip={t('近期 · 浏览最近使用的会话')}>
          <button
            type="button"
            className={`sidebar-icon-button${state.viewMode === 'recent' ? ' active' : ''}`}
            aria-label={t('近期')}
            aria-pressed={state.viewMode === 'recent'}
            onClick={() => {
              store.setViewMode('recent')
              onPersistLayout()
            }}
          >
            <Icon name="history" />
          </button>
        </AgentTooltipControl>
      </div>

      {state.backends.length > 0 && (
        <div className="agent-backend-picker">
          <label>
            <span>{t('后端')}</span>
            <select
              aria-label={t('后端')}
              data-control="backend"
              value={selectedBackendId}
              onChange={e => {
                const nextId = e.target.value
                setSelectedBackendId(nextId)
                const nextBackend = state.backends.find(b => b.agentBackendId === nextId)
                setSelectedProfileId(nextBackend?.profiles[0]?.id ?? '')
              }}
            >
              {state.backends.map(b => (
                <option key={b.agentBackendId} value={b.agentBackendId}>
                  {b.label}
                  {b.availability?.status === 'unavailable' ? ` (${t('不可用')})` : ''}
                </option>
              ))}
            </select>
          </label>
          {activeBackend && activeBackend.profiles.length > 0 && (
            <label>
              <span>{t('配置')}</span>
              <select
                aria-label={t('配置')}
                data-control="profile"
                value={selectedProfileId}
                onChange={e => setSelectedProfileId(e.target.value)}
              >
                {activeBackend.profiles.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {state.viewMode === 'dir' ? (
        <AgentSidebarSplit
          value={state.sidebarSplit}
          onChange={val => store.setSidebarSplit(val)}
          onCommit={onPersistLayout}
        >
          <div className="sidebar-section">
            <AgentDirectoryTree
              homeDir={homeDir}
              selected={state.selectedDir}
              fs={fs}
              countByDir={dirCountByPath}
              onSelect={dir => void handleSelectDir(dir)}
            />
          </div>
          <div className="sidebar-section session-pane">
            <AgentSessionList
              dir={state.selectedDir}
              homeDir={homeDir}
              state={state}
              store={store}
              api={api}
              fs={fs}
              readOnly={readOnly}
              backendId={selectedBackendId}
              profileId={selectedProfileId}
              backendAvailable={activeBackend?.availability?.status !== 'unavailable'}
              onSelectDir={dir => void handleSelectDir(dir)}
            />
          </div>
        </AgentSidebarSplit>
      ) : (
        <div className="sidebar-section">
          <AgentRecentSessions
            state={state}
            store={store}
            api={api}
            homeDir={homeDir}
            readOnly={readOnly}
          />
        </div>
      )}
    </aside>
  )
}

/**
 * `onChange` is the live, cheap update (every pointer move keeps the UI following the cursor);
 * `onCommit` persists the layout once, when a drag/keyboard/double-click adjustment is finished.
 */
function AgentSidebarSplit({
  value,
  onChange,
  onCommit,
  children,
}: {
  value: number
  onChange(value: number): void
  onCommit(): void
  children: [React.ReactNode, React.ReactNode]
}): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const t = useAgentT()
  const ratio = sidebarSplit(value)
  return (
    <div
      className="sidebar-split"
      ref={host}
      style={{
        gridTemplateRows: `minmax(min(80px, 40%), ${ratio}fr) 7px minmax(min(90px, 40%), ${1 - ratio}fr)`,
      }}
    >
      {children[0]}
      <div
        className="sidebar-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('调整目录与会话列表高度')}
        aria-valuemin={10}
        aria-valuemax={90}
        aria-valuenow={Math.round(ratio * 100)}
        tabIndex={0}
        onPointerDown={e => {
          if (e.button !== 0) return
          e.preventDefault()
          e.currentTarget.focus()
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId) || !host.current) return
          const r = host.current.getBoundingClientRect()
          onChange(splitAtPointer(e.clientY, r.top, r.height))
        }}
        onPointerUp={e => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId)
            onCommit()
          }
        }}
        onPointerCancel={e => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId)
            onCommit()
          }
        }}
        onDoubleClick={() => {
          onChange(0.5)
          onCommit()
        }}
        onKeyDown={e => {
          if (['ArrowUp', 'ArrowDown', 'Home'].includes(e.key)) {
            e.preventDefault()
            const next =
              e.key === 'Home'
                ? 0.5
                : sidebarSplit(
                    ratio + (e.key === 'ArrowUp' ? -1 : 1) * (e.shiftKey ? 0.1 : 0.02)
                  )
            const r = host.current?.getBoundingClientRect()
            onChange(r ? splitAtPointer(r.top + next * r.height, r.top, r.height) : next)
            onCommit()
          }
        }}
      />
      {children[1]}
    </div>
  )
}

function AgentDirectoryTree({
  homeDir,
  selected,
  fs,
  countByDir,
  onSelect,
}: {
  homeDir: string
  selected: string | null
  fs: AgentFsPort
  countByDir: Record<string, number>
  onSelect: (dir: string) => void
}): React.JSX.Element {
  const t = useAgentT()
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [children, setChildren] = useState<Record<string, string[]>>({})
  const [loading, setLoading] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (homeDir) {
      setExpanded(e => ({ ...e, [homeDir]: true }))
      void loadChildren(homeDir)
    }
  }, [homeDir])

  async function loadChildren(dirPath: string, force = false): Promise<void> {
    if (!force && children[dirPath]) return
    setLoading(l => ({ ...l, [dirPath]: true }))
    try {
      const dirs = await fs.listDirs(dirPath)
      setChildren(c => ({ ...c, [dirPath]: [...dirs].sort() }))
    } catch {
      setChildren(c => ({ ...c, [dirPath]: [] }))
    } finally {
      setLoading(l => ({ ...l, [dirPath]: false }))
    }
  }

  async function toggle(dirPath: string): Promise<void> {
    if (expanded[dirPath]) {
      setExpanded(e => ({ ...e, [dirPath]: false }))
      return
    }
    setExpanded(e => ({ ...e, [dirPath]: true }))
    await loadChildren(dirPath, true)
  }

  function renderChildren(dirPath: string, depth: number): React.ReactNode {
    const dirs = children[dirPath] ?? []
    return dirs.map(name => {
      const childPath = dirPath.endsWith('/') ? `${dirPath}${name}` : `${dirPath}/${name}`
      const count = countByDir[childPath]
      return (
        <div key={childPath}>
          <div
            className={`tree-node ${selected === childPath ? 'selected' : ''}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            title={shortenHome(childPath, homeDir)}
            onClick={() => onSelect(childPath)}
          >
            <AgentTooltipControl
              tooltip={t(
                loading[childPath]
                  ? '正在加载 {name}'
                  : expanded[childPath]
                    ? '收起 {name}'
                    : '展开 {name}',
                { name }
              )}
            >
              <button
                type="button"
                className="tree-arrow"
                aria-label={t(expanded[childPath] ? '收起 {name}' : '展开 {name}', { name })}
                aria-expanded={Boolean(expanded[childPath])}
                aria-busy={Boolean(loading[childPath])}
                disabled={loading[childPath]}
                onClick={e => {
                  e.stopPropagation()
                  void toggle(childPath)
                }}
              >
                <Icon
                  name={
                    loading[childPath]
                      ? 'loading'
                      : expanded[childPath]
                        ? 'chevron-down'
                        : 'chevron-right'
                  }
                />
              </button>
            </AgentTooltipControl>
            <span className="tree-name">{name}</span>
            {count !== undefined && count > 0 && <span className="tree-badge">{count}</span>}
          </div>
          {expanded[childPath] && renderChildren(childPath, depth + 1)}
        </div>
      )
    })
  }

  return (
    <div className="dir-tree">
      {homeDir && (
        <>
          <div
            className={`tree-node ${selected === homeDir ? 'selected' : ''}`}
            style={{ paddingLeft: 8 }}
            title={shortenHome(homeDir, homeDir)}
            onClick={() => onSelect(homeDir)}
          >
            <AgentTooltipControl
              tooltip={t(
                loading[homeDir]
                  ? '正在加载主目录'
                  : expanded[homeDir]
                    ? '收起主目录'
                    : '展开主目录'
              )}
            >
              <button
                type="button"
                className="tree-arrow"
                aria-label={t(expanded[homeDir] ? '收起主目录' : '展开主目录')}
                aria-expanded={Boolean(expanded[homeDir])}
                aria-busy={Boolean(loading[homeDir])}
                disabled={loading[homeDir]}
                onClick={e => {
                  e.stopPropagation()
                  void toggle(homeDir)
                }}
              >
                <Icon
                  name={
                    loading[homeDir]
                      ? 'loading'
                      : expanded[homeDir]
                        ? 'chevron-down'
                        : 'chevron-right'
                  }
                />
              </button>
            </AgentTooltipControl>
            <span className="tree-name">~</span>
            {countByDir[homeDir] !== undefined && countByDir[homeDir] > 0 && (
              <span className="tree-badge">{countByDir[homeDir]}</span>
            )}
          </div>
          {expanded[homeDir] && renderChildren(homeDir, 1)}
        </>
      )}
    </div>
  )
}

function AgentSessionList({
  dir,
  homeDir,
  state,
  store,
  api,
  fs,
  readOnly,
  backendId,
  profileId,
  backendAvailable,
  onSelectDir,
}: {
  dir: string | null
  homeDir: string
  state: AgentStoreState
  store: AgentStore
  api: AgentExtendedApi
  fs: AgentFsPort
  readOnly: boolean
  backendId: string
  profileId: string
  backendAvailable: boolean
  onSelectDir: (dir: string) => void
}): React.JSX.Element {
  const t = useAgentT()
  const language = useAgentLanguage()
  const formatPath = useAgentPathFormatter()
  const home = useContext(AgentHomeDirectoryContext) || homeDir
  const actions = useAgentSessionActions()
  const [historyRows, setHistoryRows] = useState<readonly AgentHistoryRow[]>([])
  const [errorText, setErrorText] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [jumpError, setJumpError] = useState<string | null>(null)
  const ticketRef = useRef(0)

  const refresh = useCallback(async () => {
    const ticket = ++ticketRef.current
    if (!dir) {
      setHistoryRows([])
      return
    }
    const res = await api.historyList({ cwd: dir })
    if (ticket !== ticketRef.current) return
    if (!res.ok) {
      setErrorText(localizeAgentError({ kind: 'operation', code: res.error.code }, language))
      return
    }
    setHistoryRows(res.value)
    setErrorText(null)
  }, [dir, api, language])

  useEffect(() => {
    void refresh()
    return () => {
      ticketRef.current++
    }
  }, [refresh, state.catalogRevision, state.tabOrder])

  useEffect(() => {
    setSelected(new Set())
  }, [dir])

  const rows = useMemo(
    () => mergeRows(historyRows, state.tabs, state.tabOrder, dir ?? undefined),
    [historyRows, state.tabs, state.tabOrder, dir]
  )

  async function createNew(): Promise<void> {
    if (!dir || creating || readOnly || !backendId || !profileId || !backendAvailable) return
    setCreating(true)
    setErrorText(null)
    try {
      await store.openSession({ agentBackendId: backendId, profileId, cwd: dir })
    } finally {
      setCreating(false)
    }
  }

  async function commitPathJump(): Promise<void> {
    setEditingPath(false)
    const raw = pathDraft.trim()
    if (!raw || raw === dir) return
    const target = raw === '~' ? home : raw.startsWith('~/') && home ? home + raw.slice(1) : raw
    try {
      await fs.listDirs(target)
      setJumpError(null)
      onSelectDir(target)
    } catch {
      setJumpError(t('无法打开目录：{path}', { path: target }))
    }
  }

  if (!dir) {
    return (
      <div className="session-list">
        <div className="placeholder">{t('选择一个目录')}</div>
      </div>
    )
  }

  function toActionTarget(row: MergedSessionRow): AgentActionTarget {
    return {
      tab: row.liveTab,
      reference: row.reference,
      cwd: row.cwd,
      label: row.label,
    }
  }

  async function openRow(row: MergedSessionRow): Promise<void> {
    await openSessionRow(store, row, row.cwd || dir!)
  }

  return (
    <div className="session-list">
      <div className="session-list-header">
        {editingPath ? (
          <input
            className="session-list-path-input"
            autoFocus
            spellCheck={false}
            value={pathDraft}
            onChange={e => setPathDraft(e.target.value)}
            onKeyDown={e => {
              // Enter/Escape during IME composition confirm/cancel the candidate, not the jump.
              if (isImeComposing(e)) return
              if (e.key === 'Enter') {
                e.preventDefault()
                void commitPathJump()
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setEditingPath(false)
              }
            }}
            onBlur={() => setEditingPath(false)}
          />
        ) : (
          <span
            className="session-list-title"
            title={t('点击输入目录跳转')}
            onClick={() => {
              setJumpError(null)
              setPathDraft(dir)
              setEditingPath(true)
            }}
          >
            {formatPath(dir)}
          </span>
        )}
        <AgentTooltipControl
          tooltip={creating ? t('正在新建会话…') : t('新建会话 · {dir}', { dir: formatPath(dir) })}
        >
          <button
            type="button"
            className="btn-new sidebar-icon-button"
            aria-label={t('新建会话')}
            aria-busy={creating}
            disabled={readOnly || creating || !backendId || !profileId || !backendAvailable}
            onClick={() => void createNew()}
          >
            <Icon name={creating ? 'loading' : 'plus'} />
          </button>
        </AgentTooltipControl>
      </div>
      {jumpError && (
        <div className="session-error" role="alert">
          {jumpError}{' '}
          <button type="button" onClick={() => setJumpError(null)}>
            {t('关闭提示')}
          </button>
        </div>
      )}
      {errorText && <div className="session-error">{errorText}</div>}
      {rows.length === 0 && <div className="placeholder">{t('该目录没有可用会话')}</div>}
      {rows.map(row => {
        const isActive = row.liveTab?.key === state.activeTabKey
        const isSelected = selected.has(row.rowKey)
        return (
          <div
            key={row.rowKey}
            className={`session-item${isActive ? ' active' : ''}${isSelected ? ' selected' : ''}`}
            aria-current={isActive ? 'true' : undefined}
            aria-selected={isSelected || undefined}
            data-session-row-key={row.rowKey}
            tabIndex={0}
            onContextMenu={event =>
              selected.size > 0
                ? actions.menuMulti(
                    event,
                    rows.filter(r => selected.has(r.rowKey)).map(toActionTarget)
                  )
                : actions.menu(event, toActionTarget(row))
            }
            onClick={event => {
              if (event.ctrlKey || event.metaKey) {
                event.preventDefault()
                setSelected(prev => {
                  const next = new Set(prev)
                  if (next.has(row.rowKey)) next.delete(row.rowKey)
                  else next.add(row.rowKey)
                  return next
                })
                return
              }
              setSelected(new Set())
              void openRow(row)
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                void openRow(row)
              }
            }}
          >
            <div
              className="session-item-title"
              onDoubleClick={event => {
                if (readOnly) return
                event.stopPropagation()
                actions.rename(toActionTarget(row))
              }}
            >
              {row.label || t('(无标题)')}
            </div>
            {row.updatedAt !== undefined && (
              <div className="session-item-meta">
                {new Date(row.updatedAt).toLocaleString(
                  typeof document !== 'undefined' ? document.documentElement.lang || 'en' : 'en'
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function AgentRecentSessions({
  state,
  store,
  api,
  homeDir,
  readOnly,
}: {
  state: AgentStoreState
  store: AgentStore
  api: AgentExtendedApi
  homeDir: string
  readOnly: boolean
}): React.JSX.Element {
  const t = useAgentT()
  const language = useAgentLanguage()
  const formatPath = useAgentPathFormatter()
  const actions = useAgentSessionActions()
  const [recentRows, setRecentRows] = useState<readonly AgentHistoryRow[]>([])
  const [errorText, setErrorText] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const ticketRef = useRef(0)

  const refresh = useCallback(async () => {
    const ticket = ++ticketRef.current
    const res = await api.historyList({ limit: 50 })
    if (ticket !== ticketRef.current) return
    if (!res.ok) {
      setErrorText(localizeAgentError({ kind: 'operation', code: res.error.code }, language))
      return
    }
    setRecentRows(res.value)
    setErrorText(null)
  }, [api, language])

  useEffect(() => {
    void refresh()
    return () => {
      ticketRef.current++
    }
  }, [refresh, state.catalogRevision, state.pinsRevision, state.tabOrder])

  const allRows = useMemo(
    () => mergeRows(recentRows, state.tabs, state.tabOrder),
    [recentRows, state.tabs, state.tabOrder]
  )

  const isPinned = (ref?: AgentPersistentReference) =>
    Boolean(ref && state.pins.some(pin => samePersistentReference(pin, ref)))

  const pinnedRows = allRows.filter(row => isPinned(row.reference))
  const otherRows = allRows.filter(row => !isPinned(row.reference))

  function toActionTarget(row: MergedSessionRow): AgentActionTarget {
    return {
      tab: row.liveTab,
      reference: row.reference,
      cwd: row.cwd || homeDir,
      label: row.label,
    }
  }

  async function openRow(row: MergedSessionRow): Promise<void> {
    await openSessionRow(store, row, row.cwd || homeDir)
  }

  function renderItem(row: MergedSessionRow): React.JSX.Element {
    const pinned = isPinned(row.reference)
    const isActive = row.liveTab?.key === state.activeTabKey
    const isSelected = selected.has(row.rowKey)
    return (
      <div
        key={row.rowKey}
        className={`session-item${isActive ? ' active' : ''}${isSelected ? ' selected' : ''}`}
        aria-current={isActive ? 'true' : undefined}
        aria-selected={isSelected || undefined}
        data-session-row-key={row.rowKey}
        tabIndex={0}
        onContextMenu={event =>
          selected.size > 0
            ? actions.menuMulti(
                event,
                allRows.filter(r => selected.has(r.rowKey)).map(toActionTarget)
              )
            : actions.menu(event, toActionTarget(row))
        }
        onClick={event => {
          if (event.ctrlKey || event.metaKey) {
            event.preventDefault()
            setSelected(prev => {
              const next = new Set(prev)
              if (next.has(row.rowKey)) next.delete(row.rowKey)
              else next.add(row.rowKey)
              return next
            })
            return
          }
          setSelected(new Set())
          void openRow(row)
        }}
        onKeyDown={e => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            void openRow(row)
          }
        }}
      >
        <div className="session-item-row">
          {row.reference && (
            <AgentTooltipControl tooltip={t(pinned ? '取消置顶' : '置顶会话')}>
              <button
                type="button"
                className={`pin-btn ${pinned ? 'pinned' : ''}`}
                aria-label={t(pinned ? '取消置顶' : '置顶会话')}
                aria-pressed={pinned}
                disabled={readOnly}
                onClick={e => {
                  e.stopPropagation()
                  if (row.reference) void store.togglePin(row.reference)
                }}
              >
                <Icon name="pin" />
              </button>
            </AgentTooltipControl>
          )}
          <div
            className="session-item-title"
            onDoubleClick={event => {
              if (readOnly) return
              event.stopPropagation()
              actions.rename(toActionTarget(row))
            }}
          >
            {row.label || t('(无标题)')}
          </div>
        </div>
        <div className="session-item-meta">
          {formatPath(row.cwd)}
          {row.updatedAt !== undefined &&
            ` · ${new Date(row.updatedAt).toLocaleString(
              typeof document !== 'undefined' ? document.documentElement.lang || 'en' : 'en'
            )}`}
        </div>
      </div>
    )
  }

  return (
    <div className="recent-list">
      {errorText && <div className="session-error">{errorText}</div>}
      {pinnedRows.length > 0 && (
        <div
          className="recent-section-label"
          role="heading"
          aria-level={2}
          aria-label={t('置顶会话')}
        >
          <AgentTooltipControl tooltip={t('置顶会话')}>
            <span tabIndex={0}>
              <Icon name="pin" />
            </span>
          </AgentTooltipControl>
        </div>
      )}
      {pinnedRows.map(renderItem)}
      <div
        className="recent-section-label"
        role="heading"
        aria-level={2}
        aria-label={t('近期会话')}
      >
        <AgentTooltipControl tooltip={t('近期会话')}>
          <span tabIndex={0}>
            <Icon name="history" />
          </span>
        </AgentTooltipControl>
      </div>
      {otherRows.map(renderItem)}
      {allRows.length === 0 && <div className="placeholder">{t('没有近期会话')}</div>}
    </div>
  )
}
