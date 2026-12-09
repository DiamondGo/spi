import { existsSync } from 'fs'
import { join } from 'path'
import { jsonObject, readJsonObject, updateJsonObject } from './atomicJson'

export interface LayoutState {
  viewMode?: string
  selectedDir?: string | null
  sidebarSplit?: number
  sessions?: Array<{ cwd: string; sessionPath?: string }>
}

/** Instance-bound OLD format only. No Pi discovery/invocation, Electron or ambient paths.
 * Reads/creation never create directories; all writes share one synchronous atomic transaction.
 */
export function createLegacyGuiConfig(userData: string) {
  const file = join(userData, 'spi-config.json')
  // Only the legacy document may rebuild invalid data, after preserving a complete raw backup.
  function update<T>(change: (data: Record<string, unknown>) => T): T { return updateJsonObject(file, change, { recoverCorrupt: true }) }
  function loadManualPiPath(): string | null {
    try { const cfg = readJsonObject(file); return typeof cfg.piPath === 'string' ? cfg.piPath : null }
    catch { return null }
  }
  function saveManualPiPath(value: string): void {
    if (typeof value !== 'string') throw new Error('Invalid Pi path')
    update(cfg => { cfg.piPath = value })
  }
  function loadManualNodePath(): string | null {
    try { const value = readJsonObject(file).nodePath; return typeof value === 'string' && value ? value : null }
    catch { return null }
  }
  /** Storage only; native executable/version validation belongs to createPiLauncher. */
  function saveManualNodePath(value: string | null): void {
    if (value !== null && typeof value !== 'string') throw new Error('Invalid Node.js path')
    update(cfg => { if (value) cfg.nodePath = value; else delete cfg.nodePath })
  }
  function loadPinned(): string[] {
    try { const cfg = readJsonObject(file); return Array.isArray(cfg.pinned) ? cfg.pinned as string[] : [] }
    catch { return [] }
  }
  function togglePinned(value: string): string[] {
    if (typeof value !== 'string') throw new Error('Invalid pinned session')
    return update(cfg => {
      const pinned = Array.isArray(cfg.pinned) ? cfg.pinned as string[] : []
      const next = pinned.includes(value) ? pinned.filter(item => item !== value) : [...pinned, value]
      cfg.pinned = next; return next
    })
  }
  function loadLayout(): LayoutState {
    try {
      const cfg = readJsonObject(file), layout: LayoutState = jsonObject(cfg.layout) ? cfg.layout as LayoutState : {}
      if (Array.isArray(layout.sessions)) layout.sessions = layout.sessions.filter(session => session && typeof session.cwd === 'string' && session.cwd && existsSync(session.cwd))
      if (layout.selectedDir && (typeof layout.selectedDir !== 'string' || !existsSync(layout.selectedDir))) layout.selectedDir = null
      return layout
    } catch { return {} }
  }
  function saveLayout(value: LayoutState): void {
    if (!jsonObject(value)) throw new Error('Invalid layout')
    // Snapshot caller data before entering the transaction (accessors/toJSON may re-enter).
    const layout: unknown = JSON.parse(JSON.stringify(value))
    if (!jsonObject(layout)) throw new Error('Invalid layout')
    update(cfg => {
      const previous = jsonObject(cfg.layout) ? { ...cfg.layout } : {}
      // A saved snapshot replaces known fields, including omission; retain future layout keys.
      for (const key of ['viewMode', 'selectedDir', 'sidebarSplit', 'sessions']) delete previous[key]
      cfg.layout = { ...previous, ...layout }
    })
  }
  return { loadManualPiPath, saveManualPiPath, loadManualNodePath, saveManualNodePath, loadPinned, togglePinned, loadLayout, saveLayout }
}
