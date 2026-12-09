import React from 'react'
import ReactDOM from 'react-dom/client'
import AgentApp from './AgentApp'
import { createAgentAppPorts } from './agentComposition'
import './styles.css'
import './themes.css'
import './workspace-actions.css'

const root = ReactDOM.createRoot(document.getElementById('root')!)
/** Do not guess local scope after a failed host query. Reconnect/restore is owned by the standard store. */
async function boot(): Promise<void> {
  try {
    const [settings, remoteWindow] = await Promise.all([window.spi.getAppSettings(), window.spi.getRemoteWindow()])
    document.documentElement.dataset.theme = settings.theme
    document.documentElement.lang = settings.language === 'zh' ? 'zh-CN' : 'en'
    const ports = createAgentAppPorts(window.spi, remoteWindow)
    root.render(<React.StrictMode><AgentApp ports={ports} initialSettings={settings} /></React.StrictMode>)
  } catch {
    root.render(<main role="alert"><p>无法确认窗口状态。请重试。 / Could not confirm this window's state.</p><button onClick={() => void boot()}>重试 / Retry</button></main>)
  }
}
void boot()
