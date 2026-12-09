import type { AgentSessionEvent } from '../../shared/agent/events'
import type { AgentSessionTarget } from '../../shared/agent/api'
import { coalesceProgress } from '../../shared/agent/synchronization'
import { cumulativeTool } from '../../shared/agent/reducer'
import { targetKey } from './agentProtocol'
import type { RpcPeer } from './rpc'

export type SendLease = () => boolean
interface Pending { payload: AgentSessionEvent; lease: SendLease; bytes: number; timer: ReturnType<typeof setTimeout> }
/** One pending cumulative progress snapshot per target, not per tool. Everything enters the same Rpc/Secure sender. */
export class AgentPeerOutbox {
  private readonly slots = new Map<string, Pending>()
  private bytes = 0
  private closed = false
  constructor(private readonly peer: RpcPeer, private readonly overflow: () => void, private readonly interval = 250, private readonly maxBytes = 16 * 1024 * 1024) {}
  emit(channel: string, payload: any, lease: SendLease): Promise<void> {
    if (this.closed || !lease()) return Promise.resolve()
    const target = channel === 'agent:binding-replaced' ? { sessionId: payload.sessionId, generation: payload.oldGeneration } : channel === 'agent:event' ? payload : undefined
    if (target) {
      const key = targetKey(target), previous = this.slots.get(key)
      const progress = channel === 'agent:event' && cumulativeTool(payload.change) && !payload.automation && !payload.synchronization
      if (previous && progress) {
        const merged = coalesceProgress(previous.payload, payload)
        if (merged) {
          const bytes = Buffer.byteLength(JSON.stringify(merged)); this.bytes += bytes - previous.bytes
          previous.payload = merged; previous.bytes = bytes
          if (this.bytes > this.maxBytes) this.shed()
          return Promise.resolve()
        }
      }
      if (previous) this.flush(target)
      if (progress) {
        const bytes = Buffer.byteLength(JSON.stringify(payload))
        if (this.slots.size >= 256 || this.bytes + bytes > this.maxBytes) { this.shed(); return Promise.resolve() }
        const timer = setTimeout(() => this.flush(target), this.interval); timer.unref?.()
        this.slots.set(key, { payload, bytes, lease, timer }); this.bytes += bytes
        return Promise.resolve()
      }
    }
    return this.write(channel, payload, lease)
  }
  flush(target: AgentSessionTarget): void {
    const key = targetKey(target), item = this.slots.get(key)
    if (!item) return
    this.slots.delete(key); this.bytes -= item.bytes; clearTimeout(item.timer)
    void this.write('agent:event', item.payload, item.lease)
  }
  discard(target: AgentSessionTarget): void {
    const key = targetKey(target), item = this.slots.get(key)
    if (!item) return
    clearTimeout(item.timer); this.bytes -= item.bytes; this.slots.delete(key)
  }
  close(): void { this.closed = true; for (const item of this.slots.values()) clearTimeout(item.timer); this.slots.clear(); this.bytes = 0 }
  get pendingBytes(): number { return this.bytes }
  get pendingTargets(): number { return this.slots.size }
  private shed(): void { this.close(); this.overflow() }
  private write(channel: string, payload: unknown, lease: SendLease): Promise<void> {
    if (this.closed || !lease()) return Promise.resolve()
    if (this.peer.channel.queuedBytes + Buffer.byteLength(JSON.stringify(payload)) > 64 * 1024 * 1024) { this.shed(); return Promise.resolve() }
    return this.peer.emit('ipc.event', { channel, payload }, () => !this.closed && lease()).catch(() => {})
  }
}
