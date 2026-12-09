// xterm view of one Agent terminal. All I/O goes through the injected AgentTerminalController.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { agentErrorText, type AgentSessionTarget } from '../../../shared/agent/api'
import { agentTerminalKey, type AgentTerminalConnection, type AgentTerminalController, type AgentTerminalView } from '../agentTerminals'
import { useAgentLanguage, useAgentPathFormatter, useAgentT } from './agent/agentI18n'
import { AgentContextMenu, Icon, agentMenuPosition, type AgentMenuPosition } from './agent/AgentIcons'

function terminalTheme(): ITheme {
  const css = getComputedStyle(document.documentElement)
  const value = (name: string) => css.getPropertyValue(name).trim()
  const light = document.documentElement.dataset.theme === 'light'
  const high = document.documentElement.dataset.theme === 'high-contrast'
  const colors = light
    ? ['#1b2533', '#9f172a', '#226832', '#754900', '#145dcc', '#7b2190', '#006b75', '#475569']
    : high ? ['#ffffff', '#ff8686', '#00ff66', '#ffff00', '#66b3ff', '#ff8fff', '#00ffff', '#ffffff']
      : ['#999999', '#ff8686', '#98c379', '#e5c07b', '#6da7ff', '#d69df0', '#66c5d6', '#dddddd']
  return {
    background: value('--bg'), foreground: value('--fg'), cursor: value('--focus'),
    selectionBackground: high ? value('--accent') : value('--selected'), selectionForeground: high ? '#000000' : value('--fg'),
    black: colors[0], red: colors[1], green: colors[2], yellow: colors[3], blue: colors[4], magenta: colors[5], cyan: colors[6], white: colors[7],
    brightBlack: colors[0], brightRed: colors[1], brightGreen: colors[2], brightYellow: colors[3], brightBlue: colors[4], brightMagenta: colors[5], brightCyan: colors[6], brightWhite: colors[7]
  }
}

export function useAgentTerminals(controller: AgentTerminalController) {
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
}

/** Keeps every open terminal mounted (hidden ones included) and shows only the active target's. */
export function AgentTerminalViews({ controller, activeTarget }: { controller: AgentTerminalController; activeTarget: AgentSessionTarget | null }): React.JSX.Element {
  const state = useAgentTerminals(controller)
  const t = useAgentT(), language = useAgentLanguage()
  const activeKey = activeTarget ? agentTerminalKey(activeTarget) : ''
  const orphanError = activeKey && !state.terminals[activeKey] ? state.errors[activeKey] : undefined
  return <>
    {Object.entries(state.terminals).map(([key, view]) => <AgentTerminalPanel
      key={`${key}:${view.terminalId}:${view.attachment}`} controller={controller} view={view}
      visible={key === activeKey && !view.hidden} errorText={state.errors[key] ? agentErrorText(state.errors[key], language) : undefined} />)}
    {activeKey && state.opening[activeKey] && <div className="terminal-loading">{t('正在打开终端…')}</div>}
    {orphanError && activeTarget && <div role="alert" className="terminal-error">
      {t('启动终端失败：{error}', { error: agentErrorText(orphanError, language) })}
      <button type="button" onClick={() => controller.clearError(activeTarget)}>{t('关闭提示')}</button>
    </div>}
  </>
}

export default function AgentTerminalPanel({ controller, view, visible, errorText }: { controller: AgentTerminalController; view: AgentTerminalView; visible: boolean; errorText?: string }): React.JSX.Element {
  const t = useAgentT(), formatPath = useAgentPathFormatter()
  const host = useRef<HTMLDivElement>(null)
  const terminal = useRef<Terminal | null>(null)
  const fitNow = useRef<() => void>(() => {})
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const lastFocus = useRef(0)
  const [attached, setAttached] = useState(false)
  const [localError, setLocalError] = useState('')
  const [menu, setMenu] = useState<{ position: AgentMenuPosition; selection: string } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  useEffect(() => { if (!visible) closeMenu() }, [visible, closeMenu])
  const target = { sessionId: view.sessionId, generation: view.generation }
  const report = (error: unknown) => setLocalError(String(error))
  function paste(): void {
    void navigator.clipboard.readText().then(text => { if (visibleRef.current) { terminal.current?.paste(text); terminal.current?.focus() } }).catch(report)
  }
  function copy(text: string): void {
    void navigator.clipboard.writeText(text).then(() => { if (visibleRef.current) terminal.current?.focus() }).catch(report)
  }

  useEffect(() => {
    if (!host.current) return
    let disposed = false, frame = 0
    let connection: AgentTerminalConnection | undefined
    setAttached(false); setLocalError('')
    const term = new Terminal({
      cols: 80, rows: 12, scrollback: 2000, fontSize: 14,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
      cursorBlink: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      screenReaderMode: true, theme: terminalTheme(), linkHandler: { activate: () => {} }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host.current)
    terminal.current = term
    // Terminal bytes are never HTML or an instruction to access the clipboard / open a browser.
    const osc52 = term.parser.registerOscHandler(52, () => true)
    const input = term.onData(data => connection?.input(data))
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown' || !event.ctrlKey || !event.shiftKey) return true
      if (event.key.toLowerCase() === 'c') { if (term.hasSelection()) copy(term.getSelection()); return false }
      if (event.key.toLowerCase() === 'v') { paste(); return false }
      return true
    })
    fitNow.current = () => {
      if (disposed || !host.current || !visibleRef.current || host.current.clientWidth === 0 || host.current.clientHeight === 0) return
      fit.fit()
      term.refresh(0, term.rows - 1)
      connection?.resize(term.cols, term.rows)
    }
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => fitNow.current())
    })
    resize.observe(host.current)
    const theme = new MutationObserver(() => { term.options.theme = terminalTheme() })
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    connection = controller.connect(target, {
      write: (data, done) => { if (!disposed) term.write(data, done) },
      ready: () => { if (!disposed) { setAttached(true); fitNow.current() } }
    })
    return () => {
      disposed = true
      cancelAnimationFrame(frame)
      connection?.dispose(); resize.disconnect(); theme.disconnect(); input.dispose(); osc52.dispose(); term.dispose()
      terminal.current = null
      fitNow.current = () => {}
    }
  }, [controller, view.sessionId, view.generation, view.terminalId, view.attachment])

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!visible) return
      fitNow.current()
      if (lastFocus.current !== view.focusRequest) { terminal.current?.focus(); lastFocus.current = view.focusRequest }
    })
    return () => cancelAnimationFrame(frame)
  }, [visible, view.focusRequest])

  return (
    <section className="terminal-panel" hidden={!visible} data-session-id={view.sessionId} data-terminal-generation={view.generation}
      data-terminal-id={view.terminalId} data-attached={attached} aria-label={t('终端：{cwd}', { cwd: formatPath(view.cwd) })}>
      <header className="terminal-header">
        <strong>{t('终端')}</strong>
        <span className="terminal-shell" title={formatPath(view.shell)}>{view.shell.split(/[/\\]/).pop()}</span>
        <span className="terminal-cwd" title={formatPath(view.cwd)}>{formatPath(view.cwd)}</span>
        <button type="button" className="terminal-hide" title={t('隐藏终端')} aria-label={t('隐藏终端')} onClick={() => controller.hide(target)}>−</button>
        <button type="button" className="terminal-close" title={t('关闭终端')} aria-label={t('关闭终端')} onClick={() => void controller.close(target)}><Icon name="close" /></button>
      </header>
      {(errorText || localError) && <div role="alert" className="terminal-error">{errorText || localError}</div>}
      <div className="terminal-body" ref={host} onContextMenu={event => { event.preventDefault(); setMenu({ position: agentMenuPosition(event), selection: terminal.current?.getSelection() || '' }) }} />
      {menu && visible && <AgentContextMenu position={menu.position} onClose={closeMenu} items={[
        { label: t('复制'), disabled: !menu.selection, action: () => copy(menu.selection) },
        { label: t('粘贴'), disabled: !attached, action: paste },
        { label: t('全选'), action: () => { terminal.current?.selectAll(); terminal.current?.focus() } },
        { label: t('清屏'), action: () => { terminal.current?.clear(); terminal.current?.focus() } },
        { label: t('隐藏终端'), action: () => controller.hide(target) },
        { label: t('关闭终端'), danger: true, action: () => void controller.close(target) }
      ]} />}
    </section>
  )
}
