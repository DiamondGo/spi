import type { PreparedClientProtocol, RemoteProtocolHello } from './clientProtocol'
import { AGENT_PROTOCOL_VERSION, INCOMPATIBLE_AGENT_PROTOCOL, decodeAgentCall, decodeAgentReply, decodeAgentEvent, remoteFailure, wireObject } from './agentProtocol'
import { HELLO_CALL_TIMEOUT_MS } from './rpc'
import { RemoteClientService, type AgentClientPersistence, type ClientDependencies } from './clientService'
/** The only v3 channels whose reply is a raw host value rather than an AgentApiResult envelope. */
const AUXILIARY_HOST_CHANNELS: ReadonlySet<string> = new Set(['app:home', 'fs:list-dirs', 'fs:list-files'])
const positive = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0
const validId = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 256
export const AGENT_CLIENT_PROTOCOL: PreparedClientProtocol = {
  async hello(peer, deviceName) {
    // Hello is a quick exchange: a silent host must fail the attempt, not hold the connection in setup forever.
    const value: any = await peer.call('remote.hello', { protocol: AGENT_PROTOCOL_VERSION, deviceName }, { timeoutMs: HELLO_CALL_TIMEOUT_MS })
    if (value?.protocol !== AGENT_PROTOCOL_VERSION || !['control', 'read-only'].includes(value.access) || !validId(value.connectionId) || !positive(value.roleVersion) || !positive(value.hostEpoch)) throw new Error(INCOMPATIBLE_AGENT_PROTOCOL)
    wireObject(value, ['protocol', 'hostName', 'deviceId', 'access', 'connectionId', 'roleVersion', 'hostEpoch'])
    return { protocol: AGENT_PROTOCOL_VERSION, hostName: typeof value.hostName === 'string' ? value.hostName.slice(0, 64) : 'sPi host', access: value.access, connectionId: value.connectionId, roleVersion: value.roleVersion, hostEpoch: value.hostEpoch }
  },
  access(value: any, previous) {
    try {
      wireObject(value, ['access', 'connectionId', 'roleVersion'])
      if (value.connectionId !== previous.connectionId || !positive(value.roleVersion) || value.roleVersion <= previous.roleVersion! || !['control', 'read-only'].includes(value.access)) return
      return { ...previous, access: value.access, roleVersion: value.roleVersion }
    } catch { return }
  },
  async invoke(peer, channel, args, hello) {
    // Auxiliary host reads (app:home / fs:list-dirs / fs:list-files) return a RAW value, not an
    // AgentApiResult envelope. Every one of their failures must therefore reject with a controlled
    // error, so a renderer awaiting a string/array cannot mistake {ok:false,...} for an empty result.
    // These three are enumerated, not inferred: an unrecognised channel such as pi:set-path is still a
    // controlled invalid-request, not a raw-value read.
    const auxiliary = AUXILIARY_HOST_CHANNELS.has(channel)
    let call
    try { call = decodeAgentCall(channel, args); if (call.permission === 'control' && hello.access !== 'control') return remoteFailure() }
    catch { if (auxiliary) throw new Error('unavailable'); return remoteFailure('invalid-request') }
    try { return decodeAgentReply(call, await peer.call('ipc.invoke', { channel, args: call.args, connectionId: hello.connectionId, roleVersion: hello.roleVersion })) }
    catch { if (auxiliary) throw new Error('unavailable'); return remoteFailure(call.permission === 'control' ? 'delivery-uncertain' : 'unavailable') }
  },
  send(peer, channel, args, hello) {
    try {
      const call = decodeAgentCall(channel, args, true)
      if (call.permission === 'control' && hello.access !== 'control') return
      void peer.emit('ipc.send', { channel, args: call.args, connectionId: hello.connectionId, roleVersion: hello.roleVersion }).catch(() => {})
    } catch { /* Unknown or stale one-way calls have no effect and are never replayed. */ }
  },
  event(channel, payload, hello) {
    const value = decodeAgentEvent(channel, payload)
    if ((channel === 'agent:catalog-changed' || channel === 'agent:pins-changed') && value.hostEpoch !== hello.hostEpoch) throw new Error('unavailable')
    return value
  }
}
/** Client pairing/storage composition is host-bound. No protocol setting or downgrade fallback. */
export function createAgentRemoteClient(deps: ClientDependencies, persistence: AgentClientPersistence) {
  return new RemoteClientService(deps, persistence, AGENT_CLIENT_PROTOCOL)
}
