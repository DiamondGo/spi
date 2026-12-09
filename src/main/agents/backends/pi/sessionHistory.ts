import { realpath } from 'fs/promises'
import { assertAgentOperation } from '../../agentOperationLease'
import type { SessionMeta } from '../../../../shared/types'
import { createSessionFileOperations } from '../../../pi/sessionFiles'
import { scanSessionScope } from '../../../pi/sessionScanner'
import { nativePiPathContext, piCwdSlug, piPathApi, piPathKey, resolvePiPath, resolvePiSessionScope, type PiPathContext, type PiSessionScope } from './sessionPaths'

export interface PiSessionHistoryOptions {
  /** Trusted host/test context. Production defaults to the native inherited environment, never GUI paths. */
  context?: () => PiPathContext
  trash?: (file: string) => Promise<void>
}
/** One Pi/default catalog and mutation authority shared by legacy GUI and the standard backend port.
 * Passive creation. No Pi process/RPC, config writes, persisted roots, timers, or arbitrary locator discovery.
 */
export function createPiSessionHistory(options: PiSessionHistoryOptions = {}) {
  const readContext = options.context ?? (() => nativePiPathContext()), trash = options.trash
  const knownCwds = new Set<string>(), observed = new Map<string, { cwd: string; file: string }>()
  function rememberCwd(cwd: string): void {
    if (typeof cwd !== 'string' || !cwd || cwd.includes('\0')) return
    knownCwds.add(cwd)
    if (knownCwds.size > 256) knownCwds.delete(knownCwds.values().next().value!)
  }
  function resolveFile(cwd: string, file: string): string {
    const base = readContext(), context = { ...base, cwd: resolvePiPath(cwd, base) }
    return resolvePiPath(file, context)
  }
  /** Only a trusted NEW native session may establish a wrapper-selected root. Resuming a caller locator cannot. */
  function observeNewSession(cwd: string, file: string): void {
    const context = { ...readContext(), cwd }, resolved = resolveFile(cwd, file)
    rememberCwd(cwd)
    const key = piPathKey(resolved, context)
    observed.set(key, { cwd, file: resolved })
    if (observed.size > 256) observed.delete(observed.keys().next().value!)
  }
  async function canonical(path: string): Promise<string> { try { return await realpath(path) } catch { return path } }
  async function scopes(): Promise<PiSessionScope[]> {
    const base = { ...readContext() }, result: PiSessionScope[] = [], keys = new Set<string>(), resolved = new Map<string, PiSessionScope>()
    const add = async (scope: PiSessionScope) => {
      const root = await canonical(scope.root), key = scope.layout + ':' + piPathKey(root, scope.context) + ':' + piPathKey(scope.root, scope.context)
      if (!keys.has(key)) { keys.add(key); result.push(scope) }
    }
    for (const cwd of new Set([base.cwd, ...knownCwds, ...[...observed.values()].map(item => item.cwd)])) {
      const scope = await resolvePiSessionScope(base, cwd)
      resolved.set(cwd, scope); await add(scope)
    }
    for (const item of observed.values()) {
      const predicted = resolved.get(item.cwd)!, api = piPathApi(predicted.context)
      const parent = await canonical(api.dirname(item.file))
      const expected = await canonical(predicted.layout === 'flat' ? predicted.root : api.join(predicted.root, piCwdSlug(predicted.context.cwd)))
      // Do not turn an ordinary default cwd subdirectory into an unrestricted flat scope.
      if (piPathKey(parent, predicted.context) !== piPathKey(expected, predicted.context)) await add({ root: parent, layout: 'flat', context: predicted.context })
    }
    return result
  }
  const files = createSessionFileOperations(scopes, readContext)
  async function scanSessions(cwd: string): Promise<SessionMeta[]> {
    rememberCwd(cwd)
    const scope = await resolvePiSessionScope({ ...readContext() }, cwd), items = await scanSessionScope(scope, scope.context.cwd)
    const seen = new Set(items.map(item => piPathKey(item.path, scope.context))), roots = new Set([scope.layout + ':' + piPathKey(await canonical(scope.root), scope.context)])
    for (const extra of await scopes()) {
      const rootKey = extra.layout + ':' + piPathKey(await canonical(extra.root), extra.context)
      if (extra.layout !== 'flat' || roots.has(rootKey)) continue
      roots.add(rootKey)
      for (const item of await scanSessionScope(extra, scope.context.cwd)) {
        const key = piPathKey(item.path, scope.context)
        if (!seen.has(key)) { seen.add(key); items.push(item) }
      }
    }
    return items.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path))
  }
  async function scanRecent(limit = 50): Promise<SessionMeta[]> {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000) throw new Error('Invalid session list limit')
    const context = readContext(), found = new Map<string, SessionMeta>(), roots = new Set<string>()
    for (const scope of await scopes()) {
      const key = scope.layout + ':' + piPathKey(await canonical(scope.root), scope.context)
      if (roots.has(key)) continue
      roots.add(key)
      for (const item of await scanSessionScope(scope, undefined, limit)) found.set(piPathKey(item.path, context), item)
    }
    return [...found.values()].sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path)).slice(0, limit)
  }
  async function prepareTrashSessionFile(file: string): Promise<() => Promise<void>> {
    if (!trash) throw new Error('Pi history trash operation is unavailable')
    const before = await files.inspectSessionFile(file)
    let consumed = false
    return async () => {
      if (consumed) throw new Error('Session trash operation already attempted')
      consumed = true
      // The native owner stops first. A different file placed at the old path must not be trashed.
      const current = await files.inspectSessionFile(file)
      if (current.file !== before.file || current.stats.dev !== before.stats.dev || current.stats.ino !== before.stats.ino || current.header.id !== before.header.id || current.header.cwd !== before.header.cwd) throw new Error('Session file changed before trash')
      assertAgentOperation()
      await trash(current.file)
    }
  }
  async function trashSessionFile(file: string): Promise<void> { await (await prepareTrashSessionFile(file))() }
  return { ...files, rememberCwd, resolveFile, observeNewSession, scanSessions, scanRecent, prepareTrashSessionFile, trashSessionFile, canTrash: !!trash }
}
export type PiSessionHistory = ReturnType<typeof createPiSessionHistory>
