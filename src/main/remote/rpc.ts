// JSON request/response/event protocol over a SecureChannel.
import type { SecureChannel } from './secure'

type Wire =
  | { t: 'req'; id: number; method: string; params?: unknown }
  | { t: 'res'; id: number; ok: true; result?: unknown }
  | { t: 'res'; id: number; ok: false; error: string }
  | { t: 'evt'; name: string; data?: unknown }

export type Handler = (params: unknown, peer: RpcPeer) => unknown | Promise<unknown>

/** Prepared result, evaluated again at the encrypted sender queue head. Never accepted from the wire. */
export class RpcReply {
  constructor(readonly value: unknown, readonly finalize: () => unknown, readonly allowed: () => boolean) {}
}

export class RpcDisconnected extends Error {
  constructor(message = 'remote connection lost') { super(message); this.name = 'RpcDisconnected' }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export interface RpcLimits {
  /** Requests handled at once; further ones get an immediate error reply instead of queuing work. */
  maxConcurrentRequests: number
  /** A peer that leaves this many bytes unread is too slow; its connection is closed. */
  maxQueuedBytes: number
}
const DEFAULT_LIMITS: RpcLimits = { maxConcurrentRequests: 256, maxQueuedBytes: 64 * 1024 * 1024 }

export class RpcPeer {
  readonly channel: SecureChannel
  readonly done: Promise<string>
  private readonly handlers: Record<string, Handler>
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private readonly eventListeners = new Set<(name: string, data: unknown) => void>()
  private readonly closeListeners = new Set<() => void>()
  private nextId = 1
  private isClosed = false
  private handling = 0

  constructor(channel: SecureChannel, handlers: Record<string, Handler> = {}, private readonly limits: RpcLimits = DEFAULT_LIMITS) {
    this.channel = channel
    this.handlers = handlers
    this.done = this.pump()
  }

  get closed(): boolean { return this.isClosed }

  call(method: string, params?: unknown): Promise<unknown> {
    if (this.isClosed) return Promise.reject(new RpcDisconnected())
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ t: 'req', id, method, params }).catch(() => {})
    })
  }

  emit(name: string, data?: unknown, allowed?: () => boolean): Promise<void> { return this.write({ t: 'evt', name, data }, allowed) }

  onEvent(cb: (name: string, data: unknown) => void): () => void {
    this.eventListeners.add(cb)
    return () => this.eventListeners.delete(cb)
  }

  /** Runs synchronously before in-flight calls are rejected, so owners can start reconnecting first. */
  onClose(cb: () => void): void { this.closeListeners.add(cb) }

  close(reason?: string): Promise<void> { return this.channel.close(reason) }

  private write(message: Wire, allowed?: () => boolean, prepare?: () => Wire): Promise<void> {
    if (this.isClosed) return Promise.reject(new RpcDisconnected())
    return this.channel.send(encoder.encode(JSON.stringify(message)), allowed, prepare ? () => encoder.encode(JSON.stringify(prepare())) : undefined)
  }

  private async pump(): Promise<string> {
    try {
      for await (const raw of this.channel.messages()) {
        let message: Wire
        try { message = JSON.parse(decoder.decode(raw)) } catch { await this.channel.close('malformed RPC message'); break }
        if (!message || typeof message !== 'object' || Array.isArray(message)) { await this.channel.close('malformed RPC message'); break }
        if (message.t === 'req') {
          if (this.channel.queuedBytes > this.limits.maxQueuedBytes) { await this.channel.close('connection too slow'); break }
          if (this.handling < this.limits.maxConcurrentRequests) void this.dispatch(message)
          else void this.write({ t: 'res', id: message.id, ok: false, error: 'too many concurrent requests' }).catch(() => {})
        }
        else if (message.t === 'res') {
          const waiter = this.pending.get(message.id)
          if (!waiter) continue
          this.pending.delete(message.id)
          if (message.ok) waiter.resolve(message.result)
          else waiter.reject(new Error(message.error))
        } else if (message.t === 'evt') for (const cb of this.eventListeners) { try { cb(message.name, message.data) } catch { /* One listener cannot stop the connection. */ } }
      }
    } catch {
      // Never leave a half-read stream open: the peer would keep sending into a dead reader.
      await this.channel.close('RPC receive failed').catch(() => {})
    } finally {
      this.isClosed = true
      for (const cb of this.closeListeners) { try { cb() } catch { /* Remaining owners still observe the close. */ } }
      // In-flight calls are never silently replayed; the caller decides whether a retry is safe.
      for (const waiter of this.pending.values()) waiter.reject(new RpcDisconnected())
      this.pending.clear()
    }
    return this.channel.closed
  }

  private async dispatch(message: { id: number; method: string; params?: unknown }): Promise<void> {
    const handler = Object.hasOwn(this.handlers, message.method) ? this.handlers[message.method] : undefined
    this.handling++
    try {
      if (!handler) throw new Error('unknown method: ' + message.method)
      const result = await handler(message.params, this)
      if (this.channel.queuedBytes > this.limits.maxQueuedBytes) { await this.channel.close('connection too slow'); return }
      if (result instanceof RpcReply) await this.write({ t: 'res', id: message.id, ok: true, result: result.value }, result.allowed, () => ({ t: 'res', id: message.id, ok: true, result: result.finalize() }))
      else await this.write({ t: 'res', id: message.id, ok: true, result })
    } catch (error) {
      if (this.isClosed) return
      await this.write({ t: 'res', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }).catch(() => {})
    } finally { this.handling-- }
  }
}
