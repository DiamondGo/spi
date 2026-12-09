// Host role: publishes this sPi through the relay to paired devices only. Exactly one
// connection may mutate host state (including terminals and YOLO); others are read-only.
// Pairing and the controller role are explicit, revocable and visible.
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { PreparedHostProtocol, HostProtocolConnection } from './hostProtocol'
import type { KeyPair } from './noise'
import { serverHandshake } from './secure'
import { RpcPeer } from './rpc'
import { PairingOffer, encodePairingCode, fromBase64, keyFingerprint, toBase64 } from './pairing'
import type { RemoteBackend } from './backend'
import type { HostTunnelRecord } from './devTunnels'
import type { ByteStream, Listener, Transport } from './transport'
import { readJson, writeJsonAtomic } from './stateFile'
import type { RemoteHostSnapshot, RemoteHostState } from '../../shared/types'

export interface RemoteCaller { kind: 'remote'; deviceId: string; owner: string; connectionId?: string; deviceOwner?: string }

export interface HostDependencies {
  dataDir: string
  backend: RemoteBackend
  identity(): KeyPair
  hostName(): string
  /** The device's terminals may be closed: it left intentionally, was revoked, or stayed away too long. */
  ownerGone(owner: string): void
  changed(): void
  log?(message: string): void
}

interface DeviceRecord { key: string; name: string; pairedAt: number; lastSeenAt?: number }
interface HostConfig { version: 1; enabled: boolean; tunnel?: HostTunnelRecord; devices: DeviceRecord[] }
interface PeerInfo { deviceId: string; caller: RemoteCaller; ready: boolean; helloCompleted?: boolean; roleVersion: number; protocol?: HostProtocolConnection }

const OWNER_GRACE_MS = 2 * 60_000
const RETRY_MIN_MS = 15_000
const RETRY_MAX_MS = 5 * 60_000

function sanitizeName(value: unknown): string {
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : ''
  return Array.from(text).slice(0, 64).join('') || 'Unnamed device'
}

export class RemoteHostService {
  private config: HostConfig
  private state: RemoteHostState = 'off'
  private error: string | undefined
  private transport: Transport | null = null
  private listener: Listener | null = null
  private offer: PairingOffer | null = null
  private offerCode: string | null = null
  private readonly peers = new Map<RpcPeer, PeerInfo>()
  private controller: RpcPeer | null = null
  private readonly ownerTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryDelay = RETRY_MIN_MS
  private generation = 0
  private readonly file: string

  constructor(private readonly deps: HostDependencies, private readonly protocol: PreparedHostProtocol) {
    this.file = join(deps.dataDir, 'spi-remote-host.json')
    const saved = readJson(this.file) as Partial<HostConfig> | null
    const devices = Array.isArray(saved?.devices) ? saved!.devices.filter(d => d && typeof d.key === 'string' && fromBase64(d.key).length === 32) : []
    this.config = { version: 1, enabled: saved?.enabled === true, tunnel: saved?.tunnel, devices }
  }

  get connectedDevices(): number { return new Set([...this.peers.values()].filter(p => p.ready).map(p => p.deviceId)).size }

  /** Resumes hosting after an app restart if it was left enabled. */
  resume(): void { if (this.config.enabled) void this.start() }

  snapshot(): RemoteHostSnapshot {
    const online = new Set([...this.peers.values()].filter(p => p.ready).map(p => p.deviceId))
    const controllerId = this.controller ? this.peers.get(this.controller)?.deviceId : undefined
    return {
      enabled: this.config.enabled, state: this.state, error: this.error,
      devices: this.config.devices.map(d => {
        const id = keyFingerprint(fromBase64(d.key)), connected = online.has(id)
        return { id, name: d.name, pairedAt: d.pairedAt, lastSeenAt: d.lastSeenAt, connected, access: connected ? (controllerId === id ? 'control' : 'read-only') : undefined }
      }),
      pairingExpiresAt: this.offer?.active ? this.offer.expiresAt : undefined
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (enabled) this.deps.identity()
    this.config.enabled = enabled
    this.save()
    if (enabled) await this.start()
    else await this.stop()
  }

  createPairingCode(ttlMs?: unknown): { code: string; expiresAt: number } {
    if (this.state !== 'online' || !this.listener) throw new Error('Remote access is not online yet')
    this.offer = new PairingOffer(Date.now(), ttlMs)
    const code = encodePairingCode({ address: this.listener.address, hostKey: this.deps.identity().publicKey, psk: this.offer.psk, expiresAt: this.offer.expiresAt })
    this.offerCode = code
    this.deps.changed()
    return { code, expiresAt: this.offer.expiresAt }
  }

  /** Local settings only: never include the secret code in status broadcasts. */
  getPairingCode(): { code: string; expiresAt: number } | null {
    return this.offer?.active && this.offerCode ? { code: this.offerCode, expiresAt: this.offer.expiresAt } : null
  }

  cancelPairing(): void { this.offer = null; this.offerCode = null; this.deps.changed() }

  revoke(deviceId: string): void {
    const before = this.config.devices.length
    this.config.devices = this.config.devices.filter(d => keyFingerprint(fromBase64(d.key)) !== deviceId)
    if (this.config.devices.length === before) throw new Error('Device not found')
    this.save()
    for (const info of this.peers.values()) if (info.deviceId === deviceId) info.protocol?.close()
    this.electController()
    for (const [peer, info] of this.peers) if (info.deviceId === deviceId) void peer.close('device revoked')
    this.releaseOwner('remote:' + deviceId)
    this.deps.changed()
  }

  async stop(): Promise<void> {
    this.generation++
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.offer = null
    this.offerCode = null
    const listener = this.listener, transport = this.transport
    this.listener = null; this.transport = null
    await listener?.close().catch(() => {})
    await Promise.all([...this.peers.keys()].map(peer => peer.close('host stopped')))
    await transport?.close?.().catch(() => {})
    for (const device of this.config.devices) this.releaseOwner('remote:' + keyFingerprint(fromBase64(device.key)))
    this.setState('off')
  }

  private async start(): Promise<void> {
    if (this.listener || this.state === 'starting') return
    const generation = ++this.generation
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.setState('starting')
    try {
      const identity = this.deps.identity()
      const { transport, record } = await this.deps.backend.prepareHost(identity.publicKey, this.config.tunnel)
      if (generation !== this.generation) { await transport.close?.(); return }
      const listener = await transport.listen(stream => void this.accept(stream))
      if (generation !== this.generation) { await listener.close(); await transport.close?.(); return }
      this.transport = transport; this.listener = listener
      this.config.tunnel = { ...record, port: Number(listener.address.port) || record.port }
      this.save()
      listener.onStatus((status, detail) => {
        if (generation !== this.generation) return
        if (status === 'connected') this.setState('online')
        else this.setState('reconnecting', detail ? this.deps.backend.explain(new Error(detail)) : undefined)
      })
      this.retryDelay = RETRY_MIN_MS
      this.setState('online')
    } catch (error) {
      if (generation !== this.generation) return
      this.setState('error', this.deps.backend.explain(error))
      this.deps.log?.('remote host start failed: ' + this.deps.backend.explain(error))
      if (this.config.enabled) {
        this.retryTimer = setTimeout(() => { this.retryTimer = null; if (this.config.enabled && !this.listener) void this.start() }, this.retryDelay)
        this.retryTimer.unref?.()
        this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS)
      }
    }
  }

  private setState(state: RemoteHostState, error?: string): void {
    this.state = state
    this.error = state === 'online' || state === 'off' ? undefined : error ?? this.error
    this.deps.changed()
  }

  private save(): void { writeJsonAtomic(this.file, this.config) }

  private device(key: Uint8Array): DeviceRecord | undefined {
    const encoded = toBase64(key)
    return this.config.devices.find(d => d.key === encoded)
  }

  private async accept(stream: ByteStream): Promise<void> {
    const generation = this.generation
    const offer = this.offer
    let claimed = false, provisional = false
    let channel
    try {
      ({ channel } = await serverHandshake(stream, {
        identity: this.deps.identity(),
        isPaired: key => !!this.device(key),
        pairingPsk: () => {
          const psk = offer && offer === this.offer ? offer.claim() : null
          claimed = !!psk
          return psk
        },
        onPairingFailed: () => { offer?.failed(); this.deps.changed() },
        onPaired: key => {
          offer?.consume()
          if (this.offer === offer) { this.offer = null; this.offerCode = null }
          if (!this.device(key)) { this.config.devices.push({ key: toBase64(key), name: 'Unnamed device', pairedAt: Date.now() }); provisional = true }
          this.save()
        }
      }))
    } catch (error) {
      this.deps.log?.('remote handshake rejected: ' + (error instanceof Error ? error.message : String(error)))
      return
    } finally { if (claimed) offer?.release() }
    const paired = channel
    // A new pairing is kept only once hello proves a compatible client that will save its side too;
    // an incompatible client disconnects after its refused hello, which drops the record.
    const forgetProvisional = () => {
      if (!provisional) return
      provisional = false
      const encoded = toBase64(paired.peerKey), before = this.config.devices.length
      this.config.devices = this.config.devices.filter(d => d.key !== encoded)
      if (this.config.devices.length !== before) { this.save(); this.deps.changed() }
    }
    if (generation !== this.generation || !this.listener) { forgetProvisional(); await channel.close('host stopped'); return }
    const deviceId = keyFingerprint(channel.peerKey)
    const connectionId = randomUUID()
    const caller: RemoteCaller = { kind: 'remote', deviceId, owner: 'remote-connection:' + connectionId, connectionId, deviceOwner: 'remote:' + deviceId }
    let info: PeerInfo
    const peer: RpcPeer = new RpcPeer(channel, {
      'remote.hello': params => {
        if (generation !== this.generation || !this.listener) throw new Error('Remote host is stopping')
        if ((params as { protocol?: unknown })?.protocol !== this.protocol.version) throw new Error('The host runs an incompatible sPi version; update both computers')
        if ((!this.device(channel.peerKey) || info.helloCompleted || !params || typeof params !== 'object' || Object.keys(params).some(k => !['protocol', 'deviceName'].includes(k)))) throw new Error('Invalid remote hello')
        info.helloCompleted = true; info.ready = true; provisional = false
        this.electController()
        const record = this.device(channel.peerKey)
        if (record) { record.name = sanitizeName((params as { deviceName?: unknown })?.deviceName); record.lastSeenAt = Date.now(); this.save() }
        this.deps.changed()
        return { protocol: this.protocol.version, hostName: this.deps.hostName(), deviceId, access: this.controller === peer ? 'control' : 'read-only', ...info.protocol?.hello() }
      },
      'remote.bye': () => {
        if (!info.ready) return true
        info.protocol?.close()
        if (this.controller === peer && ![...this.peers.values()].some(p => p !== info && p.ready && p.deviceId === deviceId)) this.releaseOwner(caller.deviceOwner ?? caller.owner)
        info.ready = false; this.electController(); return true
      },
      'ipc.invoke': params => info.protocol!.invoke(params)
    })
    info = { deviceId, caller, ready: false, roleVersion: 1 }
    const host = this
    info.protocol = this.protocol.attach({ caller, peer, connectionId,
      get roleVersion() { return info.roleVersion },
      get control() { return host.controller === peer },
      current: () => !peer.closed && info.ready && generation === this.generation && !!this.listener && !!this.device(channel.peerKey)
    })
    peer.onEvent((name, data) => { if (name === 'ipc.send') info.protocol!.send(data) })
    peer.onClose(() => {
      forgetProvisional()
      info.protocol?.close()
      this.peers.delete(peer)
      this.electController()
      if (![...this.peers.values()].some(p => p.deviceId === deviceId)) this.scheduleOwnerRelease(caller.deviceOwner ?? caller.owner)
      this.deps.changed()
    })
    this.peers.set(peer, info)
    this.cancelOwnerRelease(caller.deviceOwner ?? caller.owner)
    this.deps.changed()
  }

  /** Exactly one authenticated, initialized connection controls the host. FIFO promotion. */
  private electController(): void {
    const eligible = (info: PeerInfo) => !!this.listener && info.ready && this.config.devices.some(d => keyFingerprint(fromBase64(d.key)) === info.deviceId)
    if (this.controller && this.peers.has(this.controller) && eligible(this.peers.get(this.controller)!)) return
    this.controller = [...this.peers].find(([, info]) => eligible(info))?.[0] ?? null
    for (const [peer, info] of this.peers) if (info.ready) {
      info.roleVersion++; info.protocol?.roleChanged()
      void peer.emit('remote.access', { access: peer === this.controller ? 'control' : 'read-only', connectionId: info.caller.connectionId, roleVersion: info.roleVersion }, () => (info.ready && !!this.device(peer.channel.peerKey) && this.peers.get(peer) === info)).catch(() => {})
    }
    this.deps.changed()
  }

  private scheduleOwnerRelease(owner: string): void {
    this.cancelOwnerRelease(owner)
    const timer = setTimeout(() => { this.ownerTimers.delete(owner); this.deps.ownerGone(owner) }, OWNER_GRACE_MS)
    timer.unref?.()
    this.ownerTimers.set(owner, timer)
  }
  private cancelOwnerRelease(owner: string): void {
    const timer = this.ownerTimers.get(owner)
    if (timer) clearTimeout(timer)
    this.ownerTimers.delete(owner)
  }
  private releaseOwner(owner: string): void { this.cancelOwnerRelease(owner); this.deps.ownerGone(owner) }
}
