const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), Module = require('node:module'), ts = require('typescript')
const F = require('./fixtures/pi-agent-events.cjs')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-pi-backend-'))), cache = new Map(), instances = [], backends = []
const extension = path.join(tmp, 'bridge.mjs'); fs.writeFileSync(extension, '// synthetic bridge path'); fs.writeFileSync(path.join(tmp, 'piContextProtocol.js'), '// synthetic protocol')
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
let next = {}, checks = 0, completed = false
process.once('beforeExit', () => { if (!completed) { console.error('FAIL Pi backend suite did not reach its completion marker'); process.exitCode = 1 } })
class FakePi {
  constructor(id, cwd, file, _pi, ext, token, _node, runtimeEnvironment) {
    this.runtimeEnvironment = runtimeEnvironment
    this.id = id; this.cwd = cwd; this.extension = ext; this.token = token; this.hasExited = false; this.commands = []; this.wire = []; this.config = next; next = {}
    const sessionFile = file || path.join(tmp, id + '.jsonl'); if (!this.config.initialUndurable) fs.writeFileSync(sessionFile, '{}\n')
    this.state = { isStreaming: false, isCompacting: false, model: { id: 'a', name: 'Synthetic A', provider: 'synthetic', api: 'synthetic-api', reasoning: true, input: ['text', 'image'], baseUrl: 'PRIVATE_PROVIDER_URL' }, thinkingLevel: 'off', sessionFile }
    this.history = F.history.map((message, i) => ({ ...structuredClone(message), timestamp: 100 + i }))
    this.queue = { steering: [], followUp: [] }; this.child = { stdin: { writable: true, write: line => { this.wire.push(JSON.parse(line)); return true } } }
    instances.push(this); queueMicrotask(() => { this.onEvent({ type: 'extension_ui_request', method: 'notify', message: 'spi-session-current:' + token + ':' + JSON.stringify({ cwd: this.cwd, file: this.state.sessionFile, reason: 'startup' }) }); this.onEvent(F.privateNotifications(token)[0]) })
  }
  emit(event) {
    if (event.type === 'agent_start') this.state.isStreaming = true
    if (event.type === 'agent_settled') this.state.isStreaming = false
    if (event.type === 'compaction_start') this.state.isCompacting = true
    if (event.type === 'compaction_end') this.state.isCompacting = false
    this.onEvent(structuredClone(event))
  }
  async readAtBoundary(type, capture) { const data = await this.sendCommand(type); const result = capture(data); this.afterBoundary?.(type); return result }
  async sendCommand(type, fields = {}, timeout) {
    this.commands.push({ type, fields, timeout })
    if (this.hasExited) throw Error('exited')
    if (this.config.unsupported?.includes(type)) throw Error('Unknown command: ' + type + ' PRIVATE_NATIVE_BODY')
    if (type === 'get_state') { const gate = this.stateGate; if (this.stateGateOnce) this.stateGate = undefined; return gate ? gate.promise : structuredClone(this.state) }
    if (type === 'get_messages') return this.historyGate ? this.historyGate.promise : { messages: structuredClone(this.history) }
    if (type === 'get_available_models') return { models: [this.state.model, { ...this.state.model, id: 'b', name: 'Synthetic B' }] }
    if (type === 'get_available_thinking_levels') return { levels: ['off', 'high'] }
    if (type === 'get_commands') return this.commandGate ? this.commandGate.promise : { commands: [{ name: 'fixture', description: 'Synthetic command', source: 'extension' }, { name: 'spi-session-title-bridge', source: 'extension', sourceInfo: { path: this.extension } }] }
    if (type === 'get_session_stats') return this.statsGate ? this.statsGate.promise : { contextUsage: { tokens: 250, contextWindow: 1000, percent: 25 }, PRIVATE_NATIVE_FIELD: 'PRIVATE_NATIVE_BODY' }
    if (type === 'set_model') { this.state.model = { ...this.state.model, id: fields.modelId }; return this.state.model }
    if (type === 'set_thinking_level') { this.state.thinkingLevel = fields.level; return {} }
    if (type === 'prompt' && fields.message.startsWith('/spi-session-title-bridge ')) {
      const request = JSON.parse(fields.message.slice(fields.message.indexOf(' ') + 1))
      this.emit(F.privateNotifications(this.token, request.requestId)[1]); return { disposition: 'handled' }
    }
    if (type === 'prompt' && this.promptTimeout) throw Error('command timeout: prompt')
    if (type === 'prompt' || type === 'follow_up') {
      // Opt-in causal start: no new-run event until the real adapter has attempted a prompt write.
      if (this.config.startOnPrompt) this.emit({ type: 'agent_start' })
      return this.noDisposition ? {} : { disposition: this.disposition || (type === 'follow_up' ? 'queued' : 'started'), PRIVATE_NATIVE_FIELD: 'PRIVATE_NATIVE_BODY' }
    }
    if (type === 'clear_queue') { if (this.clearGate) await this.clearGate.promise; if (this.clearFails) throw Error('PRIVATE_NATIVE_BODY'); return this.queue }
    if (type === 'abort') { if (this.abortFails) throw Error('PRIVATE_NATIVE_BODY'); return {} }
    if (type === 'compact') {
      this.emit({ type: 'compaction_start', reason: 'manual' })
      if (this.compactGate) await this.compactGate.promise
      this.emit({ type: 'compaction_end', reason: 'manual' }); return {}
    }
    return {}
  }
  exit() { if (this.hasExited) return; this.hasExited = true; this.onExit?.(0); if (!this.delayDrain) this.drain() }
  drain() { if (this.drained) return; this.drained = true; this.onDrained?.(); this.drainGate?.resolve() }
  close() { if (!this.delayClose) this.exit() }
  kill() { this.exit() }
  async waitForExit() {
    if (this.drained) return
    if (this.exitTimeout) { this.exitTimeout = false; throw Error('Pi process did not exit or drain output; recovery cancelled') }
    this.drainGate ??= deferred(); await this.drainGate.promise
  }
  async terminate() { this.terminations = (this.terminations ?? 0) + 1; if (this.stopGate) await this.stopGate.promise; this.exit(); await this.waitForExit() }
}
function load(relative) {
  if (cache.has(relative)) return cache.get(relative)
  const original = path.join(root, relative), mod = new Module(path.join(tmp, relative.replaceAll('/', '_') + '.cjs'), module); mod.paths = module.paths
  mod.require = name => name === './piSession' ? { PiSession: FakePi } : name.startsWith('.') ? load(path.relative(root, path.resolve(path.dirname(original), name) + '.ts')) : require(name)
  mod._compile(ts.transpileModule(fs.readFileSync(original, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, original)
  cache.set(relative, mod.exports); return mod.exports
}
const { AgentManager } = load('src/main/agents/agentManager.ts')
const { PiAgentBackend } = load('src/main/agents/backends/pi/piAgentBackend.ts'), { YoloPolicy } = load('src/main/pi/yolo.ts')
const C = load('src/main/agents/backends/pi/conversion.ts'), { PiProjection } = load('src/main/agents/backends/pi/projection.ts')
const errorCode = code => error => error?.code === code
const { PI_EXECUTION_PROTECTION } = load('src/main/agents/backends/pi/capabilities.ts')
const approvalRequest = id => ({ type: 'extension_ui_request', id, method: 'select', title: 'Allow bash? synthetic', options: ['Allow', 'Allow always (this project)', 'Allow always (global)', 'Block'] })
const nativeExecution = (f, id = 'native-check') => f.pi.emit({ type: 'extension_ui_request', id, method: 'select', title: 'spi-permission:' + f.pi.token + ':' + JSON.stringify({ cwd: tmp, tool: 'bash', input: { command: 'synthetic' } }) })
const taskCommands = f => f.pi.commands.filter(command => ['prompt', 'follow_up', 'compact'].includes(command.type))
function traceCompactionAdmission(f) {
  const decisions = [], original = f.backend.manager.canStartCompaction.bind(f.backend.manager)
  f.backend.manager.canStartCompaction = facts => { const decision = original(facts); decisions.push({ facts: { ...facts }, decision }); return decision }
  return decisions
}
async function setup(config = {}) {
  next = config
  const events = [], legacy = [], ui = { live: true }, yolo = new YoloPolicy(() => {})
  const backend = new PiAgentBackend({ manager: config.manager, piPath: process.execPath, extensionPath: extension, yolo, runtimeEnvironment: config.runtimeEnvironment, hasUi: () => ui.live, nodePath: () => null, onNativeEvent: event => legacy.push(event), onNativeClosed() {} }); backends.push(backend)
  const id = 'std-' + instances.length
  const context = { identity: { sessionId: id, agentBackendId: 'pi', profileId: 'default' }, cwd: tmp, emit: event => events.push(event) }
  const session = await backend.createSession(context)
  return { backend, session, pi: instances.at(-1), events, legacy, ui, yolo, id, context }
}
async function check(name, fn) { await fn(); checks++; console.log('PASS', name) }
;(async () => { try {
  await check('Pi definition detection/import is passive; standard and legacy views share one native writer/outbox', async () => {
    const runtimeEnvironment = { home: path.join(tmp, 'home'), agentDirectory: path.join(tmp, 'agent') }
    const f = await setup({ runtimeEnvironment }), count = instances.length
    assert.deepEqual(f.pi.runtimeEnvironment, runtimeEnvironment)
    runtimeEnvironment.home = 'changed-after-construction'; assert.notEqual(f.pi.runtimeEnvironment.home, runtimeEnvironment.home)
    assert.deepEqual(await f.backend.detect(), { status: 'available' }); assert.equal(instances.length, count)
    assert.equal(f.backend.native.size, 1); assert.equal(f.session.identity.sessionId, f.id)
    assert.equal(f.backend.native.backendRuntime(f.id), f.pi)
    assert.equal(f.backend.manager.getCompaction('pi'), f.backend.native.compactions, 'one manager-owned compaction coordinator')
    assert.equal(f.backend.manager.getLifecycle('pi'), f.backend.native.lifecycle, 'one manager-owned lifecycle coordinator')
    assert.equal(f.backend.manager.getOutbox('pi'), f.backend.native.messages, 'one shared neutral outbox, not a facade copy')
    assert.equal(f.backend.manager.getInteractions('pi'), f.backend.native.extensionUi.interactions, 'one manager-owned arbiter, not an adapter-side state machine')
    assert.equal((await f.backend.native.getState(f.id)).model.id, 'a')
    assert.equal(f.backend.native.pendingMessageCount, 0)
    assert.ok(!JSON.stringify(f.events).includes('spi-permission-ready:'))
  })
  await check('missing context protocol is unavailable at detect and rejected before a new native writer starts',async()=>{
    const f=await setup(),protocol=path.join(tmp,'piContextProtocol.js'),bytes=fs.readFileSync(protocol),count=instances.length;fs.unlinkSync(protocol)
    try{assert.equal((await f.backend.detect()).status,'unavailable');await assert.rejects(f.backend.writes.open(tmp),/上下文协议资源缺失/);assert.equal(instances.length,count)}finally{fs.writeFileSync(protocol,bytes)}
  })
  await check('an explicit read republishes an unchanged cancelled context after standard synchronization failed, without retry spin',async()=>{
    const f=await setup(),native=f.backend.native,op='00000000-0000-4000-8000-000000000007',synchronize=f.session.synchronizeContext.bind(f.session);f.pi.state.sessionId='native-publication-retry'
    let fail=true,attempts=0;f.session.synchronizeContext=async()=>{attempts++;if(fail)throw Error('fixture standard context unavailable');return synchronize()}
    const frame=phase=>({type:'spi_context_transition',protocol:1,token:f.pi.token,operationId:op,method:'newSession',phase,outcome:'cancelled',nativeId:f.pi.state.sessionId,file:f.pi.state.sessionFile,cwd:tmp})
    f.pi.onEvent(frame('begin'));f.pi.onEvent({type:'extension_ui_request',id:'publication-retry',method:'select',title:'spi-session-boundary:'+f.pi.token+':'+JSON.stringify({operationId:op,cwd:tmp})});f.pi.onEvent(frame('end'))
    await tick();await tick();assert.equal(native.fileOwners.get(f.id).boundary,true);assert.equal(attempts,1);await tick();assert.equal(attempts,1)
    fail=false;await f.backend.native.getState(f.id);await tick();await tick();assert.equal(native.fileOwners.get(f.id).boundary,false);assert.equal(attempts,2);assert.equal(taskCommands(f).length,0)
  })
  await check('failed backend registration rolls back its outbox/subscription and permits retry in the same manager', async () => {
    class RejectOnceManager extends AgentManager {
      reject = true
      registerBackend(definition, operations) {
        if (this.reject) { this.reject = false; return super.registerBackend({ ...definition, profiles: [] }, operations) }
        return super.registerBackend(definition, operations)
      }
    }
    const manager = new RejectOnceManager(), yolo = new YoloPolicy(() => {}), before = instances.length
    const options = { manager, yolo, piPath: process.execPath, extensionPath: extension, hasUi: () => true, nodePath: () => null, onNativeEvent() {}, onNativeClosed() {} }
    assert.throws(() => new PiAgentBackend(options), /Invalid/)
    assert.equal(manager.hasBackend('pi'), false); assert.throws(() => manager.getCompaction('pi'), /Unknown/); assert.throws(() => manager.getLifecycle('pi'), /Unknown/); assert.throws(() => manager.getOutbox('pi'), /Unknown/); assert.throws(() => manager.getInteractions('pi'), /Unknown/)
    assert.equal(yolo.observers.size, 0); assert.equal(instances.length, before)
    const backend = new PiAgentBackend(options); backends.push(backend)
    await backend.writes.open(tmp); assert.equal(backend.manager.getOutbox('pi'), backend.native.messages)
    assert.equal(instances.length, before + 1)
    assert.equal(manager.discardOutbox('pi', manager.getOutbox('pi')), false, 'registered backend resource is not a rollback candidate')
    assert.equal(manager.discardInteractions('pi', manager.getInteractions('pi')), false, 'registered interaction resource is not a rollback candidate')
    await backend.writes.shutdown(); assert.equal(yolo.observers.size, 0)
  })
  await check('outbox factory failure detaches only the failed native subscription and preserves a preexisting owner', () => {
    const manager = new AgentManager(), yolo = new YoloPolicy(() => {}), before = instances.length
    const original = manager.createOutbox('pi', { state: async () => ({ busy: true, activeRun: true }), deliver: async () => { throw Error('must not deliver') }, changed() {} })
    original.open('sentinel'); original.block('sentinel'); original.submit('sentinel', { clientId: 'keep', text: 'keep original' })
    assert.throws(() => new PiAgentBackend({ manager, yolo, piPath: process.execPath, extensionPath: extension, hasUi: () => true, nodePath: () => null, onNativeEvent() {}, onNativeClosed() {} }), /duplicate/)
    assert.equal(manager.getOutbox('pi'), original); assert.equal(original.snapshot('sentinel').items[0].text, 'keep original')
    assert.throws(() => manager.getInteractions('pi'), /Unknown/, 'this failed attempt must release its new interaction owner')
    assert.equal(yolo.observers.size, 0); assert.equal(instances.length, before); return manager.closeAll()
  })
  await check('interaction factory collision preserves the original arbiter without subscriptions, outbox or a second writer', async () => {
    const manager = new AgentManager(), yolo = new YoloPolicy(() => {}), before = instances.length
    const original = manager.createInteractions('pi', { validateRequest() {}, validateAnswer() {}, canAnswer: () => false, automatic: () => null, cancellation: () => ({ cancelled: true }), isCancellation: () => true, prepare: () => null, publish() {}, resolved() {} })
    original.receive('sentinel', { id: 'keep' })
    assert.throws(() => new PiAgentBackend({ manager, yolo, piPath: process.execPath, extensionPath: extension, hasUi: () => true, nodePath: () => null, onNativeEvent() {}, onNativeClosed() {} }), /duplicate/)
    assert.equal(manager.getInteractions('pi'), original); assert.equal(original.hasPending('sentinel'), true)
    assert.throws(() => manager.getOutbox('pi'), /Unknown/); assert.equal(yolo.observers.size, 0); assert.equal(instances.length, before)
    await manager.closeAll()
  })
  await check('production Pi facade and standard writes traverse one explicitly supplied AgentManager, not another owner', async () => {
    const routes = [], safety = []
    class TracedManager extends AgentManager {
      canExecuteNative(...args) { safety.push('native'); return super.canExecuteNative(...args) }
      canAnswerInteraction(...args) { safety.push('manual'); return super.canAnswerInteraction(...args) }
      canAutoAnswerTool(...args) { safety.push('auto'); return super.canAutoAnswerTool(...args) }
      registerBackend(definition, operations) {
        const traced = Object.fromEntries(Object.entries(operations).map(([name, invoke]) => [name, (...args) => { routes.push(name); return invoke(...args) }]))
        return super.registerBackend(definition, traced)
      }
    }
    const manager = new TracedManager(), f = await setup({ manager }), count = instances.length
    assert.equal(f.backend.manager, manager)
    assert.equal(f.backend.native.constructor.name, 'PiManager')
    assert.equal(routes.filter(name => name === 'open').length, 1)
    assert.equal((await f.backend.writes.open(tmp, f.pi.state.sessionFile)).sessionId, f.id); assert.equal(instances.length, count)
    const before = routes.length; await f.backend.native.getState(f.id); assert.equal(routes.length, before)
    await f.backend.writes.legacyPrompt(f.id, 'legacy immediate', 'normal')
    await f.session.submit({ id: 'standard', text: 'standard immediate', images: [] })
    assert.equal(routes.filter(name => name === 'legacyPrompt').length, 1); assert.equal(routes.filter(name => name === 'deliver').length, 1)
    const models = await f.session.operations.models.list(); await f.session.operations.models.select(models[1].key)
    await f.session.operations.options.set('thinking-level', 'high')
    f.pi.emit({ type: 'extension_ui_request', id: 'managed-input', method: 'input', title: 'Synthetic feedback' })
    await f.session.answer('managed-input', { kind: 'submit', values: { answer: 'manual' } })
    f.backend.writes.setAutomationEnabled(f.id, true)
    f.pi.emit({ type: 'extension_ui_request', id: 'managed-auto', method: 'select', title: 'Allow bash? synthetic', options: ['Allow', 'Allow always (this project)', 'Allow always (global)', 'Block'] })
    assert.equal(f.pi.wire.at(-1).value, 'Allow')
    f.pi.emit({ type: 'extension_ui_request', id: 'managed-native', method: 'select', title: 'spi-permission:' + f.pi.token + ':' + JSON.stringify({ cwd: tmp, tool: 'bash', input: { command: 'synthetic' } }) })
    assert.equal(f.pi.wire.at(-1).value, 'allow')
    assert.deepEqual(new Set(safety), new Set(['native', 'manual', 'auto']))
    for (const name of ['selectModel', 'setOption', 'answerInteraction', 'setAutomationEnabled']) assert.ok(routes.includes(name), name)
    await f.session.cancel(); assert.ok(routes.includes('cancel'))
    await f.session.dispose(); assert.ok(routes.includes('closeAndWait')); assert.equal(f.pi.hasExited, true)
    assert.equal(instances.length, count)
    assert.throws(() => new PiAgentBackend({ manager, piPath: process.execPath, extensionPath: extension, hasUi: () => true, nodePath: () => null, onNativeEvent() {}, onNativeClosed() {} }), /Duplicate/)
    assert.equal(instances.length, count)
  })
  await check('each unknown safety gate rejects all task entry paths with zero execution RPC, but keeps manual feedback/Block and reads', async () => {
    for (const key of ['preExecutionGate', 'gateWhenNotReady', 'gateWithoutLiveUi', 'gateWhileStopped', 'gateDuringTransitions']) {
      const f = await setup(); f.backend.writes.setAutomationEnabled(f.id, true)
      f.backend.capabilities.safety[key].level = 'unknown'
      assert.equal(f.session.capabilities.safety[key].level, 'unknown')
      assert.throws(() => f.backend.writes.setAutomationEnabled(f.id, true), errorCode('unsupported'))
      const before = f.pi.commands.length
      for (const invoke of [() => f.session.submit({ id: 'std', text: 'blocked', images: [] }), () => f.backend.writes.legacyPrompt(f.id, 'blocked', 'normal'),
        () => f.backend.writes.legacyPrompt(f.id, 'blocked', 'follow-up'), () => f.backend.writes.submitMessage(f.id, { clientId: 'queued', text: 'blocked' }),
        () => f.backend.writes.submitMessage(f.id, { clientId: 'priority', text: 'blocked', priority: true }), () => f.backend.writes.compact(f.id), () => f.backend.writes.suggestName(f.id)]) await assert.rejects(invoke(), errorCode('unsupported'))
      assert.equal(f.pi.commands.length, before, key + ': no task or unnecessary read-only probe on initial rejection')
      nativeExecution(f); assert.equal(f.pi.wire.at(-1).value, 'deny')
      f.pi.emit(approvalRequest('manual-tool')); assert.equal(f.pi.wire.filter(event => event.id === 'manual-tool').length, 0)
      await assert.rejects(f.backend.writes.answerInteraction(f.id, 'manual-tool', { value: 'Allow' }))
      assert.equal(f.backend.native.getPendingExtensionUi(f.id).length, 1)
      await f.backend.writes.answerInteraction(f.id, 'manual-tool', { value: 'Block' }); assert.equal(f.pi.wire.at(-1).value, 'Block')
      f.pi.emit({ type: 'extension_ui_request', id: 'feedback', method: 'input', title: 'Login or plan feedback' })
      await f.session.answer('feedback', { kind: 'submit', values: { answer: 'human answer' } }); assert.equal(f.pi.wire.at(-1).value, 'human answer')
      assert.equal((await f.backend.native.getState(f.id)).model.id, 'a'); assert.equal(taskCommands(f).length, 0)
    }
  })
  await check('partial one-shot scopes permit YOLO, while unknown/unsupported/mismatched approval capability disables only auto answers', async () => {
    for (const patch of [{ level: 'unknown' }, { level: 'unsupported' }, { scope: ['unverified-format'] }]) {
      const f = await setup(); assert.equal(f.backend.capabilities.safety.oneShotApproval.level, 'partial')
      f.backend.writes.setAutomationEnabled(f.id, true); Object.assign(f.backend.capabilities.safety.oneShotApproval, patch)
      assert.throws(() => f.backend.writes.setAutomationEnabled(f.id, true), errorCode('unsupported'))
      f.pi.emit(approvalRequest('now-manual')); assert.equal(f.pi.wire.length, 0)
      await f.backend.writes.answerInteraction(f.id, 'now-manual', { value: 'Allow' }); assert.equal(f.pi.wire.at(-1).value, 'Allow')
      nativeExecution(f); assert.equal(f.pi.wire.at(-1).value, 'allow')
      await f.session.submit({ id: 'still-protected', text: 'normal protected task', images: [] }); assert.equal(taskCommands(f).length, 1)
      f.backend.writes.setAutomationEnabled(f.id, false); assert.equal(f.yolo.isEnabled(f.id), false)
    }
  })
  await check('capability downgrade across real priority/compaction/naming/outbox awaits prevents the final execution write', async () => {
    for (const mode of ['priority', 'compact', 'naming', 'outbox']) {
      const f = await setup(), gate = deferred()
      if (mode === 'naming') f.pi.commandGate = gate
      else { f.pi.stateGate = gate; f.pi.stateGateOnce = true }
      const pending = mode === 'priority' ? f.backend.writes.submitMessage(f.id, { clientId: 'priority', text: 'blocked', priority: true }) :
        mode === 'compact' ? f.backend.writes.compact(f.id) : mode === 'naming' ? f.backend.writes.suggestName(f.id) : f.backend.writes.submitMessage(f.id, { clientId: 'outbox', text: 'stay pending' })
      await tick(); f.backend.capabilities.safety.gateWithoutLiveUi.level = 'unknown'
      gate.resolve(mode === 'naming' ? { commands: [{ name: 'spi-session-title-bridge', source: 'extension', sourceInfo: { path: f.pi.extension } }] } : structuredClone(f.pi.state))
      if (mode === 'outbox') {
        await pending; await tick(); const snapshot = f.backend.native.getPendingMessages(f.id)
        assert.equal(snapshot.paused, true); assert.equal(snapshot.items[0].status, 'pending'); assert.equal(snapshot.items[0].error, undefined)
        f.backend.capabilities.safety.gateWithoutLiveUi.level = 'partial'; await tick(); assert.equal(snapshot.items.length, 1)
      } else await assert.rejects(pending, errorCode('unsupported'))
      assert.equal(taskCommands(f).length, 0, mode)
    }
  })
  await check('capability downgrade in final UI callbacks keeps the tool inquiry pending and denies a native Allow', async () => {
    const f = await setup(); f.backend.writes.setAutomationEnabled(f.id, true); let reads = 0
    Object.defineProperty(f.ui, 'live', { configurable: true, get() { if (++reads >= 3) f.backend.capabilities.safety.preExecutionGate.level = 'unknown'; return true } })
    f.pi.emit(approvalRequest('late-capability'))
    assert.equal(f.pi.wire.length, 0); assert.equal(f.backend.native.getPendingExtensionUi(f.id).length, 1)
    Object.defineProperty(f.ui, 'live', { value: true, writable: true, configurable: true })
    await assert.rejects(f.backend.writes.answerInteraction(f.id, 'late-capability', { value: 'Allow' }))
    f.backend.capabilities.safety.preExecutionGate.level = 'partial'
    await f.backend.writes.answerInteraction(f.id, 'late-capability', { value: 'Allow' }); assert.equal(f.pi.wire.at(-1).value, 'Allow')
    reads = 0
    Object.defineProperty(f.ui, 'live', { configurable: true, get() { if (++reads === 2) f.backend.capabilities.safety.preExecutionGate.level = 'unknown'; return true } })
    nativeExecution(f, 'late-native'); assert.equal(f.pi.wire.at(-1).value, 'deny')
  })
  await check('known unprotected Pi tasks require trusted nonpersistent host consent; no UI/Stop still deny and close discards consent', async () => {
    const f = await setup(), owner = f.backend.native
    f.backend.capabilities.safety.preExecutionGate.level = 'unsupported'
    await assert.rejects(f.session.submit({ id: 'unconfirmed', text: 'blocked', images: [] }), errorCode('unavailable'))
    assert.equal(taskCommands(f).length, 0)
    const context = { agentBackendId: 'pi', sessionId: f.id, protection: PI_EXECUTION_PROTECTION, readCapabilities: () => f.backend.capabilities }
    const read = () => owner.executionFacts(f.id, { runtime: f.pi, generation: f.yolo.execution.state(f.id)?.generation })
    f.backend.manager.acknowledgeUnprotectedExecution(context, read, { sessionId: f.id, generation: f.yolo.execution.state(f.id).generation, scope: 'unprotected-execution' })
    assert.throws(() => f.backend.writes.setAutomationEnabled(f.id, true), errorCode('unsupported'))
    await f.session.submit({ id: 'confirmed', text: 'explicitly confirmed task', images: [] }); assert.equal(taskCommands(f).length, 1)
    f.ui.live = false
    await assert.rejects(f.backend.writes.legacyPrompt(f.id, 'no UI', 'normal'), errorCode('unavailable'))
    nativeExecution(f); assert.equal(f.pi.wire.at(-1).value, 'deny'); assert.equal(taskCommands(f).length, 1)
    f.ui.live = true
    const cancelled = await f.session.cancel(); assert.equal(cancelled.status, 'requested', 'cancel ACK is never confirmed task stop')
    assert.equal(read().held, true)
    nativeExecution(f, 'old-held-run'); assert.equal(f.pi.wire.at(-1).value, 'deny')
    f.pi.config.startOnPrompt = true
    await f.backend.writes.legacyPrompt(f.id, 'explicit new task after Stop', 'normal'); assert.equal(taskCommands(f).length, 2)
    assert.equal(read().held, false, 'new-run event follows the successful prompt, never unblocks its admission beforehand')
    const remembered = read(); assert.equal(f.backend.manager.canAcceptExecution(() => remembered, context, 'enqueue').allowed, true)
    await f.backend.writes.close(f.id)
    assert.equal(f.backend.manager.canAcceptExecution(() => remembered, context, 'enqueue').allowed, false, 'even a synthetic old healthy snapshot cannot reuse a closed owner receipt')
  })
  await check('unprotected tasks resume after Stop completes, with no synthetic start before prompt/queue/compact/naming admission', async () => {
    for (const mode of ['standard', 'legacy', 'priority', 'outbox', 'compact', 'naming']) {
      const f = await setup({ startOnPrompt: true }), owner = f.backend.native
      f.backend.capabilities.safety.preExecutionGate.level = 'unsupported'
      const context = { agentBackendId: 'pi', sessionId: f.id, protection: PI_EXECUTION_PROTECTION, readCapabilities: () => f.backend.capabilities }
      const read = () => owner.executionFacts(f.id, { runtime: f.pi, generation: f.yolo.execution.state(f.id)?.generation })
      const confirm = () => f.backend.manager.acknowledgeUnprotectedExecution(context, read, { sessionId: f.id, generation: read().generation, scope: 'unprotected-execution' })
      confirm(); f.pi.clearGate = deferred()
      const stopping = f.session.cancel(); await tick()
      assert.equal(read().stopping, true)
      for (const invoke of [() => f.backend.writes.legacyPrompt(f.id, 'not during Stop', 'normal'), () => f.backend.writes.compact(f.id), () => f.backend.writes.suggestName(f.id)]) await assert.rejects(invoke(), errorCode('unavailable'))
      assert.throws(confirm, errorCode('unavailable')); assert.equal(taskCommands(f).length, 0)
      f.pi.clearGate.resolve(); await stopping
      assert.equal(read().stopping, false); assert.equal(read().held, true)
      nativeExecution(f, 'old-run-stays-held'); assert.equal(f.pi.wire.at(-1).value, 'deny')
      confirm(); assert.equal(read().held, true, 'explicit confirmation does not release the old run')
      if (mode === 'standard') await f.session.submit({ id: 'next', text: 'next task', images: [] })
      if (mode === 'legacy') await f.backend.writes.legacyPrompt(f.id, 'next task', 'normal')
      if (mode === 'priority') await f.backend.writes.submitMessage(f.id, { clientId: 'next', text: 'next task', priority: true })
      if (mode === 'outbox') { await f.backend.writes.submitMessage(f.id, { clientId: 'next', text: 'next task' }); await tick() }
      if (mode === 'compact') await f.backend.writes.compact(f.id)
      if (mode === 'naming') await f.backend.writes.suggestName(f.id)
      assert.equal(taskCommands(f).length, 1, mode + ': new work must reach the backend without a preceding agent_start')
      assert.equal(read().held, mode === 'compact' || mode === 'naming', mode + ': only an actual prompt starts a new run')
    }
  })
  await check('private native model selections are distinct from descriptor keys and malformed input only rejects promises', async () => {
    const f = await setup(), models = await f.session.operations.models.list(), operations = f.backend.manager.getBackendOperations('pi')
    const count = () => f.pi.commands.filter(command => command.type === 'set_model').length
    const invalid = error => error?.code === 'invalid-request' && !error.message.includes('PRIVATE_SELECTION')
    const assertRejectedPromise = async invoke => {
      let pending
      assert.doesNotThrow(() => { pending = invoke() })
      assert.ok(pending instanceof Promise)
      await assert.rejects(pending, invalid)
    }
    const before = count()
    for (const nativeSelection of [models[1].key, 'PRIVATE_SELECTION', 'null', '{}', '0', 'true', '[]', '["synthetic"]', '["synthetic","b","extra"]', '[{},"b"]', '["synthetic",null]', undefined, null, 1n, Symbol('selection'), { toString: () => '["synthetic","b"]' }]) {
      await assertRejectedPromise(() => operations.selectModel(f.id, nativeSelection))
    }
    assert.equal(count(), before, 'bad private selections cannot issue model changes')
    await f.session.operations.models.select(models[1].key)
    assert.deepEqual(f.pi.commands.filter(command => command.type === 'set_model').at(-1).fields, { provider: 'synthetic', modelId: 'b' })
    await f.backend.writes.selectModel(f.id, JSON.stringify(['synthetic', 'a']))
    assert.equal(f.pi.state.model.id, 'a'); assert.equal(count(), before + 2)
  })
  await check('managed Pi retains legacy prompt vs enqueue admission and same-instruction compaction coalescing', async () => {
    const f = await setup(); f.pi.compactGate = deferred()
    const first = f.backend.writes.compact(f.id, 'keep'), second = f.backend.writes.compact(f.id, 'keep')
    assert.equal(first, second)
    const standard = f.session.operations.compaction.compact('keep'); await tick()
    assert.equal(f.pi.commands.filter(command => command.type === 'compact').length, 1)
    await f.backend.writes.submitMessage(f.id, { clientId: 'held', text: 'queue during compact' })
    const prompts = f.pi.commands.filter(command => command.type === 'prompt').length
    await assert.rejects(f.backend.writes.legacyPrompt(f.id, 'never deliver', 'normal'))
    assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, prompts)
    assert.equal(f.backend.native.getPendingMessages(f.id).items.length, 1)
    await assert.rejects(f.backend.writes.compact(f.id, 'different'), /different instructions/)
    f.pi.compactGate.resolve(); await Promise.all([first, standard]); await tick()
    assert.equal(f.pi.commands.filter(command => command.type === 'compact').length, 1)
  })
  await check('all eleven operation policies use the one production manager without native command/probe abstractions', async () => {
    const manager = new AgentManager(), seen = new Set()
    const names = ['canSubmitMessage', 'canDeliverQueuedMessage', 'canStartCompaction', 'canSendLegacyPrompt', 'canHandoffBackendMessage', 'canSelectModel',
      'canSetSessionOption', 'canRenameSession', 'canSuggestSessionName', 'canGetContextUsage', 'canResumePendingMessages']
    for (const name of names) { const invoke = manager[name].bind(manager); manager[name] = facts => { seen.add(name); return invoke(facts) } }
    const f = await setup({ manager })
    await f.backend.writes.submitMessage(f.id, { clientId: 'ordinary', text: 'queued' }); await tick()
    await f.backend.writes.legacyPrompt(f.id, 'legacy', 'normal')
    await f.session.submit({ id: 'standard', text: 'backend', images: [] })
    await f.backend.writes.selectModel(f.id, JSON.stringify(['synthetic', 'b'])); await f.backend.writes.setOption(f.id, 'thinking-level', 'high')
    await f.backend.writes.renameSession(f.id, 'native title'); await f.backend.writes.suggestName(f.id, 'en')
    await f.backend.native.getContextUsage(f.id); await f.backend.writes.compact(f.id)
    f.backend.writes.resumePendingMessages(f.id); await tick()
    assert.deepEqual(seen, new Set(names)); assert.equal(f.backend.native.backendRuntime(f.id), f.pi)
  })
  await check('new compaction denies each B.5 fact before probes or execution, including paused/editing work', async () => {
    const patches = [
      f => { f.owner.sessions.delete(f.id); return () => f.owner.sessions.set(f.id, f.pi) },
      f => { f.pi.hasExited = true }, f => f.owner.closing.add(f.id), f => f.owner.deleting.add(f.id), f => f.owner.recovering.set(f.id, Promise.resolve()),
      f => { f.owner.shuttingDown = true }, f => { f.yolo.execution.sessions.get(f.id).ready = false }, f => { f.ui.live = false },
      ...['unresponsive', 'recovering', 'exited', undefined].map(status => f => status === undefined ? f.owner.health.delete(f.id) : f.owner.health.set(f.id, { status })),
      f => f.owner.running.add(f.id), f => f.yolo.beginStop(f.id), f => f.owner.naming.set(f.id, Promise.resolve('synthetic')),
      f => f.pi.emit({ type: 'extension_ui_request', id: 'pending', method: 'input', title: 'feedback' }),
      ...[false, true].map(editing => f => { f.owner.messages.block(f.id); const item = f.owner.messages.submit(f.id, { clientId: 'held', text: 'keep' }); f.owner.messages.pause(f.id); if (editing) f.owner.messages.edit(f.id, item.id, 1) })
    ]
    for (const patch of patches) {
      const f = await setup(); f.owner = f.backend.native; const restore = patch(f)
      const before = f.pi.commands.length
      await assert.rejects(f.backend.writes.compact(f.id))
      assert.equal(f.pi.commands.length, before, 'initial rejection must not send even get_state')
      if (typeof restore === 'function') restore()
      f.pi.hasExited = false
    }
    for (const patch of [{ isStreaming: true }, { isCompacting: true }, { model: undefined }]) {
      const f = await setup(); Object.assign(f.pi.state, patch); const before = f.pi.commands.length
      await assert.rejects(f.backend.writes.compact(f.id))
      assert.deepEqual(f.pi.commands.slice(before).map(command => command.type), ['get_state'], 'native state rejection reads only; no compact or prompt')
    }
  })
  await check('healthy observed native compaction is busy, not unavailable, with or without an active run', async () => {
    for (const reason of ['threshold', 'overflow', 'manual', undefined]) for (const running of [false, true]) {
      const f = await setup(), decisions = traceCompactionAdmission(f)
      if (running) f.pi.emit({ type: 'agent_start' })
      f.pi.emit({ type: 'compaction_start', ...(reason ? { reason } : {}) })
      const before = f.pi.commands.length
      await assert.rejects(f.backend.writes.compact(f.id), error => /Wait for the session.*finish before compacting/.test(error.message) && !/check or recover/.test(error.message))
      assert.deepEqual(decisions.at(-1).decision, { allowed: false, reason: 'busy' })
      assert.equal(decisions.at(-1).facts.compacting, false); assert.equal(decisions.at(-1).facts.running, true)
      assert.equal(f.pi.commands.length, before, 'known native busy must not probe or execute')
    }
  })
  await check('native compaction observed during the state await still rejects as busy before compact execution', async () => {
    const f = await setup(), decisions = traceCompactionAdmission(f), gate = deferred()
    f.pi.stateGate = gate; f.pi.stateGateOnce = true
    const before = f.pi.commands.length, request = f.backend.writes.compact(f.id)
    f.pi.emit({ type: 'compaction_start', reason: 'threshold' })
    gate.resolve({ ...structuredClone(f.pi.state), isCompacting: false })
    await assert.rejects(request, /Wait for the session.*finish before compacting/)
    assert.equal(decisions[0].decision.allowed, true)
    assert.deepEqual(decisions.at(-1).decision, { allowed: false, reason: 'busy' })
    assert.deepEqual(f.pi.commands.slice(before).map(command => command.type), ['get_state'])
  })
  await check('native busy observations do not hide unavailable lifecycle, health, readiness or UI failures', async () => {
    const patches = [f => f.owner.health.delete(f.id), ...['unresponsive', 'recovering', 'exited'].map(status => f => f.owner.health.set(f.id, { status })),
      f => { f.ui.live = false }, f => { f.yolo.execution.sessions.get(f.id).ready = false },
      f => f.owner.closing.add(f.id), f => f.owner.deleting.add(f.id), f => f.owner.recovering.set(f.id, Promise.resolve()), f => { f.owner.shuttingDown = true }]
    for (const patch of patches) {
      const f = await setup(), decisions = traceCompactionAdmission(f); f.owner = f.backend.native
      f.pi.emit({ type: 'compaction_start', reason: 'threshold' }); patch(f)
      const before = f.pi.commands.length
      await assert.rejects(f.backend.writes.compact(f.id), error => (error.code === 'unavailable' || /unavailable|not available/i.test(error.message)) && !/Wait for the session/.test(error.message))
      if (decisions.length) assert.deepEqual(decisions.at(-1).decision, { allowed: false, reason: 'unavailable' })
      assert.equal(f.pi.commands.length, before)
    }
  })
  await check('optional operation gates reject independently without RPC and retain permissive legacy positive cases', async () => {
    const operations = [
      ['setModel', 'set_model', [['compactions', 'map'], ['recovering', 'map']], f => f.backend.writes.selectModel(f.id, JSON.stringify(['synthetic', 'b']))],
      ['setOption', 'set_thinking_level', [['compactions', 'map'], ['recovering', 'map']], f => f.backend.writes.setOption(f.id, 'thinking-level', 'high')],
      ['rename', 'set_session_name', [['recovering', 'map'], ['deleting', 'set'], ['closing', 'set']], f => f.backend.writes.renameSession(f.id, 'synthetic')],
      ['name', 'prompt', [['compactions', 'map'], ['recovering', 'map'], ['deleting', 'set'], ['closing', 'set'], ['shuttingDown', 'flag']], f => f.backend.writes.suggestName(f.id, 'en')],
      ['context', 'get_session_stats', [['recovering', 'map'], ['closing', 'set'], ['exited', 'native']], f => f.backend.native.getContextUsage(f.id)],
      ['resume', 'prompt', [['recovering', 'map'], ['unresponsive', 'health'], ['recovering', 'health'], ['missing', 'health']], f => Promise.resolve().then(() => f.backend.writes.resumePendingMessages(f.id))]
    ]
    for (const [label, rpc, patches, invoke] of operations) {
      for (const [key, kind] of patches) {
        const f = await setup(), owner = f.backend.native
        let compaction
        if (key === 'compactions') { f.pi.compactGate = deferred(); compaction = owner.compactSession(f.id); await tick() }
        else if (kind === 'map') owner[key].set(f.id, Promise.resolve())
        else if (kind === 'set') owner[key].add(f.id)
        else if (kind === 'flag') owner[key] = true
        else if (kind === 'native') f.pi.hasExited = true
        else if (key === 'missing') owner.health.delete(f.id)
        else owner.health.set(f.id, { status: key })
        const before = f.pi.commands.length
        await assert.rejects(invoke(f)); assert.equal(f.pi.commands.length, before, label + ' must reject before ' + rpc)
        f.pi.hasExited = false
        if (compaction) { f.pi.compactGate.resolve(); await compaction }
      }
    }
    const f = await setup(); f.ui.live = false; f.yolo.execution.sessions.get(f.id).ready = false; f.backend.native.health.set(f.id, { status: 'unresponsive' })
    await f.backend.writes.selectModel(f.id, JSON.stringify(['synthetic', 'b'])); await f.backend.writes.setOption(f.id, 'thinking-level', 'high'); await f.backend.writes.renameSession(f.id, 'still allowed')
    assert.deepEqual(f.pi.commands.slice(-3).map(command => command.type), ['set_model', 'set_thinking_level', 'set_session_name'])
  })
  await check('priority submission rechecks owner/readiness/UI/health/transitions after its state await', async () => {
    const patches = [f => { f.ui.live = false }, f => f.owner.closing.add(f.id), f => f.owner.deleting.add(f.id), f => f.owner.recovering.set(f.id, Promise.resolve()),
      f => f.owner.health.set(f.id, { status: 'unresponsive' }), f => { f.yolo.execution.sessions.get(f.id).ready = false },
      f => { f.yolo.open(f.id); f.yolo.ready(f.id) }]
    for (const patch of patches) {
      const f = await setup(); f.owner = f.backend.native; f.pi.stateGate = deferred()
      const submitting = f.backend.writes.submitMessage(f.id, { clientId: 'priority', text: 'never send', priority: true }); await tick()
      patch(f); f.pi.stateGate.resolve(structuredClone(f.pi.state)); await assert.rejects(submitting)
      assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 0)
      assert.equal(f.backend.native.getPendingMessages(f.id).items.length, 0)
    }
  })
  await check('priority preserves same-run native auto-compaction steering but cannot overtake manual reservation', async () => {
    const f = await setup(); f.pi.stateGate = deferred(); f.pi.compactGate = deferred()
    const submitting = f.backend.writes.submitMessage(f.id, { clientId: 'priority', text: 'after compact', priority: true }); await tick()
    const compacting = f.backend.writes.compact(f.id); await tick()
    f.pi.stateGate.resolve(structuredClone(f.pi.state)); await submitting; await tick()
    assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 0); assert.equal(f.backend.native.getPendingMessages(f.id).items.length, 1)
    f.pi.compactGate.resolve(); await compacting; await tick(); assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 1)
    for (const reason of ['threshold', 'overflow']) for (const late of [false, true]) {
      const g = await setup(), stateGate = deferred(); g.pi.stateGate = stateGate; g.pi.stateGateOnce = true
      g.pi.emit({ type: 'agent_start' }); g.pi.disposition = 'queued'
      const streaming = structuredClone(g.pi.state)
      if (!late) g.pi.emit({ type: 'compaction_start', reason })
      const sending = g.backend.writes.submitMessage(g.id, { clientId: 'auto', text: 'steer this run', priority: true }); await tick()
      if (late) g.pi.emit({ type: 'compaction_start', reason })
      stateGate.resolve(late ? streaming : structuredClone(g.pi.state)); const receipt = await sending; await tick()
      assert.equal(receipt.id, 'auto'); assert.equal(g.backend.native.getPendingMessages(g.id).items.length, 0)
      const prompts = g.pi.commands.filter(command => command.type === 'prompt')
      assert.equal(prompts.length, 1); assert.equal(prompts[0].fields.streamingBehavior, 'steer')
      g.pi.emit({ type: 'compaction_end', reason }); g.pi.emit({ type: 'agent_settled' }); await tick()
      assert.equal(g.pi.commands.filter(command => command.type === 'prompt').length, 1, 'native queued ACK is not replayed by GUI queue')
    }
  })
  await check('a peer whose file ownership cannot be confirmed is named in the history-operation refusal', async () => {
    const f = await setup(), gate = deferred(); gate.promise.catch(() => {}); gate.reject(Error('command timeout: get_state')); f.pi.stateGate = gate
    const blocked = error => error.name === 'AgentOperationError' && error.code === 'unavailable' && error.blockedBy === f.id
    await assert.rejects(f.backend.native.withFileOwner(path.join(tmp, 'unrelated.jsonl'), async () => {}), blocked)
    await assert.rejects(f.backend.ownerForReference({ agentBackendId: 'pi', profileId: 'default', locator: path.join(tmp, 'unrelated.jsonl') }), blocked)
    f.pi.stateGate = undefined; assert.equal(await f.backend.native.withFileOwner(path.join(tmp, 'unrelated.jsonl'), async id => id), undefined)
  })
  await check('a priority steer whose write outcome is unknown reports delivery-uncertain and is never queued for replay', async () => {
    const f = await setup(); f.pi.emit({ type: 'agent_start' }); f.pi.promptTimeout = true
    await assert.rejects(f.backend.writes.submitMessage(f.id, { clientId: 'maybe-sent', text: 'steer once', priority: true }), errorCode('delivery-uncertain'))
    assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 1)
    assert.equal(f.backend.native.getPendingMessages(f.id).items.length, 0)
  })
  await check('active native auto-compaction can steer without its event, while manual/unknown compaction stays queued', async () => {
    const f = await setup(); f.pi.emit({ type: 'agent_start' }); f.pi.state.isCompacting = true; f.pi.disposition = 'queued'
    await f.backend.writes.submitMessage(f.id, { clientId: 'snapshot-auto', text: 'same run', priority: true })
    assert.equal(f.pi.commands.filter(command => command.type === 'prompt').at(-1).fields.streamingBehavior, 'steer')
    assert.equal(f.backend.native.getPendingMessages(f.id).items.length, 0)
    for (const reason of ['manual', undefined]) {
      const g = await setup(); g.pi.emit({ type: 'compaction_start', ...(reason ? { reason } : {}) })
      await g.backend.writes.submitMessage(g.id, { clientId: 'held-native', text: 'wait safely', priority: true }); await tick()
      assert.equal(g.pi.commands.filter(command => command.type === 'prompt').length, 0)
      assert.equal(g.backend.native.getPendingMessages(g.id).items.length, 1)
      g.pi.emit({ type: 'compaction_end', reason }); await tick()
      const sent = g.pi.commands.filter(command => command.type === 'prompt')
      assert.equal(sent.length, 1); assert.equal(sent[0].fields.streamingBehavior, undefined)
    }
  })
  await check('an authoritative non-compacting health snapshot repairs a missed end without replaying paused work', async () => {
    const f = await setup(), owner = f.backend.native
    f.pi.emit({ type: 'compaction_start', reason: 'threshold' }); f.pi.state.isCompacting = false
    const before = f.pi.commands.length
    await f.backend.writes.checkHealth(f.id)
    assert.equal(owner.observedCompactions.has(f.id), false)
    assert.deepEqual(f.pi.commands.slice(before).map(command => command.type), ['get_state'])
    await f.backend.writes.submitMessage(f.id, { clientId: 'after-missed-end', text: 'priority restored', priority: true })
    assert.equal(f.pi.commands.filter(command => command.type === 'prompt').at(-1).fields.streamingBehavior, 'steer')
    const g = await setup(), paused = g.backend.native
    g.pi.emit({ type: 'compaction_start', reason: 'threshold' })
    paused.messages.submit(g.id, { clientId: 'paused', text: 'do not resume' }); paused.messages.pause(g.id)
    g.pi.state.isCompacting = false; await g.backend.writes.checkHealth(g.id); await tick()
    assert.equal(paused.observedCompactions.has(g.id), false)
    assert.equal(g.backend.native.getPendingMessages(g.id).paused, true)
    assert.equal(g.pi.commands.filter(command => command.type === 'prompt').length, 0)
  })
  await check('unknown/stale/retired probes cannot clear compaction and publish observers cannot lose a new start', async () => {
    for (const mode of ['unknown', 'compacting', 'new-event', 'generation', 'runtime']) {
      const f = await setup(), owner = f.backend.native
      f.pi.emit({ type: 'compaction_start', reason: 'threshold' })
      const snapshot = { ...structuredClone(f.pi.state), isCompacting: false }
      if (mode === 'unknown') delete snapshot.isCompacting
      if (mode === 'compacting') snapshot.isCompacting = true
      const gate = deferred(); f.pi.stateGate = gate; f.pi.stateGateOnce = true
      const check = f.backend.writes.checkHealth(f.id); await tick()
      if (mode === 'new-event') f.pi.emit({ type: 'compaction_start', reason: 'manual' })
      if (mode === 'generation') { f.yolo.open(f.id); f.yolo.ready(f.id); owner.observedCompactions.set(f.id, 'manual') }
      if (mode === 'runtime') { owner.sessions.set(f.id, { hasExited: false, child: { stdin: { writable: true } } }); owner.observedCompactions.set(f.id, 'manual') }
      gate.resolve(snapshot); await check
      assert.equal(owner.observedCompactions.has(f.id), true, mode)
      owner.sessions.set(f.id, f.pi)
    }
    const g = await setup(), owner = g.backend.native
    g.pi.emit({ type: 'compaction_start', reason: 'threshold' }); g.pi.state.isCompacting = false
    const publish = owner.emitEvent; let renewed = false
    owner.emitEvent = event => {
      if (!renewed && event.event.type === 'spi_session_health' && event.event.state) {
        renewed = true; assert.equal(owner.observedCompactions.has(g.id), false)
        g.pi.emit({ type: 'compaction_start', reason: 'overflow' })
      }
      publish(event)
    }
    await g.backend.writes.checkHealth(g.id)
    assert.equal(renewed, true); assert.equal(owner.observedCompactions.get(g.id), 'automatic')
  })
  await check('queued handoff rechecks live UI and the original queue after the UI callback re-enters', async () => {
    const patches = [f => { f.uiValue = false }, f => f.owner.messages.pause(f.id), f => f.owner.messages.freeze(f.id),
      f => f.owner.messages.close(f.id), f => { f.yolo.open(f.id); f.yolo.ready(f.id) }]
    for (const patch of patches) {
      const f = await setup(); f.owner = f.backend.native; f.uiValue = true; let reads = 0
      Object.defineProperty(f.ui, 'live', { get() { if (++reads === 3) patch(f); return f.uiValue } })
      const before = f.pi.commands.length
      await f.backend.writes.submitMessage(f.id, { clientId: 'ordinary', text: 'do not hand off' }); await tick()
      assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 0)
      assert.deepEqual(f.pi.commands.slice(before).map(command => command.type), ['get_state'], 'known pre-write rejection must not trigger a health probe')
      if (f.owner.messages.hasSession(f.id)) {
        const snapshot = f.backend.native.getPendingMessages(f.id)
        assert.equal(snapshot.items.length, 1); assert.equal(snapshot.items[0].status, 'pending'); assert.equal(snapshot.items[0].error, undefined); assert.equal(snapshot.paused, true)
      }
    }
  })
  await check('queue-owned busy/settled rejection during deliver does not force Resume, but explicit pause still does', async () => {
    for (const action of ['busy', 'settled', 'pause']) {
      const f = await setup(), owner = f.backend.native; let reads = 0
      Object.defineProperty(f.ui, 'live', { get() {
        if (++reads === 3) {
          if (action === 'busy') f.pi.emit({ type: 'agent_start' })
          else if (action === 'settled') f.pi.emit({ type: 'agent_settled' })
          else owner.messages.pause(f.id)
        }
        return true
      } })
      await f.backend.writes.submitMessage(f.id, { clientId: 'queued', text: 'follow queue state' }); await tick()
      assert.equal(f.backend.native.getPendingMessages(f.id).paused, action === 'pause', action)
      if (action === 'busy') {
        assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 0)
        f.pi.emit({ type: 'agent_settled' }); await tick()
      }
      assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, action === 'pause' ? 0 : 1, action)
      if (action === 'pause') { f.backend.writes.resumePendingMessages(f.id); await tick(); assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 1) }
    }
  })
  await check('naming/context/compaction reads reject replacement generations without prompts or stale refresh/wake', async () => {
    const f = await setup(); f.pi.commandGate = deferred()
    const naming = f.backend.writes.suggestName(f.id, 'en'); await tick()
    f.yolo.open(f.id); f.yolo.ready(f.id)
    f.pi.commandGate.resolve({ commands: [{ name: 'spi-session-title-bridge', sourceInfo: { path: extension } }] })
    await assert.rejects(naming); assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 0)
    const g = await setup(); g.pi.statsGate = deferred()
    const a = g.backend.native.getContextUsage(g.id), b = g.backend.native.getContextUsage(g.id); assert.equal(a, b)
    g.yolo.open(g.id); g.yolo.ready(g.id); g.pi.statsGate.resolve({ contextUsage: { tokens: 1, contextWindow: 10 } })
    await assert.rejects(a)
    const c = await setup(); c.pi.historyGate = deferred()
    const compact = c.backend.writes.compact(c.id); await tick()
    await c.backend.writes.submitMessage(c.id, { clientId: 'preserved', text: 'do not wake old generation' })
    c.yolo.open(c.id); c.yolo.ready(c.id); c.pi.historyGate.resolve({ messages: c.pi.history })
    await assert.rejects(compact); await tick()
    assert.ok(!c.legacy.some(event => event.event.type === 'spi_session_compacted'))
    assert.equal(c.pi.commands.filter(command => command.type === 'prompt').length, 0)
    assert.equal(c.backend.native.getPendingMessages(c.id).items.length, 1)
  })
  await check('normal/steer/follow-up carry actual native ACKs and images without a second GUI queue', async () => {
    const f = await setup(), message = { id: 'm', text: 'Synthetic message', images: [{ mimeType: 'image/png', data: 'AQID' }] }
    assert.deepEqual(await f.session.submit(message), { disposition: 'started' })
    assert.deepEqual(taskCommands(f).at(-1).fields.images, [{ type: 'image', mimeType: 'image/png', data: 'AQID' }])
    f.pi.disposition = 'queued'; assert.equal((await f.session.operations.steering.submit(message)).disposition, 'queued')
    assert.equal(taskCommands(f).at(-1).fields.streamingBehavior, 'steer')
    await f.session.operations.followUp.submit(message); assert.equal(taskCommands(f).at(-1).type, 'follow_up')
    f.pi.disposition = 'handled'; assert.equal((await f.session.submit(message)).disposition, 'handled')
    f.pi.noDisposition = true; const before = f.pi.commands.filter(command => command.type === 'prompt').length
    await assert.rejects(f.session.submit(message), errorCode('delivery-uncertain'))
    assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, before + 1)
    assert.equal(f.backend.native.pendingMessageCount, 0)
  })
  await check('private controls never project; notify keeps level, ignored UI stays ignored and unknown diagnostics are bounded', async () => {
    const f = await setup(), start = f.events.length
    F.privateNotifications(f.pi.token).forEach(event => f.pi.emit(event))
    F.nonBlockingUi.forEach(event => f.pi.emit(event))
    f.pi.emit({ type: 'extension_ui_request', method: 'notify', message: 'spi-title-result:wrong-token:PRIVATE_NATIVE_BODY' })
    f.pi.emit({ type: 'extension_ui_request', method: 'custom', title: 'PRIVATE_NATIVE_BODY' })
    for (let i = 0; i < 10; i++) f.pi.emit({ type: 'unknown-' + i, raw: 'PRIVATE_NATIVE_BODY' })
    const changes = f.events.slice(start).map(event => event.change)
    assert.equal(changes.filter(change => change.type === 'notification').length, 1)
    assert.equal(changes.find(change => change.type === 'notification').notification.level, 'warning')
    assert.equal(changes.filter(change => change.type === 'diagnostic').length, 2)
    assert.ok(!JSON.stringify(changes).includes('PRIVATE_NATIVE_BODY'))
    assert.ok(f.legacy.some(event => event.event.type === 'unknown-0'), 'old raw compatibility remains private to the old view')
  })
  await check('four native inquiries use stable option IDs; feedback is not approval; actual owner arbitrates once', async () => {
    const f = await setup()
    for (const event of F.interactions) f.pi.emit(event)
    const snapshot = await f.session.getSnapshot()
    assert.deepEqual(snapshot.interactions.map(item => item.fields[0].kind), ['choice', 'confirm', 'text', 'text'])
    await f.session.answer('fixture-select', { kind: 'submit', values: { answer: 'option:1' } })
    assert.equal(f.pi.wire.at(-1).value, '第二🙂')
    await f.session.answer('fixture-confirm', { kind: 'submit', values: { answer: false } }); assert.equal(f.pi.wire.at(-1).confirmed, false)
    await f.session.answer('fixture-input', { kind: 'submit', values: { answer: 'Synthetic input' } })
    await f.session.answer('fixture-editor', { kind: 'cancel' }); assert.equal(f.pi.wire.at(-1).cancelled, true)
    await assert.rejects(f.session.answer('fixture-select', { kind: 'submit', values: { answer: 'option:0' } }), errorCode('conflict'))
    const approval = { type: 'extension_ui_request', id: 'approval', method: 'select', title: 'Allow bash? synthetic', options: ['Allow', 'Allow always (this project)', 'Allow always (global)', 'Block'] }
    assert.equal(C.piInteraction(approval).kind, 'tool-approval')
    assert.equal(C.piInteraction({ ...approval, timeout: 'invalid' }).kind, 'feedback')
    assert.equal(C.piInteraction({ ...approval, options: ['Allow', 'Block'] }).kind, 'feedback')
    assert.deepEqual(C.piAnswer(C.piInteraction(approval), { kind: 'submit', values: { answer: 'option:0' } }), { value: 'Allow' })
    const manual = f.events.filter(e => e.change.type === 'interaction-result').map(e => e.change.result)
    assert.deepEqual(manual.map(r => r.resolution), ['manual', 'manual', 'manual', 'cancelled'])
    assert.ok(!JSON.stringify(manual).includes('Synthetic input'), 'audit never contains field answers')
    f.backend.writes.setAutomationEnabled(f.id, true)
    f.pi.emit(approvalRequest('auto-audit'))
    const automatic = f.events.find(e => e.change.type === 'interaction-result' && e.change.result.id === 'auto-audit')?.change.result
    assert.equal(automatic?.resolution, 'auto-allow-once'); assert.equal(automatic.toolName, 'bash'); assert.ok(automatic.approvalScope)
    assert.equal(f.pi.wire.filter(w => w.id === 'auto-audit' && w.value === 'Allow').length, 1)
    assert.ok(!(await f.session.getSnapshot()).interactions.some(i => i.id === 'auto-audit'), 'completed audit must not become a pending request')
  })
  await check('approval display association uses exact active calls and survives completion without guessing parallel names', () => {
    const changes = [], projection = new PiProjection('approval-position', change => changes.push(change))
    const start = (id, command) => projection.receive({ type: 'tool_execution_start', toolCallId: id, toolName: 'bash', args: { command } })
    const result = (id, title) => projection.receive({ type: 'spi_extension_ui_result', id, adapter: 'permission-modes', tool: 'bash', resolution: 'auto-allow', displayKey: load('src/main/agents/backends/pi/approvals.ts').approvalDisplayKey(title) })
    start('first', 'printf FIRST'); start('second', 'printf SECOND')
    result('parallel-exact', 'Allow bash? "printf SECOND"')
    assert.equal(changes.at(-1).result.toolCallId, 'second')
    result('parallel-unknown', 'Allow bash? unfamiliar')
    assert.equal(changes.at(-1).result.toolCallId, undefined, 'do not attach by repeated tool name or last start')
    projection.receive({ type: 'extension_ui_request', id: 'manual', method: 'select', title: 'Allow bash? "printf FIRST"', options: ['Allow', 'Allow always (this project)', 'Allow always (global)', 'Block'] })
    assert.equal(projection.interactions.get('manual').toolCallId, 'first')
    for (const id of ['first', 'second']) projection.receive({ type: 'tool_execution_end', toolCallId: id, toolName: 'bash', result: { content: [] }, isError: false })
    projection.receive({ type: 'spi_extension_ui_result', id: 'manual', resolution: 'manual' })
    assert.equal(changes.find(change => change.type === 'interaction-result' && change.result.id === 'manual').result.toolCallId, 'first')
    result('after-tools', 'Allow bash? "printf SECOND"')
    assert.equal(changes.at(-1).result.toolCallId, undefined, 'completed calls cannot capture an unrelated request')
    start('single', 'printf SINGLE'); result('single-auto', undefined)
    assert.equal(changes.at(-1).result.toolCallId, 'single')
    projection.resetContext(); result('after-reset', undefined)
    assert.equal(changes.at(-1).result.toolCallId, undefined)
  })
  await check('first same-path durable file publishes an identity without an explicit snapshot or second writer', async () => {
    const f=await setup({initialUndurable:true}),writers=instances.length,file=f.pi.state.sessionFile
    assert.equal(f.session.identity.reference,undefined)
    fs.writeFileSync(file,'{}\n');f.pi.emit({type:'agent_settled'})
    for(let i=0;i<10&&!f.events.some(e=>e.change.type==='identity'&&e.change.identity.reference);i++)await tick()
    const identity=f.events.find(e=>e.change.type==='identity'&&e.change.identity.reference)?.change.identity
    assert.equal(identity?.reference.locator,file);assert.equal(instances.length,writers)
  })
  await check('native queue snapshots are observations, cancellation returns only actual text even when abort fails', async () => {
    const f = await setup()
    assert.equal((await f.session.getSnapshot()).state.nativeQueue, undefined, 'legacy synthetic [] must not become authoritative')
    f.pi.queue = { steering: ['same', 'same'], followUp: ['later'] }; f.pi.emit({ type: 'queue_update', ...f.pi.queue })
    assert.deepEqual((await f.session.getSnapshot()).state.nativeQueue.items.map(item => item.kind), ['steer', 'steer', 'follow-up'])
    f.pi.abortFails = true
    const result = await f.session.cancel()
    assert.equal(result.status, 'unconfirmed'); assert.equal(result.returnedMessages.length, 3)
    assert.ok(result.returnedMessages.every(item => !Object.hasOwn(item, 'images')))
    assert.deepEqual(f.pi.commands.slice(-2).map(command => command.type), ['clear_queue', 'abort'])
    assert.equal(Object.hasOwn(await f.session.getSnapshot(), 'returnedMessages'), false)
    f.pi.clearFails = true; assert.equal((await f.session.cancel()).returnedMessages, undefined)
  })
  await check('live UI/Stop/private execution guards remain on the same Pi owner with YOLO off or on', async () => {
    const f = await setup(), bridge = () => f.pi.emit({ type: 'extension_ui_request', id: 'native', method: 'select', title: 'spi-permission:' + f.pi.token + ':' + JSON.stringify({ cwd: tmp, tool: 'bash', input: { command: 'synthetic' } }) })
    bridge(); assert.equal(f.pi.wire.at(-1).value, 'allow')
    f.ui.live = false; f.yolo.setEnabled(f.id, true); bridge(); assert.equal(f.pi.wire.at(-1).value, 'deny')
    const before = f.pi.commands.length
    await assert.rejects(f.session.submit({ id: 'no-ui', text: 'Never deliver', images: [] })); assert.equal(f.pi.commands.length, before)
    f.ui.live = true; await f.session.cancel(); bridge(); assert.equal(f.pi.wire.at(-1).value, 'deny')
    f.pi.emit({ type: 'extension_ui_request', id: 'after-stop', method: 'input', title: 'Ordinary new feedback' })
    await f.session.answer('after-stop', { kind: 'submit', values: { answer: 'Still manual' } }); assert.equal(f.pi.wire.at(-1).value, 'Still manual')
  })
  await check('optional command failures are typed unsupported without disabling core or leaking native responses', async () => {
    const f = await setup({ unsupported: ['get_available_models'] })
    assert.equal(f.session.capabilities.optional.models.level, 'unsupported')
    await assert.rejects(f.session.operations.models.list(), error => error.code === 'unsupported' && !error.message.includes('PRIVATE'))
    assert.equal((await f.session.submit({ id: 'core', text: 'Core stays usable', images: [] })).disposition, 'started')
    const g = await setup(), models = await g.session.operations.models.list()
    assert.ok(models.every(model => Object.keys(model).every(key => ['key', 'label'].includes(key))))
    assert.ok(!JSON.stringify(models).includes('PRIVATE_PROVIDER_URL'))
    await g.session.operations.models.select(models[1].key); assert.equal(g.pi.state.model.id, 'b')
    await g.session.operations.options.set('thinking-level', 'high'); assert.equal(g.pi.state.thinkingLevel, 'high')
    assert.equal((await g.session.operations.contextUsage.get()).percent, 25)
    const commands = await g.session.operations.commands.list(); assert.equal(commands.length, 1)
    g.pi.disposition = 'handled'; await g.session.operations.commands.invoke(commands[0].id, 'arguments')
    assert.equal(taskCommands(g).at(-1).fields.message, '/fixture arguments')
    assert.equal(await g.session.operations.naming.suggest('zh'), 'Synthetic title')
  })
  await check('native manual compaction keeps its lock, options and history replacement; it is never a prompt', async () => {
    const f = await setup(), models = await f.session.operations.models.list(); f.pi.compactGate = deferred()
    const compact = f.session.operations.compaction.compact('Keep synthetic decisions'); await tick()
    assert.ok(f.pi.commands.some(command => command.type === 'compact' && command.fields.customInstructions === 'Keep synthetic decisions'))
    assert.equal((await f.session.getSnapshot()).state.compaction.status, 'compacting')
    const before = f.pi.commands.filter(command => command.type === 'set_model').length
    await assert.rejects(f.session.operations.models.select(models[1].key))
    assert.equal(f.pi.commands.filter(command => command.type === 'set_model').length, before)
    f.pi.compactGate.resolve(); await compact
    const snapshot = await f.session.getSnapshot()
    assert.equal(snapshot.state.compaction.status, 'idle'); assert.equal(snapshot.state.options[0].editable, true)
    assert.ok(f.events.some(event => event.change.type === 'history' && event.change.operation === 'replace'))
    assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 0)
  })
  await check('concurrent same-context snapshot requests share one immutable response boundary', async () => {
    const f = await setup(); f.pi.historyGate = deferred()
    const before = f.pi.commands.filter(command => command.type === 'get_messages').length
    const a = f.session.getSnapshot(), b = f.session.getSnapshot(); assert.equal(a, b)
    await tick(); assert.equal(f.pi.commands.filter(command => command.type === 'get_messages').length, before + 1)
    f.pi.historyGate.resolve({ messages: f.pi.history }); assert.deepEqual(await a, await b)
  })
  await check('snapshot response boundary keeps concurrent notifications/current output without replaying writes', async () => {
    const f = await setup(); f.pi.historyGate = deferred()
    const reading = f.session.getSnapshot(); await tick()
    f.pi.emit(F.nonBlockingUi[0]); f.pi.historyGate.resolve({ messages: f.pi.history })
    const first = await reading
    assert.ok(first.messages.length > 0)
    assert.ok(f.events.some(event => event.change.type === 'notification'))
    assert.equal(f.pi.commands.filter(command => command.type === 'prompt').length, 0)
    const g = await setup()
    g.pi.emit({ type: 'agent_start' }); g.pi.emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 999 } })
    g.pi.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'keep live partial' } })
    const reads = g.pi.commands.filter(command => command.type === 'get_messages').length
    const live = await g.session.getSnapshot()
    assert.equal(live.messages.at(-1).blocks[0].text, 'keep live partial')
    assert.equal(live.messages.at(-1).complete, false)
    assert.equal(g.pi.commands.filter(command => command.type === 'get_messages').length, reads + 1)
    const id = live.messages.at(-1).id
    g.pi.afterBoundary = type => { if (type === 'get_messages') g.pi.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + after frame' } }) }
    const bounded = await g.session.getSnapshot()
    assert.equal(bounded.messages.at(-1).id, id)
    assert.equal(bounded.messages.at(-1).blocks[0].text, 'keep live partial')
    assert.ok(g.events.at(-1).sequence > bounded.sequence)
    g.pi.afterBoundary = undefined
    g.pi.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + still live' } })
    assert.ok(g.events.some(event => event.change.type === 'block' && event.change.operation === 'append' && event.change.text === ' + still live'))
  })
  await check('completed messages during a delayed history read survive, while ambiguous committed overlap requires read resync', async () => {
    const f = await setup(); f.pi.historyGate = deferred()
    const reading = f.session.getSnapshot(); await tick()
    const fresh = { role: 'assistant', timestamp: 9999, content: [{ type: 'text', text: 'completed during read' }], stopReason: 'stop' }
    f.pi.emit({ type: 'message_start', message: { ...fresh, content: [] } }); f.pi.emit({ type: 'message_end', message: fresh })
    f.pi.historyGate.resolve({ messages: f.pi.history }); const snapshot = await reading
    assert.equal(snapshot.messages.at(-1).blocks[0].text, 'completed during read'); assert.equal(snapshot.messages.at(-1).complete, true)
    const g = await setup(); g.pi.historyGate = deferred(); const overlapping = g.session.getSnapshot(); await tick()
    g.pi.emit({ type: 'message_start', message: { ...fresh, content: [] } }); g.pi.emit({ type: 'message_end', message: fresh }); g.pi.history.push(fresh)
    g.pi.historyGate.resolve({ messages: g.pi.history }); await assert.rejects(overlapping, errorCode('conflict'))
    g.pi.historyGate = undefined; assert.equal((await g.session.getSnapshot()).messages.at(-1).blocks[0].text, 'completed during read')
    assert.equal(taskCommands(f).length + taskCommands(g).length, 0)
  })
  await check('native structural history changes during a read invalidate it and request read-only resync', async () => {
    const f = await setup(); f.pi.historyGate = deferred(); const reading = f.session.getSnapshot(); await tick()
    f.pi.emit({ type: 'compaction_end', reason: 'auto' }); f.pi.historyGate.resolve({ messages: f.pi.history })
    await assert.rejects(reading, errorCode('conflict')); assert.ok(f.events.some(event => event.change.type === 'invalidated'))
    f.pi.historyGate = undefined; assert.ok((await f.session.getSnapshot()).messages.length > 0); assert.equal(taskCommands(f).length, 0)
  })
  await check('native full partial updates bootstrap an attached stream without double-appending delta text', () => {
    const events = [], p = new PiProjection('midstream', change => events.push(change))
    p.receive({ type: 'message_update', message: { role: 'assistant', timestamp: 900, content: [{ type: 'thinking', thinking: 'reason' }, { type: 'text', text: 'whole partial' }] }, assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'partial' } })
    const id = [...p.messages.keys()][0]; p.mergeHistory([{ role: 'user', timestamp: 1, content: 'whole partial' }])
    assert.equal(p.messages.size, 2); assert.equal(p.messages.get(id).blocks[1].text, 'whole partial'); assert.equal(p.messages.get(id).blocks[0].kind, 'thinking')
    assert.equal(p.messages.get(id).complete, false)
  })
  await check('equal text and duplicate native timestamps retain distinct occurrence identities across history refreshes', () => {
    const p = new PiProjection('duplicates', () => {}), raw = { role: 'assistant', timestamp: 42, content: [{ type: 'text', text: 'same' }], stopReason: 'stop' }
    p.mergeHistory([raw]); const first = [...p.messages.keys()][0]
    p.receive({ type: 'message_start', message: raw }); assert.throws(() => p.mergeHistory([raw]), errorCode('conflict'))
    p.receive({ type: 'message_end', message: raw }); const second = [...p.messages.keys()][1]
    p.mergeHistory([raw, raw]); assert.deepEqual([...p.messages.keys()], [first, second]); assert.notEqual(first, second)
    p.mergeHistory([raw, raw]); assert.deepEqual([...p.messages.keys()], [first, second])
    p.mergeHistory([raw]); const replacement = [...p.messages.keys()][0]
    assert.ok(replacement !== first && replacement !== second, 'do not guess which colliding native identity survived a structural replacement')
    p.mergeHistory([raw]); assert.equal([...p.messages.keys()][0], replacement)
  })
  await check('missing streamed parents require read resync and cannot claim complete output before native idle history', async () => {
    const f = await setup(); f.pi.emit({ type: 'agent_start' }); f.pi.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'unknown parent' } })
    await assert.rejects(f.session.getSnapshot(), errorCode('conflict')); f.pi.emit({ type: 'agent_settled' })
    assert.ok((await f.session.getSnapshot()).messages.length > 0); assert.equal(taskCommands(f).length, 0)
  })
  await check('every extension error with text becomes an error notification; one without text stays a diagnostic', () => {
    const events = [], p = new PiProjection('extension-errors', change => events.push(change))
    p.receive({ type: 'extension_error', extensionPath: '/home/demo/.pi/agent/extensions/guard.ts', event: 'tool_call', error: 'first failure' })
    p.receive({ type: 'extension_error', extensionPath: 'C:\\demo\\guard.ts', event: 'tool_call', error: 'second failure' })
    p.receive({ type: 'extension_error', extensionPath: '/home/demo/guard.ts', event: 'tool_call' })
    assert.deepEqual(events.filter(e => e.type === 'notification').map(e => [e.notification.level, e.notification.message]), [['error', 'guard.ts: first failure'], ['error', 'guard.ts: second failure']])
    assert.deepEqual(events.filter(e => e.type === 'diagnostic').map(e => e.code), ['pi-extension-error'])
  })
  await check('tool output survives absent uncommitted toolResult, then authoritative result/compaction replaces it', () => {
    const p = new PiProjection('tool-boundary', () => {})
    p.receive({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'read', args: {} })
    p.receive({ type: 'tool_execution_update', toolCallId: 'call', partialResult: { content: [{ type: 'text', text: 'partial' }] } }); p.mergeHistory([])
    assert.equal(p.tools.get('call').output[0].text, 'partial')
    p.receive({ type: 'tool_execution_end', toolCallId: 'call', result: { content: [{ type: 'text', text: 'execution done' }] } }); p.mergeHistory([])
    assert.equal(p.tools.get('call').output[0].text, 'execution done')
    const result = { role: 'toolResult', toolCallId: 'call', toolName: 'read', content: [{ type: 'text', text: 'canonical result' }] }
    p.receive({ type: 'message_end', message: result }); p.mergeHistory([result]); assert.equal(p.tools.get('call').output[0].text, 'canonical result')
    p.receive({ type: 'agent_settled' }); p.mergeHistory([]); assert.equal(p.tools.size, 0)
  })
  await check('duplicate identities do not open/kill another writer; dispose waits for exit; recovered owners reject stale handles', async () => {
    const f = await setup(), before = instances.length
    await assert.rejects(f.backend.createSession(f.context), errorCode('invalid-request')); assert.equal(instances.length, before)
    const old = await f.backend.writes.open(tmp)
    await assert.rejects(f.backend.createSession({ ...f.context, identity: { ...f.context.identity, sessionId: old.sessionId } }))
    assert.equal(f.backend.native.sessionAlive(old.sessionId), true)
    f.pi.delayClose = true; let disposed = false
    const closing = f.session.dispose().then(() => { disposed = true }); await tick(); assert.equal(disposed, false)
    f.pi.exit(); await closing; assert.equal(f.pi.hasExited, true); assert.equal(f.pi.terminations ?? 0, 0)
    await assert.rejects(f.session.submit({ id: 'late', text: 'Never replay', images: [] }), errorCode('unavailable'))
    const g = await setup(), previous = g.pi; await g.backend.writes.recover(g.id)
    const count = g.events.length; previous.onEvent(F.nonBlockingUi[0]); assert.equal(g.events.length, count)
    await assert.rejects(g.session.submit({ id: 'old', text: 'Old generation', images: [] }), errorCode('unavailable'))
  })
  await check('exit tails retain output but cannot revive ready/health/queues, task execution or interactions', async () => {
    const f = await setup(); f.pi.emit({ type: 'agent_start' }); f.pi.delayDrain = true
    await f.backend.writes.submitMessage(f.id, { clientId: 'retain-tail', text: 'stay paused' })
    f.pi.emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 9999 } })
    f.pi.exit()
    const wire = f.pi.wire.length, commands = f.pi.commands.length, queue = f.backend.native.getPendingMessages(f.id)
    const health = f.legacy.filter(e => e.event.type === 'spi_session_health').at(-1).event.health
    for (const event of [{ type: 'agent_start' }, { type: 'agent_settled' }, { type: 'queue_update', steering: ['must not revive'], followUp: [] },
      ...F.privateNotifications(f.pi.token), approvalRequest('dead-allow'), { type: 'extension_ui_request', id: 'dead-feedback', method: 'input', title: 'No dialog' }, { type: 'compaction_end' }]) f.pi.emit(event)
    f.pi.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: F.unicode } })
    f.pi.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: F.unicode }], timestamp: 9999, stopReason: 'error', errorMessage: 'PRIVATE_NATIVE_BODY' } })
    f.pi.emit({ type: 'tool_execution_end', toolCallId: 'tail-tool', toolName: 'bash', result: { content: [{ type: 'text', text: F.unicode }] } })
    f.pi.emit({ type: 'extension_ui_request', method: 'notify', notifyType: 'warning', message: 'last public notification' })
    assert.equal(f.pi.wire.length, wire); assert.equal(f.pi.commands.length, commands)
    assert.equal(f.yolo.isReady(f.id), false); assert.equal(f.yolo.isEnabled(f.id), false)
    assert.deepEqual(f.backend.native.getPendingMessages(f.id), queue)
    assert.equal(f.legacy.filter(e => e.event.type === 'spi_session_health').at(-1).event.health, health)
    assert.equal(health.status, 'exited'); assert.ok(!f.events.some(e => e.change.type === 'interaction' && e.change.interaction.id.startsWith('dead-')))
    const state = f.events.filter(e => e.change.type === 'state').at(-1).change.state
    assert.equal(state.ready, false); assert.equal(state.transport.status, 'exited'); assert.equal(state.nativeQueue, undefined)
    assert.ok(f.events.some(e => e.change.type === 'message' && e.change.message.ending?.reason === 'error'))
    assert.ok(f.events.some(e => e.change.type === 'tool' && e.change.tool.output[0]?.text === F.unicode))
    assert.ok(!JSON.stringify(f.events).includes('PRIVATE_NATIVE_BODY'))
    f.pi.drain(); const count = f.events.length; f.pi.emit(F.nonBlockingUi[0]); assert.equal(f.events.length, count)
    await f.backend.writes.close(f.id)
  })
  await check('recover drains the old writer, retires its standard handle once, and permits a new readable binding without a second process', async () => {
    const f = await setup(); f.pi.delayDrain = true; const count = instances.length
    const recovery = f.backend.writes.recover(f.id), duplicate = f.backend.writes.recover(f.id)
    assert.equal(recovery, duplicate); await tick(); assert.equal(instances.length, count); assert.equal(f.pi.hasExited, true)
    assert.equal(f.events.filter(e => e.change.type === 'state').at(-1).change.state.transport.status, 'recovering')
    f.pi.emit({ type: 'extension_ui_request', method: 'notify', message: 'tail before retirement' })
    assert.equal(f.events.at(-1).change.type, 'notification')
    f.pi.drain(); await recovery
    const retiredStates = f.events.filter(e => e.change.type === 'state' && e.change.state.transport.status === 'exited')
    assert.equal(retiredStates.length, 1); assert.equal(retiredStates[0].change.state.ready, false)
    const boundary = f.events.length
    await assert.rejects(f.session.getSnapshot(), errorCode('unavailable'))
    await assert.rejects(f.session.answer('old-question', { kind: 'cancel' }), errorCode('unavailable'))
    f.pi.emit(F.nonBlockingUi[0]); assert.equal(f.events.length, boundary)
    const freshEvents = [], context = { ...f.context, identity: f.session.identity, emit: e => freshEvents.push(e) }
    const fresh = await f.backend.createSession(context)
    assert.equal(instances.length, count + 1); assert.equal((await fresh.getSnapshot()).state.transport.status, 'healthy')
    assert.equal((await fresh.getSnapshot()).state.ready, true)
    await fresh.submit({ id: 'new-owner', text: 'explicit new task', images: [] })
    assert.equal(instances.at(-1).commands.filter(c => c.type === 'prompt').length, 1)
    assert.equal(f.events.length, boundary)
  })
  await check('an old Stop receipt after recovery preserves returned text without aborting or cancelling the replacement', async () => {
    const f = await setup(); f.pi.clearGate = deferred(); f.pi.queue = { steering: ['returned once'], followUp: [] }
    const stop = f.backend.writes.cancel(f.id); await tick()
    await f.backend.writes.recover(f.id)
    const fresh = instances.at(-1), events = f.events.length, generation = f.yolo.executionState(f.id).generation
    fresh.emit({ type: 'extension_ui_request', id: 'fresh-feedback', method: 'input', title: 'New owner' })
    const pending = f.backend.native.getPendingExtensionUi(f.id)
    f.pi.clearGate.resolve(); const result = await stop
    assert.equal(result.status, 'unconfirmed'); assert.deepEqual(result.returnedQueue.steering, ['returned once'])
    assert.deepEqual(f.backend.native.getPendingExtensionUi(f.id), pending)
    assert.equal(f.pi.commands.filter(c => c.type === 'abort').length, 0); assert.equal(fresh.commands.filter(c => c.type === 'abort').length, 0)
    assert.equal(f.yolo.executionState(f.id).generation, generation); assert.equal(f.yolo.isStopping(f.id), false); assert.equal(f.events.length, events)
    await f.backend.writes.answerInteraction(f.id, 'fresh-feedback', { value: 'new manual answer' }); assert.equal(fresh.wire.at(-1).value, 'new manual answer')
  })
  await check('standard close lets Pi shut down after stdin EOF and only force-kills after the bounded wait expires', async () => {
    const graceful = await setup(); await graceful.session.dispose()
    assert.equal(graceful.pi.hasExited, true); assert.equal(graceful.pi.terminations ?? 0, 0)
    const stuck = await setup(); stuck.pi.delayClose = true; stuck.pi.exitTimeout = true
    await stuck.session.dispose()
    assert.equal(stuck.pi.terminations, 1); assert.equal(stuck.pi.hasExited, true); assert.equal(stuck.backend.native.size, 0)
  })
  await check('application shutdown force-kills a writer that ignores stdin EOF and the delayed signal', async () => {
    const f = await setup(); f.pi.delayClose = true; f.pi.exitTimeout = true
    await f.backend.writes.shutdown()
    assert.equal(f.pi.terminations, 1); assert.equal(f.pi.hasExited, true); assert.equal(f.backend.native.size, 0)
  })
  await check('standard dispose can release an already-exited writer without creating or closing a replacement', async () => {
    const f = await setup(), count = instances.length
    f.pi.exit(); await f.session.dispose()
    assert.equal(f.backend.native.size, 0); assert.equal(instances.length, count)
  })
  await check('deliberate close publishes the tail before the one closed notification', async () => {
    const f = await setup(); f.pi.delayDrain = true; f.pi.delayClose = true
    let closed = 0; f.backend.options.onNativeClosed = () => { closed++; assert.ok(f.legacy.some(e => e.event.message === 'last close output')) }
    const closing = f.session.dispose(); await tick(); f.pi.exit(); await tick(); assert.equal(closed, 0)
    f.pi.emit({ type: 'extension_ui_request', method: 'notify', message: 'last close output' })
    f.pi.drain(); await closing; assert.equal(closed, 1)
  })
  await check('native shutdown is single-flight, freezes before return and waits for exit plus output drain', async () => {
    const f = await setup(); f.pi.delayClose = true; f.pi.delayDrain = true; let done = false
    const shutdown = f.backend.writes.shutdown(), duplicate = f.backend.writes.shutdown()
    assert.equal(shutdown, duplicate); void shutdown.then(() => { done = true })
    await assert.rejects(f.session.submit({ id: 'after-shutdown', text: 'must not send', images: [] }))
    await tick(); assert.equal(done, false)
    f.pi.exit(); await tick(); assert.equal(done, false)
    f.pi.emit({ type: 'extension_ui_request', method: 'notify', message: 'shutdown tail' })
    assert.equal(f.legacy.at(-1).event.message, 'shutdown tail')
    f.pi.drain(); await shutdown; assert.equal(done, true); assert.equal(f.backend.native.size, 0)
  })
  await check('shutdown also releases an already-exited drained tab exactly once', async () => {
    const f = await setup(); let closed = 0; f.backend.options.onNativeClosed = () => { closed++ }
    f.pi.exit(); assert.equal(f.backend.native.size, 1)
    await f.backend.writes.shutdown(); await f.backend.writes.shutdown()
    assert.equal(f.backend.native.size, 0); assert.equal(closed, 1)
  })
  await check('compaction factory collision preserves the existing coordinator and rolls back only the new lifecycle', async () => {
    const manager = new AgentManager(), original = manager.createCompaction('pi'), before = instances.length
    assert.throws(() => new PiAgentBackend({ manager, piPath: process.execPath, extensionPath: extension, hasUi: () => true, nodePath: () => null, onNativeEvent() {}, onNativeClosed() {} }), /duplicate/)
    assert.equal(manager.getCompaction('pi'), original); assert.throws(() => manager.getLifecycle('pi'), /Unknown/)
    assert.throws(() => manager.getOutbox('pi'), /Unknown/); assert.equal(instances.length, before); await manager.closeAll()
  })
  await check('compaction safety and native-read synchronous reentry share the production reservation before any callback', async () => {
    for (const phase of ['ui', 'state']) {
      const f = await setup(); f.pi.compactGate = deferred(); let nested, entered = false
      const enter = () => { if (!entered) { entered = true; nested = f.backend.writes.compact(f.id, 'same') } }
      if (phase === 'ui') Object.defineProperty(f.ui, 'live', { get() { enter(); return true } })
      else { const send = f.pi.sendCommand.bind(f.pi); f.pi.sendCommand = (type, ...args) => { if (type === 'get_state') enter(); return send(type, ...args) } }
      const request = f.backend.writes.compact(f.id, 'same'); assert.equal(nested, request)
      await tick(); assert.equal(f.pi.commands.filter(c => c.type === 'compact').length, 1)
      f.pi.compactGate.resolve(); await request
      assert.equal(f.legacy.filter(e => e.event.type === 'spi_session_compacted').length, 1)
    }
  })
  await check('compaction final UI callbacks cannot bypass current safety or strict live admission facts', async () => {
    const patches = [f => { f.uiValue = false }, f => { f.yolo.execution.sessions.get(f.id).ready = false }, f => f.owner.health.delete(f.id),
      ...['unresponsive', 'recovering', 'exited'].map(status => f => f.owner.health.set(f.id, { status })),
      f => f.owner.closing.add(f.id), f => f.owner.deleting.add(f.id), f => f.owner.recovering.set(f.id, Promise.resolve()),
      f => { f.owner.shuttingDown = true }, f => f.yolo.beginStop(f.id), f => f.owner.running.add(f.id), f => f.owner.naming.set(f.id, Promise.resolve('name')),
      f => f.pi.emit({ type: 'extension_ui_request', id: 'late-question', method: 'input', title: 'Still pending' }),
      f => f.pi.emit({ type: 'compaction_start', reason: 'manual' }), f => { f.backend.capabilities.safety.gateWithoutLiveUi.level = 'unknown' }]
    for (const patch of patches) {
      const f = await setup(); f.owner = f.backend.native; f.uiValue = true; let reads = 0
      Object.defineProperty(f.ui, 'live', { get() { if (++reads === 2) patch(f); return f.uiValue } })
      await assert.rejects(f.backend.writes.compact(f.id)); assert.equal(f.pi.commands.filter(c => c.type === 'compact').length, 0)
      assert.equal(f.pi.commands.filter(c => c.type === 'prompt').length, 0)
      assert.equal(f.legacy.some(e => e.event.type === 'spi_session_compacted'), false)
    }
  })
  await check('messages arriving during the initial compaction state probe stay queued, including priority and paused editing', async () => {
    for (const paused of [false, true]) {
      const f = await setup(), gate = deferred(); f.pi.stateGate = gate; f.pi.stateGateOnce = true
      const compact = f.backend.writes.compact(f.id, 'keep instructions')
      await f.backend.writes.submitMessage(f.id, { clientId: 'normal-before-rpc', text: 'normal', images: [{ mimeType: 'image/png', data: 'YQ==' }] })
      await f.backend.writes.submitMessage(f.id, { clientId: 'priority-before-rpc', text: 'priority', priority: true })
      if (paused) {
        const item = f.backend.native.getPendingMessages(f.id).items[0]
        f.backend.writes.editPendingMessage(f.id, item.id, item.revision); f.backend.native.messages.pause(f.id)
      }
      const queued = f.backend.native.getPendingMessages(f.id); assert.equal(queued.items.length, 2)
      await tick(); assert.equal(f.pi.commands.filter(c => c.type === 'prompt').length, 0)
      gate.resolve(structuredClone(f.pi.state)); await compact; await tick()
      assert.equal(f.pi.commands.filter(c => c.type === 'compact').length, 1)
      const next = f.backend.native.getPendingMessages(f.id)
      if (paused) { assert.deepEqual(next, queued); assert.equal(f.pi.commands.filter(c => c.type === 'prompt').length, 0) }
      else assert.equal(f.pi.commands.filter(c => c.type === 'prompt').length, 1)
    }
  })
  await check('an old refresh completing after actual recovery cannot remove the replacement compaction or wake its queue', async () => {
    const f = await setup(); f.pi.historyGate = deferred()
    const old = f.backend.writes.compact(f.id, 'old'); await tick()
    await f.backend.writes.recover(f.id); const fresh = instances.at(-1); fresh.compactGate = deferred()
    const next = f.backend.writes.compact(f.id, 'new'); await tick()
    await f.backend.writes.submitMessage(f.id, { clientId: 'new-generation', text: 'retain while new compact runs' })
    const queued = f.backend.native.getPendingMessages(f.id)
    f.pi.historyGate.resolve({ messages: f.pi.history }); await assert.rejects(old); await tick()
    assert.equal(f.backend.manager.getCompaction('pi').has(f.id), true)
    assert.equal(f.backend.writes.compact(f.id, 'new'), next)
    assert.deepEqual(f.backend.native.getPendingMessages(f.id), queued)
    assert.equal(f.legacy.some(e => e.event.type === 'spi_session_compacted'), false)
    assert.equal(fresh.commands.filter(c => c.type === 'prompt').length, 0)
    fresh.compactGate.resolve(); await next; await tick()
    assert.equal(f.legacy.filter(e => e.event.type === 'spi_session_compacted').length, 1)
  })
  await check('stale state responses reject before mutating a new generation file identity or health', async () => {
    const f = await setup(), owner = f.backend.native, file = owner.sessionFile(f.id), health = owner.health.get(f.id), gate = deferred()
    f.pi.stateGate = gate; f.pi.stateGateOnce = true
    const request = f.backend.writes.compact(f.id)
    f.yolo.open(f.id); f.yolo.ready(f.id)
    gate.resolve({ ...structuredClone(f.pi.state), sessionFile: '/WRONG-GENERATION' })
    await assert.rejects(request)
    assert.equal(owner.sessionFile(f.id), file); assert.equal(owner.health.get(f.id), health)
    assert.equal(f.pi.commands.filter(c => c.type === 'compact').length, 0)
  })
  await check('contentIndex and stable IDs target earlier blocks, final content replaces deltas, tool snapshots do not append', () => {
    const events = [], projection = new PiProjection('mapping', change => events.push(change))
    F.stream.forEach(event => projection.receive(structuredClone(event)))
    const assistant = [...projection.messages.values()].find(message => message.role === 'assistant')
    assert.equal(assistant.blocks[1].text, F.unicode); assert.equal(projection.tools.get('fixture-tool').output[0].text, F.unicode)
    assert.equal(projection.state.task.status, 'active', 'agent_end is not settled')
    projection.receive({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 900 } })
    for (const [index, delta] of [[0, 'first'], [1, 'second'], [0, '+earlier']]) projection.receive({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: index, delta } })
    const recent = [...projection.messages.values()].at(-1), id = recent.id
    assert.deepEqual(recent.blocks.map(block => block.text), ['first+earlier', 'second'])
    projection.receive({ type: 'message_end', message: { role: 'assistant', timestamp: 900, content: [{ type: 'text', text: 'authoritative' }], stopReason: 'stop' } })
    assert.equal(projection.messages.get(id).blocks[0].text, 'authoritative')
    projection.receive({ type: 'compaction_start', reason: 'threshold' }); projection.receive({ type: 'agent_end' })
    assert.equal(projection.state.compaction.trigger, 'automatic'); assert.equal(projection.state.task.status, 'active')
    projection.receive({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, errorMessage: 'PRIVATE_NATIVE_BODY' })
    assert.equal(projection.state.retry.attempt, 1); assert.ok(!JSON.stringify(events).includes('PRIVATE_NATIVE_BODY'))
    projection.receive({ type: 'agent_settled', aborted: true }); assert.equal(projection.state.task.outcome, 'cancelled')
  })
  await check('history and native model errors whitelist fields; edit/write file changes require successful execution', () => {
    for (const [body, code] of [['401 PRIVATE_AUTH', 'auth'], ['429 PRIVATE_QUOTA', 'rate-limit'], ['413 PRIVATE_CONTEXT', 'context-limit'], ['404 PRIVATE_MODEL', 'model-unavailable'], ['400 unsupported parameter PRIVATE', 'request-options'], ['fetch failed ECONNRESET PRIVATE', 'network'], ['timeout PRIVATE', 'timeout'], ['500 PRIVATE_BODY', 'provider-error'], ['PRIVATE_UNKNOWN', 'unknown']]) {
      const mapped = C.piMessage({ role: 'assistant', content: [], stopReason: 'error', errorMessage: body, provider: 'PRIVATE_PROVIDER', diagnostics: ['PRIVATE'], rawStopReason: 'PRIVATE' }, 'message', true)
      assert.deepEqual(mapped.ending, { reason: 'error', error: { code } }); assert.ok(!JSON.stringify(mapped).includes('PRIVATE'))
    }
    const projection = new PiProjection('history', () => {}), history = [...F.history, { ...F.history[1], timestamp: 50 }, { ...F.history[1], timestamp: 50 }]
    projection.loadHistory(history); const first = [...projection.messages.keys()]; projection.loadHistory(history)
    assert.deepEqual([...projection.messages.keys()], first); assert.equal(first.length, new Set(first).size)
    const tool = { id: 'edit', name: 'edit', input: { path: 'synthetic.txt', oldText: 'before', newText: 'after' }, status: 'succeeded' }
    assert.equal(C.piFileChanges(tool, {}).at(0).afterText, 'after'); assert.deepEqual(C.piFileChanges({ ...tool, status: 'failed' }, {}), [])
  })
  await check('Pi 1.5 edit arrays, JSON strings and single objects normalize without mutating native arguments', () => {
    const edits = [{ oldText: 'before\n中文🙂', newText: 'after\n中文🙂' }, { oldText: 'second', newText: '' }]
    const tool = { id: 'edit-modern', name: 'edit', status: 'succeeded', input: { path: 'synthetic.txt', edits } }
    const expected = edits.map((edit, index) => ({ id: 'edit-modern:change' + (index ? ':' + index : ''), toolCallId: tool.id, kind: 'modify', path: 'synthetic.txt', beforeText: edit.oldText, afterText: edit.newText }))
    for (const input of [{ path: 'synthetic.txt', edits }, { path: 'synthetic.txt', edits: JSON.stringify(edits) }]) {
      const before = structuredClone(input)
      assert.deepEqual(C.piFileChanges({ ...tool, input }, {}), expected)
      assert.deepEqual(input, before, 'normalization cannot mutate cached tool arguments')
      assert.deepEqual(C.piFileChanges({ ...tool, input }, {}), expected, 'change IDs must be stable on repeated projection')
    }
    for (const replacement of [edits[0], JSON.stringify(edits[0])]) assert.deepEqual(C.piFileChanges({ ...tool, input: { path: 'synthetic.txt', edits: replacement } }, {}), [expected[0]])
    const combined = C.piFileChanges({ ...tool, input: { path: 'synthetic.txt', edits: [edits[0]], oldText: 'legacy', newText: 'legacy-after' } }, {})
    assert.deepEqual(combined.map(change => [change.beforeText, change.afterText]), [[edits[0].oldText, edits[0].newText], ['legacy', 'legacy-after']], 'Pi appends top-level legacy replacements')
    assert.deepEqual(C.piFileChanges({ ...tool, input: { path: 'synthetic.txt', edits: 'bad JSON', oldText: 'legacy', newText: 'new' } }, {}).map(change => change.afterText), ['new'])
    const empty = C.piFileChanges({ ...tool, input: { path: 'synthetic.txt', edits: { oldText: '', newText: 'inserted' } } }, {})
    assert.equal(empty[0].beforeText, ''); assert.equal(empty[0].afterText, 'inserted')
  })
  await check('successful native edit diff is retained once, including unknown/malformed argument fallback; failures never claim changes', () => {
    const diff = '-before\n+after\n-second\n+replacement'
    const result = { details: { diff, patch: 'not-a-public-field', PRIVATE_NATIVE_FIELD: 'PRIVATE_NATIVE_BODY' } }
    const tool = { id: 'edit-diff', name: 'edit', status: 'succeeded', input: { path: 'synthetic.txt' } }
    const aggregate = { id: 'edit-diff:change', toolCallId: tool.id, kind: 'modify', path: 'synthetic.txt', diff }
    for (const edits of [undefined, 'bad JSON', JSON.stringify(42), { oldText: 42, newText: 'after' }, [], [{ oldText: 'before', newText: 'after' }, null]]) {
      const input = { path: 'synthetic.txt', edits }
      assert.deepEqual(C.piFileChanges({ ...tool, input }, result), [aggregate], 'native diff survives unknown argument shape')
      assert.deepEqual(C.piFileChanges({ ...tool, input }, {}), [], 'do not invent or partially report malformed replacements')
    }
    const multiple = [{ oldText: 'before', newText: 'after' }, { oldText: 'second', newText: 'replacement' }]
    assert.deepEqual(C.piFileChanges({ ...tool, input: { path: 'synthetic.txt', edits: multiple } }, result), [aggregate], 'aggregate diff is file-level, not repeated per hunk')
    assert.deepEqual(C.piFileChanges({ ...tool, input: { path: 'synthetic.txt', edits: [multiple[0]] } }, result), [{ ...aggregate, beforeText: 'before', afterText: 'after' }])
    for (const status of ['pending', 'running', 'failed', 'cancelled']) assert.deepEqual(C.piFileChanges({ ...tool, status }, result), [])
    assert.deepEqual(C.piFileChanges({ ...tool, input: {} }, result), [])
    assert.deepEqual(C.piFileChanges({ ...tool, name: 'read' }, result), [])
  })
  await check('Pi 1.5 edit changes survive tool completion, final toolResult and history reconstruction', () => {
    const edits = [{ oldText: 'before', newText: 'after' }, { oldText: 'second', newText: 'replacement' }], diff = '-before\n+after\n-second\n+replacement'
    for (const replacements of [edits, JSON.stringify(edits), edits[0], JSON.stringify(edits[0])]) {
      const changes = [], projection = new PiProjection('native-edit-projection', change => changes.push(change))
      const input = { path: 'synthetic.txt', edits: replacements }
      const assistant = { role: 'assistant', timestamp: 1000, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'modern-edit', name: 'edit', arguments: input }] }
      const result = { content: [{ type: 'text', text: 'Successfully replaced blocks' }], details: { diff } }
      projection.receive({ type: 'message_start', message: assistant }); projection.receive({ type: 'message_end', message: assistant })
      projection.receive({ type: 'tool_execution_start', toolCallId: 'modern-edit', toolName: 'edit', args: input })
      projection.receive({ type: 'tool_execution_end', toolCallId: 'modern-edit', result, isError: false })
      const live = structuredClone(projection.tools.get('modern-edit').fileChanges)
      assert.equal(live.length, 1); assert.equal(live[0].diff, diff)
      const toolResult = { role: 'toolResult', timestamp: 1001, toolCallId: 'modern-edit', toolName: 'edit', ...result, isError: false }
      projection.receive({ type: 'message_end', message: toolResult })
      assert.deepEqual(projection.tools.get('modern-edit').fileChanges, live, 'final result cannot erase completed changes')
      projection.loadHistory([assistant, toolResult])
      assert.deepEqual(projection.tools.get('modern-edit').fileChanges, live, 'history projection must agree with live completion')
      assert.ok(changes.some(change => change.type === 'tool' && change.tool.fileChanges.some(item => item.diff === diff)))
    }
  })
} finally { try { const closed = await Promise.allSettled(backends.map(backend => (async () => backend.writes.shutdown())())); assert.ok(closed.every(result => result.status === 'fulfilled'), 'every backend cleanup must settle successfully') } finally { fs.rmSync(tmp, { recursive: true, force: true }) } }
  completed = true
  console.log('RESULT PASS', checks, 'Pi backend/conversion checks')
})().catch(error => { console.error(error); process.exitCode = 1 })
