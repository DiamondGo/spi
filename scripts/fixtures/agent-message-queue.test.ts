import assert from 'node:assert/strict'
import { AgentManager } from '../../src/main/agents/agentManager'
import { MessageQueue, type AgentOutboxDependencies, type AgentOutboxDelivery, type AgentOutboxHandoff } from '../../src/main/agents/messageQueue'
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
const idle = async () => ({ busy: false, activeRun: false })
const handled = { status: 'accepted', disposition: 'handled' } as const
const message = (clientId: string, text = clientId, priority = false) => ({ clientId, text, priority })
let checks = 0
async function check(name: string, run: () => void | Promise<void>) { await run(); checks++; console.log('PASS', name) }
async function main() {
  await check('manager owns one neutral outbox per backend and never closes another manager/backend queue', async () => {
    const a = new AgentManager(), b = new AgentManager()
    const deps: AgentOutboxDependencies = { state: async () => ({ busy: true, activeRun: true }), deliver: async () => { throw Error('must not deliver') }, changed() {} }
    const alpha = a.createOutbox('alpha', deps), beta = a.createOutbox('beta', deps), foreign = b.createOutbox('alpha', deps)
    assert.equal(a.getOutbox('alpha'), alpha); assert.notEqual(alpha, beta)
    for (const q of [alpha, beta, foreign]) { q.open('opaque-runtime'); q.block('opaque-runtime'); q.submit('opaque-runtime', message('nonce')) }
    assert.equal(a.pendingMessageCount, 2); assert.equal(b.pendingMessageCount, 1)
    assert.throws(() => a.createOutbox('alpha', deps), /duplicate/); assert.throws(() => a.getOutbox('missing'), /Unknown/)
    await a.closeAll(); assert.equal(alpha.hasSession('opaque-runtime'), false); assert.equal(beta.hasSession('opaque-runtime'), false)
    assert.equal(foreign.hasSession('opaque-runtime'), true); await b.closeAll()
  })
  await check('registration rollback is reference-scoped and permits rebuilding only its own unregistered outbox', async () => {
    const manager = new AgentManager(), other = new AgentManager()
    const deps: AgentOutboxDependencies = { state: idle, deliver: async () => ({ status: 'not-sent' }), changed() {} }
    const owned = manager.createOutbox('pending', deps), foreign = other.createOutbox('pending', deps)
    owned.open('owned'); foreign.open('foreign')
    assert.equal(manager.discardOutbox('pending', foreign), false); assert.equal(owned.hasSession('owned'), true)
    assert.equal(manager.discardOutbox('pending', owned), true); assert.equal(owned.hasSession('owned'), false)
    assert.throws(() => manager.getOutbox('pending'), /Unknown/)
    assert.notEqual(manager.createOutbox('pending', deps), owned); assert.equal(foreign.hasSession('foreign'), true)
    await manager.closeAll(); await other.closeAll()
  })
  await check('neutral FIFO/priority order preserves the dispatching head and requires commit for actual writes', async () => {
    const first = deferred<AgentOutboxDelivery>(), delivered: string[] = []; let calls = 0
    const q = new MessageQueue({ state: idle, deliver: async (_id, item, handoff) => { assert.equal(handoff.commit(), true); assert.equal(handoff.commit(), false); delivered.push(item.text); return ++calls === 1 ? first.promise : handled }, changed() {} })
    q.open('q'); q.submit('q', message('first')); await tick()
    q.submit('q', message('follow')); q.submit('q', message('steer1', 'steer1', true)); q.submit('q', message('steer2', 'steer2', true))
    assert.deepEqual(q.snapshot('q').items.map(item => item.text), ['first', 'steer2', 'steer1', 'follow'])
    first.resolve(handled); await tick(); assert.deepEqual(delivered, ['first', 'steer2', 'steer1', 'follow']); q.closeAll()
  })
  await check('revision editing/attachments/snapshots are isolated and nonce receipts survive delivery and freeze', async () => {
    let busy = true; const delivered: string[] = []
    const q = new MessageQueue({ state: async () => ({ busy, activeRun: busy }), deliver: async (_id, item, h) => { assert.equal(h.commit(), true); delivered.push(item.text); return handled }, changed() {} })
    q.open('q'); const images = [{ mimeType: 'image/png', data: 'AQID' }]
    const item = q.submit('q', { ...message('nonce', 'original'), images }); images[0].data = 'AAAA'
    assert.equal(q.snapshot('q').items[0].images[0].data, 'AQID')
    const snapshot = q.snapshot('q'); snapshot.items[0].images[0].data = 'BBBB'; assert.equal(q.snapshot('q').items[0].images[0].data, 'AQID')
    assert.deepEqual(q.submit('q', { ...message('nonce', 'original'), images: [{ mimeType: 'image/png', data: 'AQID' }] }), item)
    assert.throws(() => q.submit('q', message('nonce', 'changed')), /标识/)
    q.edit('q', item.id, 1); q.freeze('q'); busy = false; q.activity('q', false); await tick(); assert.equal(delivered.length, 0)
    assert.throws(() => q.update('q', item.id, 1, 'stale', []), /变化/)
    q.update('q', item.id, 2, 'edited', []); await tick(); assert.equal(delivered.length, 0)
    q.resume('q'); await tick(); assert.deepEqual(delivered, ['edited'])
    assert.deepEqual(q.submit('q', { ...message('nonce', 'original'), images: [{ mimeType: 'image/png', data: 'AQID' }] }), item)
    assert.equal(delivered.length, 1); q.closeAll()
  })
  await check('capacity/bytes/payload limits are unchanged and rejected submissions/updates do not poison receipts', () => {
    const q = new MessageQueue({ state: idle, deliver: async () => { throw Error('blocked') }, changed() {} })
    q.open('q'); q.block('q')
    for (let i = 0; i < 50; i++) q.submit('q', message('m' + i))
    assert.throws(() => q.submit('q', message('over')), /已满/)
    const first = q.snapshot('q').items[0]; q.cancel('q', first.id, first.revision); q.submit('q', message('over')); assert.equal(q.snapshot('q').items.length, 50)
    q.open('bytes'); q.block('bytes')
    const image = [{ mimeType: 'image/png', data: 'A'.repeat(16 * 1024 * 1024) }]
    q.submit('bytes', { ...message('big'), images: image })
    const small = q.submit('bytes', message('small'))
    assert.throws(() => q.update('bytes', small.id, 1, 'replace', image), /已满/)
    assert.equal(q.snapshot('bytes').items.find(item => item.id === small.id)!.revision, 1)
    assert.throws(() => q.submit('bytes', { ...message('too-big'), images: image }), /已满/)
    for (const invalid of [{ clientId: '', text: 'x' }, { clientId: 'bad', text: '' }, { ...message('bad'), images: Array.from({ length: 21 }, () => ({ data: 'AQID', mimeType: 'image/png' })) }]) assert.throws(() => q.submit('bytes', invalid))
    q.closeAll()
  })
  await check('known not-sent retains pending/no error/no diagnostic and never busy-loops or auto-resumes', async () => {
    let calls = 0, faults = 0, accept = false
    const q = new MessageQueue({ state: idle, deliver: async (_id, _item, h) => { calls++; if (!accept) return { status: 'not-sent' }; assert.equal(h.commit(), true); return handled }, changed() {}, failed() { faults++ } })
    q.open('q'); const receipt = q.submit('q', message('once')); await tick()
    let item = q.snapshot('q').items[0]; assert.equal(item.id, receipt.id); assert.equal(item.status, 'pending'); assert.equal(item.error, undefined); assert.equal(q.snapshot('q').paused, true)
    q.activity('q', false); q.wake('q'); q.reconcile('q', { busy: false, activeRun: false }); await tick()
    assert.equal(calls, 1); assert.equal(faults, 0)
    assert.deepEqual(q.submit('q', message('once')), receipt); assert.equal(calls, 1)
    accept = true; q.resume('q'); await tick(); assert.equal(calls, 2); assert.equal(q.snapshot('q').items.length, 0); q.closeAll()
    let rejectedFaults = 0
    const rejected = new MessageQueue({ state: idle, deliver: async () => { throw Error('PRIVATE_PREFLIGHT_FAILURE') }, changed() {}, failed() { rejectedFaults++ } })
    rejected.open('q'); rejected.submit('q', message('preflight')); await tick()
    assert.equal(rejected.snapshot('q').items[0].status, 'pending'); assert.equal(rejected.snapshot('q').items[0].error, undefined)
    assert.equal(rejectedFaults, 0); rejected.closeAll()
  })
  await check('queue-state rejection before/inside delivery follows the same busy/settled/pause scheduling', async () => {
    for (const stage of ['notify', 'deliver']) for (const action of ['busy', 'settled', 'pause']) {
      let invalidated = false, writes = 0, faults = 0
      const change = () => { invalidated = true; if (action === 'pause') q.pause('q'); else q.activity('q', action === 'busy') }
      const q = new MessageQueue({ state: idle, deliver: async (_id, _item, h) => {
        if (stage === 'deliver' && !invalidated) change()
        if (!h.canHandoff() || !h.commit()) return { status: 'not-sent', reason: 'queue-state' }
        writes++; return handled
      }, changed(snapshot) { if (stage === 'notify' && !invalidated && snapshot.items[0]?.status === 'dispatching') change() }, failed() { faults++ } })
      q.open('q'); q.submit('q', message('once')); await tick()
      assert.equal(q.snapshot('q').paused, action === 'pause', stage + ':' + action)
      if (action === 'busy') { assert.equal(writes, 0); q.activity('q', false); await tick() }
      if (action === 'pause') { assert.equal(writes, 0); q.activity('q', false); await tick(); assert.equal(writes, 0); q.resume('q'); await tick() }
      assert.equal(writes, 1); assert.equal(faults, 0); q.closeAll()
    }
  })
  await check('a queue-state claim without invalidation cannot create an automatic preflight retry loop', async () => {
    let calls = 0
    const q = new MessageQueue({ state: idle, deliver: async () => { calls++; return { status: 'not-sent', reason: 'queue-state' } }, changed() {} })
    q.open('q'); q.submit('q', message('once')); await tick(); await tick()
    assert.equal(calls, 1); assert.equal(q.snapshot('q').paused, true); assert.equal(q.snapshot('q').items[0].status, 'pending'); q.closeAll()
  })
  await check('uncertain/invalid/contradictory receipts stay failed, code-only, paused and never replay', async () => {
    for (const mode of ['uncertain', 'throw', 'not-sent-after-commit', 'accepted-without-commit']) {
      let calls = 0, faults = 0
      const q = new MessageQueue({ state: idle, deliver: async (_id, _item, h) => {
        calls++; if (mode !== 'accepted-without-commit') assert.equal(h.commit(), true)
        if (mode === 'throw') throw Error('PRIVATE_PROVIDER_BODY')
        return mode === 'not-sent-after-commit' ? { status: 'not-sent' } : mode === 'accepted-without-commit' ? handled : { status: 'uncertain' }
      }, changed() {}, failed() { faults++ } })
      q.open('q'); q.submit('q', message('once')); await tick()
      assert.equal(q.snapshot('q').items[0].status, 'failed'); assert.equal(q.snapshot('q').items[0].error, 'delivery-uncertain'); assert.ok(!JSON.stringify(q.snapshot('q')).includes('PRIVATE'))
      q.activity('q', false); q.resume('q'); await tick(); assert.equal(calls, 1); assert.equal(faults, 1); q.closeAll()
    }
  })
  await check('freeze before commit keeps pending, invalidates the old lease, and late old results cannot consume a new send', async () => {
    const gate = deferred<AgentOutboxDelivery>(); let first: AgentOutboxHandoff | undefined, calls = 0, writes = 0
    const q = new MessageQueue({ state: idle, deliver: async (_id, _item, h) => { if (++calls === 1) { first = h; return gate.promise }; assert.equal(h.commit(), true); writes++; return handled }, changed() {} })
    q.open('q'); q.submit('q', message('nonce')); await tick(); q.freeze('q')
    assert.equal(first!.commit(), false); assert.equal(q.snapshot('q').items[0].status, 'pending'); assert.equal(q.snapshot('q').items[0].error, undefined)
    await tick(); assert.equal(writes, 0)
    q.resume('q'); await tick(); assert.equal(writes, 1); assert.equal(q.snapshot('q').items.length, 0)
    gate.resolve({ status: 'not-sent' }); await tick(); assert.equal(writes, 1); assert.equal(q.snapshot('q').items.length, 0); q.closeAll()
  })
  await check('freeze after commit keeps the uncertain item/images even when an accepted ACK arrives late', async () => {
    const gate = deferred<AgentOutboxDelivery>(); let writes = 0
    const q = new MessageQueue({ state: idle, deliver: async (_id, _item, h) => { assert.equal(h.commit(), true); writes++; return gate.promise }, changed() {} })
    q.open('q'); q.submit('q', { ...message('nonce'), images: [{ mimeType: 'image/png', data: 'AQID' }] }); await tick(); q.freeze('q')
    const before = q.snapshot('q'); assert.equal(before.items[0].status, 'failed'); assert.equal(before.items[0].error, 'delivery-uncertain')
    q.resume('q'); gate.resolve(handled); await tick()
    assert.equal(writes, 1); assert.equal(q.snapshot('q').items[0].images[0].data, 'AQID'); assert.equal(q.snapshot('q').items[0].status, 'failed'); q.closeAll()
  })
  await check('close/reopen and late old state replies cannot deliver or alter the new queue with the same runtime ID', async () => {
    const gate = deferred<{ busy: boolean; activeRun: boolean }>(); let writes = 0
    const q = new MessageQueue({ state: () => gate.promise, deliver: async (_id, _item, h) => { assert.equal(h.commit(), true); writes++; return handled }, changed() {} })
    q.open('same'); q.submit('same', message('old')); q.close('same'); q.open('same'); q.block('same'); q.submit('same', message('new'))
    gate.resolve({ busy: false, activeRun: false }); await tick()
    assert.equal(writes, 0); assert.deepEqual(q.snapshot('same').items.map(item => item.text), ['new']); q.closeAll()
  })
  await check('close/reopen revokes a handoff already inside delivery but not yet written', async () => {
    const gate = deferred<void>(); const attempts: Array<{ text: string; allowed: boolean }> = []
    let writes = 0, allowedAfterClose: boolean | undefined
    const q = new MessageQueue({ state: idle, deliver: async (_id, item, handoff) => {
      attempts.push({ text: item.text, allowed: handoff.canHandoff() })
      await gate.promise
      allowedAfterClose = handoff.canHandoff()
      if (handoff.commit()) { writes++; return handled }
      return { status: 'not-sent', reason: 'queue-state' }
    }, changed() {} })
    q.open('same'); q.submit('same', message('old')); await tick()
    assert.deepEqual(attempts, [{ text: 'old', allowed: true }])
    q.close('same'); q.open('same'); q.block('same'); q.submit('same', message('new'))
    const replacement = q.snapshot('same')
    gate.resolve(); await tick()
    assert.equal(allowedAfterClose, false)
    assert.equal(writes, 0)
    assert.deepEqual(q.snapshot('same'), replacement)
    q.closeAll()
  })
  await check('late legacy-ACK calibration cannot increment or replace a reopened queue snapshot', async () => {
    const gate = deferred<{ busy: boolean; activeRun: boolean }>(); let reads = 0, writes = 0
    const q = new MessageQueue({ state: () => ++reads === 1 ? idle() : gate.promise,
      deliver: async (_id, _item, h) => { assert.equal(h.commit(), true); writes++; return { status: 'accepted', disposition: 'acknowledged' } }, changed() {} })
    q.open('same'); q.submit('same', message('old')); await tick(); assert.equal(reads, 2)
    q.close('same'); q.open('same'); q.block('same'); q.submit('same', message('new'))
    const before = q.snapshot('same'); gate.resolve({ busy: false, activeRun: false }); await tick()
    assert.deepEqual(q.snapshot('same'), before); assert.equal(writes, 1); q.closeAll()
  })
  await check('nonce receipt cache is bounded while recent IDs remain idempotent after delivery', async () => {
    let writes = 0
    const q = new MessageQueue({ state: idle, deliver: async (_id, _item, h) => { assert.equal(h.commit(), true); writes++; return handled }, changed() {} })
    q.open('q'); const old = q.submit('q', message('old')); await tick()
    let latest = old
    for (let i = 0; i < 1024; i++) { latest = q.submit('q', message('n' + i)); await tick() }
    assert.deepEqual(q.submit('q', message('n1023')), latest); assert.equal(writes, 1025)
    assert.notEqual(q.submit('q', message('old')).id, old.id); await tick(); assert.equal(writes, 1026); q.closeAll()
  })
  await check('observer/diagnostic failures cannot wedge dispatching state or leak arbitrary exception text', async () => {
    let writes = 0, diagnostics = 0
    const q = new MessageQueue({ state: idle, deliver: async (_id, _item, h) => { assert.equal(h.commit(), true); writes++; return { status: 'uncertain' } },
      changed() { throw Error('PRIVATE_OBSERVER_BODY') }, failed() { diagnostics++; throw Error('PRIVATE_DIAGNOSTIC_BODY') } })
    q.open('q'); assert.doesNotThrow(() => q.submit('q', message('once'))); await tick()
    assert.equal(q.snapshot('q').items[0].status, 'failed'); assert.ok(!JSON.stringify(q.snapshot('q')).includes('PRIVATE'))
    q.resume('q'); await tick(); assert.equal(writes, 1); assert.equal(diagnostics, 1); q.closeAll()
  })
  await check('started/queued ACK waits for settlement, handled drains immediately, legacy acknowledgement is explicit', async () => {
    for (const disposition of ['started', 'queued', 'handled', 'acknowledged'] as const) {
      const delivered: string[] = []
      const q = new MessageQueue({ state: idle, deliver: async (_id, item, h) => { assert.equal(h.commit(), true); delivered.push(item.text); return { status: 'accepted', disposition } }, changed() {} })
      q.open('q'); q.submit('q', message('a')); q.submit('q', message('b')); await tick()
      assert.equal(delivered.length, disposition === 'handled' || disposition === 'acknowledged' ? 2 : 1)
      if (disposition === 'started' || disposition === 'queued') { q.activity('q', false); await tick(); assert.equal(delivered.length, 2) }
      q.closeAll()
    }
  })
  console.log('RESULT PASS', checks, 'transport-neutral outbox ownership/protocol checks')
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
