/** Bounded JSON event window for internally owned immutable DTOs. Callers clone before insertion
 * and never mutate retained values. Size each new/replaced event once, not retained history. */
export class AgentEventBuffer<T> {
  private entries: Array<{ value: T; bytes: number }> = []
  private bytes = 2 // JSON array delimiters; commas are counted separately.
  private readonly encoder = new TextEncoder()
  constructor(private readonly count: number, private readonly limit: number, private readonly merge?: (previous: T, next: T) => T | undefined) {
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid event buffer limits')
  }
  push(value: T): T[] {
    const previous = this.entries.at(-1), merged = previous ? this.merge?.(previous.value, value) : undefined
    const next = merged === undefined ? value : merged, json = JSON.stringify(next)
    if (typeof json !== 'string') throw new Error('Invalid JSON event')
    const entry = { value: next, bytes: this.encoder.encode(json).length }
    if (merged !== undefined && previous) {
      this.bytes += entry.bytes - previous.bytes; this.entries[this.entries.length - 1] = entry
    } else {
      this.bytes += entry.bytes + (this.entries.length ? 1 : 0); this.entries.push(entry)
    }
    const dropped: T[] = []
    while (this.entries.length && (this.entries.length > this.count || this.bytes > this.limit)) {
      const first = this.entries.shift()!; this.bytes -= first.bytes + (this.entries.length ? 1 : 0); dropped.push(first.value)
    }
    return dropped
  }
  values(): readonly T[] { return this.entries.map(entry => entry.value) }
  retain(keep: (value: T) => boolean): void {
    this.entries = this.entries.filter(entry => keep(entry.value))
    this.bytes = 2 + Math.max(0, this.entries.length - 1) + this.entries.reduce((sum, entry) => sum + entry.bytes, 0)
  }
}
