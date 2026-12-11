import { AgentOperationError } from '../../shared/agent/types'
import type { AgentApiCalls } from '../../shared/agent/api'
import type { AgentSessionEvent, AgentSessionSnapshot } from '../../shared/agent/events'
import { validateMessageContent } from './messageQueue'

type Parser = (value: any) => any
const invalid = (): never => { throw new AgentOperationError('invalid-request') }
const str: Parser = value => typeof value === 'string' ? value : invalid()
const id: Parser = value => str(value).length ? value : invalid()
const num: Parser = value => typeof value === 'number' && Number.isFinite(value) ? value : invalid()
const count: Parser = value => Number.isSafeInteger(value) && value >= 0 ? value : invalid()
const positive: Parser = value => count(value) > 0 ? value : invalid()
const bool: Parser = value => typeof value === 'boolean' ? value : invalid()
const choice = (...values: unknown[]): Parser => value => values.includes(value) ? value : invalid()
const optional = (parse: Parser): Parser => value => value === undefined ? undefined : parse(value)
const nullable = (parse: Parser): Parser => value => value === null ? null : parse(value)
const array = (parse: Parser): Parser => value => Array.isArray(value) ? value.map(parse) : invalid()
function object(fields: Record<string, Parser>, strict = false): Parser {
  return value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || (strict && Object.keys(value).some(key => !Object.hasOwn(fields, key)))) return invalid()
    const result: Record<string, unknown> = {}
    for (const [key, parse] of Object.entries(fields)) { const item = parse(value[key]); if (item !== undefined) result[key] = item }
    return result
  }
}
const variant = (key: string, fields: Record<string, Parser>): Parser => value => Object.hasOwn(fields, value?.[key]) ? fields[value[key]](value) : invalid()
const json: Parser = value => { try { return JSON.parse(JSON.stringify(value)) } catch { return invalid() } }
const empty: Parser = value => value === undefined ? undefined : invalid()
const image = object({ mimeType: id, data: str })
const reference = object({ agentBackendId: id, profileId: id, locator: id })
const identity = object({ sessionId: id, agentBackendId: id, profileId: id, reference: optional(reference) })
export const targetData = object({ sessionId: id, generation: positive }, true)
export const bindingData = object({ sessionId: id, generation: positive, identity, cwd: id })
const capability = object({ level: choice('supported', 'partial', 'unsupported', 'unknown'), scope: array(id), evidence: array(object({ kind: choice('native-api', 'contract-test', 'integration-test', 'manual-check'), reference: id })), reason: optional(str) })
const capFields = (names: string[]) => Object.fromEntries(names.map(name => [name, capability]))
export const capabilitiesData = object({
  core: object({ ...capFields(['submit', 'interactions', 'snapshots']), cancel: value => ({ ...capability(value), confirmation: choice('request-only', 'task-settled', 'unknown')(value.confirmation) }) }),
  optional: object(capFields(['images', 'models', 'options', 'history', 'steering', 'followUp', 'nativeQueue', 'returnQueuedMessagesOnCancel', 'commands', 'contextUsage', 'compaction', 'naming', 'recovery', 'historyRename', 'historyDelete', 'fileChanges'])),
  safety: object({ ...capFields(['oneShotApproval', 'gateWhenNotReady', 'gateWithoutLiveUi', 'gateWhileStopped', 'gateDuringTransitions']), preExecutionGate: value => ({ ...capability(value), hooks: array(choice('tool-call', 'user-bash', 'approval-required'))(value.hooks) }) })
})
const optionBase = { id, label: str, description: optional(str), editable: bool, unavailableReason: optional(str) }
const option = variant('kind', {
  choice: object({ ...optionBase, kind: choice('choice'), choices: array(object({ id, label: str })), value: optional(str) }),
  boolean: object({ ...optionBase, kind: choice('boolean'), value: optional(bool) }),
  text: object({ ...optionBase, kind: choice('text'), value: optional(str), multiline: optional(bool) }),
  unknown: object({ ...optionBase, kind: choice('unknown'), editable: choice(false), displayValue: optional(str) })
})
const nativeItem = object({ id: optional(id), kind: choice('steer', 'follow-up', 'other'), text: str, images: optional(array(image)) })
const usage = nullable(object({ tokens: nullable(num), contextWindow: num, percent: nullable(num) }))
const stateFields = {
  ready: bool, execution: choice('idle', 'running', 'waiting-approval', 'waiting-feedback', 'stopping'),
  compaction: variant('status', { idle: object({ status: choice('idle') }), unknown: object({ status: choice('unknown') }), compacting: object({ status: choice('compacting'), trigger: choice('manual', 'automatic', 'unknown') }) }),
  transport: object({ status: choice('connecting', 'healthy', 'unresponsive', 'exited', 'recovering'), checkedAt: optional(num), stalled: optional(bool) }),
  nativeQueue: optional(object({ items: array(nativeItem) })), selectedModelKey: optional(str), displayName: optional(str), options: array(option), contextUsage: optional(usage),
  retry: optional(object({ kind: choice('model', 'summary'), status: choice('waiting', 'running'), attempt: optional(count), maxAttempts: optional(count) })),
  task: optional(variant('status', { active: object({ id, status: choice('active') }), settled: object({ id, status: choice('settled'), outcome: choice('completed', 'failed', 'cancelled', 'unknown') }) }))
}
const state = object(stateFields)
const lifecycle = choice('opening', 'open', 'closing', 'deleting', 'recovering', 'closed')
const blockBase = { id, messageId: id }
const block = variant('kind', {
  text: object({ ...blockBase, kind: choice('text'), text: str, complete: bool }), thinking: object({ ...blockBase, kind: choice('thinking'), text: str, complete: bool }),
  image: object({ ...blockBase, kind: choice('image'), image, alt: optional(str) }),
  'tool-call': object({ ...blockBase, kind: choice('tool-call'), toolCallId: id, name: str, inputText: str, complete: bool })
})
const ending: Parser = value => value?.reason === 'error' ? { reason: 'error', error: { code: choice('auth', 'rate-limit', 'context-limit', 'request-options', 'model-unavailable', 'network', 'timeout', 'provider-error', 'unknown')(value.error?.code) } } : object({ reason: choice('stop', 'tool-use', 'length', 'aborted', 'unknown') })(value)
const message = object({ id, role: choice('user', 'assistant', 'system', 'summary'), blocks: array(block), complete: bool, ending: optional(ending), createdAt: optional(num) })
const tool = object({ id, messageId: id, blockId: id, name: str, input: json, status: choice('pending', 'running', 'succeeded', 'failed', 'cancelled'), startedAt: optional(num), endedAt: optional(num),
  output: array(variant('kind', { text: object({ id, toolCallId: id, kind: choice('text'), text: str }), image: object({ id, toolCallId: id, kind: choice('image'), image }) })),
  fileChanges: array(object({ id, toolCallId: id, kind: choice('create', 'modify', 'delete', 'rename'), path: str, previousPath: optional(str), beforeText: optional(str), afterText: optional(str), diff: optional(str), binary: optional(bool) })) })
const fieldBase = { id, label: str, required: bool, sensitive: optional(bool) }
const choices = array(object({ id, label: str }))
const field = variant('kind', { text: object({ ...fieldBase, kind: choice('text'), multiline: bool, defaultValue: optional(str), placeholder: optional(str), maxLength: optional(count) }),
  choice: object({ ...fieldBase, kind: choice('choice'), choices, defaultValue: optional(str) }), 'multi-choice': object({ ...fieldBase, kind: choice('multi-choice'), choices, defaultValue: optional(array(id)) }), confirm: object({ ...fieldBase, kind: choice('confirm'), defaultValue: optional(bool) }) })
const interactionBase = { id, status: choice('pending', 'answered', 'cancelled', 'expired', 'failed'), title: str, fields: array(field), deadline: optional(num), toolCallId: optional(id) }
const interaction = variant('kind', { feedback: object({ ...interactionBase, kind: choice('feedback') }), 'tool-approval': object({ ...interactionBase, kind: choice('tool-approval'), approval: object({ scope: id, toolName: optional(str), actionFieldId: id, actions: array(object({ id, label: str, effect: choice('allow-once', 'deny-once', 'persistent', 'unknown') })) }) }) })
const queue = object({ version: count, paused: bool, items: array(object({ id, revision: positive, text: str, images: array(image), priority: bool, status: choice('pending', 'editing', 'dispatching', 'failed'), error: optional(choice('delivery-uncertain')) })) })
const automation = object({ enabled: bool, available: bool, effective: bool, reason: optional(choice('unsupported', 'unknown-safety')) })
const syncReason = choice('initializing', 'gap', 'overflow', 'conflict', 'disconnected', 'malformed', 'history-changed')
const synchronization = variant('status', { ready: object({ status: choice('ready') }), 'resync-required': object({ status: choice('resync-required'), reason: syncReason }) })
const notification = object({ id, level: choice('info', 'warning', 'error'), message: str, code: optional(id) })
const snapshot = object({ identity, generation: positive, revision: count, cwd: id, state: object({ ...stateFields, lifecycle }), capabilities: capabilitiesData, messages: array(message), tools: array(tool), interactions: array(interaction), queue, automation, synchronization, notifications: array(notification) })
const change: Parser = value => {
  const type = value?.type
  if (type === 'snapshot') return { type, snapshot: snapshot(value.snapshot) }
  if (['state', 'identity', 'capabilities', 'interaction', 'notification', 'queue', 'automation', 'synchronization', 'lifecycle'].includes(type)) {
    const parsers: Record<string, Parser> = { state, identity, capabilities: capabilitiesData, interaction, notification, queue, automation, synchronization, lifecycle }
    return { type, [type]: parsers[type](value[type]), ...(type === 'interaction' ? { operation: choice('replace')(value.operation) } : {}) }
  }
  if (type === 'history') return { type, operation: choice('replace')(value.operation), messages: array(message)(value.messages), tools: array(tool)(value.tools) }
  if (type === 'message') return { type, operation: choice('replace')(value.operation), message: message(value.message) }
  if (type === 'tool') return { type, operation: choice('replace')(value.operation), tool: tool(value.tool) }
  if (type === 'block') return value.operation === 'replace' ? { type, operation: 'replace', messageId: id(value.messageId), block: block(value.block), ...(value.index !== undefined ? { index: count(value.index) } : {}) } : { type, operation: choice('append')(value.operation), messageId: id(value.messageId), blockId: id(value.blockId), text: str(value.text) }
  if (type === 'tool-output') return { type, operation: choice('append')(value.operation), toolCallId: id(value.toolCallId), blockId: id(value.blockId), text: str(value.text) }
  if (type === 'invalidated') return { type, reason: choice('history-changed')(value.reason) }
  if (type === 'diagnostic') return { type, code: id(value.code), category: choice('unsupported-event', 'malformed-event', 'transport')(value.category) }
  if (type === 'interaction-result') return { type, result: object({ id, resolution: choice('manual', 'auto-allow-once', 'cancelled', 'expired', 'failed'), approvalScope: optional(str), toolName: optional(str), toolCallId: optional(id) })(value.result) }
  return invalid()
}
const event = object({ agentBackendId: id, profileId: id, sessionId: id, generation: positive, revision: count, previousRevision: count, coalesced: optional(choice('tool-progress')), automation: optional(automation), synchronization: optional(synchronization), change })
export const publicEvent = (value: AgentSessionEvent): AgentSessionEvent => event(value)
export const publicSnapshot = (value: AgentSessionSnapshot): AgentSessionSnapshot => snapshot(value)
const strict = (fields: Record<string, Parser>) => object(fields, true)
const inputReference = strict({ agentBackendId: id, profileId: id, locator: id })
const inputImage = strict({ mimeType: id, data: str })
const content: Parser = value => { try { return validateMessageContent(value.text, value.images ?? []) } catch { return invalid() } }
const submission: Parser = value => {
  const checked = strict({ clientId: id, text: str, images: optional(array(inputImage)), priority: optional(bool) })(value)
  if (!/^[a-z0-9_-]{1,160}$/i.test(checked.clientId)) return invalid()
  return { ...content(checked), clientId: checked.clientId, ...(checked.priority !== undefined ? { priority: checked.priority } : {}) }
}
const nativeSubmission: Parser = value => submission(strict({ clientId: id, text: str, images: optional(array(inputImage)) })(value))
const answer: Parser = value => {
  if (value?.kind === 'cancel') return strict({ kind: choice('cancel') })(value)
  const checked = strict({ kind: choice('submit'), values: item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid()
    return Object.fromEntries(Object.entries(item).map(([key, raw]) => [id(key), typeof raw === 'boolean' ? raw : Array.isArray(raw) ? array(id)(raw) : str(raw)]))
  } })(value)
  return checked
}
const targeted = (fields: Record<string, Parser>) => strict({ target: targetData, ...fields })
const edited = { messageId: id, revision: positive }
const requests: Record<keyof AgentApiCalls, Parser> = {
  backends: empty, list: empty, open: strict({ agentBackendId: id, profileId: id, cwd: id, reference: optional(inputReference) }), snapshot: targetData, eventsSince: targeted({ revision: count }), subscribe: targetData, close: targetData,
  submit: targeted({ message: submission }), steer: targeted({ message: nativeSubmission }), followUp: targeted({ message: nativeSubmission }), cancel: targetData, answer: targeted({ interactionId: id, answer }), setAutomation: targeted({ enabled: bool }), editMessage: targeted(edited),
  updateMessage: value => { const checked = targeted({ ...edited, text: str, images: array(inputImage) })(value); return { ...checked, ...content(checked) } }, finishEditing: targeted(edited), cancelMessage: targeted(edited), resumeMessages: targetData,
  executionConsent: targetData, acknowledgeExecution: targeted({ challengeId: id }), cleanupDeleted: strict({ cleanupId: id }), checkHealth: targetData, recover: targetData, rename: targeted({ name: id }), pins: empty, togglePin: inputReference,
  models: targetData, selectModel: targeted({ key: id }), setOption: targeted({ optionId: id, value: value => typeof value === 'boolean' ? value : str(value) }), commands: targetData,
  invokeCommand: targeted({ commandId: id, argumentsText: str }), contextUsage: targetData, compact: targeted({ instructions: optional(str) }), suggestName: targeted({ language: choice('zh', 'en') }),
  historyList: strict({ agentBackendId: optional(id), profileId: optional(id), cwd: optional(id), limit: optional(value => count(value) <= 1000 ? value : invalid()) }), historyResolve: inputReference, historyRename: strict({ reference: inputReference, name: str }), historyDelete: inputReference
}
export function requestData<K extends keyof AgentApiCalls>(method: K, args: unknown[]): AgentApiCalls[K]['request'] {
  if (args.length !== (method === 'backends' || method === 'list' || method === 'pins' ? 0 : 1)) return invalid()
  return requests[method](args[0])
}
const returns: Record<keyof AgentApiCalls, Parser> = {
  backends: array(object({ agentBackendId: id, label: str, profiles: array(object({ id, label: str })), capabilities: capabilitiesData, availability: optional(object({ status: choice('available', 'unavailable', 'unknown'), reason: optional(choice('backend-unavailable')) })) })), list: array(bindingData), open: bindingData, snapshot,
  eventsSince: value => value.resync !== undefined ? { resync: syncReason(value.resync) } : { events: array(event)(value.events) }, subscribe: empty, close: empty, submit: object({ id }),
  steer: object({ disposition: choice('started', 'queued', 'handled'), taskId: optional(id) }), followUp: object({ disposition: choice('started', 'queued', 'handled'), taskId: optional(id) }),
  cancel: object({ status: choice('requested', 'confirmed', 'unconfirmed'), taskId: optional(id), returnedMessages: optional(array(nativeItem)) }), answer: empty, setAutomation: empty, editMessage: empty, updateMessage: empty, finishEditing: empty, cancelMessage: empty, resumeMessages: empty,
  executionConsent: object({ challengeId: id }), acknowledgeExecution: empty,
  cleanupDeleted: object({ reference, cleanup: choice('complete', 'pending'), cleanupId: optional(id) }),
  checkHealth: object({ mode: choice('active', 'recovering', 'recovery-failed', 'closing'), transport: object({ status: choice('connecting', 'healthy', 'unresponsive', 'exited', 'recovering'), checkedAt: optional(num), stalled: optional(bool) }) }), recover: bindingData, rename: empty, pins: array(reference), togglePin: array(reference),
  models: array(object({ key: id, label: str, description: optional(str) })), selectModel: empty, setOption: empty, commands: array(object({ id, label: str, description: optional(str) })), invokeCommand: object({ disposition: choice('started', 'queued', 'handled'), taskId: optional(id) }),
  contextUsage: usage, compact: empty, suggestName: str, historyList: array(object({ host: object({ kind: choice('local') }), reference, label: optional(str), cwd: optional(str), updatedAt: optional(num) })), historyResolve: reference, historyRename: empty, historyDelete: object({ reference, cleanup: choice('complete', 'pending'), cleanupId: optional(id) })
}
export function replyData<K extends keyof AgentApiCalls>(method: K, value: unknown): AgentApiCalls[K]['value'] { return returns[method](value) }
