import type { AgentPersistentReference } from './types'
export const AGENT_CATALOG_CHANGED = 'agent:catalog-changed'
export const AGENT_PINS_CHANGED = 'agent:pins-changed'
export type AgentCatalogChanged = { hostEpoch: number; revision: number } & (
  | { kind: 'renamed'; reference: AgentPersistentReference; displayName: string; affectedReferences?: readonly AgentPersistentReference[] }
  | { kind: 'deleted'; reference: AgentPersistentReference; affectedReferences: readonly AgentPersistentReference[]; cleanup: 'complete' | 'pending' }
  | { kind: 'invalidated'; agentBackendId: string; profileId?: string }
)
export interface AgentPinsChanged { hostEpoch: number; revision: number; agentBackendId?: string; profileId?: string }
