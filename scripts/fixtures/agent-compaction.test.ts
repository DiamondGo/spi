import assert from 'node:assert/strict'
import { AgentCompaction, AgentCompactionError, type AgentCompactionSteps } from '../../src/main/agents/agentCompaction'
import { AgentManager } from '../../src/main/agents/agentManager'
import { type AgentCompactionFacts } from '../../src/main/agents/agentOperationPolicies'
import { MessageQueue } from '../../src/main/agents/messageQueue'
const deferred = <T = void>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const base = (): AgentCompactionFacts => ({ exists: true, current: true, exited: false, closing: false, deleting: false, recovering: false, compacting: false, shuttingDown: false,
  ready: true, liveUi: true, health: 'healthy', running: false, stopping: false, naming: false, hasPendingInteractions: false, hasPendingMessages: false })
interface State { busy: boolean; hasModel: boolean; value: string }
const state = (): State => ({ busy: false, hasModel: true, value: 'opaque state' })
function fixture(coordinator = new AgentCompaction()) {
  const facts = base(), log: string[] = [], control: { current: boolean; reads: number; state?: ReturnType<typeof deferred<State>>; compact?: ReturnType<typeof deferred<void>>; refresh?: ReturnType<typeof deferred<State>>; history?: ReturnType<typeof deferred<string[]>> } = { current: true, reads: 0 }
  const steps: AgentCompactionSteps<State, string[]> = {
    current: () => control.current && facts.exists && facts.current && !facts.exited && !facts.closing && !facts.recovering && !facts.deleting && !facts.shuttingDown,
    assertExecution: () => { log.push('safety') }, facts: () => ({ ...facts }), block: () => { log.push('block') },
    state: async () => { log.push('state'); return ++control.reads === 1 ? control.state ? control.state.promise : state() : control.refresh ? control.refresh.promise : state() },
    inspect: value => ({ busy: value.busy, hasModel: value.hasModel }), compact: async instructions => { log.push('compact:' + (instructions ?? '')); await control.compact?.promise },
    history: async () => { log.push('history'); return control.history ? control.history.promise : ['opaque history'] },
    publish: (value, history) => { assert.equal(value.value, 'opaque state'); assert.deepEqual(history, ['opaque history']); log.push('publish') }, wake: () => { log.push('wake') }
  }
  return { coordinator, facts, log, control, steps }
}
const reason = (reason: string) => (error: unknown) => error instanceof AgentCompactionError && error.reason === reason
let checks = 0, completed = false
process.once('beforeExit', () => { if (!completed) { console.error('FAIL compaction suite did not reach its completion marker'); process.exitCode = 1 } })
async function check(name: string, fn: () => unknown) { await fn(); checks++; console.log('PASS', name) }
async function main() {
  await check('manager owns isolated backend compaction coordinators and reference-scoped rollback', async () => {
    const first = new AgentManager(), second = new AgentManager(), a = first.createCompaction('non-pi'), b = first.createCompaction('other'), foreign = second.createCompaction('non-pi')
    assert.equal(first.getCompaction('non-pi'), a); assert.notEqual(a, b); assert.notEqual(a, foreign)
    assert.throws(() => first.createCompaction('non-pi'), /duplicate/); assert.throws(() => first.createCompaction('../path'), /Invalid/)
    assert.equal(first.discardCompaction('non-pi', foreign), false); assert.equal(first.discardCompaction('non-pi', a), true)
    assert.throws(() => first.getCompaction('non-pi'), /Unknown/); assert.notEqual(first.createCompaction('non-pi'), a)
    await Promise.all([first.closeAll(), second.closeAll()])
    const f = fixture(foreign); await assert.rejects(f.coordinator.run('id', undefined, f.steps), reason('unavailable')); assert.deepEqual(f.log, [])
  })
  await check('instruction normalization precedes coalescing and rejects malformed values without probes or extra execution', async () => {
    const f = fixture(); f.control.compact = deferred()
    const first = f.coordinator.run('opaque:not/a/path', ' keep\n/slash is literal ', f.steps)
    assert.equal(f.coordinator.run('opaque:not/a/path', 'keep\n/slash is literal', f.steps), first)
    for (const invalid of [null, {}, 1, 'x'.repeat(16001), 'bad\0value']) await assert.rejects(f.coordinator.run('opaque:not/a/path', invalid, f.steps), /Invalid compaction/)
    await assert.rejects(f.coordinator.run('opaque:not/a/path', 'different', f.steps), reason('conflict'))
    await tick(); assert.equal(f.log.filter(line => line.startsWith('compact:')).length, 1)
    f.control.compact.resolve(); await first; assert.ok(f.log.includes('compact:keep\n/slash is literal'))
    const g = fixture(); g.control.compact = deferred()
    const empty = g.coordinator.run('id', '  ', g.steps); assert.equal(g.coordinator.run('id', undefined, g.steps), empty); g.control.compact.resolve(); await empty
  })
  await check('every strict initial condition independently denies before block, state reads or compact', async () => {
    const patches: Partial<AgentCompactionFacts>[] = [{ exists: false }, { current: false }, { exited: true }, { closing: true }, { deleting: true }, { recovering: true }, { compacting: true },
      { shuttingDown: true }, { ready: false }, { liveUi: false }, { health: undefined }, { health: 'recovering' }, { health: 'unresponsive' }, { health: 'exited' },
      { running: true }, { stopping: true }, { naming: true }, { hasPendingInteractions: true }, { hasPendingMessages: true }]
    for (const patch of patches) {
      const f = fixture(); Object.assign(f.facts, patch)
      await assert.rejects(f.coordinator.run('id', undefined, f.steps), (error: unknown) => error instanceof AgentCompactionError)
      assert.equal(f.coordinator.has('id'), false); assert.equal(f.log.some(line => ['block', 'state', 'publish', 'wake'].includes(line) || line.startsWith('compact:')), false, JSON.stringify(patch))
    }
  })
  await check('safety/facts/block/read callbacks see the registered Promise before synchronous reentry', async () => {
    for (const phase of ['assertExecution', 'facts', 'block', 'state'] as const) {
      const f = fixture(); let nested: Promise<void> | undefined, entered = false
      const original = f.steps[phase]
      if (phase === 'facts') f.steps.facts = () => { if (!entered) { entered = true; nested = f.coordinator.run('id', 'same', f.steps) } return f.facts }
      else if (phase === 'state') f.steps.state = async () => { if (!entered) { entered = true; nested = f.coordinator.run('id', 'same', f.steps) } return state() }
      else f.steps[phase] = () => { if (!entered) { entered = true; nested = f.coordinator.run('id', 'same', f.steps) }; (original as () => void)() }
      const request = f.coordinator.run('id', 'same', f.steps)
      assert.equal(nested, request, phase); await request
      assert.equal(f.log.filter(line => line.startsWith('compact:')).length, 1)
    }
  })
  await check('block precedes the first state read and post-reservation messages do not invalidate admission', async () => {
    const f = fixture(); f.control.state = deferred()
    const request = f.coordinator.run('id', undefined, f.steps)
    assert.deepEqual(f.log, ['safety', 'block', 'state']); f.facts.hasPendingMessages = true
    // Coalescing is not a new strict admission, even while pending messages exist.
    assert.equal(f.coordinator.run('id', ' ', f.steps), request)
    f.control.state.resolve(state()); await request
    assert.equal(f.log.filter(line => line.startsWith('compact:')).length, 1); assert.equal(f.log.at(-1), 'wake')
  })
  await check('all non-queue admission facts are checked again after the first state await', async () => {
    for (const patch of [{ liveUi: false }, { ready: false }, { health: undefined }, { health: 'recovering' as const }, { stopping: true }, { naming: true }, { running: true }, { hasPendingInteractions: true }, { compacting: true }]) {
      const f = fixture(); f.control.state = deferred(); const request = f.coordinator.run('id', undefined, f.steps)
      Object.assign(f.facts, patch); f.control.state.resolve(state()); await assert.rejects(request)
      assert.equal(f.log.some(line => line.startsWith('compact:')), false, JSON.stringify(patch)); assert.equal(f.log.includes('publish'), false)
    }
  })
  await check('native busy/compacting observations and a missing selected model reject after observation but before execution', async () => {
    for (const patch of [{ busy: true }, { hasModel: false }]) {
      const f = fixture(); f.steps.state = async () => ({ ...state(), ...patch })
      await assert.rejects(f.coordinator.run('id', undefined, f.steps), reason(patch.busy ? 'busy' : 'no-model'))
      assert.equal(f.log.some(line => line.startsWith('compact:')), false); assert.equal(f.log.includes('history'), false)
    }
  })
  await check('final safety callback mutations are captured in a new facts snapshot, never in a prior positive decision', async () => {
    for (const patch of [{ stopping: true }, { liveUi: false }, { health: 'unresponsive' as const }, { hasPendingInteractions: true }, { naming: true }]) {
      const f = fixture(); let calls = 0
      f.steps.assertExecution = () => { if (++calls === 2) Object.assign(f.facts, patch) }
      await assert.rejects(f.coordinator.run('id', undefined, f.steps)); assert.equal(f.log.some(line => line.startsWith('compact:')), false)
    }
  })
  await check('owner/transition invalidation during observation, execution or refresh cannot publish or wake a replacement', async () => {
    for (const phase of ['state', 'compact', 'refresh', 'history'] as const) {
      const f = fixture()
      if (phase === 'state' || phase === 'refresh') f.control[phase] = deferred<State>()
      if (phase === 'compact') f.control.compact = deferred()
      if (phase === 'history') f.control.history = deferred<string[]>()
      const request = f.coordinator.run('id', undefined, f.steps); await tick(); f.control.current = false
      if (phase === 'state' || phase === 'refresh') f.control[phase]!.resolve(state())
      if (phase === 'compact') f.control.compact!.resolve()
      if (phase === 'history') f.control.history!.resolve(['opaque history'])
      await assert.rejects(request, reason('unavailable'))
      assert.equal(f.log.includes('publish'), false, phase); assert.equal(f.log.includes('wake'), false, phase)
    }
  })
  await check('forget/rebind detaches the old flight; late old completion cannot erase or wake the new reservation', async () => {
    const coordinator = new AgentCompaction(), old = fixture(coordinator), fresh = fixture(coordinator)
    old.control.compact = deferred(); fresh.control.compact = deferred()
    const before = coordinator.run('same-id', 'old', old.steps); await tick(); old.control.current = false; coordinator.forget('same-id')
    const next = coordinator.run('same-id', 'new', fresh.steps); await tick()
    old.control.compact.resolve(); await assert.rejects(before, reason('unavailable'))
    assert.equal(coordinator.has('same-id'), true); assert.equal(coordinator.run('same-id', 'new', fresh.steps), next)
    assert.equal(old.log.includes('wake'), false); assert.equal(fresh.log.includes('publish'), false)
    fresh.control.compact.resolve(); await next; assert.equal(coordinator.has('same-id'), false)
  })
  await check('shutdown synchronously prevents new execution and suppresses stale refresh/wake after an in-flight compact', async () => {
    const manager = new AgentManager(), coordinator = manager.createCompaction('non-pi'), f = fixture(coordinator); f.control.compact = deferred()
    const request = coordinator.run('id', undefined, f.steps); await tick(); await manager.closeAll()
    f.control.compact.resolve(); await assert.rejects(request, reason('unavailable'))
    assert.equal(f.log.includes('publish'), false); assert.equal(f.log.includes('wake'), false)
    await assert.rejects(coordinator.run('new-id', undefined, f.steps), reason('unavailable'))
  })
  await check('only native compact is invoked once; failures release their lock and explicit retry never replays automatically', async () => {
    const f = fixture(), error = Error('native failure'); let calls = 0
    f.steps.compact = async () => { calls++; throw error }
    await assert.rejects(f.coordinator.run('id', undefined, f.steps), value => value === error)
    assert.equal(calls, 1); assert.equal(f.coordinator.has('id'), false); assert.equal(f.log.includes('publish'), false)
    f.steps.compact = async () => { calls++ }; await f.coordinator.run('id', undefined, f.steps); assert.equal(calls, 2)
  })
  await check('release errors do not mask a prior failure, and wake reentry cannot have its new reservation deleted', async () => {
    const f = fixture(), error = Error('first failure')
    f.steps.compact = async () => { throw error }; f.steps.wake = () => { throw Error('wake failure') }
    await assert.rejects(f.coordinator.run('id', undefined, f.steps), value => value === error); assert.equal(f.coordinator.has('id'), false)
    const g = fixture(), fresh = fixture(g.coordinator); fresh.control.compact = deferred(); let next: Promise<void> | undefined
    g.steps.wake = () => { next = g.coordinator.run('id', 'new reservation', fresh.steps) }
    await g.coordinator.run('id', undefined, g.steps); assert.equal(g.coordinator.has('id'), true)
    fresh.control.compact.resolve(); await next; assert.equal(g.coordinator.has('id'), false)
  })
  await check('real neutral outbox retains normal/priority/editing/paused work until reservation release and never resumes a paused queue', async () => {
    for (const mode of ['normal', 'pause', 'edit', 'original-pause']) {
      const f = fixture(), sent: string[] = [], queue = new MessageQueue({ state: async () => ({ busy: false, activeRun: false }),
        deliver: async (_id, item, handoff) => { assert.equal(handoff.commit(), true); sent.push(item.text); return { status: 'accepted', disposition: 'handled' } }, changed() {} })
      queue.open('id'); if (mode === 'original-pause') queue.pause('id')
      f.steps.facts = () => ({ ...f.facts, hasPendingMessages: queue.hasPending('id') })
      f.steps.block = () => queue.block('id'); f.steps.wake = () => queue.wake('id'); f.control.state = deferred()
      const request = f.coordinator.run('id', undefined, f.steps)
      if (mode !== 'original-pause') {
        queue.submit('id', { clientId: 'normal', text: 'normal', images: [{ mimeType: 'image/png', data: 'YQ==' }] })
        const priority = queue.submit('id', { clientId: 'priority', text: 'priority', priority: true })
        if (mode === 'pause') queue.pause('id')
        if (mode === 'edit') queue.edit('id', priority.id, 1)
      }
      await tick(); assert.deepEqual(sent, []); f.control.state.resolve(state()); await request; await tick()
      if (mode === 'normal') assert.deepEqual(sent, ['priority', 'normal'])
      else {
        assert.deepEqual(sent, []); assert.equal(queue.snapshot('id').paused, mode !== 'edit')
        if (mode === 'pause') { queue.resume('id'); await tick(); assert.deepEqual(sent, ['priority', 'normal']) }
        if (mode === 'edit') { const first = queue.snapshot('id').items[0]; assert.equal(first.status, 'editing'); queue.finishEditing('id', first.id, first.revision); await tick(); assert.deepEqual(sent, ['priority', 'normal']) }
      }
      queue.closeAll()
    }
  })
  completed = true
  console.log('RESULT PASS', checks, 'Agent compaction workflow checks')
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
