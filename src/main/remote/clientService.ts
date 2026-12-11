// Client role: pairs with hosts and keeps one encrypted connection per host for its remote window.
import { join } from 'path'
import { bytesEqual, type KeyPair } from './noise'
import { clientHandshake, HandshakeClosed } from './secure'
import { RpcPeer, RpcDisconnected, DEFAULT_KEEPALIVE, type KeepaliveOptions } from './rpc'
import type { PreparedClientProtocol, RemoteProtocolHello } from './clientProtocol'
import { decodePairingCode, fromBase64, keyFingerprint, toBase64 } from './pairing'
import type { RemoteBackend } from './backend'
import { TunnelMissingError } from './devTunnels'
import type { TransportAddress } from './transport'
import { createAgentRemoteForget, type AgentRemoteMetadata } from '../config/agentRemoteMetadata'
import { type AgentStateStore } from '../config/agentStateStore'
import type { AgentForgetResult } from '../../shared/agent/bootstrap'
import type { RemoteAccessRole, RemoteConnectionState, RemoteHostEntry, RemoteRejectReason } from '../../shared/types'

interface HostRecord { id: string; name: string; hostKey: string; address: TransportAddress; pairedAt: number }

export interface ClientDependencies {
  dataDir: string
  backend: RemoteBackend
  identity(): KeyPair
  deviceName(): string
  changed(): void
  log?(message: string): void
  /** Dead-host detection for every connection; false turns it off. Default: ping after 15s of silence, reconnect after 45s. */
  keepalive?: KeepaliveOptions | false
  /** First reconnect delay (default 1s, doubling up to 30s). */
  retryMinMs?: number
}

/** Pairing data patches the CURRENT disk document; layouts belong only to the Agent state bridge.
 * Injection is for composition/testing, never a runtime persistence mode or legacy fallback.
 */
export interface AgentClientPersistence {
  metadata: AgentRemoteMetadata
  state: AgentStateStore
  /** Close this host's windows before its pairing is removed. A failure means the host was NOT forgotten. */
  closeHost?(hostId: string): void | Promise<void>
  /** Pairing removal is committed, e.g. AgentBootstrap.dropHost. */
  forgotten?(hostId: string): void
}

const RETRY_MIN_MS = 1_000
const RETRY_MAX_MS = 30_000
const FIRST_CONNECT_TIMEOUT_MS = 45_000
/** After this many consecutive handshakes the host closed, the status explains the possibilities. It is a hint, never a verdict. */
const HANDSHAKE_HINT_AFTER = 3
const HANDSHAKE_CLOSED_DETAIL = 'The host keeps closing the connection during setup. It may be offline, the relay may be unstable, or this device may have been removed on the host. Still retrying; forget this host and pair again if it continues.'

export class RemoteClientService {
  private readonly connections = new Map<string, RemoteConnection>()
  private readonly agentForget: ReturnType<typeof createAgentRemoteForget>
  private readonly forgetting = new Map<string, Promise<AgentForgetResult>>()
  constructor(private readonly deps: ClientDependencies, private readonly persistence: AgentClientPersistence, private readonly protocol: PreparedClientProtocol) {
    this.agentForget = createAgentRemoteForget({
      metadata: persistence.metadata,
      state: persistence.state,
      closeHost: async id => {
        await persistence.closeHost?.(id)
        const connection = this.connections.get(id)
        await connection?.close(true)
        if (this.connections.get(id) === connection) this.connections.delete(id)
      },
      forgotten: id => persistence.forgotten?.(id)
    })
  }

  hosts(): RemoteHostEntry[] {
    return this.records().map(h => {
      const c = this.connections.get(h.id)
      return { id: h.id, name: h.name, pairedAt: h.pairedAt, connection: c?.state, detail: c?.detail, reason: c?.reason }
    })
  }

  /** Prepared path only: why hosts() is empty although the pairing file exists. The file is never repaired here. */
  pairingProblem(): 'invalid' | 'unreadable' | 'unsupported-version' | undefined {
    const status = this.persistence.metadata.read().status
    return status === 'invalid' || status === 'unreadable' || status === 'unsupported-version' ? status : undefined
  }

  /** Listing feeds status polls, so unusable metadata lists nothing instead of throwing; see pairingProblem(). */
  private records(): HostRecord[] {
    const current = this.persistence.metadata.read()
    return current.status === 'ready' || current.status === 'missing' ? current.hosts : []
  }

  host(id: string): HostRecord {
    const hosts = this.persistence.metadata.hosts()
    const host = hosts.find(h => h.id === id)
    if (!host) throw new Error('Unknown remote host')
    return host
  }

  async pair(codeText: unknown): Promise<RemoteHostEntry> {
    const code = decodePairingCode(codeText)
    if (Date.now() > code.expiresAt) throw new Error('This pairing code has expired; create a new one on the host')
    const identity = this.deps.identity()
    if (bytesEqual(code.hostKey, identity.publicKey)) throw new Error('This pairing code belongs to this computer')
    // Refuse unusable metadata BEFORE the host consumes a one-time code that could not be saved.
    this.persistence.metadata.hosts()
    const stream = await this.deps.backend.clientTransport().connect(code.address)
    let peer: RpcPeer | null = null
    try {
      const channel = await clientHandshake(stream, { mode: 'pair', identity, hostKey: code.hostKey, psk: code.psk })
      peer = new RpcPeer(channel)
      const { hostName } = await this.protocol.hello(peer, this.deps.deviceName())
      const id = keyFingerprint(code.hostKey)
      const record: HostRecord = { id, name: hostName, hostKey: toBase64(code.hostKey), address: code.address, pairedAt: Date.now() }
      // A forget already in progress must not remove the pairing that is being made now.
      while (this.forgetting.has(id)) await this.forgetting.get(id)!.catch(() => {})
      this.persistence.metadata.pair(record)
      this.deps.changed()
      return { id, name: hostName, pairedAt: record.pairedAt }
    } catch (error) {
      // A wrong PSK only fails on the host (XXpsk3 mixes it into the last message), so the client sees the host hang up right after.
      if (error instanceof HandshakeClosed || error instanceof RpcDisconnected) throw new Error('The host refused this pairing code (already used, expired or cancelled); create a new one')
      throw new Error(this.deps.backend.explain(error))
    } finally {
      await (peer ? peer.close('pairing complete') : stream.close('pairing failed')).catch(() => {})
    }
  }

  /** Resolves with a result only on the prepared path: pairing is gone, notices describe skipped layout cleanup. */
  async forget(id: string): Promise<AgentForgetResult | undefined> {
    return this.forgetPrepared(id)
  }

  private forgetPrepared(id: string): Promise<AgentForgetResult> {
    let flight = this.forgetting.get(id)
    if (!flight) {
      // Marked before any hook runs, so nothing can reconnect the host while it is being forgotten.
      flight = Promise.resolve().then(() => this.agentForget!.forget(id)).finally(() => {
        this.forgetting.delete(id)
        try { this.deps.changed() } catch { /* A status listener cannot undo or fail a committed removal. */ }
      })
      this.forgetting.set(id, flight)
    }
    return flight
  }

  /** Explicit later cleanup of a skipped layout; never repeats the forget. */
  cleanupForgottenLayout(id: string): AgentForgetResult {
    if (this.forgetting.has(id)) throw new Error('Remote host is being forgotten')
    return this.agentForget.cleanupLayout(id)
  }

  /** Connected (first handshake done) connection for a remote window; reused while open. */
  async connect(id: string): Promise<RemoteConnection> {
    this.requireConnectable(id)
    const existing = this.connections.get(id)
    if (existing && existing.state !== 'closed' && existing.state !== 'rejected') return existing
    const connection: RemoteConnection = new RemoteConnection(this.host(id), this.deps, (address, name) => {
      this.patchPairing(id, connection, address, name)
    }, this.protocol)
    this.connections.set(id, connection)
    connection.onState(() => this.deps.changed())
    try { await connection.ready(FIRST_CONNECT_TIMEOUT_MS) }
    catch (error) {
      await connection.close(false)
      // On the prepared path a failed older attempt must not unregister a newer connection.
      if (this.connections.get(id) === connection) this.connections.delete(id)
      this.deps.changed()
      throw error
    }
    try {
      if (this.connections.get(id) !== connection) throw new Error('Connection closed')
      this.requireConnectable(id)
    } catch (error) {
      await connection.close(false)
      if (this.connections.get(id) === connection) this.connections.delete(id)
      throw error
    }
    return connection
  }

  private requireConnectable(id: string): void {
    if (this.forgetting.has(id)) throw new Error('Remote host is being forgotten')
    this.host(id)
  }

  /** Rediscovered address or new host name. Only the registered connection may patch, and patch never inserts,
   * so a late callback can neither resurrect a forgotten host nor overwrite a newer pairing's data.
   */
  private patchPairing(id: string, connection: RemoteConnection, address?: TransportAddress, name?: string): void {
    if (this.connections.get(id) !== connection || this.forgetting.has(id) || (!address && !name)) return
    try { this.persistence!.metadata.patch(id, { ...(address ? { address } : {}), ...(name ? { name } : {}) }) }
    catch { this.deps.log?.('remote host details could not be saved; pairing file was not changed') }
  }

  async disconnect(id: string): Promise<void> {
    const connection = this.connections.get(id)
    this.connections.delete(id)
    await connection?.close(true)
    this.deps.changed()
  }

  /** Retired compatibility entry points fail rather than writing or falling back to old layouts. */
  loadLayout(_id: string): never { throw new Error('Remote layouts are handled by the Agent state bridge') }
  saveLayout(_id: string, _layout: unknown): never { throw new Error('Remote layouts are handled by the Agent state bridge') }

  async closeAll(): Promise<void> {
    await Promise.all([...this.connections.values()].map(c => c.close(true)))
    this.connections.clear()
  }

}

/**
 * One reconnecting encrypted session to a paired host. Calls made while disconnected fail at
 * once and calls in flight at a disconnect are never replayed; the window resynchronises instead.
 */
const REJECTED_DETAIL: Record<RemoteRejectReason, string> = {
  revoked: 'The host no longer accepts this device (revoked or remote access was reset). Pair again.',
  key_changed: 'The host key changed. This may be an attack or a reinstalled host; pair again only if you trust it.',
  incompatible: 'The host runs an incompatible sPi version; update both computers'
}

export class RemoteConnection {
  state: RemoteConnectionState = 'connecting'
  access: RemoteAccessRole = 'read-only'
  detail: string | undefined
  reason: RemoteRejectReason | undefined
  hostName: string
  readonly hostId: string
  private peer: RpcPeer | null = null
  private protocolHello?: RemoteProtocolHello
  get connectionId(): string | undefined { return this.protocolHello?.connectionId }
  get roleVersion(): number | undefined { return this.protocolHello?.roleVersion }
  get hostEpoch(): number | undefined { return this.protocolHello?.hostEpoch }
  private stopped = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private delay: number
  private rejectedHandshakes = 0
  private attempt: AbortController | null = null
  private everConnected = false
  private readonly stateListeners = new Set<(resync: boolean) => void>()
  private readonly eventListeners = new Set<(channel: string, payload: unknown) => void>()
  private readonly firstConnect: Promise<void>
  private settleFirst!: (error?: Error) => void

  constructor(private host: HostRecord, private readonly deps: ClientDependencies, private readonly update: (address?: TransportAddress, name?: string) => void, private readonly protocol: PreparedClientProtocol) {
    this.hostId = host.id
    this.hostName = host.name
    this.delay = this.retryMin()
    this.firstConnect = new Promise<void>((resolve, reject) => { this.settleFirst = error => error ? reject(error) : resolve() })
    this.firstConnect.catch(() => {})
    void this.connect()
  }

  ready(timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout>
    return Promise.race([
      this.firstConnect,
      new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error(this.detail || 'The host is offline or unreachable')), timeoutMs) })
    ]).finally(() => clearTimeout(timer))
  }

  onState(cb: (resync: boolean) => void): () => void { this.stateListeners.add(cb); return () => this.stateListeners.delete(cb) }
  onEvent(cb: (channel: string, payload: unknown) => void): () => void { this.eventListeners.add(cb); return () => this.eventListeners.delete(cb) }

  invoke(channel: string, args: unknown[]): Promise<unknown> {
    const peer = this.peer
    if (!peer || this.state !== 'connected') return Promise.reject(new Error(this.state === 'rejected' ? this.detail || 'The host no longer accepts this device' : 'Not connected to the remote host; reconnecting…'))
    return this.protocol.invoke(peer, channel, args, this.protocolHello!)
  }

  send(channel: string, args: unknown[]): void {
    if (this.peer && this.state === 'connected') this.protocol.send(this.peer, channel, args, this.protocolHello!)
  }

  /** intentional=true tells the host it may close this device's terminals right away. */
  async close(intentional: boolean): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.attempt?.abort()
    const peer = this.peer
    this.peer = null
    if (peer && intentional) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([peer.call('remote.bye', undefined, { timeoutMs: 1500 }).catch(() => {}), new Promise(r => { timer = setTimeout(r, 1500) })])
      clearTimeout(timer)
    }
    await peer?.close('client closing').catch(() => {})
    this.setState('closed', undefined, false)
    this.settleFirst(new Error('Connection closed'))
  }

  /** Final state: only for evidence that cannot be a transient network failure. Never reconnects. */
  private reject(reason: RemoteRejectReason): void {
    if (this.stopped) return
    const detail = REJECTED_DETAIL[reason]
    this.reason = reason
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.peer = null
    this.setState('rejected', detail)
    this.settleFirst(new Error(detail))
  }

  private setState(state: RemoteConnectionState, detail?: string, resync = false): void {
    this.state = state
    this.detail = detail
    for (const cb of this.stateListeners) cb(resync)
  }

  private retryMin(): number { return this.deps.retryMinMs ?? RETRY_MIN_MS }

  private schedule(): void {
    if (this.stopped) return
    this.timer = setTimeout(() => { this.timer = null; void this.connect() }, this.delay)
    this.delay = Math.min(this.delay * 2, RETRY_MAX_MS)
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    const hostKey = fromBase64(this.host.hostKey)
    const attempt = this.attempt = new AbortController()
    let peer: RpcPeer | null = null
    try {
      const transport = this.deps.backend.clientTransport()
      let stream
      try { stream = await transport.connect(this.host.address, attempt.signal) }
      catch (error) {
        if (!(error instanceof TunnelMissingError)) throw error
        const found = await this.deps.backend.rediscover(this.host.address)
        if (!found) throw error
        this.host = { ...this.host, address: found }
        this.update(found)
        stream = await transport.connect(found, attempt.signal)
      }
      if (this.stopped) { await stream.close('client closing'); return }
      const channel = await clientHandshake(stream, { mode: 'resume', identity: this.deps.identity(), hostKey })
      const keepalive = this.deps.keepalive === false ? undefined : this.deps.keepalive ?? DEFAULT_KEEPALIVE
      peer = new RpcPeer(channel, {}, { keepalive })
      const session = peer
      let preparedHello: RemoteProtocolHello | undefined, pendingAccess: unknown
      peer.onEvent((name, data) => {
        // Sent by the host inside this authenticated session: the only evidence of revocation that is not a guess.
        if (name === 'remote.revoked') { this.reject('revoked'); void session.close('device revoked'); return }
        if (name === 'remote.access') {
          if (!preparedHello) { pendingAccess = data; return }
          const next = this.protocol.access(data, preparedHello)
          if (next) { preparedHello = next; this.protocolHello = next; this.access = next.access; if (this.state === 'connected') this.setState('connected', undefined, true) }
          return
        }
        if (name !== 'ipc.event' || !preparedHello) return
        const { channel: target, payload } = (data ?? {}) as { channel?: unknown; payload?: unknown }
        if (typeof target !== 'string') return
        try { const value = this.protocol.event(target, payload, preparedHello); for (const cb of this.eventListeners) cb(target, value) } catch { /* Defense in depth. */ }
      })
      const response = await this.protocol.hello(peer, this.deps.deviceName())
      preparedHello = pendingAccess ? this.protocol.access(pendingAccess, response) ?? response : response
      this.protocolHello = preparedHello
      const { hostName, access } = preparedHello
      this.access = access
      if (this.stopped) { await peer.close('client closing'); return }
      if (hostName !== this.hostName) { this.hostName = hostName; this.update(undefined, hostName) }
      const current = peer
      peer.onClose(() => {
        if (this.peer !== current) return
        this.peer = null
        if (this.stopped) return
        this.setState('reconnecting', 'Connection lost; reconnecting…')
        this.delay = this.retryMin()
        this.schedule()
      })
      if (current.closed) throw new Error('Connection lost during setup')
      this.peer = current
      this.rejectedHandshakes = 0
      this.delay = this.retryMin()
      const resync = this.everConnected
      this.everConnected = true
      this.setState('connected', undefined, resync)
      this.settleFirst()
    } catch (error) {
      await peer?.close('setup failed').catch(() => {})
      if (this.stopped) return
      const message = error instanceof Error ? error.message : String(error)
      // Only authenticated evidence is final: a pinned-key mismatch or an incompatible hello reply (both
      // verified by the handshake/session), or the host's `remote.revoked` notice. A host that closes during the
      // handshake looks exactly like a slow or dropping relay, however often it happens, so that stays retryable.
      if (error instanceof HandshakeClosed) this.rejectedHandshakes++
      else this.rejectedHandshakes = 0
      if (/key mismatch|pinned key|incompatible sPi/.test(message)) {
        this.reject(message.includes('incompatible') ? 'incompatible' : 'key_changed')
        return
      }
      const hint = this.rejectedHandshakes >= HANDSHAKE_HINT_AFTER ? HANDSHAKE_CLOSED_DETAIL : this.deps.backend.explain(error)
      this.setState(this.everConnected ? 'reconnecting' : 'connecting', hint)
      this.deps.log?.('remote connect failed: ' + this.deps.backend.explain(error))
      this.schedule()
    }
  }
}
