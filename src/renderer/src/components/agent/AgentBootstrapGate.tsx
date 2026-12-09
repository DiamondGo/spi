import { useState } from 'react'
import type { AgentBootstrapView } from '../../../../shared/agent/bootstrap'
import type { LegacyAgentSource } from '../../../../shared/agent/persistence'
import type { AgentStore } from '../../agentStore'
import { localizeBootstrapCode, useAgentLanguage, useAgentT } from './agentI18n'

export function AgentBootstrapGate({
  bootstrap,
  store,
  onOpenSettings,
  readOnly = false,
}: {
  bootstrap: AgentBootstrapView
  store: AgentStore
  onOpenSettings: () => void
  readOnly?: boolean
}): React.JSX.Element | null {
  const t = useAgentT()
  const language = useAgentLanguage()
  const [selectedSkip, setSelectedSkip] = useState<Set<LegacyAgentSource>>(new Set())
  const [busy, setBusy] = useState(false)

  if (bootstrap.phase === 'ready' || readOnly && (bootstrap.phase === 'initialized' || bootstrap.phase === 'restoring')) {
    const notices = bootstrap.notices ?? []
    if (!notices.length) return null
    return (
      <div className="agent-bootstrap-notices" role="status">
        {notices.map((notice, idx) => {
          const dismissSource =
            'source' in notice
              ? notice.source
              : notice.sources.length === 1
                ? notice.sources[0]
                : undefined
          return (
            <div key={`${notice.code}-${idx}`} className="agent-notice-banner">
              <span>{localizeBootstrapCode(notice.code, language)}</span>
              {dismissSource && (
                <button
                  type="button"
                  onClick={() => void store.dismissBootstrapNotice(dismissSource)}
                >
                  {t('关闭提示')}
                </button>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  if (bootstrap.phase === 'checking' || bootstrap.phase === 'initialized') {
    return (
      <div className="agent-bootstrap-gate" data-bootstrap-phase={bootstrap.phase}>
        <div className="agent-bootstrap-card" role="status">
          <p>{t('正在检查本地状态…')}</p>
          <div className="agent-bootstrap-actions">
            <button type="button" onClick={onOpenSettings}>
              {t('打开设置')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (bootstrap.phase === 'restoring') {
    return (
      <div
        className="agent-bootstrap-restoring"
        role="status"
        data-bootstrap-phase="restoring"
        data-restore-held={String(bootstrap.held)}
      >
        {t(bootstrap.held ? '正在恢复上次打开的会话…' : '另一个窗口正在恢复会话，请稍候…')}
      </div>
    )
  }

  if (bootstrap.phase === 'needs-user-decision') {
    const problems = bootstrap.problems ?? []
    const allSelected =
      problems.length > 0 && problems.every(problem => selectedSkip.has(problem.source))

    function toggleSource(source: LegacyAgentSource): void {
      setSelectedSkip(prev => {
        const next = new Set(prev)
        if (next.has(source)) next.delete(source)
        else next.add(source)
        return next
      })
    }

    async function continueWithSkip(): Promise<void> {
      if (bootstrap.phase !== 'needs-user-decision' || !bootstrap.canDecide) return
      setBusy(true)
      try {
        await store.skipLegacySources(bootstrap.decisionId, [...selectedSkip])
      } finally {
        setBusy(false)
      }
    }

    async function recheck(): Promise<void> {
      setBusy(true)
      try {
        await store.retryBootstrap()
      } finally {
        setBusy(false)
      }
    }

    return (
      <div
        className="agent-bootstrap-gate"
        role="region"
        aria-label={t('需要确认旧配置导入')}
        data-bootstrap-phase="needs-user-decision"
        data-can-decide={String(bootstrap.canDecide)}
      >
        <div className="agent-bootstrap-card">
          <h2>{t('需要确认旧配置导入')}</h2>
          <p>
            {t(
              bootstrap.canDecide
                ? '以下旧配置不可用或格式无效；只有勾选明确跳过的来源后才会继续初始化，未勾选的异常来源不会被静默丢弃。'
                : '仅本地主窗口可决定跳过旧配置。'
            )}
          </p>
          <ul className="agent-bootstrap-problems">
            {problems.map(problem => (
              <li key={problem.source}>
                <label>
                  <input
                    type="checkbox"
                    checked={selectedSkip.has(problem.source)}
                    disabled={busy || !bootstrap.canDecide}
                    onChange={() => toggleSource(problem.source)}
                  />
                  <span>
                    {t(
                      problem.source === 'gui'
                        ? '跳过旧 GUI 配置（spi-config.json）'
                        : '跳过旧远程配置（spi-remote-hosts.json）'
                    )}{' '}
                    (
                    {t(
                      problem.status === 'invalid'
                        ? '来源状态：无效 JSON 或格式不兼容'
                        : '来源状态：不可读'
                    )}
                    )
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="agent-bootstrap-actions">
            <button
              type="button"
              disabled={busy || !bootstrap.canDecide || !allSelected}
              data-action="bootstrap-skip"
              onClick={() => void continueWithSkip()}
            >
              {t('继续初始化（跳过所选来源）')}
            </button>
            <button
              type="button"
              disabled={busy}
              data-action="bootstrap-retry"
              onClick={() => void recheck()}
            >
              {t('重新检查')}
            </button>
            <button type="button" onClick={onOpenSettings}>
              {t('打开设置')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="agent-bootstrap-gate"
      role="alert"
      data-bootstrap-phase="blocked"
      data-state-problem={bootstrap.reason}
    >
      <div className="agent-bootstrap-card">
        <h2>{localizeBootstrapCode(bootstrap.reason, language)}</h2>
        <p>
          {t(
            '新状态文件不可用，已阻止自动写入或恢复会话。你可以查看/修改设置或重新检查，但不会自动覆盖已有文件。'
          )}
        </p>
        <div className="agent-bootstrap-actions">
          <button
            type="button"
            disabled={busy}
            data-action="bootstrap-retry"
            onClick={async () => {
              setBusy(true)
              try {
                await store.retryBootstrap()
              } finally {
                setBusy(false)
              }
            }}
          >
            {t('重新检查')}
          </button>
          <button type="button" data-action="open-settings" onClick={onOpenSettings}>
            {t('打开设置')}
          </button>
        </div>
      </div>
    </div>
  )
}
