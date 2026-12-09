import assert from 'node:assert/strict'
import { AgentManager } from '../../src/main/agents/agentManager'
import { ExecutionGuard } from '../../src/main/agents/executionGuard'
import { YoloAutomation } from '../../src/main/agents/yoloAutomation'
import type { AgentExecutionFacts } from '../../src/shared/agent/types'

const base = (): AgentExecutionFacts => ({ generation: 1, lifecycle: 'open', health: 'healthy', ready: true, liveUi: true, stopping: false, held: false, retired: false, exited: false })
const request = () => ({ cwd: '/synthetic', tool: 'synthetic-tool', input: { command: 'SYNTHETIC_PRIVATE_INPUT' } })
const manager = new AgentManager()
let checks = 0
function check(name: string, run: () => void) { run(); checks++; console.log('PASS', name) }
check('execution facts and automation state are independent, isolated, copied and generation-monotonic', () => {
  const guard = new ExecutionGuard(), automation = new YoloAutomation(), other = new ExecutionGuard()
  const first = guard.open('id'); automation.open('id'); automation.setEnabled('id', true)
  assert.deepEqual(guard.state('id'), { generation: first, ready: false, held: false, stopping: false })
  guard.ready('id'); guard.hold('id'); automation.setEnabled('id', false)
  assert.equal(guard.state('id')!.held, true); assert.equal(guard.state('id')!.ready, true)
  const copied = guard.state('id')!; copied.held = false
  guard.entries()[0][1].ready = false
  assert.equal(guard.state('id')!.held, true); assert.equal(guard.state('id')!.ready, true)
  assert.equal(other.state('id'), undefined)
  guard.close('id'); automation.close('id'); const next = guard.open('id'); automation.open('id')
  assert.ok(next > first); assert.equal(automation.isEnabled('id'), false)
  assert.equal(guard.state('id')!.ready, false); assert.throws(() => automation.setEnabled('id', 'true' as unknown as boolean), /boolean/)
})
check('concurrent Stop references freeze before callbacks and stale completions cannot release a new generation', () => {
  const guard = new ExecutionGuard(); guard.open('id'); guard.ready('id')
  const one = guard.beginStop('id'), two = guard.beginStop('id')
  guard.begin('id'); assert.equal(guard.state('id')!.held, true)
  one(); one(); assert.equal(guard.state('id')!.stopping, true)
  two(); assert.equal(guard.state('id')!.stopping, false); assert.equal(guard.state('id')!.held, true)
  guard.begin('id'); assert.equal(guard.state('id')!.held, false)
  const stale = guard.beginStop('id'); guard.close('id'); guard.open('id'); guard.ready('id')
  const current = guard.beginStop('id'); stale(); assert.equal(guard.state('id')!.stopping, true)
  current(); assert.equal(guard.state('id')!.stopping, false)
})
check('B.2 individual transition/readiness/UI/health/retirement/exit/Stop facts independently deny all three paths', () => {
  const patches: Array<Partial<AgentExecutionFacts>> = [{ lifecycle: 'closing' }, { lifecycle: 'closed' }, { lifecycle: 'deleting' }, { lifecycle: 'recovering' },
    { ready: false }, { liveUi: false }, { health: 'connecting' }, { health: 'recovering' }, { health: 'unresponsive' }, { health: 'exited' },
    { lifecycle: 'future-state' as AgentExecutionFacts['lifecycle'] }, { health: 'future-health' as AgentExecutionFacts['health'] }, { retired: true }, { exited: true }, { stopping: true }, { generation: 0 }]
  for (const patch of patches) {
    const read = () => ({ ...base(), ...patch })
    assert.equal(manager.canExecuteNative(read, request()).allowed, false, JSON.stringify(patch))
    assert.equal(manager.canAnswerInteraction(read).allowed, false, JSON.stringify(patch))
    assert.equal(manager.canAutoAnswerTool(read, () => true).allowed, false, JSON.stringify(patch))
  }
  for (const read of [() => undefined, () => { throw Error('synthetic reader failure') }]) {
    assert.equal(manager.canExecuteNative(read, request()).allowed, false)
    assert.equal(manager.canAnswerInteraction(read).allowed, false)
    assert.equal(manager.canAutoAnswerTool(read, () => true).allowed, false)
  }
})
check('hold after Stop denies execution/automation but permits new manual feedback; YOLO off is not execution deny', () => {
  const held = () => ({ ...base(), held: true })
  assert.equal(manager.canExecuteNative(held, request()).allowed, false)
  assert.equal(manager.canAutoAnswerTool(held, () => true).allowed, false)
  assert.equal(manager.canAnswerInteraction(held).allowed, true)
  assert.equal(manager.canExecuteNative(base, request()).allowed, true)
  assert.equal(manager.canAnswerInteraction(base).allowed, true)
  assert.deepEqual(manager.canAutoAnswerTool(base, () => false), { allowed: false, reason: 'automation-disabled' })
  assert.equal(manager.canAutoAnswerTool(base, () => true).allowed, true)
  const startup = () => ({ ...base(), health: undefined, lifecycle: 'opening' as const })
  assert.equal(manager.canExecuteNative(startup, request()).allowed, true, 'do not borrow compaction\'s strictly-healthy/open-only policy')
  assert.equal(manager.canAnswerInteraction(startup).allowed, true)
})
check('invalid execution input/size/serialization fails closed without retaining private content', () => {
  const circular: Record<string, unknown> = {}; circular.self = circular
  for (const input of [undefined, null, [], 'bad', 1, { huge: 'x'.repeat(1024 * 1024) }, circular, { value: 1n }, { toJSON() { throw Error('PRIVATE_SERIALIZER_FAILURE') } }]) {
    const result = manager.canExecuteNative(base, { ...request(), input })
    assert.equal(result.allowed, false)
    assert.ok(!JSON.stringify(result).includes('PRIVATE'))
  }
  for (const patch of [{ cwd: '' }, { cwd: null }, { tool: '' }, { tool: 1 }]) assert.equal(manager.canExecuteNative(base, { ...request(), ...patch }).allowed, false)
})
check('validation reentry cannot reuse a positive execution decision or cross an owner generation', () => {
  const patches: Array<Partial<AgentExecutionFacts>> = [{ generation: 2 }, { held: true }, { ready: false }, { liveUi: false }, { stopping: true },
    { retired: true }, { exited: true }, { lifecycle: 'closing' }, { lifecycle: 'deleting' }, { lifecycle: 'recovering' }, { health: 'unresponsive' }]
  for (const patch of patches) {
    let state = base()
    const decision = manager.canExecuteNative(() => state, { ...request(), input: { toJSON() { state = { ...state, ...patch }; return { safe: true } } } })
    assert.equal(decision.allowed, false, JSON.stringify(patch))
  }
})
check('manual/automatic decisions re-read owner facts and automation does not survive an off switch', () => {
  let reads = 0
  assert.equal(manager.canAnswerInteraction(() => ({ ...base(), generation: ++reads })).allowed, false)
  reads = 0
  assert.equal(manager.canAutoAnswerTool(() => ({ ...base(), stopping: ++reads > 1 }), () => true).allowed, false)
  let enabled = true; reads = 0
  assert.equal(manager.canAutoAnswerTool(() => { if (++reads === 2) enabled = false; return base() }, () => enabled).allowed, false)
  let state = base()
  assert.equal(manager.canAutoAnswerTool(() => state, () => { state = { ...state, retired: true }; return true }).allowed, false)
  assert.equal(manager.canAutoAnswerTool(base, () => { throw Error('synthetic switch failure') }).allowed, false)
})
console.log('RESULT PASS', checks, 'independent execution/manual/automation safety checks')
