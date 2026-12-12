import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentImage } from '../../../../shared/agent/types'
import { agentCommandCompletions } from '../../../../shared/agent/commands'
import type { AgentSendMode, AgentStore, AgentTabState } from '../../agentStore'
import { useAutoHeightTextarea } from '../../useAutoHeightTextarea'
import type { AgentFsPort } from './agentContracts'
import { useAgentPathFormatter, useAgentT } from './agentI18n'
import { AgentIconSelect, AgentTooltipControl, Icon } from './AgentIcons'

interface Completion {
  type: 'file' | 'command'
  prefix: string
  start: number
  matches: Array<{ id: string; label: string; description?: string }>
  selected: number
}

export function detectCompletionTrigger(
  value: string,
  pos: number
): { type: 'file' | 'command'; prefix: string; start: number } | null {
  for (let i = pos - 1; i >= 0; i--) {
    const ch = value[i]
    if (ch === ' ' || ch === '\n') return null
    if (ch === '@' || ch === '/') {
      if (i === 0 || value[i - 1] === ' ' || value[i - 1] === '\n') {
        return {
          type: ch === '@' ? 'file' : 'command',
          prefix: value.slice(i + 1, pos),
          start: i,
        }
      }
      return null
    }
  }
  return null
}

/** A popup belongs to one exact trigger, not merely any token with the same trigger character. */
export function isCompletionCurrent(
  completion: Pick<Completion, 'type' | 'prefix' | 'start'>,
  value: string,
  pos: number
): boolean {
  const trigger = detectCompletionTrigger(value, pos)
  return !!trigger && trigger.type === completion.type && trigger.start === completion.start && trigger.prefix === completion.prefix
}

type CompletionFiles = Awaited<ReturnType<AgentFsPort['listFiles']>>

/** onChange and onSelect can request the same directory in one input event; share the read, not UI tickets. */
export function createFileCompletionLoader(fs: Pick<AgentFsPort, 'listFiles'>): (cwd: string) => Promise<CompletionFiles> {
  const cache = new Map<string, CompletionFiles>(), pending = new Map<string, Promise<CompletionFiles>>()
  return cwd => {
    const cached = cache.get(cwd)
    if (cached) return Promise.resolve(cached)
    const existing = pending.get(cwd)
    if (existing) return existing
    const request = Promise.resolve().then(() => fs.listFiles(cwd)).then(files => {
      cache.set(cwd, files); return files
    }).finally(() => { pending.delete(cwd) })
    pending.set(cwd, request)
    return request
  }
}

export function AgentInputBar({
  tab,
  store,
  fs,
  readOnly,
  hasTerminalPort,
  terminalOpen,
  terminalOpening,
}: {
  tab: AgentTabState
  store: AgentStore
  fs: AgentFsPort
  readOnly: boolean
  hasTerminalPort: boolean
  terminalOpen: boolean
  terminalOpening: boolean
}): React.JSX.Element {
  const t = useAgentT()
  const formatPath = useAgentPathFormatter()
  const taRef = useRef<HTMLTextAreaElement>(null)
  const listCompletionFiles = useMemo(() => createFileCompletionLoader(fs), [fs])
  const [completion, setCompletion] = useState<Completion | null>(null)
  const completionTicket = useRef(0)

  useAutoHeightTextarea(taRef, tab.ui.draft, tab.key)

  const snapshot = tab.snapshot
  const caps = snapshot?.capabilities
  const steerSupported = caps?.optional.steering.level === 'supported'
  const followUpSupported = caps?.optional.followUp.level === 'supported'
  const imagesSupported = caps?.optional.images.level !== 'unsupported'
  const compactSupported = caps?.optional.compaction.level === 'supported'
  const safetyUnknown = caps?.safety.preExecutionGate.level === 'unknown'
  const safetyUnprotected = caps?.safety.preExecutionGate.level === 'unsupported'
  const needsConsent =
    safetyUnprotected &&
    tab.binding !== null &&
    tab.ui.unprotectedConsentGeneration !== tab.binding.generation

  const isRunning = Boolean(snapshot && snapshot.state.execution !== 'idle')
  const transportStatus = snapshot?.state.transport.status
  const blocked =
    readOnly ||
    !tab.binding ||
    tab.healthMode !== 'active' ||
    tab.ui.submitting ||
    tab.ui.backendSwitching ||
    safetyUnknown ||
    (transportStatus !== undefined && transportStatus !== 'healthy' && transportStatus !== 'connecting')

  const detectTrigger = detectCompletionTrigger

  /** Drop the popup and invalidate any in-flight async completion so it cannot reappear. */
  function clearCompletion(): void {
    completionTicket.current++
    setCompletion(null)
  }

  // A completion belongs to one tab and one cursor position; never carry it across tabs.
  useEffect(() => {
    completionTicket.current++
    setCompletion(null)
    return () => { completionTicket.current++ }
  }, [tab.key, tab.cwd])

  async function updateCompletion(value: string, pos: number): Promise<void> {
    const ticket = ++completionTicket.current
    const trig = detectTrigger(value, pos)
    if (!trig) {
      setCompletion(null)
      return
    }
    if (trig.type === 'file') {
      setCompletion(null)
      // Failed reads are not cached, so a transient host failure can be retried on the next input.
      const files = await listCompletionFiles(tab.cwd).catch(() => [])
      // The user kept typing / moved the cursor / sent / switched tab while the listing was pending.
      if (ticket !== completionTicket.current || !taRef.current || taRef.current.value !== value || taRef.current.selectionStart !== pos) return
      const matches = files
        .filter(f => f.name.toLowerCase().startsWith(trig.prefix.toLowerCase()))
        .map(f => {
          const name = f.isDir ? f.name + '/' : f.name
          return { id: name, label: name }
        })
        .slice(0, 50)
      setCompletion({ ...trig, matches, selected: 0 })
      return
    }

    const matches = agentCommandCompletions(tab.ui.commands, trig.prefix, compactSupported ? t('压缩上下文') : undefined)
    setCompletion({ ...trig, matches, selected: 0 })
  }

  function applyCompletion(selected = completion?.selected ?? -1): void {
    if (!completion || selected < 0 || !taRef.current) return
    const ta = taRef.current
    const value = ta.value
    const pos = ta.selectionStart
    const trig = detectTrigger(value, pos)
    const match = completion.matches[selected]
    if (!trig || !isCompletionCurrent(completion, value, pos) || !match) {
      clearCompletion() // Stale popup: remove it rather than leaving a dead, Enter-swallowing list.
      return
    }
    const insert = trig.type === 'command' ? match.label : match.id
    const newValue = value.slice(0, trig.start) + insert + ' ' + value.slice(pos)
    store.setDraft(tab.key, newValue)
    clearCompletion()
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const p = trig.start + insert.length + 1
        ta.focus()
        ta.setSelectionRange(p, p)
      })
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    // Keys confirming or navigating an IME candidate (e.g. pinyin after @) belong to the IME.
    if ((e.nativeEvent as KeyboardEvent & { isComposing?: boolean }).isComposing || e.keyCode === 229) return
    if (completion && !isCompletionCurrent(completion, e.currentTarget.value, e.currentTarget.selectionStart)) {
      // Stale (cursor moved off the trigger, e.g. after an async listing): Enter must send, not no-op.
      clearCompletion()
    } else if (completion && completion.matches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setCompletion(c => c && { ...c, selected: (c.selected + 1) % c.matches.length })
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setCompletion(
          c => c && { ...c, selected: (c.selected - 1 + c.matches.length) % c.matches.length }
        )
        return
      }
      if (e.key === 'Tab') {
        e.preventDefault()
        applyCompletion()
        return
      }
      if (e.key === 'Escape') {
        clearCompletion()
        return
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        if (completion.selected >= 0 && completion.matches[completion.selected]) {
          e.preventDefault()
          applyCompletion()
          return
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void send()
    }
  }

  async function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>): Promise<void> {
    if (!imagesSupported || readOnly || tab.ui.backendSwitching) return
    const items = e.clipboardData?.items
    if (!items) return
    // Collect synchronously: preventDefault after an await is ignored, so the text would paste too.
    const files: File[] = []
    for (const item of items) {
      const file = item.type.startsWith('image/') ? item.getAsFile() : null
      if (file) files.push(file)
    }
    if (!files.length) return
    e.preventDefault()
    const images: AgentImage[] = []
    for (const file of files) {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      const m = dataUrl.match(/^data:(image\/[\w+-]+);base64,(.*)$/)
      if (m) images.push({ mimeType: m[1], data: m[2] })
    }
    if (images.length) store.setPendingImages(tab.key, prev => [...prev, ...images])
  }

  async function send(): Promise<void> {
    if (blocked) return
    try {
      clearCompletion()
      await store.submitDraft(tab.key, t('(图片)'))
    } catch {
      // Localized error state is already set on tab.ui.operationError.
    }
  }

  const modeDetail: Record<AgentSendMode, string> = {
    normal: t('普通排队（Outbox）'),
    priority: t('优先插队（Outbox 优先）'),
    steer: t('立即插话（Steer）'),
    followUp: t('原生排队（Follow up）'),
  }
  const modeIcon =
    tab.ui.sendMode === 'normal'
      ? 'send'
      : tab.ui.sendMode === 'steer' || tab.ui.sendMode === 'priority'
        ? 'steer'
        : 'queue'

  return (
    <div className="input-bar-wrap" data-tab-key={tab.key}>
      {(needsConsent || tab.ui.needsUnprotectedConfirmation) && (
        <div
          className="agent-unprotected-consent"
          role="alert"
          data-consent-required="unprotected-execution"
        >
          <span>
            {t('已知无保护执行确认（仅本次打开的当前代际有效，不持久化、不开启 YOLO）')}
          </span>
          <button
            type="button"
            disabled={readOnly || tab.ui.acknowledgingConsent || tab.ui.backendSwitching}
            data-action="acknowledge-unprotected"
            onClick={() => void store.acknowledgeUnprotectedExecution(tab.key)}
          >
            {t('我已了解并允许当前会话代际执行')}
          </button>
        </div>
      )}

      {safetyUnknown && (
        <div className="agent-safety-blocked" role="status" data-safety-blocked="unknown">
          {t('安全门控不可用')}
        </div>
      )}

      {completion && completion.matches.length > 0 && (
        <div className="completion-popup" role="listbox" aria-label={t('命令补全')}>
          {completion.matches.map((m, i) => (
            <div
              key={m.id}
              role="option"
              aria-selected={i === completion.selected}
              className={`completion-item ${i === completion.selected ? 'selected' : ''}`}
              onMouseDown={event => { event.preventDefault(); applyCompletion(i) }}
              onMouseEnter={() => setCompletion(c => c && { ...c, selected: i })}
            >
              <span className="completion-text">{m.label}</span>
              {m.description && <span className="completion-desc">{m.description}</span>}
            </div>
          ))}
        </div>
      )}

      <div className="input-bar">
        <div className="input-options" aria-label={t('当前会话设置')}>
          <AgentIconSelect
            label={t('发送方式')}
            detail={modeDetail[tab.ui.sendMode]}
            icon={modeIcon}
            value={tab.ui.sendMode}
            disabled={readOnly || tab.ui.backendSwitching}
            onChange={e => store.setSendMode(tab.key, e.target.value as AgentSendMode)}
          >
            <option value="normal">{t('普通排队（Outbox）')}</option>
            <option value="priority">{t('优先插队（Outbox 优先）')}</option>
            <option value="steer" disabled={!steerSupported}>
              {t('立即插话（Steer）')}
            </option>
            <option value="followUp" disabled={!followUpSupported}>
              {t('原生排队（Follow up）')}
            </option>
          </AgentIconSelect>

          {hasTerminalPort && (
            <AgentTooltipControl
              tooltip={
                terminalOpening
                  ? t('正在打开终端…')
                  : terminalOpen
                    ? t('隐藏终端')
                    : t('使用默认 shell 在 {cwd} 打开终端', { cwd: formatPath(tab.cwd) })
              }
            >
              <button
                type="button"
                className={`terminal-toggle icon-button${terminalOpen ? ' active' : ''}`}
                aria-label={t('打开当前会话终端')}
                aria-pressed={terminalOpen}
                disabled={readOnly || terminalOpening || tab.healthMode !== 'active' || tab.ui.backendSwitching}
                onClick={() => void store.toggleTerminal(tab.key)}
              >
                <Icon name="terminal" />
              </button>
            </AgentTooltipControl>
          )}
        </div>

        <div className="input-message">
          <textarea
            ref={taRef}
            value={tab.ui.draft}
            rows={1}
            disabled={readOnly || tab.healthMode === 'closing' || tab.ui.backendSwitching}
            placeholder={t('输入消息，@ 补全文件，/ 补全命令，粘贴图片，Enter 发送')}
            onChange={e => {
              store.setDraft(tab.key, e.target.value)
              void updateCompletion(e.target.value, e.target.selectionStart)
            }}
            onSelect={e => void updateCompletion(e.currentTarget.value, e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onPaste={e => void onPaste(e)}
          />

          <AgentTooltipControl
            tooltip={t(
              isRunning
                ? '加入待执行队列 · Enter'
                : '发送消息 · Enter 发送，Shift+Enter 换行'
            )}
          >
            <button
              type="button"
              className="btn-send icon-button"
              aria-label={t(isRunning ? '加入待执行队列' : '发送消息')}
              disabled={
                blocked || (!tab.ui.draft.trim() && tab.ui.pendingImages.length === 0)
              }
              onClick={() => void send()}
            >
              <Icon name="send" />
            </button>
          </AgentTooltipControl>

          {isRunning && (
            <AgentTooltipControl tooltip={t('停止当前会话（保留未发送及排队文字）')}>
              <button
                type="button"
                className="btn-stop icon-button"
                aria-label={t('停止当前会话')}
                disabled={readOnly || tab.ui.cancelling || tab.healthMode !== 'active'}
                onClick={() => void store.cancelSession(tab.key)}
              >
                <Icon name="stop" />
              </button>
            </AgentTooltipControl>
          )}
        </div>
      </div>

      {tab.ui.pendingImages.length > 0 && (
        <div className="image-previews">
          {tab.ui.pendingImages.map((img, i) => (
            <div key={i} className="image-preview">
              <img src={`data:${img.mimeType};base64,${img.data}`} alt={t('粘贴的图片')} />
              <button
                type="button"
                className="image-preview-remove"
                disabled={readOnly || tab.ui.backendSwitching}
                onClick={() =>
                  store.setPendingImages(tab.key, prev => prev.filter((_, j) => j !== i))
                }
                title={t('移除')}
                aria-label={t('移除')}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
