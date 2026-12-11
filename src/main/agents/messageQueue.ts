import { createHash, randomUUID } from 'crypto'
import type { AgentImage, AgentMessageSubmission, AgentPendingMessage } from '../../shared/agent/types'

export interface AgentOutboxItem extends Omit<AgentPendingMessage, 'images' | 'error'> { images: AgentImage[]; error?: 'delivery-uncertain' }
export interface AgentOutboxSnapshot { sessionId: string; version: number; paused: boolean; items: AgentOutboxItem[] }
export interface AgentOutboxRunState { busy: boolean; activeRun: boolean }
export type AgentOutboxDelivery =
  | { status: 'accepted'; disposition: 'started' | 'queued' | 'handled' | 'acknowledged' }
  | { status: 'not-sent'; reason?: 'admission' | 'queue-state' }
  | { status: 'uncertain' }
/** Commit synchronously immediately before the FIRST possible write; never await after committing
 * and before that write. A refused commit proves this dispatch cannot send. No native owner lives here.
 */
export interface AgentOutboxHandoff { canHandoff(): boolean; commit(): boolean }
export interface AgentOutboxDependencies {
  state(id: string): Promise<AgentOutboxRunState>
  deliver(id: string, message: AgentOutboxItem, handoff: AgentOutboxHandoff): Promise<AgentOutboxDelivery>
  changed(snapshot: AgentOutboxSnapshot): void
  failed?(id: string): void
}
export interface AgentOutboxFactory { createOutbox(agentBackendId: string, deps: AgentOutboxDependencies): MessageQueue }
interface QueueState {
  items: AgentOutboxItem[]; version: number; paused: boolean; draining: boolean; waiting: boolean; busy: boolean; activeRun: boolean; settled: number
  receipts: Map<string, { id: string; hash: string }>
}
interface Dispatch { state: QueueState; item: AgentOutboxItem; revision: number; settled: number; committed: boolean }
export class AgentOutboxDispatchingError extends Error { constructor() { super('Outbox item is dispatching'); this.name = 'AgentOutboxDispatchingError' } }
const MAX_BYTES = 32 * 1024 * 1024
export function validateMessageContent(text: unknown, images: unknown): { text: string; images: AgentImage[] } {
  if (typeof text !== 'string' || text.length > 1024 * 1024 || !Array.isArray(images) || images.length > 20) throw new Error('无效的待发送消息')
  let bytes = Buffer.byteLength(text)
  const checked = images.map(image => {
    if (!image || typeof image.data !== 'string' || typeof image.mimeType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(image.mimeType) || !/^[a-z0-9+/]*={0,2}$/i.test(image.data)) throw new Error('无效的图片')
    bytes += image.data.length
    return { data: image.data, mimeType: image.mimeType }
  })
  if ((!text.trim() && !checked.length) || bytes > MAX_BYTES) throw new Error('消息为空或过大')
  return { text, images: checked }
}
/** Transport-neutral editable outbox. Native queues, native DTOs and model/provider fields stay out. */
export class MessageQueue {
  private readonly sessions = new Map<string, QueueState>()
  private readonly dispatches = new Map<string, Dispatch>()
  constructor(private readonly deps: AgentOutboxDependencies) {}
  open(id: string): void { this.dispatches.delete(id); this.sessions.set(id, { items: [], version: 0, paused: false, draining: false, waiting: false, busy: false, activeRun: false, settled: 0, receipts: new Map() }) }
  close(id: string): void { this.sessions.delete(id); this.dispatches.delete(id) }
  closeAll(): void { this.sessions.clear(); this.dispatches.clear() }
  hasSession(id: string): boolean { return this.sessions.has(id) }
  /** Detach old drains. Only a committed handoff is uncertain; an uncommitted one cannot send. */
  freeze(id: string): void {
    const s = this.session(id), dispatch = this.dispatches.get(id)
    const items = structuredClone(s.items).map(item => item.status !== 'dispatching' ? item : {
      ...item, status: dispatch?.state === s && dispatch.item.id === item.id && !dispatch.committed ? 'pending' as const : 'failed' as const,
      revision: item.revision + 1,
      error: dispatch?.state === s && dispatch.item.id === item.id && !dispatch.committed ? undefined : 'delivery-uncertain' as const
    })
    this.sessions.set(id, { ...s, items, receipts: new Map(s.receipts), paused: true, draining: false, waiting: false, busy: false, activeRun: false })
    this.emit(id)
  }
  reconcile(id: string, state: AgentOutboxRunState): void {
    const s = this.session(id)
    if (s.draining) return
    s.busy = state.busy; s.activeRun = state.activeRun
    if (!s.busy) { s.waiting = false; s.settled++; void this.drain(id, s) }
  }
  needsCalibration(id: string): boolean { const s = this.session(id); return !s.paused && !s.draining && (s.busy || s.waiting) }
  hasPending(id: string): boolean { return (this.sessions.get(id)?.items.length ?? 0) > 0 }
  get pendingCount(): number { return [...this.sessions.values()].reduce((n, s) => n + s.items.length, 0) }
  private session(id: string): QueueState { const s = this.sessions.get(id); if (!s) throw new Error('session not found'); return s }
  snapshot(id: string): AgentOutboxSnapshot { const s = this.session(id); return { sessionId: id, version: s.version, paused: s.paused, items: structuredClone(s.items) } }
  private emit(id: string): void {
    const s = this.sessions.get(id)
    if (s) { s.version++; try { this.deps.changed(this.snapshot(id)) } catch { /* A notification consumer cannot consume, wedge or replay a dispatch. */ } }
  }
  private failed(id: string): void { try { this.deps.failed?.(id) } catch { /* Diagnostics cannot change delivery semantics. */ } }
  submit(id: string, submission: AgentMessageSubmission): { id: string } {
    const s = this.session(id)
    if (!submission || typeof submission.clientId !== 'string' || !/^[a-z0-9_-]{1,160}$/i.test(submission.clientId) || (submission.priority !== undefined && typeof submission.priority !== 'boolean')) throw new Error('无效的消息标识')
    const value = validateMessageContent(submission.text, submission.images ?? [])
    const hash = createHash('sha256').update(JSON.stringify([value, !!submission.priority])).digest('hex')
    if (this.sessions.get(id) !== s) throw new Error('session not found')
    const prior = s.receipts.get(submission.clientId)
    if (prior) { if (prior.hash !== hash) throw new Error('消息标识已用于其他内容'); return { id: prior.id } }
    if (s.items.length >= 50 || this.size(s.items) + this.size([value]) > MAX_BYTES) throw new Error('待发送队列已满')
    if (!s.items.length) s.paused = false
    const item: AgentOutboxItem = { ...value, id: randomUUID(), revision: 1, priority: !!submission.priority, status: 'pending' }
    const at = item.priority ? (s.items[0]?.status === 'dispatching' ? 1 : 0) : -1
    if (at < 0) s.items.push(item); else s.items.splice(at, 0, item)
    s.receipts.set(submission.clientId, { id: item.id, hash })
    if (s.receipts.size > 1024) s.receipts.delete(s.receipts.keys().next().value!)
    this.emit(id); void this.drain(id, s)
    return { id: item.id }
  }
  private size(items: Array<{ text: string; images: readonly AgentImage[] }>): number { return items.reduce((sum, x) => sum + Buffer.byteLength(x.text) + x.images.reduce((n, i) => n + i.data.length, 0), 0) }
  private mutable(id: string, messageId: string, revision: number): [QueueState, AgentOutboxItem] {
    const s = this.session(id), item = s.items.find(x => x.id === messageId)
    if (!item || item.revision !== revision) throw new Error('待发送消息已变化，请重新操作')
    if (item.status === 'dispatching') throw new AgentOutboxDispatchingError()
    return [s, item]
  }
  edit(id: string, messageId: string, revision: number): void { const [, item] = this.mutable(id, messageId, revision); item.status = 'editing'; item.revision++; this.emit(id) }
  update(id: string, messageId: string, revision: number, text: string, images: readonly AgentImage[]): void {
    this.mutable(id, messageId, revision)
    const value = validateMessageContent(text, images), [s, item] = this.mutable(id, messageId, revision)
    if (this.size(s.items.filter(x => x !== item)) + this.size([value]) > MAX_BYTES) throw new Error('待发送队列已满')
    Object.assign(item, value, { status: 'pending', error: undefined, revision: item.revision + 1 })
    this.emit(id); void this.drain(id, s)
  }
  finishEditing(id: string, messageId: string, revision: number): void { const [s, item] = this.mutable(id, messageId, revision); item.status = item.error ? 'failed' : 'pending'; item.revision++; this.emit(id); void this.drain(id, s) }
  cancel(id: string, messageId: string, revision: number): void { const [s, item] = this.mutable(id, messageId, revision); s.items.splice(s.items.indexOf(item), 1); if (!s.items.length) s.paused = false; this.emit(id); void this.drain(id, s) }
  pause(id: string): void { const s = this.sessions.get(id); if (s) { s.paused = true; this.emit(id) } }
  resume(id: string): void { const s = this.session(id); s.paused = false; this.emit(id); void this.drain(id, s) }
  block(id: string): void { const s = this.sessions.get(id); if (s) s.busy = true }
  wake(id: string): void { const s = this.sessions.get(id); if (s && !s.waiting && !s.activeRun) { s.busy = false; void this.drain(id, s) } }
  activity(id: string, busy: boolean): void { const s = this.sessions.get(id); if (!s) return; s.busy = busy; s.activeRun = busy; if (!busy) { s.waiting = false; s.settled++; void this.drain(id, s) } }
  private canHandoff(id: string, d: Dispatch): boolean { const s = d.state; return this.sessions.get(id) === s && !s.paused && !s.busy && s.settled === d.settled && s.items[0] === d.item && d.item.status === 'dispatching' && d.item.revision === d.revision }
  private retained(id: string, d: Dispatch, uncertain: boolean, pause = true): void {
    if (this.sessions.get(id) !== d.state) return
    d.item.status = uncertain ? 'failed' : 'pending'; d.item.error = uncertain ? 'delivery-uncertain' : undefined; d.item.revision++
    if (pause) d.state.paused = true
    this.emit(id)
    if (uncertain) this.failed(id)
  }
  private async drain(id: string, s: QueueState): Promise<void> {
    if (s.draining || s.paused || s.waiting || s.busy || !s.items.length || this.sessions.get(id) !== s) return
    s.draining = true
    try {
      while (this.sessions.get(id) === s && !s.paused && !s.waiting && !s.busy && s.items.length) {
        if (s.items[0].status !== 'pending') break
        const epoch = s.settled, state = await this.deps.state(id)
        if (this.sessions.get(id) !== s || s.paused || s.busy) break
        if (s.settled !== epoch) continue
        if (typeof state?.busy !== 'boolean' || typeof state.activeRun !== 'boolean' || state.activeRun && !state.busy) throw new Error('Invalid outbox state')
        if (state.busy) { s.busy = true; if (state.activeRun) s.activeRun = true; break }
        const item = s.items[0]
        if (!item || item.status !== 'pending') break
        item.status = 'dispatching'; item.revision++
        const d: Dispatch = { state: s, item, revision: item.revision, settled: s.settled, committed: false }
        this.dispatches.set(id, d)
        try {
          this.emit(id)
          if (!this.canHandoff(id, d)) {
            if (this.sessions.get(id) !== s) return
            this.retained(id, d, false, false)
            if (this.sessions.get(id) !== s) return
            if (s.paused || s.busy || s.waiting) break
            continue
          }
          const handoff: AgentOutboxHandoff = { canHandoff: () => this.canHandoff(id, d), commit: () => { if (d.committed || !this.canHandoff(id, d)) return false; d.committed = true; return true } }
          let result: AgentOutboxDelivery
          try { result = await this.deps.deliver(id, structuredClone(item), handoff) } catch { result = { status: d.committed ? 'uncertain' : 'not-sent' } }
          if (this.sessions.get(id) !== s) return
          if (!d.committed && result?.status === 'not-sent') {
            // Only a demonstrably invalidated queue lease may use the same wait/recheck path
            // as the post-notification guard. A spurious queue-state claim must not busy-loop.
            const queueChanged = result.reason === 'queue-state' && !this.canHandoff(id, d)
            this.retained(id, d, false, !queueChanged)
            if (this.sessions.get(id) !== s) return
            if (queueChanged && !s.paused && !s.busy && !s.waiting) continue
            break
          }
          if (!d.committed || result?.status !== 'accepted' || !['started', 'queued', 'handled', 'acknowledged'].includes(result.disposition)) { this.retained(id, d, true); break }
          s.items = s.items.filter(x => x !== item)
          s.waiting = result.disposition !== 'handled' && s.settled === d.settled
          // Publish the removal NOW. The snapshot is readable during the state() await below; leaving the
          // old version attached to new content makes projections report a false same-version conflict.
          this.emit(id)
          if (this.sessions.get(id) !== s) return
          if (result.disposition === 'acknowledged' && !s.busy && s.waiting) {
            try {
              const current = await this.deps.state(id)
              if (this.sessions.get(id) !== s) return
              if (typeof current?.busy !== 'boolean' || typeof current.activeRun !== 'boolean' || current.activeRun && !current.busy) throw new Error('Invalid outbox state')
              if (!current.busy) s.waiting = false
            }
            catch { if (this.sessions.get(id) !== s) return; s.paused = true; s.waiting = false; this.emit(id); this.failed(id) }
          }
        } finally { if (this.dispatches.get(id) === d) this.dispatches.delete(id) }
      }
    } catch { if (this.sessions.get(id) === s) { s.paused = true; this.emit(id); this.failed(id) } }
    finally { s.draining = false }
  }
}
