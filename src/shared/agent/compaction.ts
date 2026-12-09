/** Literal, bounded instructions shared by all backends; never a slash-command template. */
export const MAX_COMPACTION_INSTRUCTION_LENGTH = 16_000
export function compactionInstructions(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > MAX_COMPACTION_INSTRUCTION_LENGTH || value.includes('\0')) throw new Error('Invalid compaction instructions (maximum 16000 characters)')
  return value.trim() || undefined
}
