import assert from 'node:assert/strict'
import { AgentLifecycle, type AgentRecoverySteps, type AgentStopSteps } from '../../src/main/agents/agentLifecycle'
import { AgentManager } from '../../src/main/agents/agentManager'
const deferred = <T = void>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
let checks = 0
async function check(name: string, fn: () => unknown) { await fn(); checks++; console.log('PASS', name) }
function stopSteps(log: string[]): AgentStopSteps<string[]> {
  return { hold: () => { log.push('hold'); return () => { log.push('release') } }, pause: () => { log.push('pause') }, current: () => true,
    clearNativeQueue: async () => { log.push('clear'); return ['returned', 'returned'] }, cancelInteractions: () => { log.push('cancel') }, abort: async () => { log.push('abort') } }
}
async function main() {
  await check('manager owns one isolated lifecycle per backend and supports reference-safe rollback', async () => {
    const a = new AgentManager(), b = new AgentManager(), first = a.createLifecycle('non-pi'), second = a.createLifecycle('other'), foreign = b.createLifecycle('non-pi')
    assert.equal(a.getLifecycle('non-pi'), first); assert.notEqual(first, second); assert.notEqual(first, foreign)
    assert.throws(() => a.createLifecycle('non-pi'), /duplicate/); assert.throws(() => a.createLifecycle('../path'), /Invalid/)
    assert.equal(a.discardLifecycle('non-pi', foreign), false); assert.equal(a.discardLifecycle('non-pi', first), true)
    assert.throws(() => a.getLifecycle('non-pi'), /Unknown/)
    assert.notEqual(a.createLifecycle('non-pi'), first); await Promise.all([a.closeAll(), b.closeAll()])
  })
  await check('health locks register before reentry, preserve receipts, isolate IDs, and release after failure', async () => {
    const lifecycle = new AgentLifecycle(), gate = deferred<object>(), result = {}, id = 'opaque:not/a/file'
    let calls = 0, nested: Promise<object> | undefined
    const first = lifecycle.check(id, () => { calls++; nested = lifecycle.check(id, async () => { throw Error('must not probe twice') }); return gate.promise })
    assert.equal(first, nested); assert.equal(calls, 1)
    assert.equal(await lifecycle.check('other', async () => 3), 3)
    gate.resolve(result); assert.equal(await first, result); assert.equal(lifecycle.checks.size, 0)
    await assert.rejects(lifecycle.check(id, () => { throw Error('synthetic probe failure') }), /probe failure/)
    assert.equal(await lifecycle.check(id, async () => 'recovered'), 'recovered')
  })
  await check('Stop freezes before observers, then clears native queue before interaction cancellation/abort; receipts preserve duplicates', async () => {
    const log: string[] = [], lifecycle = new AgentLifecycle(), steps = stopSteps(log), gate = deferred<string[]>()
    steps.clearNativeQueue = () => { log.push('clear'); return gate.promise }
    const request = lifecycle.stop(steps); assert.deepEqual(log, ['hold', 'pause', 'clear'])
    gate.resolve(['same', 'same']); const result = await request
    assert.deepEqual(log, ['hold', 'pause', 'clear', 'cancel', 'abort', 'release'])
    assert.deepEqual(result, { returnedQueue: ['same', 'same'], acknowledged: true })
  })
  await check('Stop keeps real returned content on abort failure and never invents it on clear failure', async () => {
    const lifecycle = new AgentLifecycle(), steps = stopSteps([])
    steps.abort = async () => { throw Error('unconfirmed cancellation') }
    const result = await lifecycle.stop(steps); assert.equal(result.acknowledged, false); assert.deepEqual(result.returnedQueue, ['returned', 'returned'])
    steps.clearNativeQueue = async () => { throw Error('unsupported clear') }
    assert.equal(Object.hasOwn(await lifecycle.stop(steps), 'returnedQueue'), false)
  })
  await check('replacement/shutdown during Stop cannot cancel new interactions or abort a replacement; release always runs', async () => {
    for (const shutdown of [false, true]) {
      const lifecycle = new AgentLifecycle(), log: string[] = [], gate = deferred<string[]>(), steps = stopSteps(log)
      let current = true; steps.current = () => current; steps.clearNativeQueue = () => gate.promise
      const request = lifecycle.stop(steps); if (shutdown) lifecycle.close(); else current = false
      gate.resolve(['old receipt']); const result = await request
      assert.equal(result.acknowledged, false); assert.deepEqual(result.returnedQueue, ['old receipt']); assert.deepEqual(log, ['hold', 'pause', 'release'])
    }
  })
  await check('observer invalidation before queue clear or after interaction cancellation stops the remaining native writes', async () => {
    for (const phase of ['pause', 'cancel'] as const) {
      const lifecycle = new AgentLifecycle(), log: string[] = [], steps = stopSteps(log); let current = true
      steps.current = () => current
      if (phase === 'pause') steps.pause = () => { log.push('pause'); current = false }
      else steps.cancelInteractions = () => { log.push('cancel'); current = false }
      assert.equal((await lifecycle.stop(steps)).acknowledged, false)
      assert.equal(log.includes('abort'), false); assert.equal(log.includes('clear'), phase === 'cancel'); assert.equal(log.at(-1), 'release')
    }
  })
  await check('recovery is single-flight even during synchronous freeze; replacement waits for writer/output release and explicit retirement', async () => {
    const lifecycle = new AgentLifecycle(), log: string[] = [], gate = deferred(), result = { native: 'opaque' }; let nested: Promise<object> | undefined
    const steps: AgentRecoverySteps<object> = {
      freeze: () => { log.push('freeze'); nested = lifecycle.recover('same-id', steps) }, current: () => true,
      terminate: () => { log.push('terminate'); return gate.promise }, retire: () => { log.push('retire') },
      replace: async () => { log.push('replace'); return result }, failed: () => { log.push('failed') }
    }
    const request = lifecycle.recover('same-id', steps); assert.equal(nested, request); assert.deepEqual(log, ['freeze'])
    await tick(); assert.deepEqual(log, ['freeze', 'terminate']); gate.resolve(); assert.equal(await request, result)
    assert.deepEqual(log, ['freeze', 'terminate', 'retire', 'replace']); assert.equal(lifecycle.recoveries.size, 0)
  })
  await check('failed writer release never retires or replaces it, and failed recovery can be retried explicitly', async () => {
    const lifecycle = new AgentLifecycle(), log: string[] = []
    const steps: AgentRecoverySteps<number> = { freeze: () => { log.push('freeze') }, current: () => true, terminate: async () => { throw Error('writer/output not released') }, retire: () => { log.push('retire') }, replace: async () => { log.push('replace'); return 7 }, failed: () => { log.push('failed') } }
    await assert.rejects(lifecycle.recover('id', steps), /not released/); assert.deepEqual(log, ['freeze', 'failed'])
    steps.terminate = async () => {}; assert.equal(await lifecycle.recover('id', steps), 7)
  })
  await check('shutdown or observer invalidation during recovery release prevents a new writer', async () => {
    for (const phase of ['shutdown', 'retire'] as const) {
      const manager = new AgentManager(), lifecycle = manager.createLifecycle('fixture'), gate = deferred(), log: string[] = []; let current = true
      const steps: AgentRecoverySteps<void> = { freeze() {}, current: () => current, terminate: () => gate.promise,
        retire: () => { log.push('retire'); if (phase === 'retire') current = false }, replace: async () => { log.push('replace') }, failed: () => { log.push('failed') } }
      const request = lifecycle.recover('id', steps); await tick()
      if (phase === 'shutdown') await manager.closeAll()
      gate.resolve(); await assert.rejects(request, (error: unknown) => (error as { code: string }).code === 'unavailable')
      assert.equal(log.includes('replace'), false); assert.equal(log.filter(item => item === 'failed').length, 1)
      await manager.closeAll()
    }
  })
  await check('recovery detaches an old health flight and its late completion cannot erase a new probe lock', async () => {
    const lifecycle = new AgentLifecycle(), old = deferred<number>(), fresh = deferred<number>()
    const oldRequest = lifecycle.check('same', () => old.promise)
    await lifecycle.recover('same', { freeze() {}, current: () => true, terminate: async () => {}, retire() {}, replace: async () => {}, failed() {} })
    const request = lifecycle.check('same', () => fresh.promise)
    assert.notEqual(request, oldRequest); old.resolve(1); await oldRequest
    assert.equal(lifecycle.check('same', async () => 9), request)
    fresh.resolve(2); assert.equal(await request, 2)
  })
  console.log('RESULT PASS', checks, 'Agent lifecycle checks')
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
