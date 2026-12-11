import { AgentOperationError } from './types'

export interface AgentInteractionChoice { id: string; label: string }
type FieldBase = { id: string; label: string; required: boolean; sensitive?: boolean }
export type AgentInteractionField = FieldBase & (
  | { kind: 'text'; multiline: boolean; defaultValue?: string; placeholder?: string; maxLength?: number }
  | { kind: 'choice'; choices: readonly AgentInteractionChoice[]; defaultValue?: string }
  | { kind: 'multi-choice'; choices: readonly AgentInteractionChoice[]; defaultValue?: readonly string[] }
  | { kind: 'confirm'; defaultValue?: boolean }
)
export interface AgentApprovalAction {
  id: string
  label: string
  effect: 'allow-once' | 'deny-once' | 'persistent' | 'unknown'
}
type InteractionBase = {
  id: string
  status: 'pending' | 'answered' | 'cancelled' | 'expired' | 'failed'
  title: string
  fields: readonly AgentInteractionField[]
  /** Presentation association only; never an execution or approval grant. */
  toolCallId?: string
  /** Absent means no native deadline; never invent a timeout for ordinary user feedback. */
  deadline?: number
}
export type AgentInteraction = InteractionBase & (
  | { kind: 'feedback' }
  | { kind: 'tool-approval'; approval: { scope: string; toolName?: string; actionFieldId: string; actions: readonly AgentApprovalAction[] } }
)
export type AgentInteractionValue = string | readonly string[] | boolean
export type AgentInteractionAnswer = { kind: 'cancel' } | { kind: 'submit'; values: Readonly<Record<string, AgentInteractionValue>> }
export interface AgentInteractionResolution {
  id: string
  resolution: 'manual' | 'auto-allow-once' | 'cancelled' | 'expired' | 'failed'
  /** Minimal audit metadata only. User field values must never be copied here. */
  approvalScope?: string
  toolCallId?: string
  toolName?: string
}

function invalidInteraction(): never { throw new AgentOperationError('invalid-request') }
function nonemptyId(value: unknown): value is string { return typeof value === 'string' && value.length > 0 }
function validateChoices(choices: readonly AgentInteractionChoice[]): Map<string, string> {
  if (!Array.isArray(choices)) return invalidInteraction()
  const labels = new Map<string, string>()
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object' || !nonemptyId(choice.id) || typeof choice.label !== 'string' || labels.has(choice.id)) return invalidInteraction()
    labels.set(choice.id, choice.label)
  }
  return labels
}

/** Validate at backend ingress BEFORE caching/emitting, and revalidate before answering.
 * Structural consistency is not provenance, execution authorization, or permission to auto-answer.
 */
export function validateAgentInteraction(interaction: AgentInteraction): void {
  if (!interaction || typeof interaction !== 'object' || !nonemptyId(interaction.id) || typeof interaction.title !== 'string' ||
    !['pending', 'answered', 'cancelled', 'expired', 'failed'].includes(interaction.status) || !Array.isArray(interaction.fields) ||
    (interaction.toolCallId !== undefined && !nonemptyId(interaction.toolCallId)) ||
    (interaction.deadline !== undefined && (!Number.isFinite(interaction.deadline) || interaction.deadline < 0))) return invalidInteraction()
  const fields = new Map<string, AgentInteractionField>()
  const requestFields: readonly AgentInteractionField[] = interaction.fields
  for (const field of requestFields) {
    if (!field || typeof field !== 'object' || !nonemptyId(field.id) || fields.has(field.id) || typeof field.label !== 'string' ||
      typeof field.required !== 'boolean' || (field.sensitive !== undefined && typeof field.sensitive !== 'boolean')) return invalidInteraction()
    fields.set(field.id, field)
    if (field.kind === 'text') {
      if (typeof field.multiline !== 'boolean' || (field.maxLength !== undefined && (!Number.isSafeInteger(field.maxLength) || field.maxLength < 0)) ||
        (field.defaultValue !== undefined && (typeof field.defaultValue !== 'string' || field.defaultValue.length > Math.min(field.maxLength ?? 1024 * 1024, 1024 * 1024)))) return invalidInteraction()
    } else if (field.kind === 'confirm') {
      if (field.defaultValue !== undefined && typeof field.defaultValue !== 'boolean') return invalidInteraction()
    } else if (field.kind === 'choice' || field.kind === 'multi-choice') {
      const choices = validateChoices(field.choices)
      if (field.defaultValue !== undefined) {
        if (field.kind === 'choice') {
          if (typeof field.defaultValue !== 'string' || !choices.has(field.defaultValue)) return invalidInteraction()
        } else if (!Array.isArray(field.defaultValue) || field.defaultValue.some(id => !choices.has(id)) || new Set(field.defaultValue).size !== field.defaultValue.length) return invalidInteraction()
      }
    } else return invalidInteraction()
  }
  if (interaction.kind === 'feedback') {
    if ('approval' in interaction) return invalidInteraction()
    return
  }
  if (interaction.kind !== 'tool-approval' || !interaction.approval || typeof interaction.approval !== 'object') return invalidInteraction()
  const { scope, actionFieldId, actions } = interaction.approval
  const field = fields.get(actionFieldId)
  if (!nonemptyId(scope) || !nonemptyId(actionFieldId) || !field || field.kind !== 'choice' || !field.required || !Array.isArray(actions) || !actions.length) return invalidInteraction()
  const choices = validateChoices(field.choices), ids = new Set<string>()
  let allowOnceCount = 0
  for (const action of actions) {
    if (!action || typeof action !== 'object' || !nonemptyId(action.id) || ids.has(action.id) || typeof action.label !== 'string' ||
      !['allow-once', 'deny-once', 'persistent', 'unknown'].includes(action.effect) || choices.get(action.id) !== action.label) return invalidInteraction()
    ids.add(action.id)
    if (action.effect === 'allow-once') allowOnceCount++
  }
  // An absent once action is valid for manual-only approvals; ambiguous multiple once actions are not.
  if (ids.size !== choices.size || allowOnceCount > 1) return invalidInteraction()
}

/** Structural answer validation, not execution authorization or single-use arbitration. */
export function validateAgentInteractionAnswer(interaction: AgentInteraction, answer: AgentInteractionAnswer): void {
  validateAgentInteraction(interaction)
  const invalid = invalidInteraction
  if (interaction.status !== 'pending') throw new AgentOperationError('conflict')
  if (!answer || typeof answer !== 'object') return invalid()
  if (answer.kind === 'cancel') return
  if (answer.kind !== 'submit' || !answer.values || typeof answer.values !== 'object' || Array.isArray(answer.values)) return invalid()
  const fields = new Map(interaction.fields.map(field => [field.id, field]))
  if (Object.keys(answer.values).some(id => !fields.has(id))) return invalid()
  for (const field of interaction.fields) {
    const present = Object.hasOwn(answer.values, field.id)
    if (!present) { if (field.required) return invalid(); continue }
    const value = answer.values[field.id]
    if (field.kind === 'text') {
      if (typeof value !== 'string' || value.length > Math.min(field.maxLength ?? 1024 * 1024, 1024 * 1024) || (field.required && !value.trim())) return invalid()
    } else if (field.kind === 'confirm') {
      if (typeof value !== 'boolean') return invalid()
    } else {
      const choices = new Set(field.choices.map(choice => choice.id))
      if (field.kind === 'choice') {
        if (typeof value !== 'string' || !choices.has(value)) return invalid()
      } else if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !choices.has(id)) || new Set(value).size !== value.length || (field.required && !value.length)) return invalid()
    }
  }
}
