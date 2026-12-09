import { readFileSync, realpathSync } from 'fs'
import { realpath } from 'fs/promises'
import { posix, win32 } from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'
import type { PiRuntimeEnvironment } from './runtime'

/** Mirrors Pi 1.7 config.getAgentDir / utils.paths.normalizePath / CLI sessionDir selection.
 * Read-only resolution, not a launcher template or a Pi settings owner. No import/create I/O.
 */
export interface PiPathContext {
  platform: NodeJS.Platform
  home: string
  cwd: string
  agentDirectory?: string
  sessionDirectory?: string
  /** Only a trusted host that actually passes --session-dir may supply this. Never persisted. */
  cliSessionDirectory?: string
}
export interface PiSessionScope {
  root: string
  layout: 'grouped' | 'flat'
  context: PiPathContext
}
export function nativePiPathContext(environment?: PiRuntimeEnvironment): PiPathContext {
  return { platform: process.platform, home: environment?.home || homedir(), cwd: process.cwd(),
    agentDirectory: environment?.agentDirectory || process.env.PI_CODING_AGENT_DIR,
    sessionDirectory: process.env.PI_CODING_AGENT_SESSION_DIR }
}
/** File identity only, NOT cwd selection. Match promises.realpath used by the scanner, including Windows
 * mapped-drive roots that the legacy JS realpath walk may preserve instead of resolving to a native path.
 */
export function canonicalPiFilePath(file: string): string { return (realpathSync.native ?? realpathSync)(file) }
/** Identity of a native preallocated file, including Pi 1.8's lazily created directories.
 * Not an existence/authorization proof. Only missing components may be reconstructed;
 * permission/I/O failures are not silently treated as absent. Never realpath a native cwd.
 */
export function canonicalPiFileCandidate(file: string): string {
  const api = process.platform === 'win32' ? win32 : posix
  if (!api.isAbsolute(file)) throw new Error('Expected native absolute file path')
  const suffix: string[] = []
  let current = file
  for (let depth = 0; depth < 256; depth++) {
    try { return api.join(canonicalPiFilePath(current), ...suffix) }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code))) throw error
      const parent = api.dirname(current)
      if (parent === current) throw error
      suffix.unshift(api.basename(current)); current = parent
    }
  }
  throw new Error('Native file path is too deep')
}
export function piPathApi(context: Pick<PiPathContext, 'platform'>) { return context.platform === 'win32' ? win32 : posix }
export function normalizePiPath(value: string, context: PiPathContext): string {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('Invalid Pi path')
  let path = value
  if (context.platform === 'win32' && path.startsWith('/') && !path.startsWith('//') && !path.includes('\\')) {
    const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path)
    if (match) path = match[1].toUpperCase() + ':\\' + (match[2]?.replaceAll('/', '\\') ?? '')
  }
  if (path === '~') return context.home
  if (path.startsWith('~/') || (context.platform === 'win32' && path.startsWith('~\\'))) return piPathApi(context).join(context.home, path.slice(2))
  if (path.startsWith('file://')) return fileURLToPath(path, { windows: context.platform === 'win32' })
  return path
}
export function resolvePiPath(value: string, context: PiPathContext): string {
  return piPathApi(context).resolve(normalizePiPath(context.cwd, context), normalizePiPath(value, context))
}
export function piPathKey(value: string, context: PiPathContext): string {
  const path = resolvePiPath(value, context)
  return context.platform === 'win32' ? path.toLowerCase() : path
}
export function piCwdSlug(cwd: string): string { return '--' + cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--' }
export function piAgentDirectory(context: PiPathContext): string {
  return resolvePiPath(context.agentDirectory || piPathApi(context).join(context.home, '.pi', 'agent'), context)
}
/** Pure selection, useful for cross-platform vectors without pretending to run Windows I/O. */
export function selectPiSessionScope(context: PiPathContext, globalSessionDir?: unknown, projectSessionDir?: unknown): PiSessionScope {
  const configured = context.cliSessionDirectory || context.sessionDirectory || (projectSessionDir !== undefined ? projectSessionDir : globalSessionDir)
  if (configured) {
    if (typeof configured !== 'string') throw new Error('Invalid Pi sessionDir setting')
    return { root: resolvePiPath(configured, context), layout: 'flat', context }
  }
  return { root: piPathApi(context).join(piAgentDirectory(context), 'sessions'), layout: 'grouped', context }
}
function setting(file: string): unknown {
  // Pi's startup SettingsManager treats a failed settings load as an empty layer. Do not instantiate it:
  // even read calls may create locks, and migrations/settings writes are not the GUI's responsibility.
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as { sessionDir?: unknown }).sessionDir : undefined
  } catch { return undefined }
}
export async function resolvePiSessionScope(base: PiPathContext, cwd = base.cwd): Promise<PiSessionScope> {
  let resolvedCwd = resolvePiPath(cwd, base)
  // POSIX child process.cwd() is physical; Windows keeps its launch namespace (junction/subst/mapped drive).
  // Do not use filesystem identity canonicalization for Windows bucket names or header-cwd filtering.
  if (base.platform !== 'win32') {
    try { resolvedCwd = await realpath(resolvedCwd) } catch { /* Deleted/offline cwd remains addressable in history. */ }
  }
  const context = { ...base, cwd: resolvedCwd }, api = piPathApi(context)
  if (context.cliSessionDirectory || context.sessionDirectory) return selectPiSessionScope(context)
  return selectPiSessionScope(context, setting(api.join(piAgentDirectory(context), 'settings.json')), setting(api.join(resolvedCwd, '.pi', 'settings.json')))
}
