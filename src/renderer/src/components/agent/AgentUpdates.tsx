import { useEffect, useState } from 'react'
import type { AppUpdateState } from '../../../../shared/types'
import type { AgentUpdatesPort } from './agentContracts'
import { useAgentT } from './agentI18n'
import { AgentTooltipControl } from './AgentIcons'

function useAgentUpdate(updates: AgentUpdatesPort) {
  const [state, setState] = useState<AppUpdateState | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true, received = false
    const off = updates.onChanged?.(value => { received = true; if (active) { setState(value); setError('') } })
    void updates.get?.().then(value => { if (active && !received) setState(value) }).catch(() => { if (active) setError('failed') })
    return () => { active = false; off?.() }
  }, [updates])
  const action = async (kind: 'check' | 'install' | 'restart') => {
    setError('')
    try {
      const value = await updates[kind]?.()
      if (value && typeof value === 'object') setState(value)
    } catch { setError('failed') }
  }
  return { state, error, action }
}

/** Application-level local service only; no Agent/provider or legacy renderer dependency. */
export function AgentUpdatesSummary({ updates }: { updates: AgentUpdatesPort }): React.JSX.Element {
  const t = useAgentT()
  const { state, error, action } = useAgentUpdate(updates)
  const busy = state?.phase === 'checking' || state?.phase === 'installing'
  return <section className="app-update-details" aria-labelledby="agent-update-title" data-update-phase={state?.phase ?? 'loading'}>
    <h3 id="agent-update-title">{t('sPi 更新')}</h3>
    {state && <>
      <p>{t('当前版本：{version} · {target}', { version: state.currentVersion, target: state.target })}</p>
      <p role="status">{state.phase === 'ready' ? t('新版本 {version} 已安装，重启后生效。', { version: state.version ?? '' })
        : state.phase === 'installing' ? t('正在下载、校验并安装…')
        : state.phase === 'checking' ? t('正在检查 GitHub Releases…')
        : state.available ? t('发现新版本 {version}', { version: state.version ?? '' })
        : state.phase === 'current' ? t('当前已是最新稳定版。') : t('检查 GitHub 上的稳定版本。')}</p>
      {state.available && !state.supported && <p className="settings-error">{t('新版本暂未提供当前平台的安装包。')}</p>}
      {state.phase === 'installing' && <><progress aria-label={t('更新进度')} max={100} value={state.percent ?? 0} /><p className="settings-help update-progress">{state.progress || t('正在准备安装…')}</p></>}
      {state.size && state.phase !== 'ready' ? <p className="settings-help">{t('下载大小：{size} MiB', { size: (state.size / 1048576).toFixed(1) })}</p> : null}
      <p className="settings-help">{t('直接从 GitHub 下载当前系统与架构的安装包，校验后安装，不使用 npm。安装期间可继续使用；重启前会询问确认。')}</p>
      <p className="settings-help update-location">{t('安装目录：{path}', { path: state.installRoot })}</p>
      {state.commandPath && <p className="settings-help update-location">{t('启动命令：{path}', { path: state.commandPath })}</p>}
      <p className="settings-help">{t('手动解压的旧副本不会被覆盖。更新后请用新安装目录中的程序或上方的启动命令。')}</p>
      {state.target.startsWith('darwin-') && <p className="settings-help">{t('macOS 包仅有 ad-hoc 签名，未公证；请勿关闭系统安全保护。')}</p>}
    </>}
    {(error || state?.error) && <p className="settings-error" role="alert">{error ? t('更新操作失败，请重试。') : state?.error}</p>}
    <div className="app-update-actions">
      {updates.check && <button type="button" data-action="check-update" data-update-action="check" disabled={busy || state?.phase === 'ready'} onClick={() => void action('check')}>{t('检查更新')}</button>}
      {updates.install && state?.available && state.supported && state.phase !== 'ready' && <button type="button" data-action="install-update" data-update-action="install" disabled={busy} onClick={() => void action('install')}>{t(state.phase === 'error' ? '重试安装' : '下载并安装')}</button>}
      {updates.restart && state?.phase === 'ready' && <button type="button" data-action="restart-update" data-update-action="restart" onClick={() => void action('restart')}>{t('重启生效')}</button>}
    </div>
  </section>
}

export function AgentUpdateNotice({ updates, onOpen }: { updates: AgentUpdatesPort; onOpen: () => void }): React.JSX.Element | null {
  const t = useAgentT(), { state } = useAgentUpdate(updates)
  if (!state?.available) return null
  const label = state.phase === 'ready' ? t('更新已安装，重启生效') : t('发现新版本 {version}', { version: state.version ?? '' })
  return <AgentTooltipControl tooltip={label}><button type="button" className="tb-btn app-update-notice" aria-label={label} aria-haspopup="dialog" onClick={onOpen}>!</button></AgentTooltipControl>
}
