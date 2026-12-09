// PiManager invocation-lease regressions. The transport is a fake that applies the same
// assertAgentOperation guard as PiRuntime; this is NOT evidence about the real Pi process or SDK.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-invocation-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const settle = async () => { for (let i = 0; i < 6; i++) await tick() }
const instances = [], managers = []
const mocks = {}
// One mocks object is one module scope: PiManager, the fake and this test share one AsyncLocalStorage.
const L = load('src/main/agents/agentOperationLease.ts', mocks)
class FakePi {
  constructor(id, cwd, file, _pi, _extension, token) {
    this.id = id; this.cwd = cwd; this.token = token; this.hasExited = false; this.commands = []; this.wire = []; this.gates = {}
    this.queue = { steering: ['queued'], followUp: [] }
    this.state = { sessionFile: file, sessionId: 'native-a', isStreaming: false, isCompacting: false, model: { id: 'synthetic' } }
    this.child = { stdin: { writable: true, write: line => { this.wire.push(JSON.parse(line)); return true } } }
    instances.push(this)
    queueMicrotask(() => {
      this.notify('spi-session-current:' + token + ':' + JSON.stringify({ cwd, file, reason: 'startup' }))
      this.notify('spi-permission-ready:' + token)
    })
  }
  notify(message) { this.onEvent({ type: 'extension_ui_request', method: 'notify', message }) }
  sendCommand(type) {
    try { L.assertAgentOperation() } catch (error) { return Promise.reject(error) }
    if (this.hasExited) return Promise.reject(Error('exited'))
    this.commands.push(type) // Only commands which passed the guard count as written.
    const reply = () => type === 'get_state' ? { ...this.state }
      : type === 'get_messages' ? { messages: [{ role: 'user', content: 'saved history' }] }
      : type === 'clear_queue' ? this.queue : {}
    const gate = this.gates[type]
    if (!gate) return Promise.resolve(reply())
    delete this.gates[type]
    return gate.promise.then(reply)
  }
  gate(type) { return this.gates[type] = deferred() }
  async readAtBoundary(type, capture) { return capture(await this.sendCommand(type)) }
  exit() { if (this.hasExited) return; this.hasExited = true; this.onExit(0); this.onDrained?.() }
  close() { if (!this.holdClose) this.exit() }
  kill() { this.exit() }
  async waitForExit() {}
  async terminate() { this.exit() }
}
mocks['./piSession'] = { PiSession: FakePi }
const { PiManager } = load('src/main/pi/piManager.ts', mocks)
const { YoloPolicy } = load('src/main/pi/yolo.ts', mocks)
const { AgentLifecycle } = load('src/main/agents/agentLifecycle.ts', mocks)
const extension = path.join(tmp, 'bridge.mjs'); fs.writeFileSync(extension, '// fixture'); fs.writeFileSync(path.join(tmp, 'piContextProtocol.js'), '// fixture')
let files = 0, count = 0
async function setup(options = {}) {
  const events = [], yolo = new YoloPolicy(() => {}), file = path.join(tmp, 'saved-' + files++ + '.jsonl'); fs.writeFileSync(file, '{}\n')
  const lifecycle = new AgentLifecycle()
  let manager
  manager = new PiManager('fake', yolo, extension, event => events.push(event), () => {}, () => true, () => null,
    undefined, undefined, undefined, undefined, undefined, lifecycle, undefined, undefined, undefined,
    options.synchronize && (id => options.synchronize(manager, id)))
  managers.push(manager)
  const { sessionId: id } = await manager.open(tmp, file)
  return { manager, id, file, pi: instances.at(-1), events, yolo, lifecycle }
}
function caller() {
  let live = true
  const lease = L.agentCallerLease(() => { if (!live) throw Error('window gone') })
  return { run: action => L.runAgentOperation(lease, action), revoke: () => { live = false } }
}
const unavailable = error => error?.code === 'unavailable'
const types = (events, type) => events.filter(item => item.event.type === type)
const healthStates = events => types(events, 'spi_session_health').map(item => item.event.health.status)
const inquiry = pi => pi.onEvent({ type: 'extension_ui_request', id: 'ask', method: 'input', title: 'feedback' })
async function check(name, fn) { await fn(); count++; console.log('PASS', name) }

;(async () => { try {
  await check('control: the fake transport observes the production lease across async continuations', async () => {
    const f = await setup(), c = caller(), before = f.pi.commands.length
    const late = c.run(async () => { await tick(); return f.manager.getMessages(f.id) })
    c.revoke()
    await assert.rejects(late, unavailable); assert.equal(f.pi.commands.length, before)
  })
  await check('a coalesced health check survives starter expiry through get_state and get_messages', async () => {
    const f = await setup(), c = caller()
    f.pi.onEvent({ type: 'agent_start' })
    const gate = f.pi.gate('get_state'), before = f.pi.commands.length
    const first = c.run(() => f.manager.checkSession(f.id))
    const joined = f.manager.checkSession(f.id), other = caller().run(() => f.manager.checkSession(f.id))
    assert.strictEqual(joined, first); assert.strictEqual(other, first); assert.strictEqual(f.lifecycle.checks.get(f.id), first)
    c.revoke(); gate.resolve()
    assert.equal((await first).status, 'healthy')
    assert.deepEqual(f.pi.commands.slice(before), ['get_state', 'get_messages'])
    assert.ok(!healthStates(f.events).includes('unresponsive'))
    assert.equal(f.manager.getPendingMessages(f.id).paused, false); assert.equal(f.yolo.executionState(f.id).held, false)
    assert.equal(types(f.events, 'spi_session_health').at(-1).event.messages[0].content, 'saved history')
  })
  for (const standard of [false, true]) await check('shared file calibration finishes and publishes after starter expiry: ' + (standard ? 'host snapshot' : 'legacy history'), async () => {
    let snapshots = 0
    const f = await setup(standard ? { synchronize: async (manager, id) => { await tick(); await manager.readAtBoundary(id, 'get_messages', data => data); snapshots++; return true } } : {})
    const first = caller(), second = caller()
    f.pi.state.sessionId = 'native-b'
    const gate = f.pi.gate('get_state'), before = f.pi.commands.length
    const a = first.run(() => f.manager.withFileOwner(f.file, async id => id))
    await settle()
    const flight = f.manager.fileSyncs.get(f.id)
    assert.ok(flight); const shared = flight.promise
    const joined = second.run(() => f.manager.syncFileOwner(f.id))
    assert.strictEqual(joined, shared)
    first.revoke(); second.revoke(); gate.resolve()
    assert.equal(await a, f.id); await joined; await settle()
    assert.deepEqual(f.pi.commands.slice(before), ['get_state', 'get_messages'])
    assert.equal(snapshots, standard ? 1 : 0)
    assert.deepEqual(types(f.events, 'spi_session_ownership').map(item => item.event.status), ['reset', 'confirmed', 'released'])
    assert.equal(f.manager.fileOwners.get(f.id).boundary, false); assert.equal(f.manager.fileSyncs.has(f.id), false)
  })
  await check('an already expired caller cannot start Stop or change native holds', async () => {
    const f = await setup(), before = f.pi.commands.length
    for (const stop of ['abort', 'cancelForBackend']) {
      const c = caller()
      const request = c.run(async () => { await tick(); return f.manager[stop](f.id) })
      c.revoke(); await assert.rejects(request, unavailable)
    }
    assert.equal(f.pi.commands.length, before); assert.equal(f.manager.getPendingMessages(f.id).paused, false); assert.equal(f.yolo.executionState(f.id).held, false)
  })
  await check('an accepted Stop cancels inquiries and aborts once after its caller disappears during clear_queue', async () => {
    const f = await setup(), c = caller()
    inquiry(f.pi)
    const gate = f.pi.gate('clear_queue'), before = f.pi.commands.length
    const request = c.run(() => f.manager.cancelForBackend(f.id))
    assert.deepEqual(f.pi.commands.slice(before), ['clear_queue'])
    c.revoke(); gate.resolve()
    assert.deepEqual(await request, { status: 'requested', returnedQueue: f.pi.queue })
    assert.deepEqual(f.pi.commands.slice(before), ['clear_queue', 'abort'])
    assert.deepEqual(f.pi.wire.filter(frame => frame.id === 'ask'), [{ type: 'extension_ui_response', id: 'ask', cancelled: true }])
    assert.equal(f.manager.getPendingExtensionUi(f.id).length, 0)
  })
  await check('a host-finished Stop still never aborts a replacement and keeps the returned queue', async () => {
    const f = await setup(), c = caller(), gate = f.pi.gate('clear_queue')
    const request = c.run(() => f.manager.cancelForBackend(f.id))
    await f.manager.recoverSession(f.id)
    const replacement = instances.at(-1); assert.notStrictEqual(replacement, f.pi)
    c.revoke(); gate.resolve()
    assert.deepEqual(await request, { status: 'unconfirmed', returnedQueue: f.pi.queue })
    assert.ok(!f.pi.commands.includes('abort')); assert.ok(!replacement.commands.includes('abort')); assert.ok(!replacement.commands.includes('clear_queue'))
  })
  await check('caller loss before the compact write still prevents native compaction', async () => {
    const f = await setup(), c = caller(), gate = f.pi.gate('get_state')
    const request = c.run(() => f.manager.compactSession(f.id))
    const rejected = assert.rejects(request)
    c.revoke(); gate.resolve(); await rejected
    assert.ok(!f.pi.commands.includes('compact')); assert.equal(types(f.events, 'spi_session_compacted').length, 0)
    assert.equal(f.manager.sessionInTransition(f.id), false)
  })
  await check('a completed compaction is read back, published and wakes the outbox after its starter expires', async () => {
    const f = await setup(), c = caller(), gate = f.pi.gate('compact'), before = f.pi.commands.length
    const request = c.run(() => f.manager.compactSession(f.id, 'keep decisions'))
    assert.strictEqual(f.manager.compactSession(f.id, 'keep decisions'), request)
    await assert.rejects(f.manager.compactSession(f.id, 'different'), /different instructions/)
    await settle(); assert.deepEqual(f.pi.commands.slice(before), ['get_state', 'compact'])
    f.manager.submitMessage(f.id, { clientId: 'after', text: 'next' }).catch(() => {})
    c.revoke(); gate.resolve(); await request; await settle()
    const published = types(f.events, 'spi_session_compacted')
    assert.equal(published.length, 1); assert.equal(published[0].event.messages[0].content, 'saved history'); assert.equal(published[0].event.state.sessionFile, f.file)
    assert.equal(f.pi.commands.filter(type => type === 'compact').length, 1)
    assert.equal(f.pi.commands.filter(type => type === 'get_messages').length, 1)
    assert.equal(f.pi.commands.filter(type => type === 'prompt').length, 1, 'the host-owned queue wake does not inherit the expired starter')
    assert.equal(f.manager.getPendingMessages(f.id).items.length, 0)
  })
  await check('recovery admission failures never invoke the commit hook', async () => {
    let calls = 0
    const hook = () => { calls++ }
    const missing = await setup(); fs.unlinkSync(missing.file)
    const fenced = await setup(); fenced.pi.onEvent({ type: 'spi_context_transition', protocol: 1, token: fenced.pi.token, operationId: '00000000-0000-4000-8000-000000000001', method: 'newSession', phase: 'begin' })
    const closed = await setup(); closed.lifecycle.close()
    const shutdown = await setup(); await shutdown.manager.closeAll()
    for (const f of [missing, fenced, closed, shutdown]) {
      f.yolo.executionState(f.id) && f.yolo.setEnabled(f.id, true)
      await assert.rejects(f.manager.recoverSession(f.id, hook))
      if (f !== shutdown) assert.equal(f.yolo.isEnabled(f.id), true, 'a rejected admission changes nothing')
      assert.ok(!healthStates(f.events).includes('recovering'))
    }
    await assert.rejects(missing.manager.recoverSession('unknown', hook))
    assert.equal(calls, 0)
  })
  await check('commit runs once after YOLO disable and fencing, before publication and termination', async () => {
    const f = await setup(); f.yolo.setEnabled(f.id, true); inquiry(f.pi)
    let calls = 0, joinedCalls = 0, joined
    const before = instances.length
    const request = f.manager.recoverSession(f.id, () => {
      calls++
      assert.equal(f.yolo.isEnabled(f.id), false); assert.equal(f.yolo.executionState(f.id).held, true)
      assert.equal(f.manager.getPendingMessages(f.id).paused, true); assert.equal(f.manager.getPendingExtensionUi(f.id).length, 0)
      assert.ok(!healthStates(f.events).includes('recovering')); assert.equal(f.pi.hasExited, false); assert.equal(instances.length, before)
      joined = f.manager.recoverSession(f.id, () => { joinedCalls++ })
    })
    assert.equal(calls, 1, 'commit is synchronous')
    assert.strictEqual(joined, request); assert.strictEqual(f.manager.recoverSession(f.id), request)
    await request
    assert.equal(calls, 1); assert.equal(joinedCalls, 0); assert.equal(f.pi.hasExited, true); assert.equal(f.yolo.isEnabled(f.id), false)
    assert.deepEqual(healthStates(f.events).filter(status => status === 'recovering'), ['recovering'])
  })
  await check('an exited slot without native selection still commits and recovers', async () => {
    const f = await setup(); f.pi.exit(); assert.equal(f.yolo.executionState(f.id), undefined)
    let calls = 0
    await f.manager.recoverSession(f.id, () => { calls++ })
    assert.equal(calls, 1); assert.equal(instances.at(-1).hasExited, false)
  })
  await check('retained IDs include exited and closing slots without probing', async () => {
    const f = await setup(), other = path.join(tmp, 'other.jsonl'); fs.writeFileSync(other, '{}\n')
    const { sessionId: second } = await f.manager.open(tmp, other), closing = instances.at(-1)
    f.pi.exit(); closing.holdClose = true; await f.manager.close(second)
    const commands = [f.pi.commands.length, closing.commands.length]
    assert.deepEqual(f.manager.listSessions(), [])
    assert.deepEqual(f.manager.retainedSessionIds(), [f.id, second])
    assert.deepEqual([f.pi.commands.length, closing.commands.length], commands)
    closing.exit(); assert.deepEqual(f.manager.retainedSessionIds(), [f.id])
  })
  console.log('RESULT PASS', count, 'Pi invocation lifecycle checks')
} finally { try { for (const manager of managers) await manager.closeAll() } finally { fs.rmSync(tmp, { recursive: true, force: true }) } } })().catch(error => { console.error(error); process.exitCode = 1 })
process.once('beforeExit', code => { if (!code && count < 13) { console.error('FAIL Pi invocation lifecycle suite did not finish'); process.exitCode = 1 } })
