import type { AgentCommandDescriptor } from './api'
/** Human slash text is derived from the label. IDs remain opaque invocation keys. */
export function agentCommandName(command: Pick<AgentCommandDescriptor, 'label'>): string { return command.label.replace(/^\//, '') }
export function agentCommandCompletions(commands: readonly AgentCommandDescriptor[], prefix: string, compact?: string): AgentCommandDescriptor[] {
  const entries = commands.map(command => ({ ...command, label: '/' + agentCommandName(command) }))
  if (compact !== undefined && !commands.some(command => agentCommandName(command) === 'compact')) entries.push({ id: 'app:compact', label: '/compact', description: compact })
  return entries.filter(command => agentCommandName(command).toLowerCase().startsWith(prefix.toLowerCase()))
}
