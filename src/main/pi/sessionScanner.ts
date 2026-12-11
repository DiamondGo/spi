import { constants } from 'fs'
import { open, readdir, realpath, stat } from 'fs/promises'
import { StringDecoder } from 'string_decoder'
import type { SessionMeta } from '../../shared/types'
import { inspectSessionFile, sessionScope, type PiScopeInput } from './sessionFiles'
import { nativePiPathContext, piAgentDirectory, piCwdSlug, piPathApi, piPathKey, resolvePiPath, resolvePiSessionScope, type PiSessionScope } from '../agents/backends/pi/sessionPaths'

const READ_CAP = 2 * 1024 * 1024
export const cwdSlug = piCwdSlug
function extractUserText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.slice(0, 80)
  if (Array.isArray(content)) {
    const parts = content.map(c => c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '').filter(Boolean)
    if (parts.length) return parts.join(' ').slice(0, 80)
  }
  return undefined
}
/** Pi JSONL is framed by LF only. readline also splits on lone CR and U+2028/U+2029, which are legal
 * unescaped inside JSON strings and would cut a valid record in two. A trailing CR belongs to CRLF. */
export async function* lfLines(input: AsyncIterable<string | Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8')
  let parts: string[] = []
  for await (const chunk of input) {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let start = 0, end: number
    while ((end = text.indexOf('\n', start)) >= 0) {
      parts.push(text.slice(start, end))
      const line = parts.join('').replace(/\r$/, ''); parts = []
      yield line; start = end + 1
    }
    if (start < text.length) parts.push(text.slice(start))
  }
  const tail = decoder.end()
  if (tail) parts.push(tail)
  if (parts.length) yield parts.join('').replace(/\r$/, '')
}
async function parseSessionFile(file: string, scope: PiSessionScope): Promise<SessionMeta | null> {
  try {
    const checked = await inspectSessionFile(file, scope), handle = await open(checked.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.dev !== checked.stats.dev || opened.ino !== checked.stats.ino) return null
      const stream = handle.createReadStream({ autoClose: false, start: 0 })
      let name: string | undefined, title: string | undefined, bytes = 0
      try { for await (const line of lfLines(stream)) {
        bytes += Buffer.byteLength(line) + 1
        if (!line.trim() || (bytes > READ_CAP && !/"type"\s*:\s*"session_info"/.test(line.slice(0, 512)))) continue
        let rec: Record<string, unknown>
        try { rec = JSON.parse(line.replace(/^\uFEFF/, '')) } catch { continue }
        if (rec.type === 'session_info' && typeof rec.name === 'string') name = rec.name
        if (rec.type === 'message' && !title && bytes <= READ_CAP) {
          const message = rec.message as { role?: string; content?: unknown } | undefined
          if (message?.role === 'user') title = extractUserText(message.content)
        }
      } } finally { stream.destroy() }
      return { path: checked.file, id: checked.header.id, cwd: checked.header.cwd,
        createdAt: checked.header.timestamp ?? new Date(opened.mtimeMs).toISOString(), mtime: opened.mtimeMs, name, title }
    } finally { await handle.close() }
  } catch { return null }
}
/** Native directory shape is explicit. Never recurse through arbitrary descendants or follow session links. */
export async function scanSessionScope(scope: PiSessionScope, cwd?: string, limit = Infinity): Promise<SessionMeta[]> {
  if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000)) throw new Error('Invalid session list limit')
  if (!limit) return []
  const api = piPathApi(scope.context)
  let root: string
  try { root = await realpath(scope.root) } catch { return [] }
  const canonicalScope = { ...scope, root }
  const defaultDirectory = cwd ? api.join(piAgentDirectory(scope.context), 'sessions', piCwdSlug(resolvePiPath(cwd, scope.context))) : undefined
  const filterCwd = !!cwd && scope.layout === 'flat' && piPathKey(scope.root, scope.context) !== piPathKey(defaultDirectory!, scope.context)
  let directories: string[]
  if (scope.layout === 'flat') directories = [root]
  else if (cwd) directories = [api.join(root, piCwdSlug(resolvePiPath(cwd, scope.context)))]
  else {
    try { directories = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => api.join(root, entry.name)) }
    catch { return [] }
  }
  const candidates: Array<{ file: string; mtime: number }> = []
  for (const directory of directories) {
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl')) continue
        const file = api.join(directory, entry.name)
        try { candidates.push({ file, mtime: (await stat(file)).mtimeMs }) } catch { /* A concurrent native append/rotation may remove a candidate. */ }
      }
    } catch { /* A missing workspace directory is an empty catalog, not permission to inspect elsewhere. */ }
  }
  candidates.sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file))
  const result: SessionMeta[] = []
  for (const candidate of candidates) {
    const meta = await parseSessionFile(candidate.file, canonicalScope)
    if (!meta || (filterCwd && piPathKey(meta.cwd, scope.context) !== piPathKey(cwd!, scope.context))) continue
    result.push(meta)
    if (result.length >= limit) break
  }
  return result
}
export async function scanSessions(cwd: string, input?: PiScopeInput): Promise<SessionMeta[]> {
  const scope = input === undefined ? await resolvePiSessionScope(nativePiPathContext(), cwd) : await sessionScope(input)
  return scanSessionScope(scope, input === undefined ? scope.context.cwd : cwd)
}
export async function scanRecent(limit = 50, input?: PiScopeInput): Promise<SessionMeta[]> { return scanSessionScope(await sessionScope(input), undefined, limit) }
/** Explicit grouped roots are compatibility/test composition only; production uses a shared Pi history service. */
export function createSessionScanner(sessionsDir: string) {
  return { scanSessions: (cwd: string) => scanSessions(cwd, sessionsDir), scanRecent: (limit = 50) => scanRecent(limit, sessionsDir) }
}
