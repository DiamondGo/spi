// Isolated deterministic standard owner/replica tests. No native Agent, user config or model.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const root = path.resolve(__dirname, '..'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-projection-'))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
const { SessionProjection } = load('src/main/agents/sessionProjection.ts')
const { AgentSessionReplica, coalesceProgress } = load('src/shared/agent/synchronization.ts')
const { AgentEventBuffer } = load('src/shared/agent/eventBuffer.ts')
const { AgentManager } = load('src/main/agents/agentManager.ts')
const { FixtureAgentBackend, fixtureCapabilities } = load('scripts/fixtures/fixtureAgentBackend.ts')
const identity = { agentBackendId: 'fixture-memory', profileId: 'test-profile', sessionId: 'same-id' }
const state = { ready: true, execution: 'idle', compaction: { status: 'idle' }, transport: { status: 'healthy' }, options: [] }
const native = (extra = {}) => ({ sequence: 0, identity, state, capabilities: fixtureCapabilities(), messages: [], tools: [], interactions: [], ...extra })
const message = (id, text = 'identical', complete = false) => ({ id, role: 'assistant', complete, blocks: [{ id: id + ':text', messageId: id, kind: 'text', complete, text }] })
const call = () => ({ id: 'parent', role: 'assistant', complete: true, blocks: [{ id: 'call-block', messageId: 'parent', kind: 'tool-call', toolCallId: 'tool', name: 'read', inputText: '{}', complete: true }] })
const tool = (text, status = 'running') => ({ id: 'tool', messageId: 'parent', blockId: 'call-block', name: 'read', input: {}, status, output: [{ id: 'output', toolCallId: 'tool', kind: 'text', text }], fileChanges: [] })
const owner = (limits) => { const p = new SessionProjection(identity, '/synthetic', 1, fixtureCapabilities(), caps => caps.safety.oneShotApproval.level === 'unknown' ? { allowed: false, reason: 'unknown-safety' } : { allowed: true }, limits); p.lifecycle('open'); p.synchronize(native()); return p }
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { resolve, reject, promise } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const managers = []
function port() {
  const operations = {}, writes = []
  for (const name of ['open', 'close', 'closeAndWait', 'shutdown', 'checkHealth', 'recover', 'legacyPrompt', 'deliver', 'stop', 'cancel', 'submitMessage', 'editPendingMessage', 'updatePendingMessage', 'finishEditingMessage', 'cancelPendingMessage', 'resumePendingMessages', 'renameSession', 'deleteHistory', 'suggestName', 'compact', 'answerInteraction', 'selectModel', 'setOption', 'setAutomationEnabled']) operations[name] = (...args) => { writes.push({ name, args }); return Promise.resolve() }
  return { operations, writes }
}
async function host(backendId = 'fixture-memory', id = 'same-id', manager = new AgentManager()) {
  managers.push(manager)
  const backend = new FixtureAgentBackend(backendId), p = port(), contexts = [], create = backend.createSession.bind(backend)
  backend.createSession = context => { contexts.push(context); return create(context) }
  manager.registerBackend(backend, p.operations)
  const context = { identity: { ...identity, agentBackendId: backendId, sessionId: id }, cwd: '/synthetic' }
  await manager.openSession(context)
  return { manager, backend, contexts, session: backend.sessions[0], context, writes: p.writes }
}
let checks = 0, completed = false
process.once('beforeExit', () => { if (!completed) { console.error('FAIL projection completion marker missing'); process.exitCode = 1 } })
async function check(name, run) { await run(); checks++; console.log('PASS', name) }
;(async () => { try {
  await check('owner snapshot includes complete independent state, capabilities, interactions, queue and revision', async () => {
    const f = await host(), snapshot = await f.manager.getSessionSnapshot('same-id')
    assert.equal(snapshot.state.lifecycle, 'open'); assert.equal(snapshot.synchronization.status, 'ready')
    assert.deepEqual(snapshot.queue, { version: 0, paused: false, items: [] }); assert.ok(snapshot.generation > 0 && snapshot.revision > 0)
    snapshot.state.ready = false; snapshot.capabilities.safety.preExecutionGate.level = 'unknown'
    assert.equal(f.manager.currentSessionSnapshot('same-id').state.ready, true); assert.equal(f.writes.length, 0)
  })
  await check('all metadata deltas stay transcript-size-independent with a history larger than the replay budget', () => {
    const history = Array.from({ length: 300 }, (_, index) => message('large-' + index, 'x'.repeat(10 * 1024), true))
    assert.ok(Buffer.byteLength(JSON.stringify(history)) > 2 * 1024 * 1024)
    const run = messages => {
      const p = new SessionProjection(identity, '/synthetic', 1, fixtureCapabilities(), caps => caps.safety.oneShotApproval.level === 'unknown' ? { allowed: false, reason: 'unknown-safety' } : { allowed: true })
      p.lifecycle('open'); p.synchronize(native({ messages })); p.setAutomation(true)
      const replica = new AgentSessionReplica(identity), events = []; replica.install(p.snapshot(), replica.beginSnapshot())
      p.subscribe(event => { events.push(event); replica.receive(event) })
      const started = process.hrtime.bigint()
      for (let sequence = 1; sequence <= 10; sequence++) p.receive({ sequence, change: { type: 'state', state: { ...state, displayName: 'State ' + sequence } } })
      const averageStateMs = Number(process.hrtime.bigint() - started) / 1e6 / 10
      if (messages.length) console.log('METRIC large-session-state', JSON.stringify({ historyBytes: Buffer.byteLength(JSON.stringify(messages)), maxEventBytes: Math.max(...events.map(event => Buffer.byteLength(JSON.stringify(event)))), averageOwnerReplicaMs: Number(averageStateMs.toFixed(3)) }))
      const capabilities = fixtureCapabilities(); capabilities.safety.oneShotApproval.level = 'unknown'
      p.receive({ sequence: 11, change: { type: 'capabilities', capabilities } })
      p.receive({ sequence: 12, change: { type: 'identity', identity: { ...identity, reference: { agentBackendId: identity.agentBackendId, profileId: identity.profileId, locator: 'urn:opaque:new' } } } })
      p.lifecycle('recovering'); p.lifecycle('open'); p.setAutomation(false); p.setAutomation(true); p.invalidate('conflict')
      assert.deepEqual(events.map(event => event.change.type), [...Array(10).fill('state'), 'capabilities', 'identity', 'lifecycle', 'lifecycle', 'automation', 'automation', 'synchronization'])
      assert.equal(replica.synchronization.reason, 'conflict')
      const visible = replica.snapshot(); assert.equal(visible.messages.length, messages.length); assert.equal(visible.state.displayName, 'State 10')
      return events.map(event => Buffer.byteLength(JSON.stringify(event)))
    }
    const emptyBytes = run([]), largeBytes = run(history)
    assert.deepEqual(largeBytes, emptyBytes, 'metadata event sizes must not grow with transcript length')
    assert.ok(Math.max(...largeBytes) < 16 * 1024, 'only metadata, not dialogue/image/tool output, belongs in these events')
  })
  await check('approval results and diagnostics never map the retained transcript, even for a large session', () => {
    const p=owner(),messages=[call(),...Array.from({length:300},(_,i)=>message('audit-'+i,'x'.repeat(10*1024),true))]
    p.synchronize(native({messages,tools:[tool('retained output')]}))
    const events=[];p.subscribe(e=>events.push(e))
    const retained=[p.view.messages,p.view.tools];let scans=0
    for(const items of retained)Object.defineProperty(items,'map',{configurable:true,value(...args){scans++;return Array.prototype.map.apply(this,args)}})
    try {
      p.receive({sequence:1,change:{type:'interaction-result',result:{id:'approval',resolution:'auto-allow-once',toolName:'bash'}}})
      p.receive({sequence:2,change:{type:'diagnostic',code:'supported-shape-unknown',category:'unsupported-event'}})
      p.receive({sequence:3,change:{type:'diagnostic',code:'malformed-shape',category:'malformed-event'}})
    } finally {for(const items of retained)delete items.map}
    assert.equal(scans,0,'non-content changes must not rebuild message/tool maps')
    assert.equal(p.view.messages,retained[0]);assert.equal(p.view.tools,retained[1])
    assert.equal(events[0].change.type,'interaction-result');assert.equal(events[1].change.type,'diagnostic')
    assert.equal(events[2].change.type,'synchronization');assert.equal(p.snapshot().synchronization.reason,'malformed')
  })
  await check('retained sub-budget snapshots are not cloned or reserialized on subsequent state deltas', () => {
    const p = owner(), replica = new AgentSessionReplica(identity); replica.install(p.snapshot(), replica.beginSnapshot()); p.subscribe(event => replica.receive(event))
    const history = Array.from({ length: 100 }, (_, index) => message('retained-' + index, 'x'.repeat(10 * 1024), true))
    const base = p.synchronize(native({ messages: history })) // Both windows retain this live full snapshot (< 2 MiB).
    const clone = global.structuredClone, stringify = JSON.stringify
    let transcriptClones = 0, transcriptSerializations = 0
    const containsTranscript = value => value && (Array.isArray(value.messages) && value.messages.length > 0 || value.change?.type === 'snapshot' || Array.isArray(value) && value.some(item => item?.change?.type === 'snapshot'))
    global.structuredClone = (value, ...args) => { if (containsTranscript(value)) transcriptClones++; return clone(value, ...args) }
    JSON.stringify = (value, ...args) => { if (containsTranscript(value)) transcriptSerializations++; return stringify(value, ...args) }
    try { for (let sequence = 1; sequence <= 10; sequence++) p.receive({ sequence, change: { type: 'state', state: { ...state, displayName: 'State ' + sequence } } }) }
    finally { global.structuredClone = clone; JSON.stringify = stringify }
    assert.equal(transcriptClones, 0); assert.equal(transcriptSerializations, 0)
    assert.equal(replica.snapshot().state.displayName, 'State 10'); assert.deepEqual(replica.snapshot().messages, base.messages)
    assert.equal(p.eventsSince(base.generation, base.revision).events.length, 10)
  })
  await check('a gap is repaired by a contiguous host replay; a replay that still leaves a hole stays resync-required', () => {
    const p = owner(), events = []; p.subscribe(event => events.push(event))
    const start = p.synchronize(native({ messages: [] })), replica = new AgentSessionReplica(identity), holed = new AgentSessionReplica(identity)
    replica.install(start, replica.beginSnapshot()); holed.install(start, holed.beginSnapshot())
    assert.equal(replica.synchronization.status, 'ready')
    for (let sequence = 1; sequence <= 3; sequence++) p.receive({ sequence, change: { type: 'state', state: { ...state, displayName: 'Replay ' + sequence } } })
    const last = events.at(-1); replica.receive(last); holed.receive(last)
    assert.equal(replica.synchronization.reason, 'gap'); assert.equal(replica.replay([]), false)
    assert.equal(replica.replay(p.eventsSince(start.generation, start.revision).events), true)
    assert.equal(replica.synchronization.status, 'ready'); assert.equal(replica.snapshot().state.displayName, 'Replay 3')
    assert.equal(holed.replay([last]), false); assert.equal(holed.synchronization.reason, 'gap'); assert.equal(holed.snapshot().state.displayName, start.state.displayName)
  })
  await check('event buffer byte accounting preserves UTF-8 bounds across merge, retention and eviction', () => {
    const a = { id: 1, text: '中文🙂' }, b = { id: 2, text: 'ok' }, c = { id: 3, text: 'tail' }, limit = Buffer.byteLength(JSON.stringify([a, b]))
    const buffer = new AgentEventBuffer(2, limit)
    assert.deepEqual(buffer.push(a), []); assert.deepEqual(buffer.push(b), []); assert.deepEqual(buffer.values(), [a, b])
    buffer.retain(value => value.id === 2); assert.deepEqual(buffer.push(c), []); assert.deepEqual(buffer.values(), [b, c])
    assert.deepEqual(buffer.push(a), [b, c]); assert.deepEqual(buffer.values(), [a])
    const tight = new AgentEventBuffer(8, Buffer.byteLength(JSON.stringify([a])) - 1)
    assert.deepEqual(tight.push(a), [a]); assert.deepEqual(tight.push(b), []); assert.deepEqual(tight.values(), [b])
    const merged = new AgentEventBuffer(4, limit, (previous, next) => previous.id === next.id ? next : undefined)
    merged.push(a); assert.deepEqual(merged.push({ ...a, text: '' }), []); assert.deepEqual(merged.push(b), [])
    assert.deepEqual(merged.push({ ...b, text: '中文🙂' }), []); assert.equal(merged.values().length, 2)
    const huge = { ...b, text: 'x'.repeat(limit) }
    assert.deepEqual(merged.push(huge), [{ ...a, text: '' }, huge]); assert.deepEqual(merged.values(), [])
    const tiny = new AgentEventBuffer(1, 1); assert.deepEqual(tiny.push(a), [a]); assert.deepEqual(tiny.values(), [])
  })
  await check('large-session subscribers one or ten state revisions behind catch up with deltas, not snapshot overflow', () => {
    const p = owner(), history = Array.from({ length: 300 }, (_, index) => message('large-' + index, 'x'.repeat(10 * 1024), true))
    const base = p.synchronize(native({ messages: history })), replica = new AgentSessionReplica(identity)
    replica.install(base, replica.beginSnapshot())
    for (let sequence = 1; sequence <= 10; sequence++) p.receive({ sequence, change: { type: 'state', state: { ...state, displayName: 'State ' + sequence } } })
    const latest = p.snapshot(), oneBehind = p.eventsSince(base.generation, latest.revision - 1), tenBehind = p.eventsSince(base.generation, base.revision)
    assert.ok('events' in oneBehind && 'events' in tenBehind, 'a large initial snapshot must not evict later small metadata revisions')
    assert.equal(oneBehind.events.length, 1); assert.equal(tenBehind.events.length, 10)
    assert.ok(tenBehind.events.every(event => event.change.type === 'state'))
    for (const event of tenBehind.events) replica.receive(event)
    const caughtUp = replica.snapshot(); assert.equal(caughtUp.revision, latest.revision); assert.equal(caughtUp.synchronization.status, 'ready')
    assert.equal(caughtUp.state.displayName, 'State 10'); assert.deepEqual(caughtUp.messages, base.messages)
  })
  await check('local-only visibility is set before creation, fails closed on uncertain cleanup, and never adopts a legacy owner', async () => {
    const manager = new AgentManager(), backend = new FixtureAgentBackend(), p = port(); managers.push(manager)
    let exists = false, calls = 0
    backend.ownsSession = () => exists
    backend.createSession = async context => { calls++; assert.equal(manager.isLocalOnlySession(context.identity.sessionId), true); throw Error('synthetic creation failure') }
    manager.registerBackend(backend, p.operations)
    const context = { identity, cwd: '/synthetic' }
    await assert.rejects(manager.openSession(context)); assert.equal(manager.isLocalOnlySession(identity.sessionId), false)
    backend.createSession = async () => { calls++; exists = true; throw Error('synthetic uncertain cleanup') }
    await assert.rejects(manager.openSession(context)); assert.equal(manager.isLocalOnlySession(identity.sessionId), true)
    exists = false; manager.closedSession(identity.sessionId); assert.equal(manager.isLocalOnlySession(identity.sessionId), false)
    exists = true; const before = calls
    await assert.rejects(manager.openSession(context), error => error.code === 'conflict'); assert.equal(calls, before); assert.equal(manager.isLocalOnlySession(identity.sessionId), false)
  })
  await check('discarding a projection cannot release a retained native owner visibility restriction', async () => {
    const f = await host(); assert.equal(f.manager.isLocalOnlySession('same-id'), true)
    await f.manager.closeSession('same-id') // This test backend does not issue a native-close notification.
    assert.equal(f.manager.isLocalOnlySession('same-id'), true)
    f.manager.closedSession('same-id'); assert.equal(f.manager.isLocalOnlySession('same-id'), false)
  })
  await check('initial history plus buffered messages/appends merges by boundary, never by equal text', () => {
    const p = owner()
    p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: message('live') } })
    p.receive({ sequence: 2, change: { type: 'block', operation: 'append', messageId: 'live', blockId: 'live:text', text: ' + next' } })
    const result = p.synchronize(native({ messages: [message('old', 'identical', true)] }))
    assert.deepEqual(result.messages.map(m => m.id), ['old', 'live']); assert.equal(result.messages[1].blocks[0].text, 'identical + next')
    const final = p.synchronize(native({ sequence: 2, messages: result.messages }))
    assert.deepEqual(final.messages, result.messages)
  })
  await check('explicit visible block positions and pending tool arguments stay consistent across out-of-order starts', () => {
    const p = owner(), replica = new AgentSessionReplica(identity); replica.install(p.snapshot(), replica.beginSnapshot()); p.subscribe(event => replica.receive(event))
    p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: { ...call(), complete: false } } })
    p.receive({ sequence: 2, change: { type: 'block', operation: 'replace', messageId: 'parent', index: 0, block: { id: 'earlier', messageId: 'parent', kind: 'thinking', text: 'earlier reasoning', complete: true } } })
    p.receive({ sequence: 3, change: { type: 'block', operation: 'replace', messageId: 'parent', index: 1, block: { ...call().blocks[0], inputText: '{"path":"synthetic.txt"}' } } })
    assert.deepEqual(replica.snapshot().messages[0].blocks.map(block => block.id), ['earlier', 'call-block'])
    assert.deepEqual(replica.snapshot().tools[0].input, { path: 'synthetic.txt' })
  })
  await check('replacement compaction history cannot resurrect removed content; after-boundary tools survive', () => {
    const p = owner()
    p.receive({ sequence: 1, change: { type: 'history', operation: 'replace', messages: [message('summary', 'summary', true), call()], tools: [] } })
    p.receive({ sequence: 2, change: { type: 'tool', operation: 'replace', tool: tool('partial') } })
    const result = p.synchronize(native({ messages: [message('old')] }))
    assert.deepEqual(result.messages.map(m => m.id), ['summary', 'parent']); assert.equal(result.tools[0].output[0].text, 'partial')
  })
  await check('history invalidation stays read-only until an authoritative history replacement or snapshot', () => {
    const p = owner(); p.receive({ sequence: 1, change: { type: 'invalidated', reason: 'history-changed' } })
    assert.equal(p.snapshot().synchronization.reason, 'history-changed')
    p.receive({ sequence: 2, change: { type: 'history', operation: 'replace', messages: [message('summary', 'compacted', true)], tools: [] } })
    assert.equal(p.snapshot().synchronization.status, 'ready'); assert.equal(p.snapshot().messages[0].id, 'summary')
    const q = owner(); q.receive({ sequence: 1, change: { type: 'invalidated', reason: 'history-changed' } })
    assert.equal(q.synchronize(native()).synchronization.reason, 'history-changed')
    assert.equal(q.synchronize(native({ sequence: 1 })).synchronization.status, 'ready')
  })
  await check('authoritative context replacement restores identity/cwd/history atomically and retains the same GUI outbox', () => {
    const p = owner(); p.queue({ version: 1, paused: true, items: [{ id: 'queued', revision: 2, text: 'keep draft', images: [{ mimeType: 'image/png', data: 'AQID' }], priority: false, status: 'editing' }] })
    p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: message('old') } }); p.invalidate('history-changed')
    p.receive({ sequence: 5, change: { type: 'context', snapshot: { ...native({ identity: { ...identity, reference: { agentBackendId: identity.agentBackendId, profileId: identity.profileId, locator: 'urn:new-context' } }, messages: [message('new', 'new context', true)] }), cwd: '/new-workspace' } } })
    const view = p.snapshot(); assert.equal(view.synchronization.status, 'ready'); assert.equal(view.cwd, '/new-workspace'); assert.equal(view.identity.reference.locator, 'urn:new-context'); assert.deepEqual(view.messages.map(item => item.id), ['new'])
    assert.equal(view.queue.items[0].status, 'editing'); assert.equal(view.queue.items[0].images[0].data, 'AQID'); assert.equal(view.queue.paused, true)
    assert.deepEqual(p.synchronize(native()).messages, view.messages, 'an older snapshot replays the authoritative context rather than resurrecting old output')
  })
  await check('pending interactions resolve exactly once in the view; resync never sends answers', () => {
    const p = owner(), request = { id: 'ask', kind: 'feedback', status: 'pending', title: 'Synthetic?', fields: [{ id: 'confirm', label: 'Confirm', kind: 'confirm', required: true }] }
    p.receive({ sequence: 1, change: { type: 'interaction', operation: 'replace', interaction: request } })
    assert.equal(p.snapshot().interactions.length, 1)
    p.receive({ sequence: 2, change: { type: 'interaction', operation: 'replace', interaction: { ...request, status: 'answered' } } })
    assert.equal(p.synchronize(native()).interactions.length, 0)
  })
  await check('YOLO selected-but-unavailable capability downgrade is atomic in snapshots and events', () => {
    const p = owner(), replica = new AgentSessionReplica(identity); p.setAutomation(true)
    const events = []; replica.install(p.snapshot(), replica.beginSnapshot()); p.subscribe(event => { events.push(event); replica.receive(event) })
    assert.equal(replica.snapshot().automation.effective, true)
    const capabilities = fixtureCapabilities(); capabilities.safety.oneShotApproval.level = 'unknown'
    p.receive({ sequence: 1, change: { type: 'capabilities', capabilities } })
    assert.deepEqual(replica.snapshot().automation, { enabled: true, available: false, effective: false, reason: 'unknown-safety' })
    assert.equal(events.length, 1); assert.equal(events[0].change.type, 'capabilities'); assert.equal(events[0].automation.effective, false)
    p.receive({ sequence: 2, change: { type: 'capabilities', capabilities: fixtureCapabilities() } })
    assert.equal(replica.snapshot().automation.effective, true)
    p.receive({ sequence: 3, change: { type: 'state', state: { ...state, transport: { status: 'unresponsive' } } } })
    const disconnected = events.at(-1), visible = replica.snapshot()
    assert.equal(events.length, 3); assert.equal(disconnected.change.type, 'state'); assert.equal(disconnected.synchronization.reason, 'disconnected'); assert.equal(disconnected.automation.effective, false)
    assert.equal(visible.state.transport.status, 'unresponsive'); assert.equal(visible.synchronization.reason, 'disconnected'); assert.equal(visible.automation.effective, false)
  })
  await check('contiguous disconnected metadata advances health through exit and recovery, never content or synchronization', () => {
    const p=owner(),replica=new AgentSessionReplica(identity);replica.install(p.snapshot(),replica.beginSnapshot());p.subscribe(e=>replica.receive(e))
    p.receive({sequence:1,change:{type:'state',state:{...state,transport:{status:'unresponsive'}}}})
    p.queue({version:1,paused:true,items:[]})
    p.receive({sequence:2,change:{type:'state',state:{...state,transport:{status:'exited'}}}})
    assert.equal(replica.current().state.transport.status,'exited');assert.equal(replica.synchronization.status,'resync-required')
    p.receive({sequence:3,change:{type:'state',state}})
    assert.equal(replica.current().state.transport.status,'healthy');assert.equal(replica.synchronization.status,'resync-required');assert.equal(replica.current().automation.effective,false)
    p.receive({sequence:4,change:{type:'message',operation:'replace',message:call()}})
    assert.equal(replica.current().messages.length,0,'content cannot cross a disconnected cursor')
    p.synchronize(native({sequence:4}));assert.equal(replica.synchronization.status,'resync-required','snapshot event is buffered until explicit install')
    assert.equal(replica.install(p.snapshot(),replica.beginSnapshot()),true)
    assert.equal(replica.synchronization.status,'ready')
  })
  await check('disconnected metadata preserves resync reason upgrades and cannot restore ready', async () => {
    for(const initial of ['disconnected','conflict'])for(const carried of [false,true])for(const reason of ['history-changed','overflow','malformed','ready']){
      const p=owner(),replica=new AgentSessionReplica(identity),base=p.snapshot()
      replica.install(base,replica.beginSnapshot())
      if(initial==='disconnected')replica.disconnect()
      else await replica.resync(async()=>{throw Error('read unavailable')})
      const synchronization=reason==='ready'?{status:'ready'}:{status:'resync-required',reason}
      const event={...identity,generation:base.generation,previousRevision:base.revision,revision:base.revision+1,
        ...(carried?{synchronization,change:{type:'state',state}}:{change:{type:'synchronization',synchronization}})}
      replica.receive(event)
      assert.equal(replica.synchronization.status,'resync-required','metadata cannot repair an unproven cursor')
      assert.equal(replica.synchronization.reason,reason==='ready'?initial:reason,initial+'/'+carried+'/'+reason)
      assert.equal(replica.current().synchronization.reason,reason==='ready'?initial:reason)
      assert.equal(replica.current().automation.effective,false)
    }
  })
  await check('same owner/tool cumulative running progress legitimately spans revisions; terminal output is not coalesced', () => {
    const p = owner(); p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: call() } })
    const before = p.snapshot(), replica = new AgentSessionReplica(identity); replica.install(before, replica.beginSnapshot())
    for (let sequence = 2; sequence <= 5; sequence++) p.receive({ sequence, change: { type: 'tool', operation: 'replace', tool: tool('' + sequence) } })
    const replay = p.eventsSince(1, before.revision).events
    assert.equal(replay.length, 1); assert.equal(replay[0].coalesced, 'tool-progress'); assert.ok(replay[0].revision > before.revision + 1)
    replica.receive(replay[0]); assert.equal(replica.synchronization.status, 'ready'); assert.equal(replica.snapshot().tools[0].output[0].text, '5')
    const withMetadata = { ...replay[0], automation: { enabled: false, available: true, effective: false } }, next = { ...replay[0], previousRevision: replay[0].revision, revision: replay[0].revision + 1 }
    assert.equal(coalesceProgress(withMetadata, next), undefined); assert.equal(coalesceProgress(next, { ...next, previousRevision: next.revision, revision: next.revision + 1, synchronization: { status: 'resync-required', reason: 'conflict' } }), undefined)
    const guarded = new AgentSessionReplica(identity); guarded.install(before, guarded.beginSnapshot()); guarded.receive(withMetadata)
    assert.equal(guarded.synchronization.reason, 'gap', 'progress coverage cannot silently absorb owner metadata')
    p.receive({ sequence: 6, change: { type: 'tool', operation: 'replace', tool: tool('done', 'succeeded') } })
    assert.equal(p.eventsSince(1, before.revision).events.length, 2)
  })
  await check('explicit backend progress coverage is accepted; an unlabeled jump requires resync', () => {
    const p = owner(); p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: call() } })
    p.receive({ sequence: 5, previousSequence: 1, coalesced: 'tool-progress', change: { type: 'tool', operation: 'replace', tool: tool('latest') } })
    assert.equal(p.snapshot().synchronization.status, 'ready')
    p.receive({ sequence: 8, change: { type: 'block', operation: 'append', messageId: 'missing', blockId: 'missing', text: 'not replayed' } })
    assert.equal(p.snapshot().synchronization.reason, 'gap')
    assert.equal(p.synchronize(native({ sequence: 8 })).synchronization.status, 'ready')
  })
  await check('backend buffer/replay overflow requires an authoritative newer snapshot, not operation replay', () => {
    const p = owner({ events: 2, bytes: 65536 }), start = p.snapshot()
    for (let sequence = 1; sequence <= 4; sequence++) p.receive({ sequence, change: { type: 'message', operation: 'replace', message: message('m' + sequence) } })
    assert.deepEqual(p.eventsSince(1, start.revision), { resync: 'overflow' })
    assert.throws(() => p.synchronize(native()), error => error.code === 'conflict'); assert.equal(p.snapshot().synchronization.reason, 'overflow')
    assert.equal(p.synchronize(native({ sequence: 4, messages: [message('m4')] })).synchronization.status, 'ready')
  })
  await check('replica buffers events before history; a missing revision is not text-deduplicated away', () => {
    const p = owner(), base = p.snapshot(), replica = new AgentSessionReplica(identity)
    p.subscribe(event => replica.receive(event)); p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: message('live') } })
    assert.equal(replica.install(base, replica.beginSnapshot()), true); assert.equal(replica.snapshot().messages[0].id, 'live')
    replica.receive({ agentBackendId: identity.agentBackendId, profileId: identity.profileId, sessionId: identity.sessionId, generation: 1, previousRevision: 100, revision: 101, change: { type: 'message', operation: 'replace', message: message('gap') } })
    assert.equal(replica.synchronization.reason, 'gap'); assert.equal(replica.snapshot().messages.length, 1)
  })
  await check('disconnect invalidates an in-flight snapshot; explicit resync performs reads only and does not retry', async () => {
    const p = owner(), replica = new AgentSessionReplica(identity), gate = deferred(); let reads = 0
    const old = replica.resync(() => { reads++; return gate.promise }); await tick(); replica.disconnect()
    const fresh = replica.resync(async () => { reads++; return p.snapshot() }); assert.equal(await fresh, true)
    gate.resolve(p.snapshot()); assert.equal(await old, false); assert.equal(reads, 2); assert.equal(replica.synchronization.status, 'ready')
    assert.equal(await replica.resync(async () => { reads++; throw Error('PRIVATE_NATIVE_BODY') }), false); assert.equal(reads, 3)
    assert.equal(replica.synchronization.reason, 'conflict')
  })
  await check('replica overflow and generation conflicts cannot install a stale base or append to another owner', () => {
    const p = owner(), base = p.snapshot(), replica = new AgentSessionReplica(identity, { events: 1, bytes: 65536 })
    const events = []; p.subscribe(event => events.push(event))
    p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: message('a') } }); p.receive({ sequence: 2, change: { type: 'message', operation: 'replace', message: message('b') } })
    events.forEach(event => replica.receive(event)); assert.equal(replica.install(base, replica.beginSnapshot()), false); assert.equal(replica.synchronization.reason, 'overflow')
    assert.equal(replica.install(p.snapshot(), replica.beginSnapshot()), true)
    const stable = replica.snapshot(); replica.receive({ ...events[0], agentBackendId: 'other-backend', generation: 99 }); assert.deepEqual(replica.snapshot(), stable)
    replica.receive({ ...events[1], generation: 2 }); assert.equal(replica.synchronization.reason, 'conflict')
  })
  await check('manager queue view is the existing owner, preserving images/edit revisions/pause through snapshot awaits', async () => {
    const f = await host(), q = f.manager.createOutbox('fixture-memory', { state: async () => ({ busy: true, activeRun: true }), deliver: async () => { throw Error('must not deliver') }, changed() {} })
    q.open('same-id'); q.submit('same-id', { clientId: 'queued', text: 'keep', images: [{ mimeType: 'image/png', data: 'AQID' }] }); await tick()
    const first = q.snapshot('same-id').items[0]; q.edit('same-id', first.id, first.revision); q.pause('same-id')
    const snapshot = await f.manager.getSessionSnapshot('same-id')
    assert.deepEqual(snapshot.queue.items, q.snapshot('same-id').items); assert.equal(snapshot.queue.items[0].status, 'editing'); assert.equal(snapshot.queue.paused, true)
    assert.equal(snapshot.queue.items[0].images[0].data, 'AQID'); assert.equal(f.manager.getOutbox('fixture-memory'), q); assert.equal(f.writes.length, 0)
  })
  await check('manager reads are single-flight; queue changes during a read are not rolled back', async () => {
    const f = await host(), base = await f.session.getSnapshot(), gate = deferred(); let reads = 0
    f.session.getSnapshot = () => { reads++; return gate.promise }
    const a = f.manager.getSessionSnapshot('same-id'), b = f.manager.getSessionSnapshot('same-id'); assert.equal(a, b)
    f.manager.observeAutomation('fixture-memory', 'same-id', true); gate.resolve(base)
    const snapshot = await a; assert.equal(snapshot.automation.enabled, true); assert.equal(reads, 1); assert.equal(f.writes.length, 0)
  })
  await check('same host runtime ID collision rejects before creation; independent hosts and backends remain isolated', async () => {
    const a = await host(), second = new FixtureAgentBackend('second'), p = port(); a.manager.registerBackend(second, p.operations)
    await assert.rejects(a.manager.openSession({ ...a.context, identity: { ...identity, agentBackendId: 'second' } }), error => error.code === 'conflict'); assert.equal(second.sessions.length, 0)
    const b = await host('second'); assert.equal((await b.manager.getSessionSnapshot('same-id')).identity.agentBackendId, 'second')
    assert.equal((await a.manager.getSessionSnapshot('same-id')).identity.agentBackendId, 'fixture-memory')
  })
  await check('closing/rebinding increments generation; old callbacks and pending read cannot mutate replacement', async () => {
    const f = await host(), old = await f.manager.getSessionSnapshot('same-id'), gate = deferred(); f.session.getSnapshot = () => gate.promise
    const read = f.manager.getSessionSnapshot('same-id'); const rejected = assert.rejects(read, error => error.code === 'unavailable')
    await f.manager.closeSession('same-id'); await f.manager.openSession(f.context)
    const fresh = await f.manager.getSessionSnapshot('same-id'); assert.ok(fresh.generation > old.generation)
    f.contexts[0].emit({ sequence: 999, change: { type: 'message', operation: 'replace', message: message('stale') } }); gate.resolve(native()); await rejected
    assert.deepEqual(f.manager.currentSessionSnapshot('same-id'), fresh)
  })
  await check('reentrant observers see FIFO revisions and cannot wedge later subscribers by throwing', () => {
    const p = owner(), seen = []; let changed = false
    p.subscribe(() => { if (!changed) { changed = true; p.setAutomation(true) }; throw Error('isolated observer') })
    p.subscribe(event => seen.push(event.revision))
    p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: message('one') } })
    assert.equal(seen.length, 2); assert.equal(seen[1], seen[0] + 1)
  })
  await check('malformed parent references request resync; model error DTOs are classified code-only', () => {
    const p = owner(), bad = message('error', 'visible', true); bad.ending = { reason: 'error', error: { code: 'network', messageKey: 'PRIVATE_KEY', message: 'PRIVATE_NATIVE_BODY', response: 'PRIVATE_RESPONSE' } }
    p.receive({ sequence: 1, change: { type: 'message', operation: 'replace', message: bad } })
    const serialized = JSON.stringify(p.snapshot()); assert.equal(serialized.includes('PRIVATE_'), false); assert.equal(p.snapshot().messages[0].ending.error.code, 'network')
    p.receive({ sequence: 2, change: { type: 'block', operation: 'append', messageId: 'absent', blockId: 'absent', text: 'never appended' } }); assert.equal(p.snapshot().synchronization.reason, 'malformed')
  })
  await check('public notification retention is bounded and independent of transcript messages', () => {
    const p = owner()
    for (let sequence = 1; sequence <= 140; sequence++) p.receive({ sequence, change: { type: 'notification', notification: { id: '' + sequence, level: 'info', message: 'Synthetic notice' } } })
    assert.equal(p.snapshot().notifications.length, 128); assert.equal(p.snapshot().messages.length, 0)
  })
  completed = true; console.log(`RESULT PASS ${checks} standard projection/synchronization checks`)
} finally { for (const manager of new Set(managers)) await manager.closeAll(); fs.rmSync(tmp, { recursive: true, force: true }) } })().catch(error => { console.error(error); process.exitCode = 1 })
