import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export type AcpId = string | number
export type Json = Record<string, unknown>
export const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const acpId = (value: unknown): value is AcpId => typeof value === 'number' ? Number.isSafeInteger(value) : typeof value === 'string' && value.length > 0 && value.length <= 256
/** A native JSON-RPC error response. Its message is classified by the caller and never displayed verbatim. */
export class AcpRemoteError extends Error { constructor(readonly remoteMessage: string) { super('acp-remote-error'); this.name = 'AcpRemoteError' } }
export class AcpTimeoutError extends Error { constructor() { super('acp-timeout'); this.name = 'AcpTimeoutError' } }
export class AcpClosedError extends Error { constructor() { super('acp-closed'); this.name = 'AcpClosedError' } }
export interface AcpExit { code: number | null; signal: NodeJS.Signals | null; owned: boolean; malformed: boolean; stderr: string }
export interface AcpHandlers {
  notification(method: string, params: Json): void
  /** Return false for unsupported methods; the connection answers them with a JSON-RPC error. */
  request(id: AcpId, method: string, params: Json): boolean
}
export interface AcpConnectionOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
  validate?(): void
  lineLimit?: number
  shutdownGraceMs?: number
  shutdownKillMs?: number
}
const DEFAULT_LINE_LIMIT = 32 * 1024 * 1024

/** One long-lived ACP JSON-RPC stdio server. Exposes semantic requests/notifications only, never a raw tunnel. */
export class AcpConnection {
  readonly closed: Promise<AcpExit>
  readonly spawned: Promise<void>
  private child: ChildProcessWithoutNullStreams
  private pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> }>()
  private incoming = new Set<AcpId>()
  private nextId = 0
  private ended = false
  private owned = false
  private malformed = false
  private buffer = ''
  private frames: string[] = []
  private deferred?: ReturnType<typeof setImmediate>
  private stderr = ''
  private timers: ReturnType<typeof setTimeout>[] = []
  private grouped = process.platform !== 'win32'
  private lineLimit: number
  private shutdownGraceMs: number
  private shutdownKillMs: number
  constructor(options: AcpConnectionOptions, private handlers: AcpHandlers) {
    options.validate?.()
    this.lineLimit = options.lineLimit ?? DEFAULT_LINE_LIMIT
    this.shutdownGraceMs = options.shutdownGraceMs ?? 3000
    this.shutdownKillMs = options.shutdownKillMs ?? 6000
    this.child = spawn(options.command, [...options.args], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: this.grouped, windowsHide: true })
    this.spawned = new Promise((resolve, reject) => { this.child.once('spawn', () => resolve()); this.child.once('error', () => reject(new AcpClosedError())) })
    void this.spawned.catch(() => {})
    const decoder = new StringDecoder('utf8')
    this.child.stdout.on('data', (data: Buffer) => {
      if (this.ended || this.malformed) return
      try {
        this.buffer += decoder.write(data)
        let end: number
        while ((end = this.buffer.indexOf('\n')) !== -1) {
          const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1)
          if (Buffer.byteLength(line) > this.lineLimit) throw new Error('acp-frame-limit')
          if (line.trim()) this.frames.push(line)
        }
        if (Buffer.byteLength(this.buffer) > this.lineLimit) throw new Error('acp-frame-limit')
      } catch { this.fail(); return }
      if (!this.deferred) this.drain(false)
    })
    this.child.stderr.on('data', data => { this.stderr = (this.stderr + String(data)).slice(-8192) })
    this.child.stdin.on('error', () => { /* Reported by close. */ })
    this.closed = new Promise(resolve => {
      const done = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.ended) return
        this.drain(true)
        this.ended = true
        for (const timer of this.timers) clearTimeout(timer)
        for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new AcpClosedError()) }
        this.pending.clear(); this.incoming.clear()
        resolve({ code, signal, owned: this.owned, malformed: this.malformed, stderr: this.stderr })
      }
      this.child.once('error', () => done(null, null))
      this.child.once('close', done)
    })
  }
  get alive(): boolean { return !this.ended && !this.owned && !this.malformed }
  private write(frame: Json): void {
    if (!this.alive || !this.child.stdin.writable) throw new AcpClosedError()
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }
  request(method: string, params: Json, timeoutMs?: number): Promise<Json> {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const entry: { resolve(value: Json): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> } = { resolve, reject }
      if (timeoutMs) {
        entry.timer = setTimeout(() => { if (this.pending.delete(id)) reject(new AcpTimeoutError()) }, timeoutMs)
        entry.timer.unref()
      }
      this.pending.set(id, entry)
      try { this.write({ id, method, params }) } catch (error) { this.pending.delete(id); clearTimeout(entry.timer); reject(error) }
    })
  }
  notify(method: string, params: Json): void { this.write({ method, params }) }
  /** Answer a native request exactly once. Returns false when it is no longer answerable. */
  respond(id: AcpId, result: Json): boolean {
    if (!this.incoming.delete(id)) return false
    try { this.write({ id, result }); return true } catch { return false }
  }
  canRespond(id: AcpId): boolean { return this.alive && this.incoming.has(id) }
  /**
   * A response resumes its awaiting caller only after microtasks run, while frames read in the same
   * chunk would otherwise be handled synchronously first (e.g. updates right after `session/new`,
   * before the caller knows the new session ID). Frames after a response therefore wait one macrotask.
   * On exit, everything still queued is delivered before pending requests are rejected.
   */
  private drain(final: boolean): void {
    if (this.deferred) { clearImmediate(this.deferred); this.deferred = undefined }
    try {
      while (!this.ended && !this.malformed && this.frames.length) {
        const responded = this.receive(record(JSON.parse(this.frames.shift()!)))
        if (responded && this.frames.length && !final) { this.deferred = setImmediate(() => { this.deferred = undefined; this.drain(false) }); return }
      }
    } catch { this.fail() }
  }
  private receive(frame: Json): boolean {
    if (frame.jsonrpc !== '2.0') throw new Error('acp-frame')
    if (typeof frame.method === 'string') {
      const params = record(frame.params)
      if (frame.id === undefined) { this.handlers.notification(frame.method, params); return false }
      if (!acpId(frame.id)) throw new Error('acp-request-id')
      const id = frame.id
      if (this.incoming.has(id) || this.incoming.size >= 64) throw new Error('acp-request-limit')
      this.incoming.add(id)
      if (!this.handlers.request(id, frame.method, params) && this.incoming.delete(id)) this.write({ id, error: { code: -32601, message: 'Method not supported' } })
      return false
    }
    if (typeof frame.id !== 'number' || Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) throw new Error('acp-response')
    const entry = this.pending.get(frame.id)
    // A response to an abandoned (timed-out) request is harmless; an unknown ID is not.
    if (!entry) { if (frame.id > this.nextId || frame.id < 1) throw new Error('acp-unknown-response'); return false }
    this.pending.delete(frame.id); clearTimeout(entry.timer)
    if (frame.error !== undefined) {
      const message = record(frame.error).message
      entry.reject(new AcpRemoteError(typeof message === 'string' ? message.slice(0, 8192) : ''))
    } else entry.resolve(record(frame.result))
    return true
  }
  private signal(value: NodeJS.Signals): void {
    if (this.ended || !this.child.pid) return
    try { if (this.grouped) process.kill(-this.child.pid, value); else this.child.kill(value) } catch { /* Already exited. */ }
  }
  private fail(): void { if (!this.malformed) { this.malformed = true; this.shutdown() } }
  /** End stdin first, then escalate SIGTERM -> SIGKILL. Resolves when the process group leader has exited. */
  close(): Promise<AcpExit> { if (!this.owned) { this.owned = true; this.shutdown() } return this.closed }
  private shutdown(): void {
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new AcpClosedError()) }
    this.pending.clear(); this.incoming.clear()
    try { this.child.stdin.end() } catch { /* Already closed. */ }
    this.timers.push(setTimeout(() => this.signal('SIGTERM'), this.shutdownGraceMs), setTimeout(() => this.signal('SIGKILL'), this.shutdownKillMs))
    for (const timer of this.timers) timer.unref()
  }
}
