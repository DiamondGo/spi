import assert from 'node:assert/strict'
import { AgentManager } from '../../src/main/agents/agentManager'
import { InteractionManager, type InteractionClock, type InteractionDependencies } from '../../src/main/agents/interactionManager'
import { validateAgentInteraction, validateAgentInteractionAnswer, type AgentInteraction, type AgentInteractionAnswer } from '../../src/shared/agent/interactions'
import type { AgentExecutionFacts } from '../../src/shared/agent/types'
class Clock implements InteractionClock {
  time = 0; serial = 0; scheduled = 0
  jobs = new Map<number, { at: number; callback(): void }>()
  now() { return this.time }
  schedule(callback: () => void, delay: number) { const id = ++this.serial; this.scheduled++; this.jobs.set(id, { at: this.time + delay, callback }); return () => { this.jobs.delete(id) } }
  advance(ms: number) { this.time += ms; for (;;) { const next = [...this.jobs].find(([, job]) => job.at <= this.time); if (!next) break; this.jobs.delete(next[0]); next[1].callback() } }
}
const form = (id = 'question'): AgentInteraction => ({ id, kind: 'feedback', status: 'pending', title: 'Synthetic form', fields: [
  { id: 'text', label: 'Feedback', kind: 'text', required: true, multiline: true },
  { id: 'choices', label: 'Choices', kind: 'multi-choice', required: true, choices: [{ id: 'first', label: 'One' }, { id: 'second', label: 'Two' }] },
  { id: 'confirmed', label: 'Confirm', kind: 'confirm', required: true }
] })
const answer = (): AgentInteractionAnswer => ({ kind: 'submit', values: { text: 'PRIVATE_USER_ANSWER', choices: ['second'], confirmed: false } })
const code = (value: string) => (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === value
function setup(manager = new AgentManager(), backend = 'fixture') {
  const clock = new Clock(), published: AgentInteraction[] = [], results: Array<{ id: string; resolution: string }> = [], writes: AgentInteractionAnswer[] = []
  const facts: AgentExecutionFacts = { generation: 1, lifecycle: 'open', health: 'healthy', ready: true, liveUi: true, stopping: false, held: false, retired: false, exited: false }
  const owner = { generation: 1, privateLease: 'PRIVATE_OWNER_LEASE' }
  let current: object = owner, automatic: AgentInteractionAnswer | null = null, gate = true, before: (() => void) | undefined, failWrite = false, failPrepare = false, failObserver = false
  const deps: InteractionDependencies<AgentInteraction, AgentInteractionAnswer> = {
    clock, validateRequest: validateAgentInteraction, validateAnswer: validateAgentInteractionAnswer,
    canAnswer: (_id, lease) => manager.canAnswerInteraction(() => lease === current ? facts : undefined).allowed,
    automatic: (_id, request, lease) => request.kind === 'tool-approval' && manager.canAutoAnswerTool(() => lease === current ? facts : undefined, () => automatic !== null).allowed ? automatic : null,
    cancellation: () => ({ kind: 'cancel' }), isCancellation: value => value.kind === 'cancel',
    prepare(_id, _request, value, lease) {
      before?.()
      if (failPrepare) throw Error('PRIVATE_PREPARE_BODY')
      if (lease !== current) return null
      if (value.kind !== 'cancel' && (!gate || !manager.canAnswerInteraction(() => facts).allowed)) return null
      return () => { writes.push(structuredClone(value)); if (failWrite) throw Error('PRIVATE_WRITE_BODY') }
    },
    publish(_id, request) { published.push(request); if (failObserver) throw Error('PRIVATE_OBSERVER_BODY') },
    resolved(_id, _request, result) { results.push(result); if (failObserver) throw Error('PRIVATE_OBSERVER_BODY') }
  }
  const core = manager.createInteractions(backend, deps)
  return { manager, core, deps, facts, owner, clock, published, results, writes,
    gate: (value: boolean) => { gate = value }, before: (value?: () => void) => { before = value },
    auto: (value: AgentInteractionAnswer | null) => { automatic = value }, stale: () => { current = {} },
    fail: (which: 'write' | 'prepare' | 'observer') => { if (which === 'write') failWrite = true; if (which === 'prepare') failPrepare = true; if (which === 'observer') failObserver = true }
  }
}
let checks = 0
async function check(name: string, run: () => void | Promise<void>) { await run(); checks++; console.log('PASS', name) }
async function main() {
  await check('manager owns one arbiter per backend; instances and opaque session IDs do not share state or rollback', async () => {
    const a = new AgentManager(), b = new AgentManager(), f = setup(a), foreign = setup(b)
    assert.equal(a.getInteractions('fixture'), f.core); assert.notEqual(f.core, foreign.core)
    assert.throws(() => setup(a), /duplicate/)
    f.core.receive('opaque:not-a-path', form(), f.owner); foreign.core.receive('opaque:not-a-path', form(), foreign.owner)
    assert.equal(a.discardInteractions('fixture', foreign.core), false)
    assert.equal(a.discardInteractions('fixture', f.core), true); assert.equal(f.core.hasPending('opaque:not-a-path'), false)
    assert.equal(f.core.receive('late', form(), f.owner), false); assert.throws(() => a.getInteractions('fixture'), /Unknown/)
    const replacement = setup(a); await a.closeAll(); assert.equal(replacement.core.receive('late', form()), false)
    assert.equal(foreign.core.hasPending('opaque:not-a-path'), true); await b.closeAll()
  })
  await check('standard combined fields validate before caching/answering; invalid answers retain the same inquiry', () => {
    const f = setup(), bad = form(); bad.fields = [...bad.fields, bad.fields[0]]
    assert.throws(() => f.core.receive('s', bad, f.owner), code('invalid-request')); assert.equal(f.published.length, 0)
    f.core.receive('s', form(), f.owner)
    for (const value of [{ kind: 'submit', values: {} }, { kind: 'submit', values: { text: 'x', choices: ['missing'], confirmed: true } }]) assert.throws(() => f.core.answer('s', 'question', value as AgentInteractionAnswer), code('invalid-request'))
    assert.equal(f.core.hasPending('s'), true); f.core.answer('s', 'question', answer()); assert.equal(f.writes.length, 1)
    assert.throws(() => f.core.answer('s', 'question', answer()), code('conflict'))
  })
  await check('requests/snapshots are copied; owner leases and field values never appear in resolution audit', () => {
    const f = setup(), request = form(); f.core.receive('s', request, f.owner)
    request.title = 'mutated'; f.published[0].title = 'observer mutation'; f.core.pendingRequests('s')[0].title = 'snapshot mutation'
    assert.equal(f.core.pendingRequests('s')[0].title, 'Synthetic form'); f.core.answer('s', 'question', answer())
    assert.deepEqual(f.results, [{ id: 'question', resolution: 'manual' }]); assert.ok(!JSON.stringify(f.results).includes('PRIVATE'))
    assert.ok(!JSON.stringify(f.published).includes('PRIVATE_OWNER_LEASE'))
  })
  await check('no native deadline means no timer; explicit expiry cancels exactly once without a manual answer', () => {
    const f = setup(); f.core.receive('s', form(), f.owner); assert.equal(f.clock.scheduled, 0)
    f.clock.advance(100000); assert.equal(f.core.hasPending('s'), true)
    f.core.receive('s', form('timed'), f.owner, { timeoutMs: 5 }); f.clock.advance(5)
    assert.deepEqual(f.writes, [{ kind: 'cancel' }]); assert.equal(f.results[0].resolution, 'expired')
    assert.throws(() => f.core.answer('s', 'timed', answer()), code('conflict')); f.clock.advance(50); assert.equal(f.writes.length, 1)
    f.core.forget('s'); assert.equal(f.clock.jobs.size, 0)
  })
  await check('temporary gate denial retains original timer/ID and can be retried manually without a second timeout', () => {
    const f = setup(); f.core.receive('s', form(), f.owner, { timeoutMs: 100 }); f.gate(false)
    assert.throws(() => f.core.answer('s', 'question', answer()), code('unavailable')); assert.equal(f.core.hasPending('s'), true)
    assert.equal(f.results.length, 0); assert.equal(f.clock.scheduled, 1)
    f.clock.advance(20); f.gate(true); f.core.answer('s', 'question', answer()); assert.equal(f.clock.jobs.size, 0); assert.equal(f.writes.length, 1)
  })
  await check('Stop denies answers in progress but new ordinary feedback is answerable after completion even while held', () => {
    const f = setup(); f.facts.stopping = true; f.facts.held = true
    f.core.receive('s', form(), f.owner); assert.throws(() => f.core.answer('s', 'question', answer()), code('unavailable'))
    f.core.cancel('s'); f.facts.stopping = false
    f.core.receive('s', form('after-stop'), f.owner); f.core.answer('s', 'after-stop', answer())
    assert.equal(f.writes.at(-1)!.kind, 'submit'); assert.equal(f.facts.held, true)
  })
  await check('automatic and manual contenders share one ID; feedback is never automatically answered and auto eligibility alone can age out', () => {
    const f = setup(), request: AgentInteraction = { id: 'tool', kind: 'tool-approval', status: 'pending', title: 'Synthetic tool',
      fields: [{ id: 'choice', kind: 'choice', label: 'Action', required: true, choices: [{ id: 'once', label: 'Once' }] }],
      approval: { scope: 'fixture.once', actionFieldId: 'choice', actions: [{ id: 'once', label: 'Once', effect: 'allow-once' }] } }
    const once: AgentInteractionAnswer = { kind: 'submit', values: { choice: 'once' } }
    f.core.receive('s', request, f.owner, { automaticForMs: 10 }); f.clock.advance(10); f.auto(once); f.core.refresh()
    assert.equal(f.writes.length, 0); assert.equal(f.clock.scheduled, 0)
    f.core.answer('s', 'tool', once); assert.equal(f.results[0].resolution, 'manual')
    f.core.receive('s', { ...request, id: 'new-tool' }, f.owner, { automaticForMs: 10 }); assert.equal(f.results[1].resolution, 'auto-allow-once')
    assert.equal(f.core.receive('s', { ...request, id: 'new-tool' }, f.owner), false)
    f.core.receive('s', form(), f.owner); assert.equal(f.core.hasPending('s'), true); assert.equal(f.writes.length, 2)
  })
  await check('automatic eligibility expiring during callbacks preserves the pending manual inquiry without consuming its ID', () => {
    const f = setup(); f.core.receive('s', form(), f.owner, { automaticForMs: 5 })
    f.deps.automatic = () => { f.clock.advance(5); return answer() }; f.core.refresh()
    assert.equal(f.writes.length, 0); assert.equal(f.core.hasPending('s'), true); assert.equal(f.results.length, 0)
    f.core.answer('s', 'question', answer()); assert.equal(f.results[0].resolution, 'manual')
    const g = setup(); g.core.receive('s', form(), g.owner, { automaticForMs: 5 })
    g.deps.automatic = () => answer(); g.before(() => g.clock.advance(5)); g.core.refresh()
    assert.equal(g.writes.length, 0); assert.equal(g.core.hasPending('s'), true); assert.equal(g.results.length, 0)
    g.before(); g.core.answer('s', 'question', answer()); assert.equal(g.writes.length, 1)
  })
  await check('preparation reserves one responder and cancellation/expiry/forget can supersede it without ghost cards', () => {
    for (const action of ['nested', 'cancel', 'expire', 'forget', 'shutdown']) {
      const f = setup(); f.core.receive('s', form(), f.owner, { timeoutMs: 5 }); let entered = false
      f.before(() => { if (entered) return; entered = true
        if (action === 'nested') assert.throws(() => f.core.answer('s', 'question', answer()), code('conflict'))
        if (action === 'cancel') f.core.cancel('s')
        if (action === 'expire') f.clock.advance(5)
        if (action === 'forget') f.core.forget('s')
        if (action === 'shutdown') f.core.closeAll()
      })
      if (action === 'nested') f.core.answer('s', 'question', answer()); else assert.throws(() => f.core.answer('s', 'question', answer()))
      assert.equal(f.core.hasPending('s'), false); assert.equal(f.clock.jobs.size, 0)
      assert.equal(f.writes.length, action === 'forget' || action === 'shutdown' ? 0 : 1)
      if (action === 'cancel' || action === 'expire') assert.equal(f.writes[0].kind, 'cancel')
    }
  })
  await check('stale owner lease blocks answers; retirement forgets without writing to a replacement owner', () => {
    const f = setup(); f.core.receive('s', form(), f.owner, { timeoutMs: 50 }); f.stale()
    assert.throws(() => f.core.answer('s', 'question', answer()), code('unavailable')); assert.equal(f.writes.length, 0)
    f.core.forget('s'); assert.equal(f.clock.jobs.size, 0); f.clock.advance(50); assert.equal(f.writes.length, 0)
  })
  await check('uncertain writes and preparation exceptions are consumed once, audit failed without raw errors, never replayed', () => {
    for (const which of ['write', 'prepare'] as const) {
      const f = setup(); f.core.receive('s', form(), f.owner); f.fail(which)
      assert.throws(() => f.core.answer('s', 'question', answer()), code('delivery-uncertain'))
      assert.equal(f.core.hasPending('s'), false); assert.equal(f.results[0].resolution, 'failed'); assert.ok(!JSON.stringify(f.results).includes('PRIVATE'))
      assert.equal(f.core.receive('s', form(), f.owner), false); f.core.refresh(); assert.equal(f.writes.length, which === 'write' ? 1 : 0)
    }
  })
  await check('async functions accidentally supplied as synchronous writers fail conservatively and their rejection is observed', async () => {
    const f = setup(); f.deps.prepare = () => async () => { throw Error('PRIVATE_ASYNC_WRITE_BODY') }
    f.core.receive('s', form(), f.owner)
    assert.throws(() => f.core.answer('s', 'question', answer()), code('delivery-uncertain'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.results[0].resolution, 'failed'); assert.ok(!JSON.stringify(f.results).includes('PRIVATE')); assert.equal(f.core.hasPending('s'), false)
  })
  await check('bounded pending/recent windows cancel overflow once; observers cannot corrupt single consumption or shutdown', async () => {
    const f = setup(); f.fail('observer')
    for (let i = 0; i < 129; i++) f.core.receive('s', form('pending-' + i), f.owner)
    assert.equal(f.core.pendingRequests('s').length, 128); assert.equal(f.results[0].resolution, 'cancelled')
    await f.manager.closeAll(); assert.equal(f.core.hasPending('s'), false); assert.equal(f.core.receive('s', form(), f.owner), false)
    const g = setup()
    for (let i = 0; i < 2049; i++) { g.core.receive('s', form('recent-' + i), g.owner); g.core.answer('s', 'recent-' + i, answer()) }
    assert.equal(g.core.receive('s', form('recent-2048'), g.owner), false); assert.equal(g.core.receive('s', form('recent-0'), g.owner), true)
    await g.manager.closeAll()
  })
  console.log('RESULT PASS', checks, 'transport-neutral interaction arbitration checks')
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
