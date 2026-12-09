import assert from 'node:assert/strict'
import { AgentManager } from '../../src/main/agents/agentManager'
import type { AgentCompactionFacts, AgentOperationFacts } from '../../src/main/agents/agentOperationPolicies'

const manager = new AgentManager()
const base = (): AgentCompactionFacts => ({ exists: true, current: true, closing: false, deleting: false, recovering: false, compacting: false,
  exited: false, shuttingDown: false, ready: true, liveUi: true, stopping: false, running: false, naming: false,
  health: 'healthy', hasPendingInteractions: false, hasPendingMessages: false })
let checks = 0
function check(name: string, run: () => void) { run(); checks++; console.log('PASS', name) }
check('submit admits busy/compacting/held work and non-failed health, without borrowing execution or compaction policy', () => {
  for (const patch of [{ running: true }, { compacting: true }, { stopping: true }, { shuttingDown: true }, { naming: true }, { hasPendingMessages: true },
    { health: undefined }, { health: 'recovering' as const }, { health: 'connecting' as const }]) assert.equal(manager.canSubmitMessage({ ...base(), ...patch }).allowed, true)
  for (const patch of [{ exists: false }, { current: false }, { closing: true }, { deleting: true }, { recovering: true }, { ready: false }, { liveUi: false },
    { health: 'unresponsive' as const }, { health: 'exited' as const }]) assert.equal(manager.canSubmitMessage({ ...base(), ...patch }).allowed, false)
})
check('actual queued delivery checks only current owner/existence/non-closing/live UI; queue owns the rest', () => {
  const facts = { ...base(), ready: false, deleting: true, recovering: true, compacting: true, exited: true, shuttingDown: true, stopping: true,
    running: true, naming: true, hasPendingMessages: true, hasPendingInteractions: true, health: 'unresponsive' as const }
  assert.equal(manager.canDeliverQueuedMessage(facts).allowed, true)
  for (const patch of [{ exists: false }, { current: false }, { closing: true }, { liveUi: false }]) assert.equal(manager.canDeliverQueuedMessage({ ...base(), ...patch }).allowed, false)
})
check('new compaction rejects every B.5 initial condition independently, including missing/recovering health and held queue', () => {
  const unavailable: Array<Partial<AgentCompactionFacts>> = [{ exists: false }, { current: false }, { exited: true }, { closing: true }, { deleting: true },
    { recovering: true }, { compacting: true }, { shuttingDown: true }, { ready: false }, { liveUi: false }, { health: undefined },
    { health: 'recovering' }, { health: 'connecting' }, { health: 'unresponsive' }, { health: 'exited' }]
  for (const patch of unavailable) assert.deepEqual(manager.canStartCompaction({ ...base(), ...patch }), { allowed: false, reason: 'unavailable' }, JSON.stringify(patch))
  for (const patch of [{ running: true }, { stopping: true }, { naming: true }, { hasPendingInteractions: true }, { hasPendingMessages: true }]) {
    assert.deepEqual(manager.canStartCompaction({ ...base(), ...patch }), { allowed: false, reason: 'busy' })
  }
  assert.equal(manager.canStartCompaction(base()).allowed, true)
})
check('legacy immediate prompt stays stricter than submit on health/compaction but does not gain backend-only UI/Stop checks', () => {
  const ignored: AgentCompactionFacts = { ...base(), ready: false, liveUi: false, closing: true, stopping: true, shuttingDown: true }
  assert.equal(manager.canSendLegacyPrompt(ignored).allowed, true)
  for (const patch of [{ exists: false }, { current: false }, { compacting: true }, { recovering: true }, { deleting: true }, { health: undefined }, { health: 'recovering' as const }]) {
    assert.equal(manager.canSendLegacyPrompt({ ...base(), ...patch }).allowed, false)
  }
  assert.equal(manager.canSubmitMessage({ ...base(), compacting: true }).allowed, true)
})
check('backend direct handoff adds only its own ready/UI/Stop/shutdown checks before legacy delivery admission', () => {
  for (const patch of [{ exists: false }, { current: false }, { closing: true }, { ready: false }, { liveUi: false }, { stopping: true }, { shuttingDown: true }]) {
    assert.equal(manager.canHandoffBackendMessage({ ...base(), ...patch }).allowed, false)
  }
  assert.equal(manager.canHandoffBackendMessage({ ...base(), health: 'unresponsive', compacting: true }).allowed, true, 'legacy strict delivery remains a separate check')
})
check('model/option changes keep compact/recover admission, not submit/UI/health admission', () => {
  for (const method of ['canSelectModel', 'canSetSessionOption'] as const) {
    for (const patch of [{ exists: false }, { current: false }, { compacting: true }, { recovering: true }]) assert.equal(manager[method]({ ...base(), ...patch }).allowed, false)
    const ignored: AgentCompactionFacts = { ...base(), ready: false, liveUi: false, closing: true, deleting: true, stopping: true, health: 'unresponsive' }
    assert.equal(manager[method](ignored).allowed, true)
  }
})
check('rename and naming preserve different transition/compaction/shutdown rules without extra task probes', () => {
  for (const method of ['canRenameSession', 'canSuggestSessionName'] as const) {
    for (const patch of [{ exists: false }, { current: false }, { recovering: true }, { deleting: true }, { closing: true }]) assert.equal(manager[method]({ ...base(), ...patch }).allowed, false)
    const ignored: AgentCompactionFacts = { ...base(), liveUi: false, ready: false, health: 'unresponsive', running: true, naming: true }
    assert.equal(manager[method](ignored).allowed, true)
  }
  assert.equal(manager.canRenameSession({ ...base(), compacting: true, shuttingDown: true }).allowed, true)
  assert.equal(manager.canSuggestSessionName({ ...base(), compacting: true }).allowed, false)
  assert.equal(manager.canSuggestSessionName({ ...base(), shuttingDown: true }).allowed, false)
})
check('context reads and queue resume remain distinct, including stopped/unready/compacting positive cases', () => {
  for (const patch of [{ exists: false }, { current: false }, { exited: true }, { closing: true }, { recovering: true }]) assert.equal(manager.canGetContextUsage({ ...base(), ...patch }).allowed, false)
  const facts: AgentOperationFacts = { ...base(), ready: false, stopping: true, compacting: true, deleting: true, health: 'unresponsive' }
  assert.equal(manager.canGetContextUsage(facts).allowed, true)
  for (const patch of [{ exists: false }, { current: false }, { recovering: true }, { health: undefined }, { health: 'recovering' as const }]) assert.equal(manager.canResumePendingMessages({ ...base(), ...patch }).allowed, false)
  assert.equal(manager.canResumePendingMessages({ ...facts, health: 'healthy', closing: true }).allowed, true)
})
console.log('RESULT PASS', checks, 'independent operation-policy matrices')
