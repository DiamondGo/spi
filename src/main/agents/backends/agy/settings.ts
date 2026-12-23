import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { agyConversationId } from './runtime'

const LIMIT = 500
interface Entry { model: string; at: number }
/** agy resets a loaded conversation to its default model, so sPi remembers each conversation's selection.
 * sPi-owned and best-effort: an unreadable or unwritable file only loses the remembered choice.
 */
export class AgySessionSettings {
  private entries?: Map<string, Entry>
  constructor(private file?: string) {}
  private load(): Map<string, Entry> {
    if (this.entries) return this.entries
    this.entries = new Map()
    if (!this.file) return this.entries
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      for (const [id, value] of Object.entries(data?.models ?? {})) {
        const entry = value as Partial<Entry>
        if (agyConversationId(id) && typeof entry?.model === 'string' && entry.model.length <= 256 && Number.isFinite(entry.at)) this.entries.set(id, { model: entry.model, at: entry.at! })
      }
    } catch { /* Missing or corrupt: start empty. */ }
    return this.entries
  }
  model(id: string): string | undefined { return this.load().get(id)?.model }
  remember(id: string, model: string): void {
    const entries = this.load()
    entries.delete(id); entries.set(id, { model, at: Date.now() })
    while (entries.size > LIMIT) entries.delete(entries.keys().next().value!)
    this.save()
  }
  forget(id: string): void { if (this.load().delete(id)) this.save() }
  private save(): void {
    if (!this.file || !this.entries) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const temp = `${this.file}.${process.pid}.tmp`
      writeFileSync(temp, JSON.stringify({ version: 1, models: Object.fromEntries(this.entries) }), { mode: 0o600 })
      renameSync(temp, this.file)
    } catch { /* Best-effort memory of a UI choice. */ }
  }
}
