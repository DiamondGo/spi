import { constants } from 'fs'
import { assertAgentOperation } from '../agents/agentOperationLease'
import { lstat, open, realpath, type FileHandle } from 'fs/promises'
import type { Stats } from 'fs'
import { randomUUID } from 'crypto'
import { StringDecoder } from 'string_decoder'
import { canonicalPiFilePath, canonicalPiFileCandidate, nativePiPathContext, piAgentDirectory, piPathApi, piPathKey, resolvePiPath, resolvePiSessionScope, type PiPathContext, type PiSessionScope } from '../agents/backends/pi/sessionPaths'

export interface PiSessionHeader { type: 'session'; id: string; cwd: string; timestamp?: string }
export interface CheckedPiSession { file: string; header: PiSessionHeader; stats: Stats }
export type PiScopeInput = string | PiSessionScope
/** Compatibility helper for callers explicitly requesting the default grouped root, not catalog authority. */
export function sessionRoot(): string { const context = nativePiPathContext(); return piPathApi(context).join(piAgentDirectory(context), 'sessions') }
export function sessionName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Session name must contain 1–120 characters on one line')
  return value.trim()
}
export async function sessionScope(input?: PiScopeInput): Promise<PiSessionScope> {
  if (input && typeof input !== 'string') return input
  const context = nativePiPathContext()
  return input ? { root: resolvePiPath(input, context), layout: 'grouped', context } : resolvePiSessionScope(context)
}
function within(relative: string, scope: PiSessionScope): boolean {
  const api = piPathApi(scope.context)
  return !!relative && relative !== '..' && !relative.startsWith('..' + api.sep) && !api.isAbsolute(relative)
}
function sameFile(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino && a.isFile() && b.isFile() }
async function headerFrom(handle: FileHandle): Promise<PiSessionHeader> {
  const buffer = Buffer.alloc(4096), decoder = new StringDecoder('utf8'); let pending = '', offset = 0
  while (offset < 1024 * 1024) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, 1024 * 1024 - offset), offset)
    offset += bytesRead; pending += bytesRead ? decoder.write(buffer.subarray(0, bytesRead)) : decoder.end()
    let end: number
    while ((end = pending.indexOf('\n')) >= 0 || (!bytesRead && pending.length)) {
      const line = (end >= 0 ? pending.slice(0, end) : pending).replace(/^\uFEFF/, '').trim(); pending = end >= 0 ? pending.slice(end + 1) : ''
      if (!line) continue
      try {
        const value = JSON.parse(line)
        if (value?.type === 'session' && typeof value.id === 'string' && value.id && typeof value.cwd === 'string' && value.cwd && !value.cwd.includes('\0')) return { type: 'session', id: value.id, cwd: value.cwd, ...(typeof value.timestamp === 'string' ? { timestamp: value.timestamp } : {}) }
      } catch { /* Never include transcript text in a parse error. */ }
      throw new Error('Invalid Pi session header')
    }
    if (!bytesRead) break
  }
  throw new Error('Invalid Pi session header')
}
/** One declared native layout, not arbitrary recursive ancestry. Root aliases are allowed; links inside are not. */
export async function inspectSessionFile(value: unknown, scope: PiSessionScope): Promise<CheckedPiSession> {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('Invalid session file')
  const api = piPathApi(scope.context), file = resolvePiPath(value, scope.context), lexicalRoot = resolvePiPath(scope.root, scope.context)
  if (api.extname(file) !== '.jsonl') throw new Error('Invalid session file')
  const root = await realpath(lexicalRoot), fromAlias = api.relative(lexicalRoot, file), fromReal = api.relative(root, file)
  const direct = within(fromAlias, scope) || within(fromReal, scope)
  let rel = within(fromAlias, scope) ? fromAlias : within(fromReal, scope) ? fromReal : ''
  if (!rel) {
    // A directory alias may point into an authorized root. Only resolve its parent metadata;
    // never read an arbitrary file header to infer new authority, and never follow the leaf link.
    const parent = await realpath(api.dirname(file)), candidate = api.relative(root, api.join(parent, api.basename(file)))
    if (within(candidate, scope)) rel = candidate
  }
  const parts = rel.split(api.sep)
  if (!rel || parts.length !== (scope.layout === 'flat' ? 1 : 2)) throw new Error('Session file is outside the Pi session directory')
  const actual = api.join(root, rel), inputInfo = await lstat(file)
  if (!inputInfo.isFile() || inputInfo.isSymbolicLink()) throw new Error('Invalid session file')
  if (scope.layout === 'grouped' && direct && (await lstat(api.dirname(file))).isSymbolicLink()) throw new Error('Invalid session directory link')
  if (scope.layout === 'grouped') {
    const directory = await lstat(api.dirname(actual))
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Invalid session directory link')
  }
  const stats = await lstat(actual)
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('Invalid session file')
  const [canonical, parent] = await Promise.all([realpath(actual), realpath(api.dirname(actual))])
  if (piPathKey(canonical, scope.context) !== piPathKey(actual, scope.context) || piPathKey(parent, scope.context) !== piPathKey(api.dirname(actual), scope.context)) throw new Error('Session file is outside the Pi session directory')
  const handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!sameFile(stats, await handle.stat())) throw new Error('Session file changed')
    const header = await headerFrom(handle)
    return { file: actual, header, stats }
  } finally { await handle.close() }
}
export async function checkedSessionFile(value: unknown, input?: PiScopeInput): Promise<string> { return (await inspectSessionFile(value, await sessionScope(input))).file }
async function renameChecked(value: unknown, valueName: unknown, check: (value: unknown) => Promise<CheckedPiSession>): Promise<string> {
  const name = sessionName(valueName), saved = await check(value)
  const handle = await open(saved.file, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!sameFile(saved.stats, await handle.stat())) throw new Error('Session file changed')
    const buffer = Buffer.alloc(16384), decoder = new StringDecoder('utf8'); let offset = 0, pending = '', parentId: string | null = null
    const consume = (line: string) => {
      if (!line.trim()) return
      let record: { type?: string; id?: string }
      // Pi's own loader skips malformed lines. This path only ever appends, so such lines stay untouched
      // in the file and simply do not contribute a parent id (a truncated tail is isolated by the leading LF).
      try { record = JSON.parse(line.replace(/^\uFEFF/, '')) } catch { return }
      if (record?.type !== 'session' && typeof record?.id === 'string') parentId = record.id
    }
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset); offset += bytesRead
      pending += bytesRead ? decoder.write(buffer.subarray(0, bytesRead)) : decoder.end()
      let end: number
      while ((end = pending.indexOf('\n')) >= 0) { consume(pending.slice(0, end)); pending = pending.slice(end + 1) }
      if (pending.length > 64 * 1024 * 1024) throw new Error('Pi session entry is too large to rename safely')
      if (!bytesRead) { consume(pending); break }
    }
    const current = await check(value)
    if (current.file !== saved.file || !sameFile(saved.stats, current.stats)) throw new Error('Session file changed')
    assertAgentOperation()
    await handle.writeFile('\n' + JSON.stringify({ type: 'session_info', id: randomUUID().replaceAll('-', '').slice(0, 8), parentId, timestamp: new Date().toISOString(), name }) + '\n', 'utf8')
    return name
  } finally { await handle.close() }
}
/** Closed sessions only. A live native writer must use set_session_name through its existing manager. */
export async function renameSessionFile(file: string, value: unknown, input?: PiScopeInput): Promise<string> {
  return renameChecked(file, value, async candidate => inspectSessionFile(candidate, await sessionScope(input)))
}
export function createSessionFileOperations(scopes: () => Promise<readonly PiSessionScope[]>, context: () => PiPathContext) {
  const locks = new Set<string>()
  function sessionFileKey(value: string): string {
    const file = resolvePiPath(value, context())
    try { return canonicalPiFileCandidate(file) } catch { return file }
  }
  function lockKey(value: string): string { return piPathKey(sessionFileKey(value), context()) }
  async function check(value: unknown): Promise<CheckedPiSession> {
    let specific: unknown
    for (const scope of await scopes()) {
      try { return await inspectSessionFile(value, scope) }
      catch (error) { if (!(error instanceof Error) || !error.message.includes('outside')) specific ??= error }
    }
    throw specific ?? new Error('Session file is outside the Pi session directory')
  }
  return {
    sessionName, sessionFileKey, inspectSessionFile: check,
    existingSessionFileKey(value: string): string { try { return canonicalPiFilePath(resolvePiPath(value, context())) } catch { return value } },
    checkedSessionFile: async (value: unknown) => (await check(value)).file,
    renameSessionFile: (file: string, name: unknown) => renameChecked(file, name, check),
    isSessionFileLocked: (file: string) => locks.has(lockKey(file)),
    async mutateSessionFile<T>(file: string, action: (file: string) => Promise<T>): Promise<T> {
      const key = lockKey(file)
      if (locks.has(key)) throw new Error('Session file operation already in progress')
      locks.add(key)
      try { return await action(file) } finally { locks.delete(key) }
    }
  }
}
/** Explicit grouped root compatibility; production binds dynamic scopes through PiSessionHistory. */
export function createSessionFileService(sessionsDir: string) {
  return createSessionFileOperations(async () => [await sessionScope(sessionsDir)], () => nativePiPathContext())
}
