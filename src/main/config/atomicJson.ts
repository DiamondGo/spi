import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { basename, dirname, join, resolve } from 'path'

const writing = new Set<string>()
/** Windows refuses to replace a file another process (indexer, antivirus) briefly holds open. */
const TRANSIENT_RENAME = new Set(['EPERM', 'EBUSY', 'EACCES'])
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'])
function renameDurably(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); break }
    catch (error) {
      if (process.platform !== 'win32' || attempt >= 5 || !TRANSIENT_RENAME.has((error as NodeJS.ErrnoException).code ?? '')) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
    }
  }
  syncDirectory(dirname(to))
}
/** Makes a completed rename survive power loss on POSIX; directories cannot be fsynced on Windows. */
function syncDirectory(directory: string): void {
  if (process.platform === 'win32') return
  let descriptor: number | undefined
  try { descriptor = openSync(directory, 'r'); fsyncSync(descriptor) } catch { /* Best effort: the rename itself succeeded. */ }
  finally { if (descriptor !== undefined) closeSync(descriptor) }
}
export function jsonObject(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
type Document = { kind: 'missing' } | { kind: 'valid'; value: Record<string, unknown> } | { kind: 'invalid'; original: Buffer }
function inspectDocument(file: string): Document {
  let original: Buffer
  try { original = readFileSync(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    throw new Error(`Cannot read GUI configuration at ${file}; file was not changed`)
  }
  try {
    // Decode strictly, but accept the optional leading UTF-8 BOM (TextDecoder's default).
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(original))
    if (jsonObject(value)) return { kind: 'valid', value }
  } catch { /* Keep raw bytes internal; they must not escape in an error or log payload. */ }
  return { kind: 'invalid', original }
}
/** Strict, read-only access: missing is empty, invalid is NOT missing, no recovery side effects. */
export function readJsonObject(file: string): Record<string, unknown> {
  const document = inspectDocument(file)
  if (document.kind === 'invalid') throw new Error(`Invalid GUI configuration at ${file}; file was not changed`)
  return document.kind === 'valid' ? document.value : {}
}
export type JsonObjectInspection = { kind: 'missing' } | { kind: 'valid'; value: Record<string, unknown> } | { kind: 'invalid' }
/** Read-only classification for stores that surface damage instead of a default view. Unreadable files throw. */
export function inspectJsonObject(file: string): JsonObjectInspection {
  const document = inspectDocument(file)
  return document.kind === 'invalid' ? { kind: 'invalid' } : document
}
function writePrivateFile(file: string, data: string | Buffer): void {
  let owned = false
  try {
    const descriptor = openSync(file, 'wx', 0o600); owned = true
    try { writeFileSync(descriptor, data, 'utf8'); fsyncSync(descriptor) }
    finally { closeSync(descriptor) }
  } catch (error) { if (owned) rmSync(file, { force: true }); throw error }
}
/** Publish a complete backup by rename over an exclusively reserved, owned empty name.
 * Neither a preexisting backup nor the original config is overwritten on any preparation failure.
 */
function backupInvalid(file: string, original: Buffer): string {
  const backup = file + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID()
  const temporary = backup + '.tmp'
  writePrivateFile(temporary, original)
  let pending = true, reserved = false
  try {
    const descriptor = openSync(backup, 'wx', 0o600); reserved = true
    closeSync(descriptor)
    renameDurably(temporary, backup); pending = false; reserved = false
    return backup
  } finally {
    if (pending) rmSync(temporary, { force: true })
    if (reserved) rmSync(backup, { force: true })
  }
}
export interface JsonUpdateOptions {
  /** Legacy-only recovery. New schema state stores must keep the strict default. */
  recoverCorrupt?: boolean
}
/** Shared by replacement and create-only publication, including directory aliases. Not a cross-process lock. */
function withFileGuard<T>(file: string, run: (absolute: string, directory: string) => T): T {
  const absolute = resolve(file), directory = dirname(absolute)
  let key = absolute
  try { key = join(realpathSync(directory), basename(absolute)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Cannot access GUI configuration at ${absolute}; file was not changed`)
  }
  if (writing.has(key)) throw new Error('GUI configuration update is already in progress')
  writing.add(key)
  try { return run(absolute, directory) }
  finally { writing.delete(key) }
}
/** Main-process synchronous read/modify/replace. No cached document or await in a transaction.
 * Import/create has no I/O. Same-file reentry is refused; this is not a cross-process file lock.
 */
export function updateJsonObject<T>(file: string, update: (data: Record<string, unknown>) => T, options: JsonUpdateOptions = {}): T {
  return withFileGuard(file, (absolute, directory) => {
    const document = inspectDocument(absolute)
    if (document.kind === 'invalid' && options.recoverCorrupt !== true) throw new Error(`Invalid GUI configuration at ${absolute}; file was not changed`)
    const data = document.kind === 'valid' ? document.value : {}, result = update(data)
    if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as { then?: unknown }).then === 'function') {
      void Promise.resolve(result).catch(() => {})
      throw new Error('GUI configuration updates must be synchronous')
    }
    const serialized = JSON.stringify(data, null, 2)
    mkdirSync(directory, { recursive: true })
    const temporary = absolute + '.' + randomUUID() + '.tmp'
    writePrivateFile(temporary, serialized)
    let owned = true
    try {
      if (document.kind === 'invalid') {
        let backup: string
        try { backup = backupInvalid(absolute, document.original) }
        catch { throw new Error(`Cannot back up damaged GUI configuration at ${absolute}; original file was not changed`) }
        // The copy is now complete, even if the following config rename fails. Never log contents.
        try { console.warn('[sPi] Damaged GUI configuration preserved at:', backup) } catch { /* Logging cannot block a safe recovery. */ }
      }
      renameDurably(temporary, absolute); owned = false
      return result
    } finally { if (owned) rmSync(temporary, { force: true }) }
  })
}

/** Exclusive create-only publication, also used for backups: no existing name is ever overwritten. */
export function createJsonObject(file: string, prepare: () => Record<string, unknown> | null): boolean {
  return publishJsonObject(file, prepare, false)
}
/** Initialization only: a missing file is created exclusively; a strictly empty {} can be initialized under
 * the shared update guard. Nonempty/invalid documents are never replaced. Empty replacement uses rename,
 * like regular synchronous updates; it is NOT a cross-process compare-and-swap/file lock.
 */
export function initializeJsonObject(file: string, prepare: () => Record<string, unknown> | null): boolean {
  return publishJsonObject(file, prepare, true)
}
function publishJsonObject(file: string, prepare: () => Record<string, unknown> | null, allowEmpty: boolean): boolean {
  return withFileGuard(file, (absolute, directory) => {
    const original = inspectDocument(absolute)
    const replaceEmpty = allowEmpty && original.kind === 'valid' && Object.keys(original.value).length === 0
    if (original.kind !== 'missing' && !replaceEmpty) return false
    const data = prepare()
    if (data === null) return false
    if (data && (typeof data === 'object' || typeof data === 'function') && typeof (data as { then?: unknown }).then === 'function') {
      void Promise.resolve(data).catch(() => {})
      throw new Error('JSON creation must prepare a synchronous object')
    }
    if (!jsonObject(data)) throw new Error('JSON creation must prepare a synchronous object')
    const serialized = JSON.stringify(data, null, 2)
    mkdirSync(directory, { recursive: true })
    const temporary = absolute + '.' + randomUUID() + '.tmp'
    writePrivateFile(temporary, serialized)
    try {
      if (replaceEmpty) {
        // Recheck after preparation/backup; never overwrite a document that has since gained state.
        const latest = inspectDocument(absolute)
        if (latest.kind !== 'valid' || Object.keys(latest.value).length !== 0) return false
        renameDurably(temporary, absolute)
        return true
      }
      try { linkSync(temporary, absolute); syncDirectory(directory); return true }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (code === 'EEXIST') return false
        if (!NO_HARD_LINKS.has(code)) throw error
        // No hard links on this filesystem (FAT/exFAT, some network shares). The file guard above
        // still serializes this process; like the rest of this module, it is not a cross-process lock.
        if (existsSync(absolute)) return false
        renameDurably(temporary, absolute); return true
      }
    } finally { rmSync(temporary, { force: true }) }
  })
}
