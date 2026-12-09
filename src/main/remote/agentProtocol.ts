// Prepared v3 contract. No production flag, prefix-based grants, native Pi API or persistence fallback.
import { AGENT_CHANNELS, type AgentApiCalls, type AgentSessionTarget } from '../../shared/agent/api'
import { AgentOperationError } from '../../shared/agent/types'
import { bindingData, publicEvent, replyData, requestData, targetData } from '../agents/agentApiCodec'
import { agentTerminalRequest } from '../agents/agentTerminalApi'

export const AGENT_PROTOCOL_VERSION = 3
export const INCOMPATIBLE_AGENT_PROTOCOL = 'The host runs an incompatible sPi version; update both computers'
export type RemotePermission = 'read' | 'control'
export const AGENT_CALL_POLICY = Object.freeze({
  backends: 'read', list: 'read', open: 'control', snapshot: 'read', eventsSince: 'read', subscribe: 'read', close: 'control',
  checkHealth: 'control', recover: 'control', rename: 'control', executionConsent: 'control', acknowledgeExecution: 'control',
  pins: 'read', togglePin: 'control', cleanupDeleted: 'control', submit: 'control', steer: 'control', followUp: 'control', cancel: 'control', answer: 'control',
  setAutomation: 'control', editMessage: 'control', updateMessage: 'control', finishEditing: 'control', cancelMessage: 'control', resumeMessages: 'control',
  models: 'read', selectModel: 'control', setOption: 'control', commands: 'read', invokeCommand: 'control', contextUsage: 'read', compact: 'control', suggestName: 'control',
  historyList: 'read', historyResolve: 'read', historyRename: 'control', historyDelete: 'control'
} as const satisfies Record<keyof AgentApiCalls, RemotePermission>)
export const REMOTE_EVENT_POLICY = Object.freeze({
  'agent:event': 'interest', 'agent:binding-replaced': 'old-interest',
  'agent:catalog-changed': 'catalog', 'agent:pins-changed': 'pins', 'terminal:event': 'attachment'
} as const)
const methods = new Map<string, keyof AgentApiCalls>(Object.entries(AGENT_CHANNELS).map(([method, channel]) => [channel, method as keyof AgentApiCalls]))
const terminalCalls = new Map([['agent-terminal:open', 'open'], ['agent-terminal:attach', 'attach'], ['agent-terminal:get', 'get'], ['agent-terminal:close', 'close']] as const)
const terminalSends = new Map([['agent-terminal:write', 'write'], ['agent-terminal:resize', 'resize'], ['agent-terminal:ack', 'acknowledge']] as const)
export const AGENT_REMOTE_CHANNELS: ReadonlySet<string> = new Set([...methods.keys(), ...terminalCalls.keys(), ...terminalSends.keys(), 'agent:unsubscribe'])
const invalid = (): never => { throw new AgentOperationError('invalid-request') }
export const wireObject = (raw: any, keys: readonly string[]) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !keys.includes(k))) return invalid()
  return raw
}
const string = (v: any) => typeof v === 'string' ? v : invalid()
const id = (v: any) => typeof v === 'string' && v.length > 0 && v.length <= 4096 && !v.includes('\0') ? v : invalid()
const count = (v: any) => Number.isSafeInteger(v) && v >= 0 ? v : invalid()
const oneOf = (v: any, options: readonly unknown[]) => options.includes(v) ? v : invalid()
const reference = (v: any) => ({ agentBackendId: id(v?.agentBackendId), profileId: id(v?.profileId), locator: id(v?.locator) })
export const targetKey = (t: AgentSessionTarget) => JSON.stringify([t.sessionId, t.generation])
export interface AgentRemoteCall { channel: string; args: unknown[]; permission: RemotePermission; request: any; target?: AgentSessionTarget; method?: keyof AgentApiCalls; terminal?: string }
export function decodeAgentCall(channel: string, args: unknown[], send = false): AgentRemoteCall {
  if (!Array.isArray(args) || args.length > 2) invalid()
  const method = methods.get(channel)
  if (!send && method) {
    const request: any = requestData(method, args)
    const target = request?.target ?? (request?.sessionId !== undefined ? request : undefined)
    return { channel, args: request === undefined ? [] : [request], permission: AGENT_CALL_POLICY[method], request, target, method }
  }
  const terminal = (send ? terminalSends : terminalCalls).get(channel as never)
  if (terminal) {
    const request = agentTerminalRequest(terminal, args)
    return { channel, args: [request], permission: 'control', request, target: request.target, terminal }
  }
  if (send && channel === 'agent:unsubscribe' && args.length === 1) {
    const target = targetData(args[0]); return { channel, args: [target], permission: 'read', request: target, target }
  }
  if (!send && channel === 'app:home' && args.length === 0) return { channel, args: [], permission: 'read', request: undefined }
  if (!send && (channel === 'fs:list-dirs' || channel === 'fs:list-files') && args.length === 1) {
    const path = id(args[0]); return { channel, args: [path], permission: 'read', request: path }
  }
  return invalid()
}
const errorCodes = ['unsupported', 'unavailable', 'conflict', 'invalid-request', 'delivery-uncertain'] as const
export const remoteFailure = (code: typeof errorCodes[number] = 'unavailable') => ({ ok: false as const, error: { code } })
export function decodeAgentReply(call: AgentRemoteCall, raw: any): any {
  if (!call.method && !call.terminal) {
    if (call.channel === 'app:home') return id(raw)
    if (!Array.isArray(raw) || raw.length > 10000) return invalid()
    if (call.channel === 'fs:list-dirs') return raw.map(string)
    return raw.map(item => { wireObject(item, ['name', 'isDir']); return { name: string(item.name), isDir: oneOf(item.isDir, [true, false]) } })
  }
  wireObject(raw, raw?.ok === true ? ['ok', 'value'] : ['ok', 'error'])
  if (raw.ok === false) {
    wireObject(raw.error, ['code', 'blockedBy'])
    const blockedBy = raw.error.blockedBy === undefined ? undefined : { sessionId: id(wireObject(raw.error.blockedBy, ['sessionId']).sessionId) }
    return { ok: false, error: { code: oneOf(raw.error.code, errorCodes), ...(blockedBy ? { blockedBy } : {}) } }
  }
  if (raw.ok !== true) return invalid()
  const value = call.method ? replyData(call.method, raw.value) : call.terminal === 'close' ? (raw.value === undefined ? undefined : invalid()) : raw.value === null && call.terminal === 'get' ? null : terminalInfo(raw.value, call.terminal !== 'open')
  return { ok: true, value }
}
function terminalInfo(v: any, snapshot: boolean) {
  const target = targetData({ sessionId: v?.sessionId, generation: v?.generation })
  return { ...target, terminalId: id(v.terminalId), attachmentToken: id(v.attachmentToken), cwd: id(v.cwd), shell: id(v.shell), pid: count(v.pid), cols: count(v.cols), rows: count(v.rows), ...(snapshot ? { history: string(v.history), seq: count(v.seq) } : {}) }
}
export function decodeAgentEvent(channel: string, v: any): any {
  if (!Object.hasOwn(REMOTE_EVENT_POLICY, channel)) return invalid()
  if (channel === 'agent:event') return publicEvent(v)
  if (channel === 'agent:binding-replaced') {
    const binding = bindingData(v?.binding), sessionId = id(v?.sessionId), oldGeneration = count(v?.oldGeneration), agentBackendId = id(v?.agentBackendId), profileId = id(v?.profileId)
    if (oldGeneration < 1 || binding.generation <= oldGeneration || binding.sessionId !== sessionId || binding.identity.sessionId !== sessionId || binding.identity.agentBackendId !== agentBackendId || binding.identity.profileId !== profileId) return invalid()
    return { agentBackendId, profileId, sessionId, oldGeneration, binding }
  }
  if (channel === 'terminal:event') {
    const common = { ...targetData({ sessionId: v?.sessionId, generation: v?.generation }), terminalId: id(v.terminalId), attachmentToken: id(v.attachmentToken) }
    if (v.type === 'data' && count(v.seq) > 0) return { ...common, type: 'data', seq: v.seq, data: string(v.data) }
    if (v.type === 'error') return { ...common, type: 'error', message: oneOf(v.message, errorCodes) }
    if (v.type === 'exit') return { ...common, type: 'exit', reason: oneOf(v.reason, ['exit', 'closed', 'session-recovering']), ...(v.exitCode !== undefined ? { exitCode: Number.isInteger(v.exitCode) ? v.exitCode : invalid() } : {}) }
    return invalid()
  }
  const common = { hostEpoch: count(v?.hostEpoch), revision: count(v?.revision) }
  if (channel === 'agent:pins-changed') return { ...common, ...(v.agentBackendId !== undefined ? { agentBackendId: id(v.agentBackendId) } : {}), ...(v.profileId !== undefined ? { profileId: id(v.profileId) } : {}) }
  if (v.kind === 'invalidated') return { ...common, kind: v.kind, agentBackendId: id(v.agentBackendId), ...(v.profileId !== undefined ? { profileId: id(v.profileId) } : {}) }
  if (v.kind !== 'renamed' && v.kind !== 'deleted') return invalid()
  const result = { ...common, kind: v.kind, reference: reference(v.reference), ...(v.affectedReferences !== undefined ? { affectedReferences: Array.isArray(v.affectedReferences) ? v.affectedReferences.map(reference) : invalid() } : {}) }
  if (v.kind === 'renamed') return { ...result, displayName: string(v.displayName) }
  if (!result.affectedReferences) return invalid()
  return { ...result, cleanup: oneOf(v.cleanup, ['complete', 'pending']) }
}
