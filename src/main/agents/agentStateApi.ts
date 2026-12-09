// Local-only `agent-state:*` bridge. Prepared module: no production entry imports it before the stage-7 cutover.
import { AGENT_STATE_CHANGED, AGENT_STATE_CHANNELS, type AgentStateApiCalls } from '../../shared/agent/bootstrap'
import type { AgentApiResult } from '../../shared/agent/api'
import { AgentOperationError, type AgentHost, type AgentOperationErrorCode } from '../../shared/agent/types'
import type { ApiRegistry, Caller } from '../api/registry'
import { agentScopeKey, type AgentBootstrap } from '../config/agentBootstrap'

export interface AgentStateApiDependencies {
  api: ApiRegistry
  bootstrap: AgentBootstrap
  /** Throws unless the caller is the main frame of a live application window on this computer. */
  requireLocal(caller: Caller): void
  /** Main-owned window binding (local window, or the paired host of a remote window). Never caller input. */
  windowHost(caller: Caller): AgentHost
  emitLocal(caller: Caller, channel: typeof AGENT_STATE_CHANGED): void
}

type Parser = (value: unknown) => unknown
const codes: readonly AgentOperationErrorCode[] = ['unsupported', 'unavailable', 'conflict', 'invalid-request', 'delivery-uncertain']
const invalid = (): never => { throw new AgentOperationError('invalid-request') }
const text: Parser = value => typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : invalid()
const count: Parser = value => Number.isSafeInteger(value) && (value as number) > 0 ? value : invalid()
const source: Parser = value => value === 'gui' || value === 'remote' ? value : invalid()
const sources: Parser = value => Array.isArray(value) && value.length > 0 && value.length <= 2 ? value.map(source) : invalid()
function strict(fields: Record<string, Parser>): Parser {
  return value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
    const input = value as Record<string, unknown>
    if (Object.keys(input).some(key => !Object.hasOwn(fields, key))) return invalid()
    return Object.fromEntries(Object.entries(fields).map(([key, parse]) => [key, parse(input[key])]))
  }
}
const target = strict({ sessionId: text, generation: count })
const outcome: Parser = value => {
  const status = (value as { status?: unknown } | null)?.status
  if (status === 'restored') return strict({ status: () => status, target })(value)
  if (status === 'unavailable') return strict({ status: () => status, code: code => codes.includes(code as AgentOperationErrorCode) ? code : invalid() })(value)
  return invalid()
}
// Entry-level validation of the snapshot belongs to the coordinator, which knows the unavailable placeholders.
const layout: Parser = value => value && typeof value === 'object' && !Array.isArray(value) ? value : invalid()
const none: Parser = value => value === undefined ? undefined : invalid()
const requests: Record<keyof AgentStateApiCalls, Parser> = {
  get: none, retry: none, beginRestore: none,
  skipSources: strict({ decisionId: count, sources }),
  dismissNotice: strict({ source }),
  claimRestore: strict({ lease: text, itemId: text }),
  reportRestore: strict({ lease: text, itemId: text, outcome }),
  completeRestore: strict({ lease: text }),
  acquireAutosave: strict({ version: count }),
  saveLayout: strict({ lease: text, version: count, layout }),
  discardUnavailable: strict({ lease: text, version: count, itemId: text })
}

/** Every channel is registered remote:false. Return value: release(owner) on window close/crash/reload, close() on disposal. */
export function registerAgentStateApi(deps: AgentStateApiDependencies) {
  let disposed = false
  const windows = new Map<string, { caller: Caller; key: string }>()
  const incarnations = new Map<string, object>()
  function bound(caller: Caller): AgentHost {
    if (disposed) throw new AgentOperationError('unavailable')
    deps.requireLocal(caller)
    if (caller.kind !== 'local') throw new AgentOperationError('unavailable')
    const host = deps.windowHost(caller)
    windows.set(caller.owner, { caller, key: agentScopeKey(host) })
    return host
  }
  function release(owner: string): void { windows.delete(owner); incarnations.delete(owner); deps.bootstrap.release(owner) }
  const off = deps.bootstrap.onChanged(key => {
    for (const [owner, entry] of [...windows]) {
      if (key !== null && entry.key !== key) continue
      try { deps.requireLocal(entry.caller); deps.emitLocal(entry.caller, AGENT_STATE_CHANGED) }
      catch { windows.delete(owner) }
    }
  })
  async function invoke(method: keyof AgentStateApiCalls, caller: Caller, args: unknown[]): Promise<AgentApiResult<unknown>> {
    try {
      let host = bound(caller)
      if (args.length > 1) invalid()
      const r = requests[method](args[0]) as any
      let incarnation = incarnations.get(caller.owner)
      if (!incarnation) incarnations.set(caller.owner, incarnation = {})
      /** A window released while initialization ran must not regain a scope or lease. */
      const resumed = async (work: Promise<void>) => {
        await work
        if (incarnations.get(caller.owner) !== incarnation) throw new AgentOperationError('unavailable')
        host = bound(caller)
      }
      const bootstrap = deps.bootstrap, owner = caller.owner
      let value: unknown
      switch (method) {
        // Only these two may start initialization; an early restore or autosave is refused, never triggers it.
        case 'get': await resumed(bootstrap.prepare()); value = bootstrap.view(owner, host); break
        case 'retry': await resumed(bootstrap.retry()); value = bootstrap.view(owner, host); break
        case 'skipSources': value = await bootstrap.skipSources(owner, host, r.decisionId, r.sources); await resumed(Promise.resolve()); break
        case 'dismissNotice': value = bootstrap.dismissNotice(owner, host, r.source); break
        case 'beginRestore': value = bootstrap.beginRestore(owner, host); break
        case 'claimRestore': value = bootstrap.claimRestore(owner, host, r.lease, r.itemId); break
        case 'reportRestore': value = bootstrap.reportRestore(owner, host, r.lease, r.itemId, r.outcome); break
        case 'completeRestore': value = bootstrap.completeRestore(owner, host, r.lease); break
        case 'acquireAutosave': value = bootstrap.acquireAutosave(owner, host, r.version); break
        case 'saveLayout': value = bootstrap.saveLayout(owner, host, r.lease, r.version, r.layout); break
        case 'discardUnavailable': value = bootstrap.discardUnavailable(owner, host, r.lease, r.version, r.itemId); break
      }
      return { ok: true, value }
    } catch (error) {
      const known = error as { name?: unknown; code?: unknown }
      const code = known?.name === 'AgentOperationError' && codes.includes(known.code as AgentOperationErrorCode) ? known.code as AgentOperationErrorCode : 'unavailable'
      // Never forward native error text: it can contain local paths or file contents.
      return { ok: false, error: { code } }
    }
  }
  for (const method of Object.keys(AGENT_STATE_CHANNELS) as Array<keyof AgentStateApiCalls>) deps.api.handle(AGENT_STATE_CHANNELS[method], (caller, ...args) => invoke(method, caller, args), { remote: false })
  return {
    release,
    close(): void {
      if (disposed) return
      disposed = true; off()
      for (const owner of new Set([...windows.keys(), ...incarnations.keys()])) release(owner)
    }
  }
}
