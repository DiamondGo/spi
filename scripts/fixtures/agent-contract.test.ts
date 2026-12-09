// Independent contract-test host: imports real contracts and the test-only backend, never main/index.
import assert from 'node:assert/strict'
import { AgentBackendRegistry } from '../../src/main/agents/agentBackendRegistry'
import { requireAgentOperation } from '../../src/main/agents/agentBackend'
import { AgentOperationError } from '../../src/shared/agent/types'
import type { AgentBackendEvent, AgentSessionSnapshot } from '../../src/shared/agent/events'
import type { AgentCapability, AgentModelDescriptor, AgentSessionIdentity } from '../../src/shared/agent/types'
import type { AgentInteraction } from '../../src/shared/agent/interactions'
import { validateAgentInteraction, validateAgentInteractionAnswer } from '../../src/shared/agent/interactions'
import { createAgentMessageError } from '../../src/shared/agent/messages'
import type { AgentMessageError, AgentMessageErrorCode, AgentMessageEnding } from '../../src/shared/agent/messages'
import type { IpcApi, LayoutState as LegacyLayoutState, PiState } from '../../src/shared/types'
import { FixtureAgentBackend, fixtureCapabilities } from './fixtureAgentBackend'
import { createAgentStateStore } from '../../src/main/config/agentStateStore'
import { createLegacyAgentImport } from '../../src/main/config/legacyAgentImport'
import type { AgentLayoutSession } from '../../src/shared/agent/layout'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const identity = (patch: Partial<AgentSessionIdentity> = {}): AgentSessionIdentity => ({ sessionId: 'same-runtime', agentBackendId: 'fixture-memory', profileId: 'test-profile', ...patch })
const form: AgentInteraction = { id: 'form', kind: 'feedback', status: 'pending', title: 'Synthetic plan feedback', fields: [
  { id: 'summary', label: 'Summary', kind: 'text', multiline: false, required: true, defaultValue: 'Keep current plan' },
  { id: 'details', label: 'Details', kind: 'text', multiline: true, required: false },
  { id: 'choice', label: 'Single', kind: 'choice', required: true, choices: [{ id: 'a', label: 'Same label' }, { id: 'b', label: 'Same label' }], defaultValue: 'b' },
  { id: 'many', label: 'Multiple', kind: 'multi-choice', required: true, choices: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], defaultValue: ['x'] },
  { id: 'confirm', label: 'Confirm', kind: 'confirm', required: true, defaultValue: false }
] }
const answer = { kind: 'submit' as const, values: { summary: '中文🙂', details: 'line one\nline two', choice: 'b', many: ['x', 'y'], confirm: false } }
const unsupported = (error: unknown) => error instanceof AgentOperationError && error.code === 'unsupported'
const invalidRequest = (error: unknown) => error instanceof AgentOperationError && error.code === 'invalid-request'
function toolApproval(): Extract<AgentInteraction, { kind: 'tool-approval' }> {
  const actions = [{ id: 'once', label: 'Run once', effect: 'allow-once' as const }, { id: 'always', label: 'Always', effect: 'persistent' as const }, { id: 'deny', label: 'No', effect: 'deny-once' as const }]
  return { id: 'approval', kind: 'tool-approval', status: 'pending', title: 'Synthetic tool approval', approval: { scope: 'fixture.allow-once', actionFieldId: 'action', actions }, fields: [{ id: 'action', label: 'Action', required: true, kind: 'choice', choices: actions.map(({ id, label }) => ({ id, label })) }] }
}
let checks = 0
async function check(name: string, fn: () => unknown | Promise<unknown>) { await fn(); checks++; console.log('PASS', name) }

// Checked by tsc, not merely esbuild's type erasure.
function compileTimeContractChecks(): void {
  // @ts-expect-error Unknown native options must not be editable.
  const option: import('../../src/shared/agent/types').AgentOptionDescriptor = { id: 'unknown', label: 'Unknown', kind: 'unknown', editable: true }
  // @ts-expect-error An append delta must explicitly name its target block.
  const delta: import('../../src/shared/agent/messages').AgentContentChange = { type: 'block', operation: 'append', messageId: 'm', text: 'delta' }
  // @ts-expect-error No provider requirement or provider DTO leaks into standard model descriptors.
  const model: AgentModelDescriptor = { key: 'opaque', label: 'Opaque', provider: 'not-a-standard-field' }
  // @ts-expect-error A settled task must explicitly describe the outcome.
  const task: import('../../src/shared/agent/types').AgentTaskState = { id: 'task', status: 'settled' }
  // @ts-expect-error Message-level errors require a classified error code.
  const ending: AgentMessageEnding = { reason: 'error' }
  // @ts-expect-error Free-form error text must not cross the standard message contract.
  const errorText: AgentMessageError = { code: 'unknown', message: 'PRIVATE_PROVIDER_BODY' }
  // @ts-expect-error Arbitrary strings are not message error codes.
  const errorCode: AgentMessageError = { code: 'PRIVATE_PROVIDER_BODY' }
  const codeOnly: Exclude<keyof AgentMessageError, 'code'> extends never ? true : false = true
  // @ts-expect-error Active compaction must describe whether its trigger is known.
  const compaction: import('../../src/shared/agent/types').AgentCompactionState = { status: 'compacting' }
  const nativeQueue: import('../../src/shared/agent/types').AgentNativeQueueSnapshot = { items: [] }
  // @ts-expect-error Native queue view is not the editable GUI outbox.
  nativeQueue.items.push({ kind: 'steer', text: 'not-editable' })
  // @ts-expect-error A new layout tab names its Agent backend/profile; the legacy cwd/sessionPath shape is not one.
  const layoutSession: import('../../src/shared/agent/layout').AgentLayoutSession = { cwd: '/legacy', sessionPath: '/legacy/history.jsonl' }
  void [option, delta, model, task, ending, compaction, errorText, errorCode, codeOnly, layoutSession]
}
void compileTimeContractChecks

async function main() {
  await check('registry is explicit, passive, unique and independent per instance', () => {
    const backend = new FixtureAgentBackend(), registry = new AgentBackendRegistry([backend])
    assert.equal(backend.sessions.length, 0)
    assert.strictEqual(registry.get('fixture-memory'), backend)
    assert.throws(() => registry.register(backend), /Duplicate/)
    assert.throws(() => registry.get('not-registered'), /Unknown/)
    assert.throws(() => new AgentBackendRegistry([new FixtureAgentBackend('../invalid')]), /Invalid/)
    assert.equal(new AgentBackendRegistry().list().length, 0)
    const list = [...registry.list()]; list.pop(); assert.equal(registry.list().length, 1)
  })
  await check('identity expresses non-path locators, backend/profile/host isolation and unsaved sessions', async () => {
    const backend = new FixtureAgentBackend(), events: AgentBackendEvent[] = []
    const reference = { agentBackendId: backend.agentBackendId, profileId: 'test-profile', locator: 'urn:conversation:opaque:one' }
    const session = await backend.createSession({ identity: identity({ reference }), cwd: '/same-cwd', emit: event => events.push(event) })
    const other = await backend.createSession({ identity: identity({ profileId: 'other-profile' }), cwd: '/same-cwd', emit() {} })
    assert.equal((await session.getSnapshot()).identity.reference?.locator, 'urn:conversation:opaque:one')
    assert.equal((await other.getSnapshot()).identity.reference, undefined)
    await session.submit({ id: 'request', text: 'Only first session', images: [] })
    assert.equal((await other.getSnapshot()).messages.length, 0)
    const anotherBackend = new FixtureAgentBackend('fixture-other')
    const foreign = await anotherBackend.createSession({ identity: identity({ agentBackendId: 'fixture-other' }), cwd: '/same-cwd', emit() {} })
    assert.equal((await foreign.getSnapshot()).messages.length, 0)
    await assert.rejects(backend.createSession({ identity: identity({ reference: { ...reference, profileId: 'other-profile' } }), cwd: '/same-cwd', emit() {} }), /contract/)
    // Host lives outside backend identity. This is an address schema check, not a manager isolation claim.
    const addresses: import('../../src/shared/agent/types').AgentSessionAddress[] = [
      { host: { kind: 'local' }, sessionId: session.identity.sessionId },
      { host: { kind: 'remote', hostId: 'host-a' }, sessionId: session.identity.sessionId },
      { host: { kind: 'remote', hostId: 'host-b' }, sessionId: session.identity.sessionId }
    ]
    assert.equal(new Set(addresses.map(address => JSON.stringify(address))).size, 3)
    await Promise.all([session.dispose(), other.dispose(), foreign.dispose()])
  })
  await check('every profile the registry accepts round-trips from a session into persisted layout and pins', async () => {
    const profiles = ['工作', 'account:personal', 'work profile', '_private', '__proto__', 'nul\0inside', 'x'.repeat(300)]
    const backend = new FixtureAgentBackend('fixture-memory', profiles.map(id => ({ id, label: id })))
    assert.strictEqual(new AgentBackendRegistry([backend]).get('fixture-memory'), backend)
    const directory = mkdtempSync(join(tmpdir(), 'spi-contract-state-'))
    try {
      const store = createAgentStateStore(directory), sessions: AgentLayoutSession[] = []
      assert.deepEqual(createLegacyAgentImport(directory).importOnce(), { status: 'no-source' })
      for (const [index, profileId] of profiles.entries()) {
        const reference = { agentBackendId: backend.agentBackendId, profileId, locator: `urn:opaque:${index}:中文 ?#\0` }
        const session = await backend.createSession({ identity: identity({ sessionId: 'profile-' + index, profileId, reference }), cwd: '/work', emit() {} })
        const saved = (await session.getSnapshot()).identity
        assert.ok(saved.reference); sessions.push({ agentBackendId: saved.agentBackendId, profileId: saved.profileId, cwd: '/work', reference: saved.reference })
        store.togglePinned(saved.reference); await session.dispose()
      }
      store.saveLayout({ kind: 'local' }, { sessions }); store.saveLayout({ kind: 'remote', hostId: 'host-a' }, { sessions })
      const read = store.read()
      assert.ok(read.status === 'ready')
      assert.deepEqual(read.state.local.layout.sessions, sessions); assert.deepEqual(read.state.local.pinned, sessions.map(entry => entry.reference))
      assert.deepEqual(read.state.remote['host-a'].layout.sessions, sessions)
      store.saveLayout({ kind: 'local' }, { viewMode: 'recent', sessions }); assert.equal(store.read().status, 'ready')
      // The converse: what the registry refuses is not storable either.
      assert.throws(() => new AgentBackendRegistry([new FixtureAgentBackend('Fixture_Memory')]), /Invalid Agent backend ID/)
      assert.throws(() => store.togglePinned({ agentBackendId: 'Fixture_Memory', profileId: '工作', locator: 'x' }), /Invalid pinned reference/)
      assert.throws(() => new AgentBackendRegistry([new FixtureAgentBackend('fixture-memory', [{ id: '', label: 'Empty' }])]), /Invalid Agent backend profiles/)
      assert.throws(() => store.togglePinned({ agentBackendId: 'fixture-memory', profileId: '', locator: 'x' }), /Invalid pinned reference/)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
  await check('models have opaque keys without providers; capabilities and operation availability can change', async () => {
    const backend = new FixtureAgentBackend(), events: AgentBackendEvent[] = []
    const session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit: event => events.push(event) })
    const models = requireAgentOperation(session.capabilities.optional.models, session.operations.models)
    assert.deepEqual(await models.list(), [{ key: 'balanced', label: 'Balanced' }, { key: 'fast', label: 'Fast' }])
    await models.select('fast'); assert.equal((await session.getSnapshot()).state.selectedModelKey, 'fast')
    const next = fixtureCapabilities(); next.optional.models = { level: 'unsupported', scope: [], evidence: [], reason: 'Synthetic missing enumeration' }
    session.replaceCapabilities(next)
    assert.throws(() => requireAgentOperation(session.capabilities.optional.models, session.operations.models), unsupported)
    next.optional.models = { level: 'unknown', scope: [], evidence: [] }; session.replaceCapabilities(next)
    assert.throws(() => requireAgentOperation(session.capabilities.optional.models, session.operations.models), unsupported)
    assert.equal((await session.submit({ id: 'without-enumeration', text: 'Core still available', images: [] })).disposition, 'started')
    next.optional.models = { level: 'partial', scope: ['model-list'], evidence: [{ kind: 'contract-test', reference: 'synthetic-model-list' }] }
    session.replaceCapabilities(next)
    assert.equal((await requireAgentOperation(session.capabilities.optional.models, session.operations.models, 'model-list').list()).length, 2)
    assert.throws(() => requireAgentOperation(session.capabilities.optional.models, session.operations.models, 'unknown-scope'), unsupported)
    assert.throws(() => requireAgentOperation(session.capabilities.optional.models, undefined, 'model-list'), unsupported)
    assert.equal(events.filter(event => event.change.type === 'capabilities').length, 3)
    await session.dispose()
  })
  await check('stable IDs, append/replace, tools/file changes and atomic snapshots do not rely on last message', async () => {
    const backend = new FixtureAgentBackend(), events: AgentBackendEvent[] = []
    const session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit: event => events.push(event) })
    for (const id of ['old', 'new']) session.replaceMessage({ id, role: 'assistant', complete: false, blocks: [{ id: id + '-text', messageId: id, kind: 'text', text: id, complete: false }] })
    session.appendText('old', 'old-text', '中文🙂')
    session.replaceBlock('old', { id: 'old-text', messageId: 'old', kind: 'text', text: 'replacement', complete: true })
    session.replaceBlock('old', { id: 'tool-block', messageId: 'old', kind: 'tool-call', toolCallId: 'tool', name: 'edit', inputText: '{}', complete: true })
    session.replaceTool({ id: 'tool', messageId: 'old', blockId: 'tool-block', name: 'edit', input: {}, status: 'succeeded', output: [{ id: 'output', toolCallId: 'tool', kind: 'text', text: 'done' }], fileChanges: [{ id: 'change', toolCallId: 'tool', kind: 'modify', path: 'opaque/display-only.txt', beforeText: 'old', afterText: 'new' }] })
    const snapshot = await session.getSnapshot()
    const old = snapshot.messages[0].blocks[0], recent = snapshot.messages[1].blocks[0]
    assert.equal(old.kind === 'text' && old.text, 'replacement'); assert.equal(recent.kind === 'text' && recent.text, 'new')
    assert.equal(snapshot.tools[0].fileChanges[0].toolCallId, 'tool')
    assert.ok(events.some(event => event.change.type === 'block' && event.change.operation === 'append' && event.change.messageId === 'old'))
    assert.deepEqual(events.map(event => event.sequence), [1, 2, 3, 4, 5, 6])
    assert.equal(snapshot.sequence, 6)
    const owner: AgentSessionSnapshot = { ...snapshot, cwd: '/virtual', generation: 4, revision: 20, state: { ...snapshot.state, lifecycle: 'open' }, queue: { version: 1, paused: true, items: [] }, automation: { enabled: false, available: false, effective: false }, synchronization: { status: 'ready' }, notifications: [] }
    assert.equal(owner.generation, 4); assert.equal(owner.revision, 20)
    assert.deepEqual(JSON.parse(JSON.stringify(owner)), owner, 'standard owner snapshots are transport-neutral JSON data')
    snapshot.messages[0].complete = true
    assert.equal((await session.getSnapshot()).messages[0].complete, false, 'snapshots must not share mutable storage')
    await session.dispose()
  })
  await check('ordinary multi-choice/form feedback uses stable field/option IDs with required/type validation', async () => {
    const backend = new FixtureAgentBackend(), session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit() {} })
    session.request(form)
    assert.equal((await session.getSnapshot()).state.execution, 'waiting-feedback')
    const invalid = [
      { ...answer.values, summary: '' }, { ...answer.values, choice: 'Same label' }, { ...answer.values, many: ['x', 'x'] },
      { ...answer.values, many: ['unknown'] }, { ...answer.values, many: [] }, { ...answer.values, confirm: 'true' },
      { ...answer.values, extra: 'not-a-field' }
    ]
    for (const values of invalid) assert.throws(() => validateAgentInteractionAnswer(form, { kind: 'submit', values }), /contract/)
    assert.throws(() => validateAgentInteractionAnswer(form, { kind: 'submit', values: {} }), /contract/)
    await session.answer('form', answer)
    await assert.rejects(session.answer('form', answer), error => error instanceof AgentOperationError && error.code === 'conflict')
    assert.equal(session.answers.length, 1)
    await session.dispose()
  })
  await check('one-shot approvals carry explicit scope/effects while cancellation/expiry stay distinct from feedback', async () => {
    const backend = new FixtureAgentBackend(), session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit() {} })
    const approval = toolApproval()
    session.request(approval); assert.equal((await session.getSnapshot()).state.execution, 'waiting-approval')
    assert.equal(session.capabilities.safety.oneShotApproval.level, 'partial')
    assert.equal(session.answers.length, 0, 'contract does not auto-approve anything')
    await session.answer('approval', { kind: 'cancel' })
    assert.equal((await session.getSnapshot()).interactions[0].status, 'cancelled')
    session.request({ ...form, id: 'expired', deadline: 0 })
    await assert.rejects(session.answer('expired', answer), /changed/)
    assert.equal(session.answers.length, 1)
    await session.dispose()
  })
  await check('cancel requested is not settled or confirmed; terminal state requires a separate owner update', async () => {
    const backend = new FixtureAgentBackend(), session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit() {} })
    await session.submit({ id: 'first', text: 'Synthetic task', images: [] })
    assert.equal((await session.cancel()).status, 'requested')
    const stopping = await session.getSnapshot()
    assert.equal(stopping.state.execution, 'stopping'); assert.equal(stopping.state.task?.status, 'active')
    assert.equal(stopping.state.transport.status, 'healthy')
    session.settle('cancelled'); assert.equal((await session.getSnapshot()).state.task?.status, 'settled')
    await session.dispose(); await assert.rejects(session.submit({ id: 'late', text: 'Never replay', images: [] }), /available/)
  })
  await check('manual/automatic compaction is orthogonal to execution, cancellation and task settlement', async () => {
    const backend = new FixtureAgentBackend(), events: AgentBackendEvent[] = []
    const session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit: event => events.push(event) })
    assert.equal((await session.getSnapshot()).state.compaction.status, 'idle')
    session.setCompaction({ status: 'compacting', trigger: 'manual' })
    let snapshot = await session.getSnapshot()
    assert.equal(snapshot.state.execution, 'idle'); assert.equal(snapshot.state.task, undefined)
    assert.equal(snapshot.state.compaction.status, 'compacting')
    session.setCompaction({ status: 'idle' })
    await session.submit({ id: 'active', text: 'Synthetic active task', images: [] })
    session.setCompaction({ status: 'compacting', trigger: 'automatic' })
    snapshot = await session.getSnapshot()
    assert.deepEqual(snapshot.state.compaction, { status: 'compacting', trigger: 'automatic' })
    assert.equal(snapshot.state.execution, 'running'); assert.equal(snapshot.state.task?.status, 'active')
    await session.cancel(); snapshot = await session.getSnapshot()
    assert.equal(snapshot.state.execution, 'stopping'); assert.equal(snapshot.state.compaction.status, 'compacting')
    session.setCompaction({ status: 'idle' }); snapshot = await session.getSnapshot()
    assert.equal(snapshot.state.execution, 'stopping'); assert.equal(snapshot.state.task?.status, 'active')
    assert.equal(snapshot.state.transport.status, 'healthy')
    assert.ok(events.some(event => event.change.type === 'state' && event.change.state.compaction.status === 'compacting'))
    session.setCompaction({ status: 'unknown' }); assert.equal((await session.getSnapshot()).state.compaction.status, 'unknown')
    await session.dispose()
  })
  await check('native queue view and one-call returned content stay separate from GUI outbox and stop confirmation', async () => {
    const backend = new FixtureAgentBackend(), session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit() {} })
    assert.equal((await session.getSnapshot()).state.nativeQueue, undefined)
    const capabilities = fixtureCapabilities()
    capabilities.optional.nativeQueue.level = 'supported'; capabilities.optional.returnQueuedMessagesOnCancel.level = 'partial'
    session.replaceCapabilities(capabilities)
    await session.submit({ id: 'queue-task', text: 'Synthetic task', images: [] })
    const native = { items: [
      { kind: 'steer' as const, text: 'same' }, { kind: 'steer' as const, text: 'same' },
      { kind: 'follow-up' as const, text: 'image', images: [{ mimeType: 'image/png', data: 'AQID' }] }
    ] }
    session.setNativeQueue(native)
    const before = await session.getSnapshot()
    assert.deepEqual(before.state.nativeQueue, native, 'ordered duplicates are not deduplicated')
    const guiQueue = { version: 7, paused: true, items: [{ id: 'gui', revision: 1, text: 'Keep GUI outbox', images: [], priority: false, status: 'pending' as const }] }
    const owner: AgentSessionSnapshot = { ...before, cwd: '/virtual', generation: 1, revision: 10, state: { ...before.state, lifecycle: 'open' }, queue: guiQueue, automation: { enabled: false, available: false, effective: false }, synchronization: { status: 'ready' }, notifications: [] }
    session.setCancellationResult({ status: 'unconfirmed', returnedMessages: [{ kind: 'steer', text: 'same' }] })
    const result = await session.cancel(), after = await session.getSnapshot()
    assert.equal(result.status, 'unconfirmed'); assert.equal(after.state.task?.status, 'active')
    assert.deepEqual(result.returnedMessages, [{ kind: 'steer', text: 'same' }])
    assert.equal(Object.hasOwn(result.returnedMessages![0], 'images'), false, 'never invent returned images')
    assert.deepEqual(after.state.nativeQueue, native, 'a receipt cannot invent a new authoritative queue snapshot')
    assert.deepEqual(owner.queue, guiQueue); assert.equal(owner.queue.items[0].text, 'Keep GUI outbox')
    assert.equal(Object.hasOwn(after, 'returnedMessages'), false, 'resync cannot replay one-call returned content')
    assert.equal((await session.cancel()).returnedMessages, undefined, 'a later cancellation cannot replay an old receipt')
    session.setCancellationResult({ status: 'requested', returnedMessages: [native.items[2]] })
    assert.deepEqual((await session.cancel()).returnedMessages?.[0].images, [{ mimeType: 'image/png', data: 'AQID' }])
    session.setCancellationResult({ status: 'unconfirmed', returnedMessages: [] })
    assert.deepEqual((await session.cancel()).returnedMessages, [], 'known empty is distinct from absent')
    session.setNativeQueue({ items: [] }); assert.deepEqual((await session.getSnapshot()).state.nativeQueue, { items: [] })
    session.setNativeQueue(undefined); assert.equal((await session.getSnapshot()).state.nativeQueue, undefined)
    await session.dispose()
  })
  await check('message ending/error survives events and snapshots without leaking provider bodies or settling the task', async () => {
    const backend = new FixtureAgentBackend(), events: AgentBackendEvent[] = []
    const session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit: event => events.push(event) })
    await session.submit({ id: 'model-task', text: 'Synthetic model request', images: [] })
    const reasons = ['stop', 'tool-use', 'length', 'aborted', 'unknown'] as const
    for (const reason of reasons) session.replaceMessage({ id: reason, role: 'assistant', complete: true, blocks: [], ending: { reason } })
    const codes: AgentMessageErrorCode[] = ['auth', 'rate-limit', 'context-limit', 'request-options', 'model-unavailable', 'network', 'timeout', 'provider-error', 'unknown']
    for (const code of codes) {
      const error = createAgentMessageError(code)
      assert.deepEqual(error, { code })
      session.replaceMessage({ id: 'failed-' + code, role: 'assistant', complete: true, blocks: [], ending: { reason: 'error', error } })
    }
    const privateBody = 'PRIVATE_PROVIDER_BODY Authorization: synthetic-private-value'
    assert.deepEqual(createAgentMessageError(privateBody), { code: 'unknown' })
    assert.deepEqual(createAgentMessageError('__proto__'), { code: 'unknown' })
    const snapshot = await session.getSnapshot()
    assert.deepEqual(snapshot.messages.find(message => message.id === 'failed-network')?.ending, { reason: 'error', error: { code: 'network' } })
    for (const message of snapshot.messages) if (message.ending?.reason === 'error') assert.deepEqual(Object.keys(message.ending.error), ['code'])
    for (const event of events) if (event.change.type === 'message' && event.change.message.ending?.reason === 'error') assert.deepEqual(Object.keys(event.change.message.ending.error), ['code'])
    assert.ok(events.some(event => event.change.type === 'message' && event.change.message.ending?.reason === 'length'))
    assert.equal(snapshot.state.execution, 'running'); assert.equal(snapshot.state.task?.status, 'active')
    assert.ok(!JSON.stringify({ snapshot, events }).includes('PRIVATE_PROVIDER_BODY'))
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot)
    await session.dispose()
  })
  await check('message error normalization accepts only whitelisted codes, without text, metadata or object coercion', () => {
    const native = { code: 'auth', message: 'PRIVATE_PROVIDER_BODY', headers: { Authorization: 'PRIVATE_HEADER' } }
    const result = createAgentMessageError(native.code)
    assert.deepEqual(result, { code: 'auth' })
    assert.deepEqual(Object.keys(result), ['code'])
    for (const value of [native, 'PRIVATE_PROVIDER_BODY', '__proto__', 'constructor', null, undefined, 42, true,
      { toString() { throw Error('Never coerce a native object') } }]) assert.deepEqual(createAgentMessageError(value), { code: 'unknown' })
    assert.ok(!JSON.stringify(result).includes('PRIVATE'))
    assert.notStrictEqual(createAgentMessageError('auth'), result, 'construct a fresh DTO, not the original native object')
  })
  await check('malformed approval requests are rejected before events, cache or answers; mapping uses IDs not position', async () => {
    const backend = new FixtureAgentBackend(), events: AgentBackendEvent[] = []
    const session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit: event => events.push(event) })
    const valid = toolApproval(), field = valid.fields[0]
    assert.equal(field.kind, 'choice')
    if (field.kind !== 'choice') throw Error('Invalid test fixture')
    const bad: Array<[string, unknown]> = [
      ['missing action field', { ...valid, approval: { ...valid.approval, actionFieldId: 'missing' } }],
      ['non-choice action field', { ...valid, fields: [{ id: 'action', label: 'Action', required: true, kind: 'text', multiline: false }] }],
      ['optional action field', { ...valid, fields: [{ ...field, required: false }] }],
      ['missing action', { ...valid, approval: { ...valid.approval, actions: valid.approval.actions.slice(1) } }],
      ['extra action', { ...valid, approval: { ...valid.approval, actions: [...valid.approval.actions, { id: 'extra', label: 'Extra', effect: 'unknown' }] } }],
      ['mismatched label', { ...valid, fields: [{ ...field, choices: [{ id: 'once', label: 'Always' }, ...field.choices.slice(1)] }] }],
      ['duplicate action ID', { ...valid, approval: { ...valid.approval, actions: [valid.approval.actions[0], valid.approval.actions[0], valid.approval.actions[2]] } }],
      ['duplicate choice ID', { ...valid, fields: [{ ...field, choices: [field.choices[0], field.choices[0], field.choices[2]] }] }],
      ['duplicate field ID', { ...valid, fields: [field, field] }],
      ['empty scope', { ...valid, approval: { ...valid.approval, scope: '' } }],
      ['empty actions', { ...valid, approval: { ...valid.approval, actions: [] }, fields: [{ ...field, choices: [] }] }],
      ['invalid effect', { ...valid, approval: { ...valid.approval, actions: [{ ...valid.approval.actions[0], effect: 'always-allow' }, ...valid.approval.actions.slice(1)] } }],
      ['ambiguous once actions', { ...valid, approval: { ...valid.approval, actions: [valid.approval.actions[0], { ...valid.approval.actions[1], effect: 'allow-once' }, valid.approval.actions[2]] } }]
    ]
    const before = await session.getSnapshot()
    for (const [name, raw] of bad) {
      const request = raw as AgentInteraction
      assert.throws(() => validateAgentInteraction(request), invalidRequest, name)
      assert.throws(() => validateAgentInteractionAnswer(request, { kind: 'cancel' }), invalidRequest, name + ' on revalidation')
      assert.throws(() => session.request(request), invalidRequest, name + ' on ingress')
      assert.deepEqual(await session.getSnapshot(), before, name + ' must not change cached state')
    }
    assert.equal(events.length, 0); assert.equal(session.answers.length, 0)
    const reordered = { ...valid, approval: { ...valid.approval, actions: [...valid.approval.actions].reverse() } }
    session.request(reordered)
    await session.answer(valid.id, { kind: 'submit', values: { action: 'once' } })
    assert.deepEqual(session.answers[0].answer, { kind: 'submit', values: { action: 'once' } })
    const manualActions = valid.approval.actions.filter(action => action.effect !== 'allow-once')
    const manualOnly = { ...valid, id: 'manual-only', approval: { ...valid.approval, actions: manualActions }, fields: [{ ...field, choices: manualActions.map(({ id, label }) => ({ id, label })) }] }
    validateAgentInteraction(manualOnly); session.request(manualOnly)
    assert.equal(session.answers.length, 1, 'valid persistent/manual-only actions are never auto-selected')
    await session.dispose()
  })
  await check('interaction ingress validates default IDs and malformed schemas without exposing request data', () => {
    validateAgentInteraction(form)
    const bad: unknown[] = [null, { ...form, id: '' }, { ...form, kind: 'custom' }, { ...form, fields: null },
      { ...form, approval: toolApproval().approval },
      { ...form, fields: [{ id: 'f', label: 'F', kind: 'unknown', required: true }] },
      { ...form, fields: [{ id: 'f', label: 'F', kind: 'choice', required: true, choices: [{ id: 'known', label: 'Known' }], defaultValue: 'missing' }] },
      { ...form, fields: [{ id: 'f', label: 'F', kind: 'multi-choice', required: true, choices: [{ id: 'known', label: 'Known' }], defaultValue: ['known', 'known'] }] },
      { ...form, fields: [{ id: 'f', label: 'F', kind: 'text', required: false, multiline: true, maxLength: 2, defaultValue: 'PRIVATE_INPUT' }] },
      { ...form, fields: [{ id: 'f', label: 'F', kind: 'confirm', required: true, defaultValue: 'PRIVATE_INPUT' }] }
    ]
    for (const raw of bad) assert.throws(() => validateAgentInteraction(raw as AgentInteraction), error => invalidRequest(error) && !String(error).includes('PRIVATE_INPUT'))
  })
  await check('native Pi configuration and old layout remain readable without adding fields to standard DTOs', () => {
    const legacy: LegacyLayoutState = { viewMode: 'recent', sessions: [{ cwd: '/legacy', sessionPath: '/legacy/history.jsonl' }] }
    const state: PiState = { isStreaming: false, model: { id: 'native', name: 'Native', api: 'native-api', provider: 'native-provider', reasoning: false, input: ['text'] } }
    assert.equal(legacy.sessions?.[0].sessionPath, '/legacy/history.jsonl'); assert.equal(state.model?.provider, 'native-provider')
  })
  await check('the same capability/interaction DTOs express Pi-shaped partial support without requiring Pi RPC', () => {
    // A declaration/schema check only, NOT a claim of a working PiAgentBackend.
    const piShape = fixtureCapabilities()
    piShape.safety.oneShotApproval = { level: 'partial', scope: ['permission-modes.select.allow-once'], evidence: [{ kind: 'contract-test', reference: 'scripts/extension-ui.test.cjs' }] }
    piShape.safety.preExecutionGate = { level: 'partial', scope: ['temporary-bridge-hooks'], hooks: ['tool-call', 'user-bash'], evidence: [{ kind: 'contract-test', reference: 'scripts/session-bridge.test.cjs' }] }
    const nativeFour: AgentInteraction[] = ['choice', 'confirm', 'text', 'text'].map((kind, index) => ({
      id: 'pi-shaped-' + index, title: 'Synthetic native inquiry', kind: 'feedback', status: 'pending',
      fields: [kind === 'choice' ? { id: 'answer', label: 'Answer', kind: 'choice', required: true, choices: [{ id: 'a', label: 'A' }] }
        : kind === 'confirm' ? { id: 'answer', label: 'Answer', kind: 'confirm', required: true }
        : { id: 'answer', label: 'Answer', kind: 'text', required: false, multiline: index === 3 }]
    }))
    assert.deepEqual(nativeFour.map(interaction => interaction.fields[0].kind), ['choice', 'confirm', 'text', 'text'])
    assert.deepEqual(piShape.safety.preExecutionGate.hooks, ['tool-call', 'user-bash'])
    assert.equal(requireAgentOperation(piShape.safety.oneShotApproval, 'once', 'permission-modes.select.allow-once'), 'once')
    assert.throws(() => requireAgentOperation(piShape.safety.oneShotApproval, 'always', 'permanent-allow'), unsupported)
  })
  await check('capability level, scope and evidence are independent and returned snapshots cannot change them', async () => {
    const capability: AgentCapability = { level: 'partial', scope: ['verified-format'], evidence: [{ kind: 'contract-test', reference: 'specific-test' }] }
    assert.equal(requireAgentOperation(capability, 'operation', 'verified-format'), 'operation')
    assert.throws(() => requireAgentOperation(capability, 'operation'), unsupported)
    assert.throws(() => requireAgentOperation({ ...capability, level: 'unknown' }, 'operation', 'verified-format'), unsupported)
    const backend = new FixtureAgentBackend(), session = await backend.createSession({ identity: identity(), cwd: '/virtual', emit() {} })
    const caps = session.capabilities; caps.optional.models.level = 'unsupported'
    assert.equal(session.capabilities.optional.models.level, 'supported')
    const unknownSafety = fixtureCapabilities(); unknownSafety.safety.preExecutionGate.level = 'unknown'
    session.replaceCapabilities(unknownSafety)
    assert.equal((await session.getSnapshot()).capabilities.safety.preExecutionGate.level, 'unknown')
    await session.dispose()
  })
  console.log('RESULT PASS', checks, 'Agent contract checks (not GUI/backend-runtime acceptance)')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
