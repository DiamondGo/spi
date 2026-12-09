import type { RemoteCaller } from './hostService'
import type { RpcPeer } from './rpc'
/** Protocol composition port; the host service has no fallback wire protocol. */
export interface PreparedHostProtocol {
  readonly version: number
  attach(context: HostConnectionContext): HostProtocolConnection
}
export interface HostConnectionContext {
  readonly caller: RemoteCaller
  readonly peer: RpcPeer
  readonly connectionId: string
  readonly roleVersion: number
  readonly control: boolean
  current(): boolean
}
export interface HostProtocolConnection {
  hello(): Record<string, unknown>
  invoke(params: unknown): unknown
  send(params: unknown): void
  emit(channel: string, payload: unknown, owned?: boolean): void
  roleChanged(): void
  close(): void
}
