import type { AgentApiResult } from '../../../../shared/agent/api'
import type { AgentStateLocalApi } from '../../../../shared/agent/bootstrap'
import { AgentOperationError } from '../../../../shared/agent/types'
import type { AgentBootstrapPort } from './agentContracts'

async function unwrap<T>(promise: Promise<AgentApiResult<T>>): Promise<T> {
  const result = await promise
  if (!result.ok) throw new AgentOperationError(result.error.code)
  return result.value
}

/** Adapts the real preload `AgentStateLocalApi` (`agent-state:*`) into `AgentBootstrapPort`. */
export function createAgentBootstrapPort(stateApi: AgentStateLocalApi): AgentBootstrapPort {
  return {
    getView: () => unwrap(stateApi.get()),
    skipSources: (decisionId, sources) => unwrap(stateApi.skipSources({ decisionId, sources })),
    retry: () => unwrap(stateApi.retry()),
    dismissNotice: source => unwrap(stateApi.dismissNotice({ source })),
    beginRestore: () => unwrap(stateApi.beginRestore()),
    claimRestore: (lease, itemId) => unwrap(stateApi.claimRestore({ lease, itemId })),
    reportRestore: (lease, itemId, outcome) =>
      unwrap(stateApi.reportRestore({ lease, itemId, outcome })),
    completeRestore: lease => unwrap(stateApi.completeRestore({ lease })),
    acquireAutosave: version => unwrap(stateApi.acquireAutosave({ version })),
    saveLayout: (lease, version, layout) =>
      unwrap(stateApi.saveLayout({ lease, version, layout })),
    discardUnavailable: (lease, version, itemId) =>
      unwrap(stateApi.discardUnavailable({ lease, version, itemId })),
    onChanged: listener => stateApi.onChanged(listener),
  }
}
