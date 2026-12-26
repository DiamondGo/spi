import assert from 'node:assert/strict'
import { AgentManager, type AgentManagedOperations } from '../../src/main/agents/agentManager'
import { createPiManagedOperations } from '../../src/main/agents/backends/pi/managedOperations'
import type { PiManager } from '../../src/main/pi/piManager'
import { FixtureAgentBackend } from './fixtureAgentBackend'

let checks = 0
async function check(name: string, run: () => void | Promise<void>) { await run(); checks++; console.log('PASS', name) }
const empty = Promise.resolve()
function managementPort() {
  const calls: Array<{ operation: string; args: unknown[] }> = []
  const receipt = { sessionId: 'opaque-runtime', state: { privateNativeView: true } }
  const opened = Promise.resolve(receipt), stopped = Promise.resolve({ privateCancellationReceipt: true })
  const record = (operation: string, ...args: unknown[]) => { calls.push({ operation, args }) }
  const operations = {
    calls, opened, stopped,
    open(cwd: string, locator?: string) { record('open', cwd, locator); return this.opened },
    close: (_id: string) => empty, closeAndWait: (_id: string) => empty, shutdown: () => record('shutdown'),
    checkHealth: (_id: string) => opened, recover: (_id: string) => opened,
    legacyPrompt: (_id: string, _text: string, _mode: 'normal' | 'steer' | 'follow-up') => empty,
    deliver: (_id: string, _text: string, _mode: 'normal' | 'steer' | 'follow-up') => stopped,
    stop: (_id: string) => stopped, cancel: (_id: string) => stopped,
    submitMessage: (_id: string, message: { clientId: string }) => Promise.resolve({ id: message.clientId }),
    editPendingMessage() {}, updatePendingMessage() {}, finishEditingMessage() {}, cancelPendingMessage() {}, resumePendingMessages() {},
    renameSession: (_id: string, _name: string) => empty, deleteHistory: (_locator: string, _remove: () => Promise<void>) => empty,
    suggestName: (_id: string, _language: string) => Promise.resolve('synthetic title'), compact: (_id: string) => empty,
    answerInteraction: (_id: string, _interactionId: string, _payload: unknown) => empty,
    selectModel: (id: string, nativeSelection: string) => { record('selectModel', id, nativeSelection); return empty },
    setOption: (id: string, option: string, value: string | boolean) => { record('setOption', id, option, value); return empty },
    setAutomationEnabled(id: string, enabled: boolean) { record('setAutomationEnabled', id, enabled) },
    sendCommand() { throw Error('This method must never be exported') }
  }
  const contract: AgentManagedOperations = operations
  void contract
  return operations
}

async function main() {
  await check('manager registration is passive, per-instance, and accepts non-Pi opaque references/native selections/options', async () => {
    const a = new AgentManager(), b = new AgentManager(), source = managementPort(), definition = new FixtureAgentBackend()
    const bound = a.registerBackend(definition, source)
    assert.equal(a.listBackends()[0], definition); assert.equal(b.listBackends().length, 0); assert.equal(source.calls.length, 0)
    assert.equal(a.getBackendOperations(definition.agentBackendId), bound)
    assert.equal(bound.open('/synthetic-workspace', 'memory:opaque-not-a-path'), source.opened)
    assert.equal((await bound.open('/synthetic-workspace')).state.privateNativeView, true, 'opaque result types survive the private binding')
    await bound.selectModel('opaque-runtime', 'unstructured-native-selection'); await bound.setOption('opaque-runtime', 'flag', true)
    assert.deepEqual(source.calls.at(-1)?.args, ['opaque-runtime', 'flag', true])
    assert.throws(() => b.getBackendOperations(definition.agentBackendId), /Unknown/)
    // @ts-expect-error Extra adapter methods must not become a native command tunnel.
    if (false) bound.sendCommand('prompt')
    assert.equal(Object.hasOwn(bound, 'sendCommand'), false); assert.equal(Object.hasOwn(bound, 'calls'), false)
    assert.equal(Object.getPrototypeOf(bound), null); assert.ok(Object.isFrozen(bound))
  })
  await check('duplicate/missing operations fail atomically and cannot replace an existing binding', () => {
    const manager = new AgentManager(), backend = new FixtureAgentBackend(), source = managementPort(), bound = manager.registerBackend(backend, source)
    assert.throws(() => manager.registerBackend(new FixtureAgentBackend(), managementPort()), /Duplicate/)
    assert.equal(manager.getBackendOperations(backend.agentBackendId), bound)
    const missing = { ...managementPort(), cancel: undefined } as unknown as AgentManagedOperations
    assert.throws(() => manager.registerBackend(new FixtureAgentBackend('missing'), missing), /Missing/)
    assert.equal(manager.hasBackend('missing'), false); assert.equal(manager.listBackends().length, 1)
    assert.throws(() => manager.registerBackend(new FixtureAgentBackend('INVALID'), managementPort()), /Invalid/)
    assert.equal(manager.listBackends().length, 1)
  })
  await check('bound functions retain receiver/Promise/error identities and never retry or follow later port replacement', async () => {
    const source = managementPort(), manager = new AgentManager(), bound = manager.registerBackend(new FixtureAgentBackend(), source)
    const original = source.opened
    source.open = () => { throw Error('replaced port must not redirect registered writes') }
    assert.equal(bound.open('/synthetic'), original)
    assert.equal(bound.compact('runtime'), empty); assert.equal(bound.compact('runtime'), bound.compact('runtime'))
    const failure = new Error('synthetic failure'), rejected = Promise.reject(failure)
    const failing = { ...managementPort(), deliver: (_id: string, _text: string, _mode: 'normal' | 'steer' | 'follow-up') => rejected }
    const other = new AgentManager().registerBackend(new FixtureAgentBackend(), failing)
    assert.equal(other.deliver('runtime', 'text', 'normal'), rejected)
    await assert.rejects(rejected, error => error === failure)
    assert.equal(bound.stop('runtime'), source.stopped)
  })
  await check('application-wide shutdown visits only owned bindings and attempts others after one fails', async () => {
    const manager = new AgentManager(), foreign = new AgentManager(), a = managementPort(), b = managementPort(), c = managementPort()
    a.shutdown = () => { a.calls.push({ operation: 'shutdown', args: [] }); throw Error('synthetic close failure') }
    manager.registerBackend(new FixtureAgentBackend('alpha'), a); manager.registerBackend(new FixtureAgentBackend('beta'), b)
    foreign.registerBackend(new FixtureAgentBackend('alpha'), c)
    await assert.rejects(manager.closeAll(), AggregateError)
    assert.equal(a.calls.length, 1); assert.equal(b.calls.length, 1); assert.equal(c.calls.length, 0)
  })

  await check('shutdown freezes synchronously, observes async rejection and waits for every slow backend with one reentrant Promise', async () => {
    const manager = new AgentManager(), a = managementPort(), b = managementPort(), c = managementPort()
    let finish!: () => void, nested: Promise<void> | undefined, done = false
    const slow = new Promise<void>(resolve => { finish = resolve }), failure = Error('synthetic async close failure')
    a.shutdown = () => { a.calls.push({ operation: 'shutdown', args: [] }); nested = manager.closeAll(); return Promise.reject(failure) }
    b.shutdown = () => { b.calls.push({ operation: 'shutdown', args: [] }); return slow }
    c.shutdown = () => { c.calls.push({ operation: 'shutdown', args: [] }); throw Error('synthetic sync close failure') }
    manager.registerBackend(new FixtureAgentBackend('async-fail'), a); manager.registerBackend(new FixtureAgentBackend('slow'), b); manager.registerBackend(new FixtureAgentBackend('sync-fail'), c)
    const closing = manager.closeAll(), checked = assert.rejects(closing, error => error instanceof AggregateError && error.errors.includes(failure) && error.errors.length === 2)
    void checked.then(() => { done = true })
    assert.equal(nested, closing); assert.equal(manager.closeAll(), closing)
    assert.equal(a.calls.length, 1); assert.equal(b.calls.length, 1); assert.equal(c.calls.length, 1)
    const read = () => ({ generation: 1, lifecycle: 'open' as const, health: 'healthy' as const, ready: true, liveUi: true, stopping: false, held: false, retired: false, exited: false })
    assert.equal(manager.canAnswerInteraction(read).allowed, false); assert.equal(manager.canExecuteNative(read, { cwd: '/synthetic', tool: 'test', input: {} }).allowed, false)
    await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false)
    assert.throws(() => manager.registerBackend(new FixtureAgentBackend('late'), managementPort()), /shutting down/)
    finish(); await checked; assert.equal(done, true)
  })

  const manager = new AgentManager(), calls: Array<{ native: string; args: unknown[]; route: string }> = [], reads: string[] = []
  let route = ''
  const promise = Promise.resolve({ syntheticNativeReceipt: true }), marker = { privatePiRead: true }
  const nativeRoutes: Record<string, string> = { open: 'open', close: 'close', closeAndWait: 'closeAndWait', closeAll: 'shutdown', checkSession: 'checkHealth', recoverSession: 'recover', sendPrompt: 'legacyPrompt', promptForBackend: 'deliver', abort: 'stop', cancelForBackend: 'cancel', submitMessage: 'submitMessage', editPendingMessage: 'editPendingMessage', updatePendingMessage: 'updatePendingMessage', finishEditingMessage: 'finishEditingMessage', cancelPendingMessage: 'cancelPendingMessage', resumePendingMessages: 'resumePendingMessages', renameSession: 'renameSession', deleteSessionFile: 'deleteHistory', generateSessionName: 'suggestName', compactSession: 'compact', answerExtensionUi: 'answerInteraction', setModel: 'selectModel', setThinkingLevel: 'setOption', setYoloEnabled: 'setAutomationEnabled' }
  const sync = new Set(['closeAll', 'editPendingMessage', 'updatePendingMessage', 'finishEditingMessage', 'cancelPendingMessage', 'resumePendingMessages'])
  const view = new Proxy({} as PiManager, { get(_target, property: string) {
    if (property === 'yolo') return { isReady() { assert.equal(route, ''); reads.push('isReady'); return true }, setEnabled(...args: unknown[]) { assert.equal(route, 'setAutomationEnabled'); calls.push({ native: 'setEnabled', route, args }) } }
    if (property in nativeRoutes) return (...args: unknown[]) => {
      assert.equal(route, nativeRoutes[property], property + ' bypassed its AgentManager route')
      calls.push({ native: property, route, args }); return sync.has(property) ? undefined : promise
    }
    assert.equal(route, '', 'a private Pi read cannot be repackaged as a write')
    reads.push(property)
    return property === 'size' || property === 'pendingMessageCount' ? 7 : () => marker
  } })
  const port = createPiManagedOperations(view)
  for (const key of Object.keys(port) as Array<keyof typeof port>) {
    const invoke = port[key]
    Object.defineProperty(port, key, { value: (...args: unknown[]) => { route = key; try { return Reflect.apply(invoke, port, args) } finally { route = '' } }, enumerable: true })
  }
  const bound = manager.registerBackend(new FixtureAgentBackend('pi'), port)
  await check('every legacy Pi write including backend handoff/cancel and YOLO traverses the same registered manager', () => {
    const image = [{ mimeType: 'image/png', data: 'AQID' }], message = { clientId: 'm', text: 'synthetic' }, remove = async () => {}
    const operations = [() => bound.open('/workspace', 'opaque', 'runtime'), () => bound.close('runtime'), () => bound.closeAndWait('runtime'), () => bound.shutdown(),
      () => bound.checkHealth('runtime'), () => bound.recover('runtime'), () => bound.legacyPrompt('runtime', 'direct', 'follow-up', image),
      () => bound.deliver('runtime', 'backend direct', 'steer', image), () => bound.stop('runtime'), () => bound.cancel('runtime'),
      () => bound.submitMessage('runtime', message), () => bound.editPendingMessage('runtime', 'm', 3), () => bound.updatePendingMessage('runtime', 'm', 4, 'edited', image),
      () => bound.finishEditingMessage('runtime', 'm', 5), () => bound.cancelPendingMessage('runtime', 'm', 6), () => bound.resumePendingMessages('runtime'),
      () => bound.renameSession('runtime', 'name'), () => bound.deleteHistory('opaque', remove), () => bound.suggestName('runtime', 'en'),
      () => bound.compact('runtime', 'keep'), () => bound.answerInteraction('runtime', 'interaction', { value: 'manual' }),
      () => bound.selectModel('runtime', JSON.stringify(['synthetic-provider', 'synthetic-model'])), () => bound.setOption('runtime','thinking-level','high'), () => bound.setAutomationEnabled('runtime', true)]
    for (const run of operations) { const before = calls.length; run(); assert.equal(calls.length, before + 1) }
    assert.deepEqual(new Set(calls.map(call => call.route)), new Set(Object.keys(bound)))
    assert.deepEqual(calls.find(call => call.native === 'sendPrompt')?.args, ['runtime', 'direct', 'followUp', image])
    assert.deepEqual(calls.find(call => call.native === 'setModel')?.args, ['runtime', 'synthetic-provider', 'synthetic-model'])
    assert.equal(calls.find(call => call.native === 'deleteSessionFile')?.args[1], remove)
    assert.equal(calls.find(call => call.native === 'submitMessage')?.args[1], message)
  })
  await check('registered port preserves synchronous outbox writes, async receipts and compaction Promise identity', () => {
    assert.equal(bound.editPendingMessage('runtime', 'm', 1), undefined)
    assert.equal(bound.compact('runtime'), promise); assert.equal(bound.compact('runtime'), bound.compact('runtime'))
    assert.equal(bound.checkHealth('runtime'), promise); assert.equal(bound.recover('runtime'), promise)
    assert.equal(bound.stop('runtime'), promise); assert.equal(bound.cancel('runtime'), promise)
    assert.equal(bound.selectModel('runtime', JSON.stringify(['synthetic-provider', 'synthetic-model'])), promise)
  })
  await check('registered port returns an asynchronous native shutdown Promise unchanged, including its rejection', async () => {
    const manager = new AgentManager(), failed = Promise.reject(Error('synthetic shutdown rejection'))
    const operations = { ...createPiManagedOperations(view), shutdown: () => failed }
    const bound = manager.registerBackend(new FixtureAgentBackend('pi'), operations)
    assert.equal(bound.shutdown(), failed); await assert.rejects(failed, /synthetic shutdown rejection/)
  })
  await check('YOLO selection persists across managers and restores into projection and backend operations on reopen', async () => {
    const store: Record<string, boolean> = {}
    const persistence = { read: () => ({ ...store }), write: (record: Record<string, boolean>) => { for (const key of Object.keys(store)) delete store[key]; Object.assign(store, record) } }
    const context = { identity: { sessionId: 'yolo-session', agentBackendId: 'fixture-memory', profileId: 'test-profile' }, cwd: '/synthetic-workspace' }
    const first = new AgentManager(); first.automationPersistence = persistence
    const firstOps = managementPort(); first.registerBackend(new FixtureAgentBackend(), firstOps)
    await first.openSession(structuredClone(context))
    assert.equal(first.currentSessionSnapshot('yolo-session').automation.enabled, false)
    first.observeAutomation('fixture-memory', 'yolo-session', true)
    assert.equal(first.currentSessionSnapshot('yolo-session').automation.enabled, true)
    assert.deepEqual(store, { [JSON.stringify(['fixture-memory', 'yolo-session'])]: true })
    // Simulate an app restart: a fresh manager with the same persisted record.
    const second = new AgentManager(); second.automationPersistence = persistence
    const secondOps = managementPort(); second.registerBackend(new FixtureAgentBackend(), secondOps)
    await second.openSession(structuredClone(context))
    assert.equal(second.currentSessionSnapshot('yolo-session').automation.enabled, true)
    assert.equal(secondOps.calls.some(call => call.operation === 'setAutomationEnabled' && call.args[0] === 'yolo-session' && call.args[1] === true), true)
    second.observeAutomation('fixture-memory', 'yolo-session', false)
    assert.deepEqual(store, {}) // Only true selections are persisted; turning off clears the record.
  })
  console.log('RESULT PASS', checks, 'AgentManager/registered Pi ports checks')
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
