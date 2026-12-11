import { AgentOperationError } from '../../../../shared/agent/types'
export interface CursorListedModel { id: string; label: string; current: boolean }
/** Cursor's non-interactive models.ts formatter, not a provider compatibility table. */
export function parseCursorModelList(value: string): CursorListedModel[] {
  const lines = value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const invalid = (): never => { throw new AgentOperationError('unsupported') }
  if (lines.shift() !== 'Available models') return invalid()
  const models: CursorListedModel[] = [], ids = new Set<string>()
  for (const line of lines) {
    if (line.startsWith('Tip: use ')) break
    const flags = /\s+\((current|default|current, default|default, current)\)$/.exec(line)
    const bare = flags ? line.slice(0, -flags[0].length) : line
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159})(?:\s+-\s+(.{1,200}))?$/.exec(bare)
    if (!match || ids.has(match[1])) return invalid()
    const label = match[2] ?? match[1]
    if (/[\x00-\x1f\x7f]/.test(label)) return invalid()
    models.push({ id: match[1], label, current: flags?.[1].includes('current') ?? false })
    ids.add(match[1])
    if (models.length > 500) return invalid()
  }
  if (!models.length) return invalid()
  return models
}
