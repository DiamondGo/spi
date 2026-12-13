const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const root = path.resolve(__dirname, '..'), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-cursor-test-'))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, temp, module)
const { AgentManager } = load('src/main/agents/agentManager.ts')
const { CursorAgentBackend } = load('src/main/agents/backends/cursor/cursorAgentBackend.ts')
const { CursorProjection } = load('src/main/agents/backends/cursor/projection.ts')
const { findCursorLauncher, validateCursorLauncher, cursorEnvironment, isCursorAcpHelp } = load('src/main/agents/backends/cursor/runtime.ts')
const { publicEvent, publicSnapshot } = load('src/main/agents/agentApiCodec.ts')
const { requireAgentOperation } = load('src/main/agents/agentBackend.ts')
const managers = [], lease = { assertCurrent() {} }
let count = 0, passed = 0, completed = false
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const code = expected => error => error?.code === expected
async function until(read, description, timeout = 8000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const value = await read(); if (value) return value; await sleep(15) }
  throw Error('Timeout: ' + description)
}
async function check(name, action) { await action(); passed++; console.log('PASS', name) }
const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
/** One entry per session/prompt the fixture received. */
const journal = h => lines(path.join(h.cwd, 'cursor-fixture-invocations.jsonl'))
const acpJournal = h => lines(path.join(h.cwd, 'cursor-acp-fixture.jsonl'))
const fixtureMarker = (h, name, on = true) => { const file = path.join(h.cwd, 'cursor-fixture-' + name); if (on) fs.writeFileSync(file, ''); else fs.rmSync(file, { force: true }) }
async function setup(options = {}) {
  const cwd = path.join(temp, 'workspace-' + ++count), bin = path.join(cwd, 'bin'); fs.mkdirSync(bin, { recursive: true })
  const launcherPath = path.join(bin, 'cursor-agent')
  fs.copyFileSync(path.join(root, 'scripts/fixtures/cursor-cli-fixture.cjs'), launcherPath); fs.chmodSync(launcherPath, 0o755)
  // Exercise the exact cap paths with bounded fixtures; publishing 1024 full tool snapshots obscures the guard with O(n²) test work.
  const mocks = options.scaledLimits ? { './limits': { ...load('src/main/agents/backends/cursor/limits.ts'), CURSOR_TOOL_CALL_LIMIT: 4, CURSOR_STREAM_LIMIT: 256 * 1024 } } : undefined
  const Manager = mocks ? load('src/main/agents/agentManager.ts', mocks).AgentManager : AgentManager
  const Backend = mocks ? load('src/main/agents/backends/cursor/cursorAgentBackend.ts', mocks).CursorAgentBackend : CursorAgentBackend
  const launcher = await findCursorLauncher([bin]), manager = new Manager(); managers.push(manager)
  let live = true
  const backend = new Backend({ manager, hasUi: () => live, resolveLauncher: options.rediscover ? () => findCursorLauncher([bin]) : async () => launcher })
  const identity = { agentBackendId: 'cursor', profileId: 'acp', sessionId: 'cursor-session-' + count }
  await manager.openSession({ identity, cwd })
  const target = manager.listSessionBindings()[0], events = []
  manager.subscribeSession(identity.sessionId, event => events.push(publicEvent(event)))
  await manager.getSessionSnapshot(identity.sessionId)
  return { cwd, bin, launcher, manager, backend, target, id: identity.sessionId, events, setLive(value) { live = value }, writes: manager.getBackendOperations('cursor'), session: backend.session(identity.sessionId) }
}
function consent(h) {
  const target = { sessionId: h.id, generation: h.target.generation }
  const challenge = h.manager.executionConsent(target, 'test-principal', 'test-challenge', lease)
  h.manager.confirmExecution(target, 'test-principal', challenge.challengeId, lease)
}
const snapshot = h => h.manager.getSessionSnapshot(h.id)
const settle = h => until(async () => { const s = await snapshot(h); return s.state.task?.status === 'settled' && s }, 'task settled')
const turns = (h, n, label) => until(() => journal(h).length === n && !h.session.busy, label)
const send = (h, text, clientId = 'message-' + Math.random().toString(36).slice(2)) => h.writes.submitMessage(h.id, { clientId, text })
const marker = h => fs.existsSync(path.join(h.cwd, 'cursor-acp-marker'))
const pending = h => until(() => h.manager.currentSessionSnapshot(h.id).interactions[0], 'ACP approval card')
const assistantText = s => s.messages.flatMap(m => m.blocks).filter(b => b.kind === 'text' && b.messageId.includes('assistant')).map(b => b.text).join('')
process.once('beforeExit', () => { if (!completed) { console.error('FAIL cursor test completion marker missing'); process.exitCode = 1 } })
;(async () => {
  try {
    await check('manual approval preserves consent, projects options and replies exactly once', async () => {
      const h = await setup()
      assert.equal((await snapshot(h)).automation.available, true)
      assert.equal(h.session.capabilities.safety.preExecutionGate.level, 'unsupported')
      await assert.rejects(send(h, 'manual'), code('unavailable'))
      consent(h); await send(h, 'manual')
      const approval = await pending(h)
      assert.deepEqual(approval.fields[0].choices.map(x => x.id), ['deny', 'one']); assert.equal(marker(h), false)
      const reply = { kind: 'submit', values: { action: 'one' } }
      await h.session.answer(approval.id, reply)
      await assert.rejects(h.session.answer(approval.id, reply), code('conflict'))
      const s = await settle(h); assert.equal(s.state.task.outcome, 'completed'); assert.equal(marker(h), true)
      assert.deepEqual(s.interactions, [])
      assert.deepEqual(acpJournal(h).filter(x => x.response).map(x => x.response.outcome), [{ outcome: 'selected', optionId: 'one' }])
    })
    await check('YOLO trusts option kind, ignores labels, never writes a persistent choice; later turns load the same session', async () => {
      const h = await setup(); consent(h); h.writes.setAutomationEnabled(h.id, true)
      await send(h, 'auto'); assert.equal((await settle(h)).state.task.outcome, 'completed'); assert.equal(marker(h), true)
      assert.ok(h.events.some(e => e.change.type === 'interaction-result' && e.change.result.resolution === 'auto-allow-once'))
      const nativeId = h.session.identity.reference.locator
      await send(h, 'direct'); await until(() => h.manager.currentSessionSnapshot(h.id).messages.some(m => m.role === 'assistant' && m.complete && m.blocks.some(b => b.text?.includes('done'))), 'second turn')
      assert.deepEqual(acpJournal(h).filter(x => x.method === 'session/load').map(x => x.params.sessionId), [nativeId])
      assert.equal(JSON.stringify(await snapshot(h)).includes('HISTORY REPLAY'), false)
      assert.equal((await settle(h)).state.task.outcome, 'completed', 'a lingering ACP server is reaped after its final response')
    })
    await check('manual denial reaches the current request without executing the tool', async () => {
      const h = await setup(); consent(h); await send(h, 'deny')
      const approval = await pending(h)
      await h.session.answer(approval.id, { kind: 'submit', values: { action: 'deny' } })
      assert.equal((await settle(h)).state.task.outcome, 'completed'); assert.equal(marker(h), false)
      assert.deepEqual(acpJournal(h).filter(x => x.response).map(x => x.response.outcome), [{ outcome: 'selected', optionId: 'deny' }])
    })
    await check('waiting for approval stops on UI loss or Stop without sending an allow', async () => {
      for (const trigger of ['ui', 'stop']) {
        const h = await setup(); consent(h); await send(h, 'wait'); const request = await pending(h)
        if (trigger === 'ui') h.setLive(false); else await h.session.cancel()
        const s = await settle(h); assert.equal(s.state.task.outcome, 'cancelled'); assert.deepEqual(s.interactions, [])
        await assert.rejects(h.session.answer(request.id, { kind: 'submit', values: { action: 'one' } }), code('conflict'))
        assert.equal(marker(h), false); assert.equal(acpJournal(h).some(x => x.response), false)
      }
    })
    await check('malformed, ambiguous or foreign approval requests are never granted', async () => {
      for (const mode of ['ambiguous', 'foreign']) {
        const h = await setup(); consent(h); h.writes.setAutomationEnabled(h.id, true); await send(h, mode)
        const s = await settle(h); assert.equal(s.state.task.outcome, mode === 'foreign' ? 'failed' : 'completed'); assert.equal(marker(h), false)
        assert.deepEqual(acpJournal(h).filter(x => x.response).map(x => x.response.outcome), mode === 'foreign' ? [] : [{ outcome: 'cancelled' }])
      }
    })
    await check('construction/discovery do not start a task; only one ACP profile exists; native launcher replacement is fenced', async () => {
      const h = await setup()
      assert.equal(journal(h).length, 0); assert.equal(fs.existsSync(path.join(h.cwd, 'cursor-acp-fixture.jsonl')), false)
      assert.equal((await h.backend.detect()).status, 'available')
      assert.deepEqual(h.manager.listBackends().map(b => b.agentBackendId), ['cursor'])
      assert.deepEqual(h.backend.profiles.map(p => p.id), ['acp'])
      await assert.rejects(h.manager.openSession({ identity: { agentBackendId: 'cursor', profileId: 'default', sessionId: 'old-cli-profile' }, cwd: h.cwd }))
      fs.appendFileSync(h.launcher.path, '\n// changed\n')
      assert.throws(() => validateCursorLauncher(h.launcher), code('unavailable'))
    })
    await check('discovery requires the hidden ACP server entry and accepts its native usage line', async () => {
      assert.equal(isCursorAcpHelp('Usage: cursor agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server'), true)
      assert.equal(isCursorAcpHelp('Usage: agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server'), true)
      assert.equal(isCursorAcpHelp('Usage: cursor agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server\n\nCommands:\n  logout'), false)
      assert.equal(isCursorAcpHelp("error: unknown command 'acp'"), false)
      const bin = path.join(temp, 'no-acp-cli'); fs.mkdirSync(bin)
      fs.writeFileSync(path.join(bin, 'cursor-agent'), "#!/usr/bin/env node\nconst a=process.argv.slice(2).join(' ')\nif(a==='--help')console.log('Usage: cursor-agent\\n\\nStart the Cursor Agent')\nelse if(a==='--version')console.log('2025.01.01-old')\nelse{console.error(\"error: unknown command 'acp'\");process.exit(1)}\n", { mode: 0o755 })
      await assert.rejects(findCursorLauncher([bin]), code('unavailable'))
    })
    await check('shutdown aborts and reaps an in-flight native launcher discovery without starting a session', async () => {
      const bin = path.join(temp, 'slow-discovery'); fs.mkdirSync(bin)
      const file = path.join(bin, 'cursor-agent'), pidFile = path.join(bin, 'probe.pid')
      fs.writeFileSync(file, '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid));setInterval(()=>{},100)\n', { mode: 0o755 })
      const previous = process.env.PATH
      const manager = new AgentManager(); managers.push(manager)
      const backend = new CursorAgentBackend({ manager, hasUi: () => true })
      try {
        process.env.PATH = bin + path.delimiter + previous
        const detecting = backend.detect()
        await until(() => fs.existsSync(pidFile), 'discovery child started')
        const pid = Number(fs.readFileSync(pidFile, 'utf8'))
        await manager.closeAll()
        assert.equal((await detecting).status, 'unavailable')
        assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH')
        assert.deepEqual(backend.ownedSessionIds(), [])
      } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous }
    })
    await check('negative discovery is cached and a changed search environment can retry without waiting', async () => {
      const manager = new AgentManager(); managers.push(manager)
      let probes = 0
      const backend = new CursorAgentBackend({ manager, hasUi: () => true, resolveLauncher: async () => { probes++; throw Error('missing') } })
      assert.equal((await backend.detect()).status, 'unavailable')
      assert.equal((await backend.detect()).status, 'unavailable')
      assert.equal(probes, 1)
      const previous = process.env.PATH
      try { process.env.PATH = previous + path.delimiter + path.join(temp, 'new-search-directory'); await backend.detect(); assert.equal(probes, 2) }
      finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous }
    })
    await check('native environment retains Cursor configuration but excludes sPi token and Node/Electron preload', async () => {
      const previous = { ...process.env }
      try {
        process.env.SPI_PERMISSION_TOKEN = 'PRIVATE_TOKEN'; process.env.NODE_OPTIONS = '--private-test'; process.env.CURSOR_API_ENDPOINT = 'https://example.invalid'; process.env.ELECTRON_RUN_AS_NODE = '1'
        const env = cursorEnvironment()
        assert.equal(env.SPI_PERMISSION_TOKEN, undefined); assert.equal(env.NODE_OPTIONS, undefined); assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
        assert.equal(env.CURSOR_API_ENDPOINT, process.env.CURSOR_API_ENDPOINT); assert.equal(env.NO_OPEN_BROWSER, '1')
        assert.equal(process.env.SPI_PERMISSION_TOKEN, 'PRIVATE_TOKEN')
      } finally { for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]; Object.assign(process.env, previous) }
    })
    await check('unprotected execution requires current explicit consent and a live UI; YOLO alone cannot send', async () => {
      const h = await setup()
      h.writes.setAutomationEnabled(h.id, true)
      await assert.rejects(send(h, 'before consent'), code('unavailable'))
      const challenge = h.manager.executionConsent(h.target, 'owner', 'challenge', lease)
      assert.throws(() => h.manager.confirmExecution(h.target, 'other-owner', challenge.challengeId, lease), code('conflict'))
      consent(h); h.setLive(false)
      await assert.rejects(send(h, 'no UI'), code('unavailable'))
      assert.equal(journal(h).length, 0)
    })
    await check('actual subprocess stream is lossless, final text is not duplicated and native metadata stays private', async () => {
      const h = await setup(); consent(h)
      await send(h, 'synthetic request'); const s = publicSnapshot(await settle(h))
      assert.equal(s.state.task.outcome, 'completed')
      assert.equal(s.messages.filter(m => m.role === 'user').length, 1)
      assert.equal(assistantText(s), '你好🙂 done')
      assert.equal(s.messages.flatMap(m => m.blocks).find(b => b.kind === 'thinking').text, 'Synthetic reasoning')
      assert.equal(s.tools.length, 1); assert.equal(s.tools[0].status, 'succeeded'); assert.equal(s.tools[0].output[0].text, 'SYNTHETIC_OUTPUT')
      assert.deepEqual(s.tools[0].input, { command: 'printf SYNTHETIC_OUTPUT' })
      assert.ok(s.identity.reference.locator); assert.equal(h.events.filter(e => e.change.type === 'identity').length, 1)
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
      assert.equal(h.events.filter(e => e.change.type === 'diagnostic').length, 0, 'native command lists are not unsupported events')
      assert.equal(journal(h).length, 1)
    })
    await check('prompts travel as literal ACP text; argv is fixed and no approval/trust/sandbox bypass flag exists', async () => {
      const h = await setup(); consent(h)
      const prompts = ['--force --trust $(touch INJECTED) ; echo "中文"\n--yolo', 'logout', 'help', 'update']
      for (let i = 0; i < prompts.length; i++) { await send(h, prompts[i]); await turns(h, i + 1, 'literal prompt ' + i) }
      assert.deepEqual(journal(h).map(call => call.prompt), prompts)
      for (const call of journal(h)) {
        assert.deepEqual(call.args, ['acp'])
        assert.equal(call.privateToken, false); assert.equal(call.nodePreload, false); assert.equal(call.browserDisabled, true)
      }
      assert.equal(fs.existsSync(path.join(h.cwd, 'INJECTED')), false)
      assert.equal(fs.existsSync(path.join(h.cwd, 'cursor-fixture-subcommands.jsonl')), false, 'no other Cursor command may run')
    })
    await check('the second turn loads the exact native session; repeated native tool IDs do not collide', async () => {
      const h = await setup(); consent(h)
      await send(h, 'turn one'); const one = await settle(h), nativeId = one.identity.reference.locator
      await send(h, 'turn two'); await turns(h, 2, 'second turn')
      const two = await snapshot(h), calls = journal(h)
      assert.equal(calls[0].loaded, false); assert.equal(calls[1].loaded, true); assert.equal(calls[1].sessionId, nativeId)
      assert.equal(two.tools.length, 2); assert.notEqual(two.tools[0].id, two.tools[1].id)
      assert.equal(two.messages.filter(m => m.role === 'user').length, 2)
      assert.equal(JSON.stringify(two).includes('HISTORY REPLAY'), false)
    })
    await check('model selection is not offered, because Cursor ACP would rewrite the global default model', async () => {
      const h = await setup()
      assert.equal(h.session.capabilities.optional.models.level, 'unsupported'); assert.equal(h.session.operations.models, undefined)
      await assert.rejects(h.writes.selectModel(h.id, 'cursor-model:any'), code('unsupported'))
      assert.equal(fs.existsSync(path.join(h.cwd, 'cursor-acp-fixture.jsonl')), false, 'no ACP traffic without a message')
    })
    await check('history delete only forgets sPi references, closes the live owner and runs no native command', async () => {
      const h = await setup(); consent(h); await send(h, 'first'); await settle(h)
      const reference = h.session.identity.reference, upper = { ...reference, locator: reference.locator.toUpperCase() }
      assert.doesNotThrow(() => requireAgentOperation(h.backend.capabilities.optional.historyDelete, true, h.backend.operationScopes.historyDelete))
      assert.throws(() => requireAgentOperation(h.backend.capabilities.optional.historyRename, true, h.backend.operationScopes.historyRename), code('unsupported'))
      assert.deepEqual((await h.manager.catalog.resolve({ host: { kind: 'local' }, reference: upper })).reference, reference)
      assert.deepEqual(await h.manager.catalog.list({ agentBackendId: 'cursor' }), [])
      await assert.rejects(h.backend.catalog.mutate({ ...reference, locator: '../chat' }, port => port.delete()), code('invalid-request'))
      await assert.rejects(h.backend.catalog.mutate(reference, port => port.rename('name')), code('unsupported'))
      assert.equal(h.backend.ownsSession(h.id), true)
      await h.backend.catalog.mutate(upper, port => port.delete())
      assert.equal(h.backend.ownsSession(h.id), false)
      assert.equal(h.manager.listSessionBindings().some(binding => binding.sessionId === h.id), false)
      assert.equal(await h.backend.ownerForReference(reference), undefined)
      await h.backend.catalog.mutate(reference, port => port.delete())
      assert.equal(journal(h).length, 1, 'delete never invokes Cursor')
    })
    await check('Outbox serializes turns, preserves edits/idempotency and drains once after process close', async () => {
      const h = await setup(); consent(h)
      await send(h, 'FIXTURE_WAIT', 'first-id')
      await until(() => journal(h).length === 1, 'first run started')
      await send(h, 'second', 'second-id'); await send(h, 'second', 'second-id')
      await until(() => h.backend.outbox.snapshot(h.id).items.some(i => i.text === 'second'), 'second queued')
      const item = h.backend.outbox.snapshot(h.id).items.find(i => i.text === 'second')
      h.writes.editPendingMessage(h.id, item.id, item.revision)
      const editing = h.backend.outbox.snapshot(h.id).items.find(i => i.id === item.id)
      h.writes.updatePendingMessage(h.id, item.id, editing.revision, 'edited second', [])
      assert.equal(journal(h).length, 1)
      fs.writeFileSync(path.join(h.cwd, 'cursor-fixture-release'), '')
      await turns(h, 2, 'one queued delivery')
      assert.deepEqual(journal(h).map(c => c.prompt), ['FIXTURE_WAIT', 'edited second'])
      assert.equal(h.backend.outbox.snapshot(h.id).items.length, 0)
    })
    await check('a final response does not settle a still-running server; Stop pauses Outbox and never claims confirmed tool cancellation', async () => {
      const h = await setup(); consent(h)
      await send(h, 'FIXTURE_RESULT_HANG'); await until(() => h.events.some(e => e.change.type === 'block' && e.change.block?.complete), 'stream content')
      await sleep(80)
      assert.equal((await snapshot(h)).state.task.status, 'active')
      await send(h, 'must stay queued')
      const receipt = await h.session.cancel()
      assert.equal(receipt.status, 'requested')
      const s = await settle(h)
      assert.equal(s.state.task.outcome, 'cancelled'); assert.equal(s.queue.paused, true)
      await sleep(80); assert.equal(journal(h).length, 1)
    })
    await check('reentrant Stop observers cannot recursively pause or send another run', async () => {
      const h = await setup(); consent(h); await send(h, 'FIXTURE_HANG')
      await until(() => journal(h).length === 1, 'running before reentrant Stop')
      let reentries = 0
      const off = h.manager.subscribeSession(h.id, event => {
        if (event.change.type === 'queue' && event.change.queue.paused && reentries < 3) { reentries++; void h.session.cancel() }
      })
      try { await h.session.cancel(); await settle(h); assert.equal(journal(h).length, 1); assert.ok(reentries <= 2) }
      finally { off() }
    })
    await check('UI loss stops the owned server and cannot drain a queued prompt after UI returns', async () => {
      const h = await setup(); consent(h)
      await send(h, 'FIXTURE_HANG'); await until(() => journal(h).length === 1, 'hanging run')
      await send(h, 'queued before UI loss'); h.setLive(false)
      await settle(h); h.setLive(true); await sleep(100)
      assert.equal(journal(h).length, 1); assert.equal(h.backend.outbox.snapshot(h.id).paused, true)
    })
    await check('same durable session attaches to one writer, conflicting cwd/foreign references are refused and close releases ownership', async () => {
      const h = await setup(); consent(h); await send(h, 'persist native identity'); const s = await settle(h), reference = s.identity.reference
      const attached = await h.manager.openOrAttach({ agentBackendId: 'cursor', profileId: 'acp', cwd: h.cwd, reference }, () => 'must-not-create', lease)
      assert.equal(attached.sessionId, h.id)
      const alias = await h.manager.openOrAttach({ agentBackendId: 'cursor', profileId: 'acp', cwd: h.cwd, reference: { ...reference, locator: reference.locator.toUpperCase() } }, () => 'uppercase-must-not-spawn', lease)
      assert.equal(alias.sessionId, h.id)
      await assert.rejects(h.manager.openOrAttach({ agentBackendId: 'cursor', profileId: 'acp', cwd: temp, reference }, () => 'different-cwd', lease), code('conflict'))
      await assert.rejects(h.backend.resolveOpenReference({ ...reference, locator: '../private/path' }, h.cwd), code('invalid-request'))
      await h.manager.closeSession(h.id)
      assert.equal(h.backend.ownsSession(h.id), false); assert.equal(await h.backend.ownerForReference(reference), undefined)
      const next = await h.manager.openOrAttach({ agentBackendId: 'cursor', profileId: 'acp', cwd: h.cwd, reference }, () => 'reopened', lease)
      assert.equal(next.identity.reference.locator, reference.locator); assert.equal(journal(h).length, 1, 'restore must not replay any message')
    })
    for (const mode of ['FIXTURE_BAD_JSON', 'FIXTURE_WRONG_SESSION', 'FIXTURE_LARGE_FRAME']) await check('bad ACP traffic fails closed without raw JSON or replay: ' + mode, async () => {
      const h = await setup(); consent(h); await send(h, mode); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.state.ready, false); assert.equal(s.state.transport.status, 'exited')
      assert.equal(s.queue.paused, true); assert.equal(journal(h).length, 1)
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
      await assert.rejects(send(h, 'no implicit recovery'), code('unavailable'))
    })
    await check('Stop mid-frame is a clean cancellation: the truncated tail is discarded and the next turn loads the same session', async () => {
      const h = await setup(); consent(h)
      await send(h, 'FIXTURE_PARTIAL_HANG'); await until(() => journal(h).length === 1 && h.session.identity.reference, 'session known before the cut frame')
      await sleep(80)
      await h.session.cancel(); const s = await settle(h), nativeId = s.identity.reference.locator
      assert.equal(s.state.task.outcome, 'cancelled'); assert.equal(s.state.ready, true); assert.equal(s.state.transport.status, 'healthy')
      await send(h, 'turn after stop'); await turns(h, 2, 'next turn after Stop')
      assert.equal(journal(h)[1].loaded, true); assert.equal(journal(h)[1].sessionId, nativeId)
      const next = await snapshot(h); assert.equal(next.state.task.outcome, 'completed'); assert.equal(next.state.transport.status, 'healthy')
    })
    await check('Stop before a session exists does not permanently disable the session', async () => {
      const h = await setup(); consent(h); fixtureMarker(h, 'pre-init-hang')
      await send(h, 'never prompted'); await until(() => acpJournal(h).some(x => x.method === 'initialize'), 'ACP server started')
      await sleep(80); await h.session.cancel()
      const s = await settle(h); assert.equal(s.state.task.outcome, 'cancelled'); assert.equal(s.state.ready, true); assert.equal(s.state.transport.status, 'healthy')
      assert.equal(s.identity.reference, undefined); assert.equal(journal(h).length, 0)
      fixtureMarker(h, 'pre-init-hang', false)
      await send(h, 'fresh session after early stop'); await turns(h, 1, 'next turn after early Stop')
      assert.equal(journal(h)[0].loaded, false)
      assert.equal((await snapshot(h)).state.task.outcome, 'completed')
    })
    await check('a truncated frame WITHOUT an owned stop is still corrupt traffic and fails closed', async () => {
      const h = await setup(); consent(h); await send(h, 'FIXTURE_PARTIAL_EXIT'); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.state.ready, false); assert.equal(s.state.transport.status, 'exited')
      await assert.rejects(send(h, 'no implicit recovery'), code('unavailable'))
    })
    await check('production resource guards retain the 64 MiB / 1024 tool-call limits', () => {
      const { CURSOR_TOOL_CALL_LIMIT, CURSOR_STREAM_LIMIT, CursorLimitError } = load('src/main/agents/backends/cursor/limits.ts')
      assert.equal(CURSOR_TOOL_CALL_LIMIT, 1024); assert.equal(CURSOR_STREAM_LIMIT, 64 * 1024 * 1024)
      const projection = new CursorProjection('tool-boundary', () => {}, () => {})
      projection.begin('boundary')
      for (let i = 0; i <= CURSOR_TOOL_CALL_LIMIT; i++) {
        const update = { sessionUpdate: 'tool_call', toolCallId: 'tool-' + i, kind: 'execute', rawInput: { command: 'true' } }
        if (i < CURSOR_TOOL_CALL_LIMIT) projection.update(update)
        else assert.throws(() => projection.update(update), error => error instanceof CursorLimitError && error.limit === 'tool-count-limit')
      }
    })
    for (const [mode, label] of [['FIXTURE_TOOL_FLOOD', 'tool count'], ['FIXTURE_STREAM_FLOOD', 'stream bytes']]) await check('exceeding the per-turn resource cap (' + label + ', scaled fixture) stops that turn only; the session stays retryable', async () => {
      const h = await setup({ scaledLimits: true }); consent(h)
      await send(h, mode); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.state.ready, true); assert.equal(s.state.transport.status, 'healthy')
      assert.equal(s.queue.paused, true); assert.ok(h.events.some(e => e.change.type === 'notification' && e.change.notification.code === 'cursor-turn-limit'))
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
      await send(h, 'retry after limit'); await turns(h, 2, 'retry after limit')
      assert.equal(journal(h)[1].loaded, true); assert.equal(journal(h)[1].sessionId, s.identity.reference.locator)
      assert.equal((await snapshot(h)).state.task.outcome, 'completed')
    })
    await check('a launcher replaced after the tab opened (CLI self-update) is re-selected before sending', async () => {
      const h = await setup({ rediscover: true }); consent(h)
      fs.appendFileSync(h.launcher.path, '\n// self-updated\n')
      assert.throws(() => validateCursorLauncher(h.launcher), code('unavailable'))
      await send(h, 'after self-update'); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'completed'); assert.equal(s.state.transport.status, 'healthy'); assert.equal(journal(h).length, 1)
    })
    await check('a launcher that cannot be re-selected is reported as an unresponsive transport, then recovers when it returns', async () => {
      const h = await setup({ rediscover: true }); consent(h)
      const moved = h.launcher.path + '.moved'; fs.renameSync(h.launcher.path, moved)
      await assert.rejects(send(h, 'launcher is gone'), code('unavailable'))
      const failed = await snapshot(h); assert.equal(failed.state.transport.status, 'unresponsive')
      assert.ok(h.events.some(e => e.change.type === 'notification' && e.change.notification.code === 'cursor-launcher-unavailable')); assert.equal(journal(h).length, 0)
      fs.renameSync(moved, h.launcher.path)
      const previous = process.env.PATH // Negative discovery is cached per search environment for a few seconds.
      try {
        process.env.PATH = previous + path.delimiter + path.join(temp, 'cursor-retry-search')
        await send(h, 'launcher is back'); const s = await settle(h)
        assert.equal(s.state.task.outcome, 'completed'); assert.equal(s.state.transport.status, 'healthy')
      } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous }
    })
    await check('missing result and provider errors fail the turn; classified errors never echo their native body', async () => {
      for (const mode of ['FIXTURE_MISSING_RESULT', 'FIXTURE_PROVIDER_ERROR']) {
        const h = await setup(); consent(h); await send(h, mode); const s = await settle(h)
        assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.state.transport.status, 'healthy'); assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
        const ending = s.messages.find(m => m.role === 'assistant').ending
        assert.equal(ending.reason, 'error'); assert.equal(ending.error.code, mode === 'FIXTURE_PROVIDER_ERROR' ? 'rate-limit' : 'unknown')
      }
    })
    await check('an authentication failure before any session fences the tab without echoing the native message', async () => {
      const h = await setup(); consent(h); fixtureMarker(h, 'auth-error'); await send(h, 'needs login'); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.state.transport.status, 'exited'); assert.equal(s.identity.reference, undefined)
      assert.equal(s.messages.find(m => m.role === 'assistant').ending.error.code, 'auth')
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_')); assert.equal(journal(h).length, 0)
    })
    await check('unknown updates and unsupported content are bounded diagnostics, not raw transcript blobs', async () => {
      const h = await setup(); consent(h); await send(h, 'FIXTURE_FUTURE'); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'completed')
      assert.equal(h.events.filter(e => e.change.type === 'diagnostic').length, 1)
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
    })
    await check('unsupported features are not emulated by prompts, permissions or model calls', async () => {
      const h = await setup()
      await assert.rejects(h.writes.compact(h.id), code('unsupported'))
      await assert.rejects(h.writes.legacyPrompt(h.id, '/compact', 'normal'), code('unsupported'))
      await assert.rejects(h.writes.deliver(h.id, 'steer', 'steer', []), code('unsupported'))
      consent(h)
      await assert.rejects(h.session.submit({ id: 'image', text: 'image', images: [{ mimeType: 'image/png', data: 'AQ==' }] }), code('unsupported'))
      await assert.rejects(send(h, 'x'.repeat(65537)), code('invalid-request'))
      assert.equal(journal(h).length, 0)
    })
    await check('disposal waits for owned process death, escalates ignored signals and cannot reopen the backend on shutdown', async () => {
      const h = await setup(); consent(h); await send(h, 'FIXTURE_IGNORE_SIGNALS')
      await until(() => journal(h).length === 1 && h.events.some(e => e.change.type === 'block'), 'signal-resistant server ready')
      const closing = h.manager.closeAll()
      await assert.rejects(send(h, 'shutdown race'), code('unavailable'))
      await closing
      assert.equal(h.backend.ownedSessionIds().length, 0); assert.equal(journal(h).length, 1)
    })
    await check('projection keeps identical repeated chunks, refuses duplicate results and late updates, and bounds content', () => {
      const events = [], p = new CursorProjection('test', e => events.push(e), () => {})
      const text = value => p.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
      p.begin('one'); text('哈'); text('哈'); text('哈')
      p.update({ sessionUpdate: 'tool_call', toolCallId: 'repeat', kind: 'read' }); text(' tail'); text(' tail')
      p.result(true)
      assert.throws(() => p.result(true)); assert.throws(() => text('late'))
      p.finish('completed')
      assert.equal(p.messages[1].blocks.filter(b => b.kind === 'text').map(b => b.text).join(''), '哈哈哈 tail tail')
      p.begin('two'); p.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'x'.repeat(1024 * 1024) } })
      assert.throws(() => p.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'x' } }))
      p.update({ sessionUpdate: 'tool_call', toolCallId: 'repeat', kind: 'read' })
      assert.equal(new Set(p.messages.map(m => m.id)).size, p.messages.length)
      assert.equal(new Set(p.tools.map(t => t.id)).size, 2)
    })
    completed = true; console.log('RESULT PASS', passed, 'Cursor ACP checks; synthetic subprocesses, zero real model calls')
  } finally { await Promise.allSettled(managers.map(manager => manager.closeAll())) }
})().catch(error => { console.error(error); process.exitCode = 1 })
