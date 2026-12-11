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

export class RpcTimeout extends Error {
  constructor(method: string, ms: number) { super(`remote call ${method} timed out after ${Math.round(ms / 1000)}s`); this.name = 'RpcTimeout' }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Only inbound traffic proves liveness. Business writes may extend a probe only while its ping is still queued. */
export interface KeepaliveOptions {
  /** This much inactivity makes us send one ping. */
  intervalMs: number
  /** This long without traffic/progress closes the dead peer or relay path. */
  timeoutMs: number
}
export const DEFAULT_KEEPALIVE: KeepaliveOptions = { intervalMs: 15_000, timeoutMs: 45_000 }

export interface RpcLimits {
  /** Requests handled at once; further ones get an immediate error reply instead of queuing work. */
  maxConcurrentRequests: number
  /** A peer that leaves this many bytes unread is too slow; its connection is closed. */
  maxQueuedBytes: number
  /** Off unless given: services enable it, a bare peer (pairing, tests) never starts a timer. */
  keepalive?: KeepaliveOptions
}
const DEFAULT_LIMITS: RpcLimits = { maxConcurrentRequests: 256, maxQueuedBytes: 64 * 1024 * 1024 }

/** Total cap for one call. Long work is protected by keepalive (a dead link rejects at once), not by a short timer. */
export const DEFAULT_CALL_TIMEOUT_MS = 10 * 60_000
/** No call waits longer than this, whatever a caller asks for. */
export const MAX_CALL_TIMEOUT_MS = 60 * 60_000
export const HELLO_CALL_TIMEOUT_MS = 15_000
/**
 * Liveness probe, sent as an ordinary request. A peer without native support (every older sPi) answers
 * "unknown method"; that error reply is still inbound traffic, so it proves the peer is alive.
 */
export const PING_METHOD = 'remote.ping'

export interface CallOptions {
  /** Total time to wait for the reply; default 10 minutes, never more than one hour. */
  timeoutMs?: number
}

export class RpcPeer {
  readonly channel: SecureChannel
  readonly done: Promise<string>
  private readonly handlers: Record<string, Handler>
  private readonly limits: RpcLimits
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private readonly eventListeners = new Set<(name: string, data: unknown) => void>()
  private readonly closeListeners = new Set<() => void>()
  private nextId = 1
  private isClosed = false
  private handling = 0
  private lastInbound = performance.now()
  private received = 0
  private receivedBytes: number
  private readonly probeTimers = new Set<ReturnType<typeof setTimeout>>()
  private pinging = false
  private evicting = false
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null

  constructor(channel: SecureChannel, handlers: Record<string, Handler> = {}, limits: Partial<RpcLimits> = {}) {
    this.channel = channel
    this.receivedBytes = this.inboundBytes()
    this.handlers = handlers
    this.limits = { ...DEFAULT_LIMITS, ...limits }
    if (this.limits.keepalive) this.startKeepalive(this.limits.keepalive)
    this.done = this.pump()
  }

  get closed(): boolean { return this.isClosed }

  /** Rejects on timeout, on a failed write (for example an oversized message) and when the link drops; never hangs. */
  call(method: string, params?: unknown, options: CallOptions = {}): Promise<unknown> {
    if (this.isClosed) return Promise.reject(new RpcDisconnected())
    const id = this.nextId++
    const requested = options.timeoutMs
    const timeoutMs = typeof requested === 'number' && requested > 0 ? Math.min(requested, MAX_CALL_TIMEOUT_MS) : DEFAULT_CALL_TIMEOUT_MS
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const fail = (error: unknown) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
      this.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
      // A late reply to a timed-out call finds no waiter and is dropped; the caller must treat the outcome as unknown.
      timer = setTimeout(() => fail(new RpcTimeout(method, timeoutMs)), timeoutMs)
      timer.unref?.()
      try { this.write({ t: 'req', id, method, params }, () => this.pending.has(id)).catch(fail) } catch (error) { fail(error) }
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

  /** Probe now; progressing business writes protect only a ping still waiting at the sender queue head. */
  probe(timeoutMs: number): void { this.beginProbe(timeoutMs) }

  private beginProbe(timeoutMs: number, since = performance.now(), finished = () => {}): void {
    if (this.isClosed || this.evicting) { finished(); return }
    const seen = this.received, bytes = this.inboundBytes()
    let sent = this.outboundBytes(), lastProgress = since, queued = true, active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (!active) return
      active = false
      if (timer !== undefined) { clearTimeout(timer); this.probeTimers.delete(timer) }
      finished()
    }
    const check = () => {
      if (timer !== undefined) { this.probeTimers.delete(timer); timer = undefined }
      if (this.isClosed || this.evicting || this.received !== seen || this.inboundBytes() !== bytes) { finish(); return }
      const now = performance.now(), progress = this.outboundBytes()
      if (queued && progress !== sent) { sent = progress; lastProgress = now }
      const remaining = timeoutMs - (now - lastProgress)
      if (remaining <= 0) { finish(); this.evict(); return }
      timer = setTimeout(check, Math.min(remaining, Math.max(5, Math.floor(timeoutMs / 3))))
      this.probeTimers.add(timer); timer.unref?.()
    }
    // No RPC waiter is needed: any inbound bytes (including an old peer's unknown-method reply)
    // prove life. A probe satisfied/cancelled while queued must not be written later.
    void this.write({ t: 'req', id: this.nextId++, method: PING_METHOD }, () => {
      if (!active) return false
      if (this.outboundBytes() !== sent) lastProgress = performance.now()
      queued = false // This check runs at the SecureChannel queue head, before the first wire write.
      return true
    }).catch(() => { finish(); this.evict() })
    check()
  }

  private evict(): void {
    if (this.evicting) return
    this.evicting = true
    void this.channel.close('peer unresponsive').catch(() => {})
  }

  private inboundBytes(): number { return this.channel.bytesReceivedProgress ?? this.channel.bytesReceived ?? 0 }
  private outboundBytes(): number { return this.channel.bytesSentProgress ?? 0 }

  private startKeepalive(options: KeepaliveOptions): void {
    const period = Math.max(5, Math.floor(Math.min(options.intervalMs, options.timeoutMs) / 2))
    this.keepaliveTimer = setInterval(() => {
      if (this.isClosed || this.evicting) return
      const now = performance.now(), bytes = this.inboundBytes()
      if (bytes !== this.receivedBytes) { this.receivedBytes = bytes; this.lastInbound = now }
      if (now - this.lastInbound >= options.intervalMs && !this.pinging) {
        this.pinging = true
        this.beginProbe(options.timeoutMs, this.lastInbound, () => { this.pinging = false })
      }
    }, period)
    this.keepaliveTimer.unref?.()
  }

  private write(message: Wire, allowed?: () => boolean, prepare?: () => Wire, heartbeat = false): Promise<void> {
    if (this.isClosed) return Promise.reject(new RpcDisconnected())
    const business = !heartbeat && !(message.t === 'req' && message.method === PING_METHOD)
    return this.channel.send(encoder.encode(JSON.stringify(message)), allowed, prepare ? () => encoder.encode(JSON.stringify(prepare())) : undefined, business)
  }

  private async pump(): Promise<string> {
    try {
      for await (const raw of this.channel.messages()) {
        this.lastInbound = performance.now(); this.received++
        let message: Wire
        try { message = JSON.parse(decoder.decode(raw)) } catch { await this.channel.close('malformed RPC message'); break }
        if (!message || typeof message !== 'object' || Array.isArray(message)) { await this.channel.close('malformed RPC message'); break }
        if (message.t === 'req') {
          if (this.channel.queuedBytes > this.limits.maxQueuedBytes) { await this.channel.close('connection too slow'); break }
          if (message.method === PING_METHOD) void this.write({ t: 'res', id: message.id, ok: true, result: true }, undefined, undefined, true).catch(() => {})
          else if (this.handling < this.limits.maxConcurrentRequests) void this.dispatch(message)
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
      if (this.keepaliveTimer) clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
      for (const timer of this.probeTimers) clearTimeout(timer)
      this.probeTimers.clear()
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
