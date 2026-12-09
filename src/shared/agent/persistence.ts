/** Pi executable selection remains exclusively in legacy piPath/nodePath, never in Agent state. */
export interface PiAgentMetadata {
  profileId: 'default'
  source: 'legacy-gui-config'
}

export type LegacyAgentSource = 'gui' | 'remote'
export type LegacyAgentSourceStamp =
  | { status: 'missing' | 'ready'; /** SHA-256 of normalized migration fields only. */ sha256: string }
  /** Explicitly skipped source: no data was imported and there is no trustworthy content baseline. */
  | { status: 'invalid' | 'unreadable' }
/** A successful initialization decision, atomically stored before ordinary writes are allowed. */
export type LegacyAgentImportRecord = {
  version: 1
  sources: Record<LegacyAgentSource, LegacyAgentSourceStamp>
} & (
  | { outcome: 'imported'; /** Private sibling backup of normalized migration fields. */ backupFile: string }
  | { outcome: 'no-source'; backupFile?: never }
  /** Unavailable sources were explicitly skipped. A backup is required if another source was imported. */
  | { outcome: 'skipped-sources'; backupFile?: string }
)

/** Nonblocking presentation DTO. Stage-7 UI localizes the code and explains that old edits were NOT imported. */
export interface LegacyAgentNotice {
  source: LegacyAgentSource
  code: 'legacy-source-changed' | 'legacy-source-missing' | 'legacy-source-skipped-missing' | 'legacy-source-invalid' | 'legacy-source-unreadable' | 'legacy-source-not-imported'
  blocking: false
  action: 'continue-new-state'
}
export function isAgentHostId(value: unknown): value is string {
  // Host IDs, unlike profile IDs and locators, become plain-object keys; exclude __proto__-style keys.
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
}
