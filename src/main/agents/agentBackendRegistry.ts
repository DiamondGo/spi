import { isAgentBackendId, isAgentProfileId, type AgentBackendId } from '../../shared/agent/types'
import type { AgentBackendDefinition } from './agentBackend'

/** Explicit composition only. No env, CLI, config, IPC or dynamic module loading. */
export class AgentBackendRegistry {
  private readonly definitions = new Map<AgentBackendId, AgentBackendDefinition>()

  constructor(definitions: readonly AgentBackendDefinition[] = []) {
    for (const definition of definitions) this.register(definition)
  }

  register(definition: AgentBackendDefinition): void {
    if (!isAgentBackendId(definition.agentBackendId)) throw new Error('Invalid Agent backend ID')
    if (this.definitions.has(definition.agentBackendId)) throw new Error('Duplicate Agent backend ID')
    const profiles = new Set(definition.profiles.map(profile => profile.id))
    if (!profiles.size || profiles.size !== definition.profiles.length || ![...profiles].every(isAgentProfileId)) throw new Error('Invalid Agent backend profiles')
    this.definitions.set(definition.agentBackendId, definition)
  }

  get(agentBackendId: AgentBackendId): AgentBackendDefinition {
    const definition = this.definitions.get(agentBackendId)
    if (!definition) throw new Error('Unknown Agent backend ID')
    return definition
  }

  list(): readonly AgentBackendDefinition[] { return [...this.definitions.values()] }
}
