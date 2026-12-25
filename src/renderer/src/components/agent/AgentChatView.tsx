import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

const useClientLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
import { Lexer } from 'marked'
import {
  validateAgentInteractionAnswer,
  type AgentInteraction,
  type AgentInteractionAnswer,
  type AgentInteractionField,
  type AgentInteractionResolution,
  type AgentInteractionValue,
} from '../../../../shared/agent/interactions'
import type {
  AgentFileChange,
  AgentMessage,
  AgentMessageBlock,
  AgentToolCall,
} from '../../../../shared/agent/messages'
import type {
  AgentNativeQueueSnapshot,
  AgentPendingMessage,
  AgentQueueSnapshot,
} from '../../../../shared/agent/types'
import type { AgentStore, AgentTabState } from '../../agentStore'
import { renderAnsi } from '../../ansi'
import { userMessageScrollTop, userMessageTargets } from '../../userMessageNavigation'
import { Icon } from './AgentIcons'
import {
  localizeMessageError,
  localizeAgentNotification,
  useAgentLanguage,
  useAgentT,
} from './agentI18n'

const SAFE_IMAGE_MIME = /^image\/(?:png|jpeg|jpg|gif|webp|bmp)$/i
// Chatty extension notifications are bounded separately from execution-local approvals.
const MAX_VISIBLE_NOTIFICATIONS = 3

type TranscriptInteraction = { id: string; interaction?: AgentInteraction; resolution?: AgentInteractionResolution }

function safeImageSrc(mimeType: string, data: string): string | null {
  if (!SAFE_IMAGE_MIME.test(mimeType) || !data) return null
  return `data:${mimeType};base64,${data}`
}

export function AgentChatView({
  tab,
  store,
  readOnly,
}: {
  tab: AgentTabState
  store: AgentStore
  readOnly: boolean
}): React.JSX.Element {
  const t = useAgentT()
  const language = useAgentLanguage()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const autoScroll = useRef(tab.ui.scrollState.autoScroll)
  const jumpTarget = useRef<number | null>(null)
  // Read only when a tab is shown again, so it is written back on switch/unmount, not per scroll frame
  // (auto-scroll during streaming would otherwise re-render the whole app twice per token).
  const scrollPosition = useRef(tab.ui.scrollState)
  useEffect(() => {
    scrollPosition.current = tab.ui.scrollState
    const key = tab.key
    return () => store.setScrollState(key, scrollPosition.current)
  }, [tab.key, store])
  const frame = useRef<number | null>(null)
  const [showJump, setShowJump] = useState(false)
  const [shortViewport, setShortViewport] = useState(false)
  const [directions, setDirections] = useState({ above: false, below: false })

  const snapshot = tab.snapshot
  const messages = snapshot?.messages ?? []
  const tools = snapshot?.tools ?? []
  const interactions = snapshot?.interactions ?? []
  const notifications = snapshot?.notifications ?? []
  const [dismissedNotifications, setDismissedNotifications] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => setDismissedNotifications(new Set()), [tab.key])
  const visibleNotifications = notifications.filter(note => !dismissedNotifications.has(note.id)).slice(-MAX_VISIBLE_NOTIFICATIONS)
  const interactionRows = useMemo(() => {
    const byTool = new Map<string, TranscriptInteraction[]>(), byMessage = new Map<string, TranscriptInteraction[]>()
    const unplaced: TranscriptInteraction[] = []
    const add = (row: TranscriptInteraction) => {
      const anchor = tab.ui.interactionAnchors[row.id]
      const toolId = anchor?.kind === 'tool' ? anchor.id : row.interaction?.toolCallId ?? row.resolution?.toolCallId
      const map = toolId ? byTool : anchor?.kind === 'message' ? byMessage : null
      const id = toolId ?? (anchor?.kind === 'message' ? anchor.id : '')
      if (!map) unplaced.push(row)
      else { const rows = map.get(id) ?? []; rows.push(row); map.set(id, rows) }
    }
    const pending = new Set(interactions.map(interaction => interaction.id))
    for (const interaction of interactions) add({ id: interaction.id, interaction, resolution: tab.ui.interactionResolutions[interaction.id] })
    for (const resolution of Object.values(tab.ui.interactionResolutions)) if (!pending.has(resolution.id)) add({ id: resolution.id, resolution })
    return { byTool, byMessage, unplaced }
  }, [interactions, tab.ui.interactionResolutions, tab.ui.interactionAnchors])
  const visibleMessageIds = new Set(messages.map(message => message.id)), visibleToolIds = new Set(tools.map(tool => tool.id))
  const unplacedRows = [...interactionRows.unplaced,
    ...[...interactionRows.byTool].filter(([id]) => !visibleToolIds.has(id)).flatMap(([, rows]) => rows),
    ...[...interactionRows.byMessage].filter(([id]) => !visibleMessageIds.has(id)).flatMap(([, rows]) => rows)]
  const unplacedPending = unplacedRows.filter(row => row.interaction && !row.resolution)
  const unplacedResults = unplacedRows.filter(row => !row.interaction || row.resolution)
  const interactionReadOnly = readOnly || tab.healthMode !== 'active'
  const nativeQueue = snapshot?.state.nativeQueue
  const queue = snapshot?.queue

  const toolsById = useMemo(() => {
    const map = new Map<string, AgentToolCall>()
    for (const tool of tools) map.set(tool.id, tool)
    return map
  }, [tools])

  const linkedToolIds = useMemo(() => {
    const ids = new Set<string>()
    for (const msg of messages) {
      for (const block of msg.blocks) {
        if (block.kind === 'tool-call' && toolsById.has(block.toolCallId)) {
          ids.add(block.toolCallId)
        }
      }
    }
    return ids
  }, [messages, toolsById])

  const standaloneTools = useMemo(
    () => tools.filter(tool => !linkedToolIds.has(tool.id)),
    [tools, linkedToolIds]
  )

  const transcriptNodes = useMemo(() => <>
    {messages.map(message => <Fragment key={message.id}>
      <AgentMessageView message={message} toolsById={toolsById} tabKey={tab.key} collapsedThinking={tab.ui.collapsedThinking} expandedTools={tab.ui.expandedTools} store={store} interactionsByTool={interactionRows.byTool} readOnly={interactionReadOnly} />
      <TranscriptInteractionRows rows={interactionRows.byMessage.get(message.id)} tabKey={tab.key} store={store} readOnly={interactionReadOnly} />
    </Fragment>)}
    {standaloneTools.map(tool => <AgentToolCard key={tool.id} tool={tool} expanded={tab.ui.expandedTools[tool.id]} onToggle={open => store.setToolExpanded(tab.key, tool.id, open)}>
      <TranscriptInteractionRows rows={interactionRows.byTool.get(tool.id)} tabKey={tab.key} store={store} readOnly={interactionReadOnly} />
    </AgentToolCard>)}
  </>, [messages, toolsById, standaloneTools, tab.key, tab.ui.collapsedThinking, tab.ui.expandedTools, store, interactionRows, interactionReadOnly])

  const geometry = useCallback(() => {
    const el = scrollRef.current
    if (!el) return null
    const userNodes = [...el.querySelectorAll<HTMLElement>('[data-user-message]')]
    const origin = el.getBoundingClientRect().top + el.clientTop
    const starts = userNodes.map(
      node => node.getBoundingClientRect().top - origin + el.scrollTop
    )
    const inset =
      (typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(el).paddingTop) : 0) ||
      0
    return { el, starts, inset, targets: userMessageTargets(starts, el.scrollTop, el.clientHeight) }
  }, [])

  const scheduleMeasure = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') return
    if (frame.current !== null) return
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      const data = geometry()
      if (!data) return
      const next = { above: data.targets.above !== null, below: data.targets.below !== null }
      setDirections(old => (old.above === next.above && old.below === next.below ? old : next))
      setShowJump(data.el.scrollHeight - data.el.scrollTop - data.el.clientHeight >= 60)
      setShortViewport(data.el.clientHeight < 180)
    })
  }, [geometry])

  useClientLayoutEffect(() => {
    autoScroll.current = tab.ui.scrollState.autoScroll
    const el = scrollRef.current
    if (el) {
      if (autoScroll.current) el.scrollTop = el.scrollHeight
      else el.scrollTop = tab.ui.scrollState.scrollTop
    }
  }, [tab.key])

  useClientLayoutEffect(() => {
    const el = scrollRef.current
    if (el && autoScroll.current) el.scrollTop = el.scrollHeight
    scheduleMeasure()
  }, [messages, tools, interactions, tab.key, scheduleMeasure])

  useEffect(() => {
    const el = scrollRef.current
    const content = contentRef.current
    if (!el || !content || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => {
      if (autoScroll.current) el.scrollTop = el.scrollHeight
      scheduleMeasure()
    })
    observer.observe(el)
    observer.observe(content)
    el.addEventListener('toggle', scheduleMeasure, true)
    scheduleMeasure()
    return () => {
      observer.disconnect()
      el.removeEventListener('toggle', scheduleMeasure, true)
      if (frame.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame.current)
      }
      frame.current = null
    }
  }, [scheduleMeasure])

  function jump(direction: 'above' | 'below'): void {
    const data = geometry()
    const index = data?.targets[direction]
    if (!data || index === null || index === undefined) return
    autoScroll.current = false
    const top = userMessageScrollTop(
      data.starts[index],
      data.el.scrollHeight,
      data.el.clientHeight,
      data.inset
    )
    jumpTarget.current = top
    data.el.scrollTo({ top, behavior: 'auto' })
    scrollPosition.current = { autoScroll: false, scrollTop: top }
    scheduleMeasure()
  }

  return (
    <div className="chat-view" data-short-viewport={shortViewport}>
      {visibleNotifications.length > 0 && (
        <div className="agent-notifications" aria-label={t('通知')}>
          {visibleNotifications.map(note => (
            <div
              key={note.id}
              className={`agent-notification level-${note.level}`}
              data-notification-level={note.level}
              role={note.level === 'error' ? 'alert' : 'status'}
            >
              <span className="agent-notification-text">{localizeAgentNotification(note, language)}</span>
              <button
                type="button"
                className="agent-notification-dismiss"
                data-action="dismiss-notification"
                aria-label={t('关闭通知')}
                title={t('关闭通知')}
                onClick={() => setDismissedNotifications(old => new Set(old).add(note.id))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      <div
        className="chat-messages"
        ref={scrollRef}
        onScroll={e => {
          const el = e.currentTarget
          const target = jumpTarget.current
          jumpTarget.current = null
          if (target !== null && Math.abs(el.scrollTop - target) < 2) {
            // The scroll caused by a question jump is a chosen reading position, even when that
            // question sits within the near-bottom band; it must not resume following the stream.
            scrollPosition.current = { autoScroll: false, scrollTop: el.scrollTop }
            scheduleMeasure()
            return
          }
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
          autoScroll.current = nearBottom
          scrollPosition.current = { autoScroll: nearBottom, scrollTop: el.scrollTop }
          scheduleMeasure()
        }}
      >
        <div className="chat-message-items" ref={contentRef}>
          {messages.length === 0 && interactions.length === 0 && Object.keys(tab.ui.interactionResolutions).length === 0 ? (
            <div className="placeholder">
              {t('会话已就绪（{cwd}）。输入消息开始对话。', { cwd: tab.cwd })}
            </div>
          ) : (
            <>
              <TranscriptInteractionRows rows={unplacedPending} tabKey={tab.key} store={store} readOnly={interactionReadOnly} />
              {unplacedResults.length > 0 && <details className="agent-unplaced-results" data-unplaced-results={unplacedResults.length}>
                <summary>{t('未定位的已处理询问（{count}）', { count: unplacedResults.length })}</summary>
                <TranscriptInteractionRows rows={unplacedResults} tabKey={tab.key} store={store} readOnly={interactionReadOnly} />
              </details>}
              {transcriptNodes}
            </>
          )}
        </div>
      </div>

      <nav
        className="user-message-nav"
        aria-label={t('定位用户提问')}
        hidden={!directions.above && !directions.below}
      >
        <button
          type="button"
          data-action="user-question-up"
          hidden={!directions.above}
          title={t('上一条用户提问')}
          aria-label={t('上一条用户提问')}
          onClick={() => jump('above')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m6 15 6-6 6 6" />
          </svg>
        </button>
        <button
          type="button"
          data-action="user-question-down"
          hidden={!directions.below}
          title={t('下一条用户提问')}
          aria-label={t('下一条用户提问')}
          onClick={() => jump('below')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </nav>

      {showJump && (
        <button
          type="button"
          className="jump-bottom"
          aria-label={t('↓ 回到最新')}
          title={t('↓ 回到最新')}
          onClick={() => {
            autoScroll.current = true
            const el = scrollRef.current
            if (el) el.scrollTop = el.scrollHeight
            scrollPosition.current = { autoScroll: true, scrollTop: el?.scrollTop ?? 0 }
            scheduleMeasure()
          }}
        >
          {t('↓ 回到最新')}
        </button>
      )}

      {nativeQueue && nativeQueue.items.length > 0 && (
        <AgentNativeQueueView queue={nativeQueue} />
      )}

      {!readOnly && queue && queue.items.length > 0 && (
        <AgentPendingOutbox
          key={tab.key}
          tabKey={tab.key}
          snapshot={queue}
          collapsed={tab.ui.pendingPanelCollapsed}
          onCollapsedChange={collapsed => store.setPendingPanelCollapsed(tab.key, collapsed)}
          store={store}
        />
      )}
    </div>
  )
}

function TranscriptInteractionRows({ rows, tabKey, store, readOnly }: { rows?: readonly TranscriptInteraction[]; tabKey: string; store: AgentStore; readOnly: boolean }): React.JSX.Element | null {
  if (!rows?.length) return null
  return <div className="agent-inline-interactions">{rows.map(row => row.interaction
    ? <AgentInteractionCard key={row.id} interaction={row.interaction} resolution={row.resolution} readOnly={readOnly} onAnswer={answer => store.answerInteraction(tabKey, row.id, answer)} />
    : row.resolution ? <AgentInteractionResultCard key={row.id} result={row.resolution} /> : null)}</div>
}

interface AgentMessageViewProps {
  message: AgentMessage
  toolsById: Map<string, AgentToolCall>
  interactionsByTool: Map<string, TranscriptInteraction[]>
  readOnly: boolean
  tabKey: string
  collapsedThinking: Record<string, boolean>
  expandedTools: Record<string, boolean>
  store: AgentStore
}
/** Unchanged messages keep their object identity in the replica, so only the streaming one re-renders. */
const AgentMessageView = memo(AgentMessageContent, (previous, next) =>
  previous.message === next.message &&
  previous.tabKey === next.tabKey &&
  previous.store === next.store &&
  previous.collapsedThinking === next.collapsedThinking &&
  previous.expandedTools === next.expandedTools &&
  previous.readOnly === next.readOnly &&
  next.message.blocks.every(block => block.kind !== 'tool-call' || previous.toolsById.get(block.toolCallId) === next.toolsById.get(block.toolCallId) && previous.interactionsByTool.get(block.toolCallId) === next.interactionsByTool.get(block.toolCallId))
)

function AgentMessageContent({
  message,
  toolsById,
  interactionsByTool,
  readOnly,
  tabKey,
  collapsedThinking,
  expandedTools,
  store,
}: AgentMessageViewProps): React.JSX.Element {
  const t = useAgentT()
  const language = useAgentLanguage()

  if (message.role === 'user') {
    const plainText = message.blocks
      .filter((b): b is Extract<AgentMessageBlock, { kind: 'text' | 'thinking' }> => b.kind === 'text')
      .map(b => b.text)
      .join('\n')
    return (
      <div className="msg user" data-user-message data-message-id={message.id}>
        <div className="msg-bubble" onCopy={copyHandler(plainText)}>
          {message.blocks.map(block => renderUserBlock(block, t))}
        </div>
      </div>
    )
  }

  if (message.role === 'summary') {
    const text = message.blocks
      .filter((b): b is Extract<AgentMessageBlock, { kind: 'text' | 'thinking' }> => b.kind === 'text')
      .map(b => b.text)
      .join('\n')
    return (
      <details
        className="tool-output compaction-summary"
        data-message-id={message.id}
      >
        <summary>{t('上下文压缩摘要')}</summary>
        <pre className="tool-output-text">{text}</pre>
      </details>
    )
  }

  if (message.role === 'system') {
    const text = message.blocks
      .filter((b): b is Extract<AgentMessageBlock, { kind: 'text' | 'thinking' }> => b.kind === 'text')
      .map(b => b.text)
      .join('\n')
    return (
      <div className="status-line" data-message-id={message.id}>
        {text}
      </div>
    )
  }

  return (
    <div className="msg assistant" data-message-id={message.id}>
      {message.blocks.map(block => {
        if (block.kind === 'thinking') {
          const isCollapsed = collapsedThinking[block.id] ?? block.complete
          return (
            <details
              key={block.id}
              className="thinking-block"
              open={!isCollapsed}
              onToggle={e => {
                // `toggle` also fires for the open state React itself applied (mount, and the
                // auto-collapse when thinking completes). Only a user change is recorded; recording
                // the echo would pin the block as "explicitly open" and disable the auto-collapse.
                const collapsed = thinkingToggleCollapsed(isCollapsed, e.currentTarget.open)
                if (collapsed !== null) store.setThinkingCollapsed(tabKey, block.id, collapsed)
              }}
            >
              <summary>💭 {t(block.complete ? '思考内容' : '思考中…')}</summary>
              <pre className="thinking-text">{block.text}</pre>
            </details>
          )
        }
        if (block.kind === 'text') {
          return (
            <div key={block.id} className="assistant-text" onCopy={copyHandler(block.text)}>
              <AssistantMarkdown text={block.text} cacheKey={block.id} />
              {block.complete && <CopyBtn text={block.text} />}
            </div>
          )
        }
        if (block.kind === 'image') {
          const src = safeImageSrc(block.image.mimeType, block.image.data)
          return src ? (
            <div key={block.id} className="agent-msg-image">
              <img src={src} alt={block.alt ?? t('消息图片')} />
            </div>
          ) : null
        }
        if (block.kind !== 'tool-call') return null
        const linkedTool = toolsById.get(block.toolCallId)
        if (linkedTool) {
          return (
            <AgentToolCard
              key={block.id}
              tool={linkedTool}
              expanded={expandedTools[linkedTool.id]}
              onToggle={open => store.setToolExpanded(tabKey, linkedTool.id, open)}
            >
              <TranscriptInteractionRows rows={interactionsByTool.get(linkedTool.id)} tabKey={tabKey} store={store} readOnly={readOnly} />
            </AgentToolCard>
          )
        }
        return (
          <Fragment key={block.id}>
            <details className="toolcall-block">
              <summary>🔧 {block.name}</summary>
              <pre className="args-text">{block.inputText}</pre>
            </details>
            <TranscriptInteractionRows rows={interactionsByTool.get(block.toolCallId)} tabKey={tabKey} store={store} readOnly={readOnly} />
          </Fragment>
        )
      })}
      {!message.complete && <span className="streaming-cursor">▍</span>}
      {message.ending?.reason === 'error' && (
        <div
          className="agent-message-error"
          role="alert"
          data-error-kind="model"
          data-error-code={message.ending.error.code}
        >
          {localizeMessageError(message.ending.error.code, language)}
        </div>
      )}
    </div>
  )
}

function renderUserBlock(
  block: AgentMessageBlock,
  t: (text: string) => string
): ReactNode {
  if (block.kind === 'text') {
    return <div key={block.id}>{block.text}</div>
  }
  if (block.kind === 'image') {
    const src = safeImageSrc(block.image.mimeType, block.image.data)
    return src ? (
      <img
        key={block.id}
        className="agent-msg-image-thumb"
        src={src}
        alt={block.alt ?? t('消息图片')}
      />
    ) : null
  }
  return null
}

function AgentToolCard({
  tool,
  expanded,
  onToggle,
  children,
}: {
  tool: AgentToolCall
  expanded?: boolean
  onToggle: (open: boolean) => void
  children?: ReactNode
}): React.JSX.Element {
  const t = useAgentT()
  const isError = tool.status === 'failed' || tool.status === 'cancelled'
  const isRunning = tool.status === 'running' || tool.status === 'pending'
  const duration =
    typeof tool.startedAt === 'number' && typeof tool.endedAt === 'number'
      ? ` · ${((tool.endedAt - tool.startedAt) / 1000).toFixed(1)}s`
      : ''
  const hasInput =
    tool.input !== undefined &&
    tool.input !== null &&
    (typeof tool.input !== 'object' || Object.keys(tool.input as object).length > 0)
  const textLength = tool.output.reduce(
    (sum, item) => sum + (item.kind === 'text' ? item.text.length : 0),
    0
  )

  return (
    <div
      className={`tool-card ${isError ? 'error' : ''}`}
      data-tool-id={tool.id}
      data-tool-status={tool.status}
    >
      <div className="tool-card-header">
        <span className="tool-name">{tool.name}</span>
        <span className="tool-state">
          {t(
            isRunning
              ? '运行中…'
              : tool.status === 'cancelled'
                ? '已取消'
                : tool.status === 'failed'
                  ? '失败'
                  : '完成'
          )}
          {duration}
        </span>
      </div>
      {hasInput && (
        <details className="tool-args">
          <summary>{t('参数')}</summary>
          <pre>{JSON.stringify(tool.input, null, 2)}</pre>
        </details>
      )}
      {tool.output.length > 0 && (
        <details
          className="tool-output"
          open={expanded ?? textLength < 500}
          onToggle={e => onToggle(e.currentTarget.open)}
        >
          <summary>{t('输出（{count} 字符）', { count: textLength })}</summary>
          {tool.output.map(block => {
            if (block.kind === 'text') {
              return (
                <pre key={block.id} className="tool-output-text">
                  {renderAnsi(block.text)}
                </pre>
              )
            }
            const src = safeImageSrc(block.image.mimeType, block.image.data)
            return src ? (
              <div key={block.id} className="agent-tool-image">
                <img src={src} alt={t('工具输出（图片）')} />
              </div>
            ) : null
          })}
        </details>
      )}
      {tool.fileChanges.length > 0 && (
        <div className="agent-file-changes">
          {tool.fileChanges.map(change => (
            <AgentFileChangeView key={change.id} change={change} />
          ))}
        </div>
      )}
      {children}
    </div>
  )
}

function AgentFileChangeView({ change }: { change: AgentFileChange }): React.JSX.Element {
  const t = useAgentT()
  const pathText = change.previousPath ? `${change.previousPath} → ${change.path}` : change.path
  return (
    <div className="diff-view" data-file-change-id={change.id} data-change-kind={change.kind}>
      <div className="diff-path">
        {t('文件变更：{kind} {path}', { kind: change.kind, path: pathText })}
      </div>
      {change.binary && <div className="diff-binary">{t('二进制文件变更')}</div>}
      {change.diff ? (
        <pre className="diff-unified">
          {change.diff.split('\n').map((line, idx) => (
            <div
              key={idx}
              className={
                line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : undefined
              }
            >
              {line}
            </div>
          ))}
        </pre>
      ) : (
        <div className="diff-hunk">
          {change.beforeText && (
            <pre className="diff-del">
              {change.beforeText.split('\n').map((l, idx) => (
                <div key={idx}>- {l}</div>
              ))}
            </pre>
          )}
          {change.afterText && (
            <pre className="diff-add">
              {change.afterText.split('\n').map((l, idx) => (
                <div key={idx}>+ {l}</div>
              ))}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

function initialFormValues(
  fields: readonly AgentInteractionField[]
): Record<string, AgentInteractionValue> {
  const values: Record<string, AgentInteractionValue> = {}
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      values[field.id] = Array.isArray(field.defaultValue)
        ? [...field.defaultValue]
        : field.defaultValue
    } else if (field.kind === 'multi-choice') {
      values[field.id] = []
    } else if (field.kind === 'confirm' && !field.required) {
      values[field.id] = false
    } else if (field.kind === 'text' && !field.required) {
      values[field.id] = ''
    }
  }
  return values
}

/** Window-local minimal audit, even after resync removes the completed pending request. No answers or live controls. */
export function AgentInteractionResultCard({ result, title }: { result: AgentInteractionResolution; title?: string }): React.JSX.Element {
  const t = useAgentT()
  const label = result.resolution === 'auto-allow-once'
    ? t('YOLO 已自动回复 Allow（仅本次）')
    : result.resolution === 'failed'
      ? t('答复发送失败，未确认允许')
      : result.resolution === 'cancelled' || result.resolution === 'expired'
        ? t('已取消或过期') : t('已答复')
  return (
    <div className="dialog-card answered" data-interaction-id={result.id} data-auto-approved={result.resolution === 'auto-allow-once' || undefined}>
      {result.resolution === 'failed' ? '⚠' : '✅'} {title ?? (result.toolName ? t('工具审批 · {tool}', { tool: result.toolName }) : t('扩展询问'))} → {label}
    </div>
  )
}

export function AgentInteractionCard({
  interaction,
  resolution,
  readOnly,
  onAnswer,
}: {
  interaction: AgentInteraction
  resolution?: AgentInteractionResolution
  readOnly: boolean
  onAnswer: (answer: AgentInteractionAnswer) => Promise<boolean>
}): React.JSX.Element {
  const t = useAgentT()
  const [values, setValues] = useState<Record<string, AgentInteractionValue>>(() =>
    initialFormValues(interaction.fields)
  )
  const [busy, setBusy] = useState(false)
  const [validationError, setValidationError] = useState('')
  const [now, setNow] = useState(() => Date.now())

  // Track expiry ONLY if backend supplied a deadline (never invent a timeout).
  useEffect(() => {
    if (interaction.deadline === undefined || interaction.status !== 'pending') return
    return watchDeadline(interaction.deadline, () => setNow(Date.now()))
  }, [interaction.deadline, interaction.status])

  const expired =
    interaction.status === 'expired' ||
    (interaction.deadline !== undefined && now >= interaction.deadline)

  const title =
    interaction.kind === 'tool-approval'
      ? interaction.approval.toolName
        ? t('工具审批 · {tool}', { tool: interaction.approval.toolName })
        : `${t('工具审批')}: ${interaction.title}`
      : interaction.title

  if (interaction.status !== 'pending' || resolution) {
    const resolved = resolution ?? { id: interaction.id, resolution: interaction.status === 'pending' || interaction.status === 'answered' ? 'manual' as const : interaction.status }
    return <AgentInteractionResultCard result={resolved} title={title} />
  }

  async function submitAnswer(answer: AgentInteractionAnswer): Promise<void> {
    if (readOnly || busy || expired) return
    try {
      validateAgentInteractionAnswer(interaction, answer)
    } catch {
      setValidationError(t('表单验证未通过，请检查必填项与格式限制。'))
      return
    }
    setBusy(true)
    setValidationError('')
    try {
      await onAnswer(answer)
    } finally {
      setBusy(false)
    }
  }

  function setFieldValue(id: string, value: AgentInteractionValue): void {
    setValidationError('')
    setValues(prev => ({ ...prev, [id]: value }))
  }

  // Single-field quick interactions keep streamlined buttons while also honoring defaults/required/cancel.
  const singleField = interaction.fields.length === 1 ? interaction.fields[0] : null
  const isSingleChoiceQuick = singleField?.kind === 'choice' && !singleField.defaultValue
  const isSingleConfirmQuick = singleField?.kind === 'confirm' && singleField.defaultValue === undefined

  return (
    <fieldset
      className="dialog-card"
      disabled={readOnly || busy || expired}
      data-interaction-id={interaction.id}
      data-interaction-kind={interaction.kind}
    >
      <div className="permission-hint">
        {t(interaction.kind === 'tool-approval' ? '工具审批' : '扩展询问')}
        {interaction.deadline !== undefined && (
          <span className="agent-deadline">
            {' · '}
            {expired
              ? t('已过期')
              : t('截止时间：{time}', {
                  time: new Date(interaction.deadline).toLocaleTimeString(),
                })}
          </span>
        )}
      </div>
      <div className="dialog-title">{title}</div>
      {interaction.kind === 'tool-approval' && (
        <div className="dialog-message">{interaction.title}</div>
      )}
      {validationError && (
        <div role="alert" className="permission-error">
          {validationError}
        </div>
      )}

      {isSingleChoiceQuick && singleField ? (
        <div className="dialog-buttons">
          {singleField.choices.map(choice => (
            <button
              key={choice.id}
              type="button"
              data-choice-id={choice.id}
              onClick={() =>
                void submitAnswer({ kind: 'submit', values: { [singleField.id]: choice.id } })
              }
            >
              {choice.label}
            </button>
          ))}
          <button
            type="button"
            className="cancel"
            onClick={() => void submitAnswer({ kind: 'cancel' })}
          >
            {t('取消')}
          </button>
        </div>
      ) : isSingleConfirmQuick && singleField ? (
        <div className="dialog-buttons">
          <button
            type="button"
            data-confirm-value="true"
            onClick={() =>
              void submitAnswer({ kind: 'submit', values: { [singleField.id]: true } })
            }
          >
            {t('是')}
          </button>
          <button
            type="button"
            data-confirm-value="false"
            onClick={() =>
              void submitAnswer({ kind: 'submit', values: { [singleField.id]: false } })
            }
          >
            {t('否')}
          </button>
          <button
            type="button"
            className="cancel"
            onClick={() => void submitAnswer({ kind: 'cancel' })}
          >
            {t('取消')}
          </button>
        </div>
      ) : (
        <form
          className="agent-interaction-form"
          onSubmit={e => {
            e.preventDefault()
            void submitAnswer({ kind: 'submit', values })
          }}
        >
          {interaction.fields.map(field => (
            <AgentFormField
              key={field.id}
              field={field}
              value={values[field.id]}
              onChange={val => setFieldValue(field.id, val)}
            />
          ))}
          <div className="dialog-buttons">
            <button type="submit" disabled={expired || busy}>
              {t(interaction.fields.length > 1 ? '提交答复' : '确定')}
            </button>
            <button
              type="button"
              className="cancel"
              onClick={() => void submitAnswer({ kind: 'cancel' })}
            >
              {t('取消')}
            </button>
          </div>
        </form>
      )}
    </fieldset>
  )
}

function AgentFormField({
  field,
  value,
  onChange,
}: {
  field: AgentInteractionField
  value: AgentInteractionValue | undefined
  onChange: (value: AgentInteractionValue) => void
}): React.JSX.Element {
  const t = useAgentT()
  const fieldId = useId()

  return (
    <div className="agent-form-field" data-field-id={field.id} data-field-kind={field.kind}>
      <label className="agent-form-label" htmlFor={fieldId}>
        {field.label}
        {field.required && <span className="agent-required"> ({t('必填')})</span>}
      </label>
      {field.kind === 'text' &&
        (field.multiline ? (
          <textarea
            id={fieldId}
            className="dialog-editor"
            rows={4}
            required={field.required}
            maxLength={field.maxLength}
            placeholder={field.placeholder}
            value={typeof value === 'string' ? value : ''}
            onChange={e => onChange(e.target.value)}
          />
        ) : (
          <input
            id={fieldId}
            className="dialog-input"
            type={field.sensitive ? 'password' : 'text'}
            autoComplete="off"
            required={field.required}
            maxLength={field.maxLength}
            placeholder={field.placeholder}
            value={typeof value === 'string' ? value : ''}
            onChange={e => onChange(e.target.value)}
          />
        ))}
      {field.kind === 'confirm' && (
        <div className="agent-form-confirm">
          <input
            id={fieldId}
            type="checkbox"
            checked={Boolean(value)}
            onChange={e => onChange(e.target.checked)}
          />
          <span>{Boolean(value) ? t('是') : t('否')}</span>
        </div>
      )}
      {field.kind === 'choice' && (
        <select
          id={fieldId}
          value={typeof value === 'string' ? value : ''}
          required={field.required}
          onChange={e => onChange(e.target.value)}
        >
          {!field.defaultValue && (
            <option value="" disabled={field.required}>
              {t('未选择')}
            </option>
          )}
          {field.choices.map(c => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      )}
      {field.kind === 'multi-choice' && (
        <div id={fieldId} className="agent-multi-choice">
          {field.choices.map(c => {
            const selected = Array.isArray(value) ? value : []
            const checked = selected.includes(c.id)
            return (
              <label key={c.id} className="agent-multi-choice-option">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={e => {
                    const next = e.target.checked
                      ? [...selected, c.id]
                      : selected.filter(id => id !== c.id)
                    onChange(next)
                  }}
                />
                <span>{c.label}</span>
              </label>
            )
          })}
        </div>
      )}
    </div>
  )
}

function AgentNativeQueueView({
  queue,
}: {
  queue: AgentNativeQueueSnapshot
}): React.JSX.Element {
  const t = useAgentT()
  return (
    <section
      className="agent-native-queue"
      aria-label={t('原生已接受队列（只读 · {count}）', { count: queue.items.length })}
      data-native-queue="readonly"
    >
      <div className="agent-native-queue-header">
        {t('原生已接受队列（只读 · {count}）', { count: queue.items.length })}
      </div>
      <ul className="agent-native-queue-items">
        {queue.items.map((item, idx) => (
          <li key={item.id ?? `nq-${idx}`} data-native-kind={item.kind}>
            <span className="agent-native-kind">[{item.kind}]</span>{' '}
            <span>{item.text}</span>
            {item.images && item.images.length > 0 && (
              <span> · {t('{count} 张图片', { count: item.images.length })}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

function AgentPendingRow({
  item,
  tabKey,
  store,
}: {
  item: AgentPendingMessage
  tabKey: string
  store: AgentStore
}): React.JSX.Element {
  const t = useAgentT()
  const [text, setText] = useState(item.text)
  const [images, setImages] = useState([...item.images])
  const [busy, setBusy] = useState(false)
  const [editingRevision, setEditingRevision] = useState(item.revision)
  const locked = item.status === 'dispatching'

  async function run(action: () => Promise<boolean>): Promise<void> {
    setBusy(true)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="pending-message" data-message-id={item.id} data-status={item.status}>
      <div className="pending-message-heading">
        <span>
          {t(
            item.status === 'editing'
              ? '编辑待发送消息'
              : locked
                ? '正在交付 Pi…'
                : item.status === 'failed'
                  ? '交付未确认'
                  : '待执行'
          )}
          {' · ' + t(item.priority ? '插队（steer）' : '排队（follow up）')}
        </span>
        <div className="pending-message-actions">
          {item.status !== 'editing' && (
            <button
              type="button"
              disabled={locked || busy}
              onClick={() => {
                setText(item.text)
                setImages([...item.images])
                setEditingRevision(item.revision + 1)
                void run(() => store.editOutboxMessage(tabKey, item.id, item.revision))
              }}
            >
              {t('修改')}
            </button>
          )}
          <button
            type="button"
            disabled={locked || busy}
            onClick={() =>
              void run(() =>
                store.cancelOutboxMessage(
                  tabKey,
                  item.id,
                  item.status === 'editing' ? editingRevision : item.revision
                )
              )
            }
          >
            {t('取消')}
          </button>
        </div>
      </div>

      {item.status === 'editing' ? (
        <div className="pending-editor">
          <textarea
            aria-label={t('待发送消息内容')}
            value={text}
            onChange={e => setText(e.target.value)}
            rows={3}
          />
          {images.length > 0 && (
            <div className="pending-images">
              {images.map((image, i) => {
                const src = safeImageSrc(image.mimeType, image.data)
                return (
                  <button
                    type="button"
                    key={i}
                    aria-label={t('移除图片 {index}', { index: i + 1 })}
                    onClick={() => setImages(curr => curr.filter((_, idx) => idx !== i))}
                  >
                    {src && <img src={src} alt={t('粘贴的图片')} />} ×
                  </button>
                )
              })}
            </div>
          )}
          <div className="pending-message-actions">
            <button
              type="button"
              disabled={busy || (!text.trim() && !images.length)}
              onClick={() =>
                void run(() =>
                  store.updateOutboxMessage(tabKey, item.id, editingRevision, text, images)
                )
              }
            >
              {t('保存修改')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  store.finishEditingOutboxMessage(tabKey, item.id, editingRevision)
                )
              }
            >
              {t('放弃修改')}
            </button>
          </div>
        </div>
      ) : (
        <div className="pending-message-preview">
          {item.text}
          {item.images.length ? ` · ${t('{count} 张图片', { count: item.images.length })}` : ''}
        </div>
      )}
      {item.error && (
        <div className="pending-message-error">
          {t('交付未确认，请先检查对话；修改或移除记录不会撤回已交付的内容。')}
        </div>
      )}
    </div>
  )
}

export function AgentPendingOutbox({
  tabKey,
  snapshot,
  collapsed,
  onCollapsedChange,
  store,
}: {
  tabKey: string
  snapshot: AgentQueueSnapshot
  collapsed: boolean
  onCollapsedChange: (collapsed: boolean) => void
  store: AgentStore
}): React.JSX.Element | null {
  const t = useAgentT()
  const contentId = useId()
  const contentRef = useRef<HTMLDivElement>(null)
  const summaryRef = useRef<HTMLButtonElement>(null)
  const minimizeRef = useRef<HTMLButtonElement>(null)

  if (!snapshot.items.length) return null

  function toggle(next: boolean): void {
    onCollapsedChange(next)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (next) summaryRef.current?.focus()
        else
          (
            contentRef.current?.querySelector<HTMLTextAreaElement>('.pending-editor textarea') ??
            contentRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)') ??
            minimizeRef.current
          )?.focus()
      })
    }
  }

  const editing = snapshot.items.some(item => item.status === 'editing')
  const failed = snapshot.items.some(item => item.status === 'failed')
  const summary = t(
    editing ? '正在编辑' : failed ? '交付未确认' : snapshot.paused ? '已暂停' : '待执行消息'
  )
  const expandLabel = t('展开待执行消息（{count}）', { count: snapshot.items.length })

  return (
    <section
      className="pending-messages"
      aria-label={t('待执行消息')}
      data-paused={snapshot.paused}
      data-collapsed={collapsed}
    >
      <button
        ref={summaryRef}
        type="button"
        className="pending-messages-summary"
        data-action="pending-expand"
        hidden={!collapsed}
        aria-label={expandLabel}
        title={`${expandLabel} · ${summary}`}
        aria-expanded={!collapsed}
        aria-controls={contentId}
        onClick={() => toggle(false)}
      >
        <Icon name="queue" />
        <span className="pending-summary-label">{summary}</span>
        <strong>{snapshot.items.length}</strong>
      </button>

      <div className="pending-messages-header" hidden={collapsed}>
        <strong>
          {t('待执行消息')} · {snapshot.items.length}
        </strong>
        <div className="pending-message-actions">
          {snapshot.paused && (
            <span>
              {t('已暂停')}{' '}
              <button type="button" onClick={() => void store.resumeOutbox(tabKey)}>
                {t('继续队列')}
              </button>
            </span>
          )}
          <button
            ref={minimizeRef}
            type="button"
            data-action="pending-minimize"
            aria-label={t('最小化待执行消息')}
            title={t('最小化待执行消息')}
            aria-expanded={!collapsed}
            aria-controls={contentId}
            onClick={() => toggle(true)}
          >
            −
          </button>
        </div>
      </div>

      <div ref={contentRef} id={contentId} className="pending-message-list" hidden={collapsed}>
        {snapshot.items.map(item => (
          <AgentPendingRow key={item.id} item={item} tabKey={tabKey} store={store} />
        ))}
      </div>
    </section>
  )
}

type MdToken = { type: string; raw?: string; [key: string]: any }
type MdCache = { key: string; text: string; tokens: MdToken[] }

function lexMarkdown(text: string): MdToken[] {
  return new Lexer({ gfm: true }).lex(text) as MdToken[]
}

/**
 * Streaming-incremental lexing: when the new text strictly extends the previous
 * one, only the last token can have changed, so re-lex from its start offset
 * and keep every earlier token. Any other edit falls back to a full lex.
 */
function lexIncrementalMarkdown(prev: MdCache | null, text: string): MdToken[] {
  if (!prev || prev.text === text) return prev?.tokens ?? lexMarkdown(text)
  if (!text.startsWith(prev.text) || prev.tokens.length === 0) return lexMarkdown(text)
  let start = 0
  for (let i = 0; i < prev.tokens.length - 1; i++) start += prev.tokens[i].raw?.length ?? 0
  if (start > prev.text.length || start >= text.length) return lexMarkdown(text)
  return [...prev.tokens.slice(0, -1), ...lexMarkdown(text.slice(start))]
}

// Keyed by block id so streaming deltas re-lex only the last token even when
// the component remounts; capped to keep long sessions bounded.
const mdTokenCache = new Map<string, MdCache>()

function AssistantMarkdown({ text, cacheKey }: { text: string; cacheKey: string }): ReactNode {
  const tokens = useMemo(() => {
    const prev = mdTokenCache.get(cacheKey) ?? null
    const next: MdCache = { key: cacheKey, text, tokens: lexIncrementalMarkdown(prev, text) }
    if (!mdTokenCache.has(cacheKey) && mdTokenCache.size >= 64) {
      mdTokenCache.delete(mdTokenCache.keys().next().value as string)
    }
    mdTokenCache.set(cacheKey, next)
    return next.tokens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, cacheKey])
  return <div className="md-content">{renderBlockTokens(tokens)}</div>
}

function safeMdHref(href: string): boolean {
  return /^(?:https?:|mailto:|#)/i.test(href)
}

function renderInlineTokens(tokens: MdToken[] | undefined): ReactNode {
  if (!tokens) return null
  return tokens.map((token, i) => renderInlineToken(token, i))
}

function renderInlineToken(token: MdToken, key: number): ReactNode {
  switch (token.type) {
    case 'text':
    case 'escape':
      return <Fragment key={key}>{token.text ?? ''}</Fragment>
    case 'strong':
      return <strong key={key}>{renderInlineTokens(token.tokens)}</strong>
    case 'em':
      return <em key={key}>{renderInlineTokens(token.tokens)}</em>
    case 'del':
      return <del key={key}>{renderInlineTokens(token.tokens)}</del>
    case 'codespan':
      return <code key={key} className="inline-code">{token.text}</code>
    case 'link':
      return safeMdHref(token.href ?? '')
        ? <a key={key} href={token.href} target="_blank" rel="noopener noreferrer">{renderInlineTokens(token.tokens) ?? token.text}</a>
        : <span key={key}>{renderInlineTokens(token.tokens) ?? token.text}</span>
    case 'image': {
      const match = /^data:([^;,]+);base64,/.exec(token.href ?? '')
      if (match && SAFE_IMAGE_MIME.test(match[1])) {
        return <img key={key} className="md-image" src={token.href} alt={token.text ?? ''} />
      }
      return <span key={key}>{token.text ?? ''}</span>
    }
    case 'br':
      return <br key={key} />
    case 'checkbox':
      return <input key={key} type="checkbox" className="md-task" disabled checked={!!token.checked} />
    case 'html':
      // Inline raw HTML is shown as escaped text; only block-level html is dropped.
      return <Fragment key={key}>{token.text ?? ''}</Fragment>
    default:
      return <Fragment key={key}>{token.text ?? ''}</Fragment>
  }
}

function renderBlockTokens(tokens: MdToken[], inListItem = false): ReactNode {
  return tokens.map((token, i) => renderBlockToken(token, i, inListItem))
}

function renderBlockToken(token: MdToken, key: number, inListItem = false): ReactNode {
  switch (token.type) {
    case 'heading': {
      const children = renderInlineTokens(token.tokens)
      switch (token.depth) {
        case 1: return <h1 key={key} className="md-heading">{children}</h1>
        case 2: return <h2 key={key} className="md-heading">{children}</h2>
        case 3: return <h3 key={key} className="md-heading">{children}</h3>
        case 4: return <h4 key={key} className="md-heading">{children}</h4>
        case 5: return <h5 key={key} className="md-heading">{children}</h5>
        default: return <h6 key={key} className="md-heading">{children}</h6>
      }
    }
    case 'paragraph':
      return inListItem
        ? <Fragment key={key}>{renderInlineTokens(token.tokens)}</Fragment>
        : <p key={key} className="md-p">{renderInlineTokens(token.tokens)}</p>
    case 'text':
      return <Fragment key={key}>{renderInlineTokens(token.tokens) ?? token.text}</Fragment>
    case 'checkbox':
      return <input key={key} type="checkbox" className="md-task" disabled checked={!!token.checked} />
    case 'code':
      return (
        <div key={key} className="code-block">
          {token.lang && <div className="code-lang">{token.lang}</div>}
          <pre>{token.text}</pre>
          <CopyBtn text={token.text} />
        </div>
      )
    case 'list':
      return token.ordered
        ? <ol key={key} className="md-list" start={token.start || undefined}>{token.items.map((item: MdToken, j: number) => renderListItem(item, j))}</ol>
        : <ul key={key} className="md-list">{token.items.map((item: MdToken, j: number) => renderListItem(item, j))}</ul>
    case 'blockquote':
      return <blockquote key={key} className="md-quote">{renderBlockTokens(token.tokens)}</blockquote>
    case 'table':
      return (
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead><tr>{token.header.map((cell: MdToken, j: number) => (
              <th key={j} style={{ textAlign: cell.align || undefined }}>{renderInlineTokens(cell.tokens)}</th>
            ))}</tr></thead>
            <tbody>{token.rows.map((row: MdToken[], r: number) => (
              <tr key={r}>{row.map((cell: MdToken, j: number) => (
                <td key={j} style={{ textAlign: cell.align || undefined }}>{renderInlineTokens(cell.tokens)}</td>
              ))}</tr>
            ))}</tbody>
          </table>
        </div>
      )
    case 'hr':
      return <hr key={key} className="md-hr" />
    default:
      // space, def, html (raw HTML is not rendered) and anything unknown.
      return null
  }
}

function renderListItem(item: MdToken, key: number): ReactNode {
  return <li key={key} className={item.task ? 'md-task-item' : undefined}>{renderBlockTokens(item.tokens, true)}</li>
}

function CopyBtn({ text }: { text: string }): React.JSX.Element {
  const t = useAgentT()
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="copy-btn"
      title={t(copied ? '已复制' : '复制')}
      aria-label={t(copied ? '已复制' : '复制')}
      onClick={() => {
        navigator.clipboard?.writeText(text).catch(() => {})
        setCopied(true)
        setTimeout(() => setCopied(false), 1200)
      }}
    >
      {copied ? '✓' : '⧉'}
    </button>
  )
}

/** The collapsed state to remember for a `toggle` event, or null if it only echoes what is rendered. */
export function thinkingToggleCollapsed(renderedCollapsed: boolean, domOpen: boolean): boolean | null {
  return domOpen === renderedCollapsed ? !domOpen : null
}

/**
 * Calls `onTick` when the deadline arrives. Waits in chunks of at most a minute (setTimeout's
 * range is limited and the clock may jump) and keeps re-arming until the deadline has passed, so a
 * deadline further than one chunk away is still observed. Returns a cancel function.
 */
export function watchDeadline(
  deadline: number,
  onTick: () => void,
  clock: {
    now(): number
    setTimeout(handler: () => void, ms: number): unknown
    clearTimeout(handle: unknown): void
  } = { now: () => Date.now(), setTimeout: (h, ms) => setTimeout(h, ms), clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>) }
): () => void {
  let timer: unknown
  let cancelled = false
  const arm = (): void => {
    const remaining = deadline - clock.now()
    if (remaining <= 0) {
      onTick()
      return
    }
    timer = clock.setTimeout(() => {
      if (cancelled) return
      onTick()
      if (clock.now() < deadline) arm()
    }, Math.min(remaining + 25, 60_000))
  }
  arm()
  return () => {
    cancelled = true
    if (timer !== undefined) clock.clearTimeout(timer)
  }
}

/**
 * Copy of a message block. A user selection wins (same text the right-click menu copies); the
 * block's source text is only the fallback when nothing is selected.
 */
export function copyHandler(
  text: string,
  readSelection: () => string = () => (typeof document !== 'undefined' ? document.getSelection()?.toString() ?? '' : '')
): React.ClipboardEventHandler<HTMLDivElement> {
  return e => {
    e.clipboardData.setData('text/plain', readSelection() || text)
    e.preventDefault()
  }
}
