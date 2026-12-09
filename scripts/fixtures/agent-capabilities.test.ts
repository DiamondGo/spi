import assert from 'node:assert/strict'
import { AgentManager } from '../../src/main/agents/agentManager'
import { ExecutionGuard } from '../../src/main/agents/executionGuard'
import { inspectExecutionProtection, type AgentCapabilityContext } from '../../src/main/agents/executionCapabilities'
import { fixtureCapabilities } from './fixtureAgentBackend'
import type { AgentCapabilities, AgentExecutionFacts, AgentUnprotectedExecutionAcknowledgement } from '../../src/shared/agent/types'
import type { AgentInteraction } from '../../src/shared/agent/interactions'

const base = (): AgentExecutionFacts => ({ generation: 1, lifecycle: 'open', health: 'healthy', ready: true, liveUi: true, stopping: false, held: false, retired: false, exited: false })
const safetyKeys = ['preExecutionGate', 'gateWhenNotReady', 'gateWithoutLiveUi', 'gateWhileStopped', 'gateDuringTransitions'] as const
function setup() {
  const manager = new AgentManager(), caps = fixtureCapabilities()
  let facts = base()
  const context: AgentCapabilityContext = { agentBackendId: 'not-pi', sessionId: 'opaque:not/a/native/path',
    protection: { scope: 'fixture-gate', hooks: ['tool-call', 'user-bash'], gates: { gateWhenNotReady: 'not-ready', gateWithoutLiveUi: 'no-ui', gateWhileStopped: 'stop', gateDuringTransitions: 'transitions' } }, readCapabilities: () => caps }
  const read = () => facts
  const ack = (): AgentUnprotectedExecutionAcknowledgement => ({ sessionId: context.sessionId, generation: facts.generation, scope: 'unprotected-execution' })
  return { manager, caps, context, read, ack, setFacts: (patch: Partial<AgentExecutionFacts>) => { facts = { ...facts, ...patch } } }
}
type Approval = Extract<AgentInteraction, { kind: 'tool-approval' }>
function approval(): Approval {
  return { id: 'approval-id', kind: 'tool-approval', status: 'pending', title: 'A backend-specific tool request',
    fields: [{ id: 'decision', kind: 'choice', label: 'Action', required: true, choices: [{ id: 'forever', label: 'Always' }, { id: 'once-id', label: 'Run exactly once' }, { id: 'reject', label: 'No' }] }],
    approval: { scope: 'fixture.allow-once', actionFieldId: 'decision', actions: [{ id: 'reject', label: 'No', effect: 'deny-once' }, { id: 'forever', label: 'Always', effect: 'persistent' }, { id: 'once-id', label: 'Run exactly once', effect: 'allow-once' }] } }
}
const expected = { kind: 'submit', values: { decision: 'once-id' } }
const code = (expected: string) => (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === expected
const cleanupWork: Promise<void>[] = []
let checks = 0
function check(name: string, run: () => void) { run(); checks++; console.log('PASS', name) }
check('verified partial scopes and both required hooks allow YOLO without Pi fields, labels, RPC or model probes', () => {
  const f = setup()
  for (const key of safetyKeys) f.caps.safety[key].level = 'partial'
  assert.equal(inspectExecutionProtection(f.context).kind, 'protected')
  assert.equal(f.manager.canEnableYolo(f.context, 'fixture.allow-once').allowed, true)
  assert.deepEqual(f.manager.getAutoToolAnswer(f.read, () => true, f.context, approval()), expected)
  assert.equal(f.manager.canAcceptExecution(() => { throw Error('must not borrow tool lifecycle admission') }, f.context, 'enqueue').allowed, true)
  assert.equal(f.manager.canAcceptExecution(() => undefined, f.context, 'deliver').allowed, true, 'protected backends retain their independent operation policies')
  f.caps.optional.models.level = 'unknown'; f.caps.optional.contextUsage.level = 'unknown'; f.caps.optional.models.evidence = []
  assert.equal(f.manager.canAcceptExecution(f.read, f.context, 'enqueue').allowed, true)
  assert.deepEqual(f.manager.getAutoToolAnswer(f.read, () => true, f.context, approval()), expected)
})
check('each unknown/malformed safety declaration independently rejects tasks and cannot gain consent or YOLO', () => {
  const patches: Array<(caps: AgentCapabilities) => void> = safetyKeys.map(key => caps => { caps.safety[key].level = 'unknown' })
  patches.push(caps => { caps.safety.preExecutionGate.evidence = [] }, caps => { caps.safety.gateWithoutLiveUi.scope = ['different-scope'] },
    caps => { caps.safety.preExecutionGate.hooks = ['future-hook' as 'tool-call'] }, caps => { caps.safety.gateWhileStopped.level = 'future-level' as 'unknown' })
  for (const patch of patches) {
    const f = setup(); patch(f.caps)
    assert.equal(inspectExecutionProtection(f.context).kind, 'unknown')
    for (const phase of ['enqueue', 'deliver'] as const) assert.deepEqual(f.manager.canAcceptExecution(f.read, f.context, phase), { allowed: false, reason: 'unknown-safety' })
    assert.equal(f.manager.canEnableYolo(f.context, 'fixture.allow-once').allowed, false)
    assert.throws(() => f.manager.acknowledgeUnprotectedExecution(f.context, f.read, f.ack()), code('unsupported'))
    assert.equal(f.manager.getAutoToolAnswer(f.read, () => true, f.context, approval()), null)
  }
  const f = setup(); f.context.readCapabilities = () => { throw Error('PRIVATE_CAPABILITY_BODY') }
  assert.deepEqual(f.manager.canAcceptExecution(f.read, f.context, 'enqueue'), { allowed: false, reason: 'unknown-safety' })
  assert.equal(f.manager.getAutoToolAnswer(f.read, () => true, f.context, approval()), null)
})
check('one-shot capability absence/unknown/scope mismatch disables only automation, not independently protected execution/manual feedback', () => {
  for (const level of ['unknown', 'unsupported'] as const) {
    const f = setup(); f.caps.safety.oneShotApproval.level = level
    assert.equal(f.manager.canEnableYolo(f.context, 'fixture.allow-once').allowed, false)
    assert.equal(f.manager.getAutoToolAnswer(f.read, () => true, f.context, approval()), null)
    assert.equal(f.manager.canAcceptExecution(f.read, f.context, 'enqueue').allowed, true)
    assert.equal(f.manager.canAnswerInteraction(f.read).allowed, true)
  }
  const f = setup()
  for (const scope of ['', 'fixture.allow-once.extra', 'fixture']) assert.equal(f.manager.canEnableYolo(f.context, scope).allowed, false)
  f.caps.safety.oneShotApproval.evidence = []
  assert.equal(f.manager.canEnableYolo(f.context, 'fixture.allow-once').allowed, false)
})
check('known absent lifecycle gates or insufficient hook coverage require informed consent and never enable YOLO', () => {
  const patches: Array<(caps: AgentCapabilities) => void> = safetyKeys.map(key => caps => { caps.safety[key].level = 'unsupported'; caps.safety[key].scope = [] })
  patches.push(caps => { caps.safety.preExecutionGate.hooks = ['approval-required'] })
  for (const patch of patches) {
    const f = setup(); patch(f.caps)
    assert.equal(inspectExecutionProtection(f.context).kind, 'unprotected')
    assert.deepEqual(f.manager.canAcceptExecution(f.read, f.context, 'enqueue'), { allowed: false, reason: 'confirmation-required' })
    f.manager.acknowledgeUnprotectedExecution(f.context, f.read, f.ack())
    for (const phase of ['enqueue', 'deliver'] as const) assert.equal(f.manager.canAcceptExecution(f.read, f.context, phase).allowed, true)
    assert.equal(f.manager.canEnableYolo(f.context, 'fixture.allow-once').allowed, false)
    assert.equal(f.manager.getAutoToolAnswer(f.read, () => true, f.context, approval()), null)
  }
})
check('consent is isolated by host/backend/session/generation and safety fingerprint, never a persistent permission', () => {
  const f = setup(); f.caps.safety.preExecutionGate.level = 'unsupported'
  const ack = f.ack(); f.manager.acknowledgeUnprotectedExecution(f.context, f.read, ack); ack.generation = 123
  const allowed = () => f.manager.canAcceptExecution(f.read, f.context, 'enqueue').allowed
  assert.equal(allowed(), true)
  assert.equal(new AgentManager().canAcceptExecution(f.read, f.context, 'enqueue').allowed, false)
  assert.equal(f.manager.canAcceptExecution(f.read, { ...f.context, agentBackendId: 'other-backend' }, 'enqueue').allowed, false)
  assert.equal(f.manager.canAcceptExecution(f.read, { ...f.context, sessionId: 'other-session' }, 'enqueue').allowed, false)
  f.setFacts({ generation: 2 }); assert.equal(allowed(), false)
  f.manager.acknowledgeUnprotectedExecution(f.context, f.read, f.ack()); assert.equal(allowed(), true)
  f.caps.safety.gateWithoutLiveUi.evidence = [{ kind: 'contract-test', reference: 'a different tested contract' }]; assert.equal(allowed(), false)
  f.manager.acknowledgeUnprotectedExecution(f.context, f.read, f.ack())
  f.caps.safety.gateWhileStopped.level = 'unknown'; assert.equal(allowed(), false)
  f.caps.safety.gateWhileStopped.level = 'supported'; assert.equal(allowed(), false, 'return from unknown does not restore the discarded receipt')
  f.manager.acknowledgeUnprotectedExecution(f.context, f.read, f.ack())
  f.caps.safety.preExecutionGate.level = 'supported'; assert.equal(allowed(), true)
  f.caps.safety.preExecutionGate.level = 'unsupported'; assert.equal(allowed(), false, 'a new protection downgrade requires fresh consent')
  f.manager.acknowledgeUnprotectedExecution(f.context, f.read, f.ack()); f.manager.forgetExecutionAcknowledgement('not-pi', f.context.sessionId); assert.equal(allowed(), false)
  f.manager.acknowledgeUnprotectedExecution(f.context, f.read, f.ack()); cleanupWork.push(f.manager.closeAll()); assert.equal(allowed(), false)
})
check('unprotected delivery requires fresh live UI/ready/health/Stop/owner facts, while enqueue does not borrow delivery conditions', () => {
  const f = setup(); f.caps.safety.preExecutionGate.level = 'unsupported'; f.manager.acknowledgeUnprotectedExecution(f.context, f.read, f.ack())
  for (const patch of [{ liveUi: false }, { stopping: true }, { ready: false }, { health: 'unresponsive' as const }, { lifecycle: 'recovering' as const }]) {
    f.setFacts(base()); f.setFacts(patch)
    assert.equal(f.manager.canAcceptExecution(f.read, f.context, 'deliver').allowed, false, JSON.stringify(patch))
    assert.equal(f.manager.canAcceptExecution(f.read, f.context, 'enqueue').allowed, true)
  }
  f.setFacts(base())
  let reads = 0
  assert.equal(f.manager.canAcceptExecution(() => ({ ...f.read(), liveUi: ++reads < 4 }), f.context, 'deliver').allowed, false, 'the final snapshot also rejects no UI')
  for (const patch of [{ retired: true }, { exited: true }, { generation: 0 }]) {
    f.setFacts(base()); f.setFacts(patch)
    assert.equal(f.manager.canAcceptExecution(f.read, f.context, 'deliver').allowed, false)
  }
})
check('Stop completion permits new unprotected delivery/reconfirmation without releasing the old run tool hold', () => {
  const f = setup(), guard = new ExecutionGuard(); guard.open(f.context.sessionId); guard.ready(f.context.sessionId)
  f.caps.safety.preExecutionGate.level = 'unsupported'
  const read = () => ({ ...f.read(), ...guard.state(f.context.sessionId)! })
  f.manager.acknowledgeUnprotectedExecution(f.context, read, f.ack())
  const release = guard.beginStop(f.context.sessionId)
  assert.equal(f.manager.canAcceptExecution(read, f.context, 'deliver').allowed, false)
  assert.throws(() => f.manager.acknowledgeUnprotectedExecution(f.context, read, f.ack()), code('unavailable'))
  guard.begin(f.context.sessionId); release()
  assert.equal(read().stopping, false); assert.equal(read().held, true)
  assert.equal(f.manager.canAcceptExecution(read, f.context, 'deliver').allowed, true, 'a new task must reach the backend before its next agent_start exists')
  assert.equal(f.manager.canExecuteNative(read, { cwd: '/synthetic', tool: 'synthetic', input: {} }).allowed, false)
  assert.equal(f.manager.canAutoAnswerTool(read, () => true).allowed, false)
  f.manager.forgetExecutionAcknowledgement(f.context.agentBackendId, f.context.sessionId)
  assert.doesNotThrow(() => f.manager.acknowledgeUnprotectedExecution(f.context, read, f.ack()))
  assert.equal(f.manager.canAcceptExecution(read, f.context, 'deliver').allowed, true)
  assert.equal(read().held, true, 'neither consent nor delivery admission may release old-run protection')
})
check('bounded consent cache evicts by latest explicit confirmation, not first insertion or ordinary use', () => {
  const f = setup(); f.caps.safety.preExecutionGate.level = 'unsupported'
  const context = (index: number) => ({ ...f.context, sessionId: 'consent-' + index })
  const confirm = (index: number) => f.manager.acknowledgeUnprotectedExecution(context(index), f.read, { ...f.ack(), sessionId: context(index).sessionId })
  const allowed = (index: number) => f.manager.canAcceptExecution(f.read, context(index), 'enqueue').allowed
  for (let i = 0; i < 1024; i++) confirm(i)
  confirm(0); assert.equal(allowed(1), true)
  confirm(1024)
  assert.equal(allowed(0), true); assert.equal(allowed(1), false, 'ordinary use must not extend confirmation cache order'); assert.equal(allowed(1024), true)
})
check('invalid/stale confirmation and reader failures are safe typed errors, not leaked callback text', () => {
  const f = setup(); f.caps.safety.preExecutionGate.level = 'unsupported'
  for (const patch of [{ sessionId: 'wrong' }, { generation: 2 }, { scope: 'other' }]) assert.throws(() => f.manager.acknowledgeUnprotectedExecution(f.context, f.read, { ...f.ack(), ...patch } as AgentUnprotectedExecutionAcknowledgement), code('invalid-request'))
  assert.throws(() => f.manager.acknowledgeUnprotectedExecution(f.context, () => { throw Error('PRIVATE_READER_BODY') }, f.ack()), code('unavailable'))
  let reads = 0
  assert.throws(() => f.manager.acknowledgeUnprotectedExecution(f.context, () => ({ ...f.read(), liveUi: ++reads < 3 }), f.ack()), code('unavailable'))
  assert.equal(f.manager.canAcceptExecution(f.read, f.context, 'enqueue').allowed, false)
})
check('generic auto selection uses exact scope and a unique once action ID, never labels/order/defaults or extra form fields', () => {
  const f = setup(), good = approval()
  const extra = { id: 'feedback', label: 'Feedback', required: false, kind: 'text' as const, multiline: false }
  const cases: AgentInteraction[] = [{ ...good, kind: 'feedback', approval: undefined } as unknown as AgentInteraction,
    { kind: 'feedback', id: 'login', status: 'pending', title: 'Login or plan confirmation', fields: good.fields },
    { ...good, status: 'answered' }, { ...good, deadline: Date.now() - 1 }, { ...good, fields: [...good.fields, extra] },
    { ...good, fields: [{ ...good.fields[0], sensitive: true }] }, { ...good, approval: { ...good.approval, scope: 'fixture.allow-once.extra' } },
    { ...good, approval: { ...good.approval, actions: good.approval.actions.map(action => ({ ...action, effect: action.effect === 'allow-once' ? 'persistent' : action.effect })) } }]
  for (const interaction of cases) assert.equal(f.manager.getAutoToolAnswer(f.read, () => true, f.context, interaction), null)
  assert.equal(f.manager.getAutoToolAnswer(f.read, () => false, f.context, good), null)
  for (const patch of [{ held: true }, { stopping: true }, { liveUi: false }, { ready: false }, { health: 'recovering' as const }]) {
    f.setFacts(base()); f.setFacts(patch); assert.equal(f.manager.getAutoToolAnswer(f.read, () => true, f.context, good), null)
  }
})
check('auto selection repeats capability and action checks after live fact callbacks mutate the request', () => {
  const f = setup(), interaction = approval()
  assert.equal(f.manager.getAutoToolAnswer(() => { f.caps.safety.gateWhileStopped.level = 'unknown'; return f.read() }, () => true, f.context, interaction), null)
  f.caps.safety.gateWhileStopped.level = 'supported'
  assert.equal(f.manager.getAutoToolAnswer(() => { interaction.approval.actions = interaction.approval.actions.map(action => ({ ...action, effect: action.effect === 'allow-once' ? 'persistent' : action.effect })); return f.read() }, () => true, f.context, interaction), null)
  assert.deepEqual(f.manager.getAutoToolAnswer(f.read, () => true, f.context, approval()), expected)
})
void Promise.all(cleanupWork).then(() => console.log('RESULT PASS', checks, 'capability scope/YOLO/informed-consent checks')).catch(error => { console.error(error); process.exitCode = 1 })
