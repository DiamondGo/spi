// Regression coverage for orchestration-layer review findings: failed close/recovery projection and
// queue snapshot version/content consistency. Synthetic in-memory backends only.
import assert from 'node:assert/strict'
import { AgentManager, type AgentManagedOperations } from '../../src/main/agents/agentManager'
import { MessageQueue, type AgentOutboxDelivery, type AgentOutboxSnapshot } from '../../src/main/agents/messageQueue'
import type { AgentBackendBinding, AgentBackendManagement, AgentBackendSessionContext } from '../../src/main/agents/agentBackend'
import { AgentOperationError } from '../../src/shared/agent/types'
import { FixtureAgentBackend, type FixtureAgentSession } from './fixtureAgentBackend'

let checks = 0
async function check(name: string, run: () => void | Promise<void>) { await run(); checks++; console.log('PASS', name) }
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
const empty = Promise.resolve()
const operations = (): AgentManagedOperations => ({
  open: async () => { throw new AgentOperationError('unsupported') }, close: () => empty, closeAndWait: () => empty, shutdown: () => {},
  checkHealth: async () => ({}), recover: async () => ({}), legacyPrompt: () => empty, deliver: async () => ({}), stop: async () => ({}), cancel: async () => ({}),
  submitMessage: async (_id, message) => ({ id: message.clientId }), editPendingMessage() {}, updatePendingMessage() {}, finishEditingMessage() {}, cancelPendingMessage() {}, resumePendingMessages() {},
  renameSession: () => empty, deleteHistory: () => empty, suggestName: async () => 'name', compact: () => empty, answerInteraction: () => empty,
  selectModel: () => empty, setOption: () => empty, setAutomationEnabled() {}
})
/** A fixture backend whose retained-owner management fails on demand. */
class FailingBackend extends FixtureAgentBackend {
  closeFailures = 0
  recoverFailure: 'none' | 'committed' | 'uncommitted' = 'none'
  last?: FixtureAgentSession
  private management(): AgentBackendManagement {
    return {
      checkHealth: async () => ({ status: 'healthy' }),
      rename: async () => {},
      close: async () => { if (this.closeFailures > 0) { this.closeFailures--; throw new Error('native close failed') } },
      recover: async (context: AgentBackendSessionContext, committed: () => void): Promise<AgentBackendBinding> => {
        if (this.recoverFailure === 'uncommitted') { this.recoverFailure = 'none'; throw new AgentOperationError('unavailable') }
        committed()
        if (this.recoverFailure === 'committed') { this.recoverFailure = 'none'; throw new AgentOperationError('unavailable') }
        const session = await this.createSession(context); this.last = session
        return { session, management: this.management() }
      }
    }
  }
  async createBinding(context: AgentBackendSessionContext): Promise<AgentBackendBinding> {
    const session = await this.createSession(context); this.last = session
    return { session, management: this.management() }
  }
}
async function open(id: string) {
  const manager = new AgentManager(), backend = new FailingBackend(), ids = { sessionId: id, agentBackendId: backend.agentBackendId, profileId: 'test-profile' }
  manager.registerBackend(backend, operations())
  await manager.openSession({ identity: ids, cwd: '/synthetic-workspace' })
  await manager.getSessionSnapshot(id) // Leave 'initializing' so resync-required below is attributable to the failure.
  const binding = manager.listSessionBindings()[0], target = { sessionId: id, generation: binding.generation }
  return { manager, backend, target, id }
}
const lease = { assertCurrent() {} }

async function main() {
  await check('a failed close keeps recovery-failed, an open lifecycle and the retry/close controls through later events, and can be retried', async () => {
    const { manager, backend, target, id } = await open('close-failure'); backend.closeFailures = 1
    await assert.rejects(manager.closeSession(id), (error: { code?: string }) => error.code === 'unavailable')
    assert.equal((await manager.checkHealth(target, lease)).mode, 'recovery-failed')
    let snapshot = manager.currentSessionSnapshot(id)
    assert.equal(snapshot.state.lifecycle, 'open', 'a stale closing lifecycle would let clients override recovery-failed')
    assert.equal(snapshot.synchronization.status, 'resync-required'); assert.equal(snapshot.automation.enabled, false)
    // A later backend event must not flip the projection back to closing/recovering.
    const seen: string[] = []; const off = manager.subscribeSession(id, event => { if (event.change.type === 'lifecycle') seen.push(event.change.lifecycle) })
    backend.last!.settle('completed'); await tick(); off()
    snapshot = manager.currentSessionSnapshot(id)
    assert.equal(snapshot.state.lifecycle, 'open'); assert.deepEqual(seen, [])
    assert.equal(manager.isSessionManagedBlocked(id), true)
    await manager.closeSession(id)
    assert.throws(() => manager.currentSessionSnapshot(id), (error: { code?: string }) => error.code === 'unavailable')
    await manager.closeAll()
  })
  await check('a failed committed recovery projects recovery-failed with an open lifecycle; retry publishes a fresh active binding', async () => {
    const { manager, backend, target, id } = await open('recover-failure'); backend.recoverFailure = 'committed'
    await assert.rejects(manager.recover(target, lease), (error: { code?: string }) => error.code === 'unavailable')
    assert.equal((await manager.checkHealth(target, lease)).mode, 'recovery-failed')
    const snapshot = manager.currentSessionSnapshot(id)
    assert.equal(snapshot.state.lifecycle, 'open'); assert.equal(snapshot.synchronization.status, 'resync-required')
    const binding = await manager.recover(target, lease)
    assert.ok(binding.generation > target.generation); assert.equal((await manager.checkHealth({ sessionId: id, generation: binding.generation }, lease)).mode, 'active')
    assert.equal(manager.currentSessionSnapshot(id).state.lifecycle, 'open')
    await manager.closeAll()
  })
  await check('an uncommitted recovery rejection leaves the live owner, mode and projection untouched', async () => {
    const { manager, backend, target, id } = await open('recover-rejected'); backend.recoverFailure = 'uncommitted'
    await assert.rejects(manager.recover(target, lease), (error: { code?: string }) => error.code === 'unavailable')
    assert.equal((await manager.checkHealth(target, lease)).mode, 'active')
    assert.equal(manager.currentSessionSnapshot(id).state.lifecycle, 'open')
    assert.notEqual(manager.currentSessionSnapshot(id).synchronization.status, 'resync-required')
    await manager.closeAll()
  })
  await check('acknowledged delivery publishes the removed item before its async state recheck: equal versions never carry different content', async () => {
    const snapshots: AgentOutboxSnapshot[] = [], recheck = deferred<{ busy: boolean; activeRun: boolean }>()
    let states = 0
    const q = new MessageQueue({
      state: () => ++states === 1 ? Promise.resolve({ busy: false, activeRun: false }) : recheck.promise,
      deliver: async (_id, _item, handoff): Promise<AgentOutboxDelivery> => { assert.equal(handoff.commit(), true); return { status: 'accepted', disposition: 'acknowledged' } },
      changed: snapshot => { snapshots.push(snapshot) }
    })
    q.open('q'); q.submit('q', { clientId: 'one', text: 'one' }); await tick(); await tick()
    assert.equal(states, 2, 'the acknowledged delivery is waiting for its state recheck')
    const live = q.snapshot('q'), published = snapshots.at(-1)!
    assert.deepEqual(live.items, [], 'the accepted item is gone')
    assert.deepEqual(published, live, 'the latest published snapshot already equals the readable one (same version => same content)')
    recheck.resolve({ busy: false, activeRun: false }); await tick()
    // Global invariant over everything published: a version number identifies exactly one content.
    const byVersion = new Map<number, string>()
    for (const snapshot of [...snapshots, q.snapshot('q')]) { const key = JSON.stringify(snapshot), prior = byVersion.get(snapshot.version); assert.ok(prior === undefined || prior === key, 'version ' + snapshot.version + ' mapped to two contents'); byVersion.set(snapshot.version, key) }
    q.closeAll()
  })
  await check('a failed state recheck after acknowledgement publishes the pause with a new version', async () => {
    const snapshots: AgentOutboxSnapshot[] = []; let states = 0
    const q = new MessageQueue({
      state: () => ++states === 1 ? Promise.resolve({ busy: false, activeRun: false }) : Promise.reject(new Error('recheck failed')),
      deliver: async (_id, _item, handoff): Promise<AgentOutboxDelivery> => { handoff.commit(); return { status: 'accepted', disposition: 'acknowledged' } },
      changed: snapshot => { snapshots.push(snapshot) }, failed() {}
    })
    q.open('q'); q.submit('q', { clientId: 'one', text: 'one' }); await tick(); await tick()
    const final = q.snapshot('q'); assert.equal(final.paused, true); assert.equal(snapshots.at(-1)!.version, final.version); assert.deepEqual(snapshots.at(-1), final)
    const byVersion = new Map<number, string>()
    for (const snapshot of snapshots) { const key = JSON.stringify(snapshot), prior = byVersion.get(snapshot.version); assert.ok(prior === undefined || prior === key); byVersion.set(snapshot.version, key) }
    q.closeAll()
  })
  console.log('RESULT PASS', checks, 'orchestration regression checks')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
