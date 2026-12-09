import type { AgentBackendId, AgentPersistentReference, AgentProfileId } from './types'

/** One restorable tab. Unlike the legacy { cwd, sessionPath } shape, cwd is never the session identity. */
export interface AgentLayoutSession {
  agentBackendId: AgentBackendId
  profileId: AgentProfileId
  cwd: string
  /** Absent means "open a new session". A saved reference that fails to restore must not become a new session.
   * Its agentBackendId/profileId must equal this entry's: a session never changes Agent backend.
   */
  reference?: AgentPersistentReference
}
/** New-format layout persisted only in spi-agent-state.json; LegacyLayoutState keeps the old shape. */
export interface AgentLayoutState {
  viewMode?: string
  selectedDir?: string | null
  sidebarSplit?: number
  sessions?: AgentLayoutSession[]
}
