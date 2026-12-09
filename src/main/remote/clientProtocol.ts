import type { RemoteAccessRole } from '../../shared/types'
import type { RpcPeer } from './rpc'
export interface RemoteProtocolHello { protocol: number; hostName: string; access: RemoteAccessRole; connectionId?: string; roleVersion?: number; hostEpoch?: number }
/** Protocol injected by the standard client composition; there is no fallback. */
export interface PreparedClientProtocol {
  hello(peer: RpcPeer, deviceName: string): Promise<RemoteProtocolHello>
  access(raw: unknown, previous: RemoteProtocolHello): RemoteProtocolHello | undefined
  invoke(peer: RpcPeer, channel: string, args: unknown[], hello: RemoteProtocolHello): Promise<unknown>
  send(peer: RpcPeer, channel: string, args: unknown[], hello: RemoteProtocolHello): void
  event(channel: string, payload: unknown, hello: RemoteProtocolHello): unknown
}
