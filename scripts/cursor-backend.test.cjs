const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const root = path.resolve(__dirname, '..'), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-cursor-test-'))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, temp, module)
const { AgentManager } = load('src/main/agents/agentManager.ts')
const { CursorAgentBackend, parseCursorPermission, cursorTitle } = load('src/main/agents/backends/cursor/cursorAgentBackend.ts')
const { CursorProjection } = load('src/main/agents/backends/cursor/projection.ts')
const { findCursorLauncher, validateCursorLauncher, cursorEnvironment, isCursorAcpHelp } = load('src/main/agents/backends/cursor/runtime.ts')
const { publicEvent, publicSnapshot } = load('src/main/agents/agentApiCodec.ts')
const { requireAgentOperation } = load('src/main/agents/agentBackend.ts')
const { AGENT_HISTORY_FORGET_SCOPE } = load('src/shared/agent/types.ts')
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
const journal = h => lines(path.join(h.dir, 'cursor-fixture-invocations.jsonl'))
const acpJournal = h => lines(path.join(h.dir, 'cursor-acp-fixture.jsonl'))
const fixtureMarker = (h, name, on = true) => { const file = path.join(h.dir, 'cursor-fixture-' + name); if (on) fs.writeFileSync(file, ''); else fs.rmSync(file, { force: true }) }
/** A shared fixture directory models one machine's Cursor data; each setup gets a fresh workspace. */
async function setup(options = {}) {
  const dir = options.dir ?? path.join(temp, 'cursor-' + ++count), cwd = path.join(dir, 'workspace-' + ++count), bin = path.join(dir, 'bin')
  fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(bin, { recursive: true })
  const launcherPath = path.join(bin, 'cursor-agent')
  fs.copyFileSync(path.join(root, 'scripts/fixtures/cursor-cli-fixture.cjs'), launcherPath); fs.chmodSync(launcherPath, 0o755)
  for (const name of options.markers ?? []) fs.writeFileSync(path.join(dir, 'cursor-fixture-' + name), '')
  process.env.CURSOR_FIXTURE_DIR = dir
  const launcher = await findCursorLauncher([bin]), manager = options.manager ?? new AgentManager(); if (!options.manager) managers.push(manager)
  let live = true
  const backend = options.backend ?? new CursorAgentBackend({
    manager, hasUi: () => live,
    resolveLauncher: options.rediscover ? () => findCursorLauncher([bin]) : async () => launcher,
    connectTimeoutMs: options.connectTimeoutMs ?? 5000,
    historyWaitMs: options.historyWaitMs ?? 3000
  })
  const identity = { agentBackendId: 'cursor', profileId: 'acp', sessionId: 'cursor-session-' + count, ...(options.reference ? { reference: options.reference } : {}) }
  await manager.openSession({ identity, cwd: options.cwd ?? cwd })
  const events = []
  manager.subscribeSession(identity.sessionId, event => events.push(publicEvent(event)))
  const h = { dir, cwd: options.cwd ?? cwd, bin, launcher, manager, backend, id: identity.sessionId, events, setLive(value) { live = value }, writes: manager.getBackendOperations('cursor'), session: backend.session(identity.sessionId) }
  h.target = () => manager.listSessionBindings().find(binding => binding.sessionId === h.id)
  return h
}
const snapshot = h => h.manager.getSessionSnapshot(h.id)
const ready = h => until(async () => { const s = await snapshot(h); return s.state.ready && s.state.transport.status === 'healthy' && s }, 'cursor connected')
function consent(h) {
  const target = { sessionId: h.id, generation: h.target().generation }
  const challenge = h.manager.executionConsent(target, 'test-principal', 'test-challenge', lease)
  h.manager.confirmExecution(target, 'test-principal', challenge.challengeId, lease)
}
const settle = (h, n = 1) => until(async () => { const s = await snapshot(h); return s.state.task?.status === 'settled' && s.state.task.id.endsWith(':task:' + n) && s }, 'task settled ' + n)
const send = (h, text, images, clientId = 'message-' + Math.random().toString(36).slice(2)) => h.writes.submitMessage(h.id, { clientId, text, ...(images ? { images } : {}) })
const marker = h => fs.existsSync(path.join(h.cwd, 'cursor-acp-marker'))
const pending = h => until(() => h.manager.currentSessionSnapshot(h.id).interactions[0], 'ACP approval card')
const assistantText = s => s.messages.filter(m => m.role === 'assistant').flatMap(m => m.blocks).filter(b => b.kind === 'text').map(b => b.text).join('')
const notifications = h => h.events.filter(e => e.change.type === 'notification').map(e => e.change.notification.code)
process.once('beforeExit', () => { if (!completed) { console.error('FAIL cursor test completion marker missing'); process.exitCode = 1 } })
;(async () => {
  try {
    await check('discovery requires the hidden ACP server entry and accepts its native usage line', async () => {
      assert.equal(isCursorAcpHelp('Usage: cursor agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server'), true)
      assert.equal(isCursorAcpHelp('Usage: agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server'), true)
      assert.equal(isCursorAcpHelp('Usage: cursor agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server\n\nCommands:\n  logout'), false)
      assert.equal(isCursorAcpHelp("error: unknown command 'acp'"), false)
      const bin = path.join(temp, 'no-acp-cli'); fs.mkdirSync(bin)
      fs.writeFileSync(path.join(bin, 'cursor-agent'), "#!/usr/bin/env node\nconst a=process.argv.slice(2).join(' ')\nif(a==='--help')console.log('Usage: cursor-agent\\n\\nStart the Cursor Agent')\nelse if(a==='--version')console.log('2025.01.01-old')\nelse{console.error(\"error: unknown command 'acp'\");process.exit(1)}\n", { mode: 0o755 })
      await assert.rejects(findCursorLauncher([bin]), code('unavailable'))
    })
    await check('a new session connects in the background, publishes identity, read-only model, mode and commands', async () => {
      const h = await setup()
      const s = await ready(h)
      assert.match(s.identity.reference.locator, /^[0-9a-f-]{36}$/)
      assert.equal(s.capabilities.optional.models.level, 'unsupported', 'model switching stays disabled to avoid mutating global Cursor config')
      assert.equal(h.session.operations.models, undefined)
      assert.equal(s.state.selectedModelKey, 'Fixture Opus 5.5', 'active model name is shown read-only')
      assert.deepEqual(s.state.options.map(o => [o.id, o.label, o.value, o.choices.map(c => c.id).join()]), [['mode', '模式', 'agent', 'agent,plan,ask']])
      assert.equal(s.capabilities.optional.options.level, 'supported')
      await until(() => h.manager.currentSessionSnapshot(h.id).capabilities.optional.commands.level === 'supported', 'commands')
      assert.deepEqual((await h.session.operations.commands.list()).map(c => c.label), ['/simplify', '/multi-model-review'])
      assert.equal(s.capabilities.optional.historyDelete.scope[0], AGENT_HISTORY_FORGET_SCOPE)
      assert.equal(s.capabilities.safety.preExecutionGate.level, 'unsupported')
      assert.equal(journal(h).length, 0)
      await assert.rejects(h.manager.openSession({ identity: { agentBackendId: 'cursor', profileId: 'default', sessionId: 'old-cli-profile' }, cwd: h.cwd }))
    })
    await check('manual approval preserves consent, links tool metadata and replies once; YOLO answers allow-once', async () => {
      const h = await setup(); await ready(h)
      assert.equal((await snapshot(h)).automation.available, true)
      await assert.rejects(send(h, 'manual'), code('unavailable'))
      consent(h); await send(h, 'manual')
      const approval = await pending(h)
      assert.deepEqual(approval.fields[0].choices.map(x => x.id), ['deny', 'one'])
      assert.equal(approval.approval.toolName, 'run_command')
      assert.ok(approval.toolCallId, 'approval links to projected tool call')
      assert.equal(marker(h), false)
      const reply = { kind: 'submit', values: { action: 'one' } }
      await h.session.answer(approval.id, reply)
      await assert.rejects(h.session.answer(approval.id, reply), code('conflict'))
      let s = await settle(h)
      assert.equal(s.state.task.outcome, 'completed'); assert.equal(marker(h), true)
      assert.deepEqual(s.interactions, [])
      assert.deepEqual(acpJournal(h).filter(x => x.permission).map(x => x.permission), [{ outcome: 'selected', optionId: 'one' }])
      assert.equal(s.tools[0].name, 'run_command'); assert.equal(s.tools[0].status, 'succeeded')

      fs.rmSync(path.join(h.cwd, 'cursor-acp-marker'), { force: true })
      h.writes.setAutomationEnabled(h.id, true)
      await send(h, 'auto'); s = await settle(h, 2)
      assert.equal(s.state.task.outcome, 'completed'); assert.equal(marker(h), true)
      assert.ok(h.events.some(e => e.change.type === 'interaction-result' && e.change.result.resolution === 'auto-allow-once'))
      assert.equal(acpJournal(h).filter(x => x.method === 'initialize').length, 1, 'persistent server reused across turns')
    })
    await check('manual denial fails the tool without running it; ambiguous and foreign approvals are cancelled', async () => {
      const h = await setup(); await ready(h); consent(h)
      await send(h, 'deny'); const approval = await pending(h)
      await h.session.answer(approval.id, { kind: 'submit', values: { action: 'deny' } })
      let s = await settle(h); assert.equal(marker(h), false); assert.equal(s.tools[0].status, 'failed'); assert.equal(s.tools[0].output[0].text, 'user denied permission')
      h.writes.setAutomationEnabled(h.id, true)
      await send(h, 'ambiguous'); s = await settle(h, 2); assert.equal(marker(h), false)
      await send(h, 'foreign'); s = await settle(h, 3); assert.equal(marker(h), false)
      assert.deepEqual(acpJournal(h).filter(x => x.permission).map(x => x.permission), [{ outcome: 'selected', optionId: 'deny' }, { outcome: 'cancelled' }, { outcome: 'cancelled' }])
    })
    await check('Stop sends session/cancel, cancels waiting approvals and keeps the persistent conversation usable', async () => {
      const h = await setup(); await ready(h); consent(h)
      await send(h, 'slow count')
      await until(() => h.manager.currentSessionSnapshot(h.id).messages.some(m => m.role === 'assistant' && m.blocks.some(b => b.kind === 'text' && b.text.includes('2 '))), 'streaming')
      const receipt = await h.session.cancel(); assert.equal(receipt.status, 'requested')
      let s = await settle(h); assert.equal(s.state.task.outcome, 'cancelled'); assert.equal(s.queue.paused, true)
      assert.ok(acpJournal(h).some(x => x.method === 'session/cancel'))
      assert.ok(notifications(h).includes('cursor-stop-unconfirmed'))
      h.writes.resumePendingMessages(h.id)
      await send(h, 'wait'); await pending(h)
      await h.session.cancel()
      s = await settle(h, 2); assert.equal(s.state.task.outcome, 'cancelled'); assert.equal(marker(h), false); assert.deepEqual(s.interactions, [])
      h.writes.resumePendingMessages(h.id)
      await send(h, 'after stop'); s = await settle(h, 3)
      assert.match(assistantText(s), /echo: after stop/)
      assert.equal(acpJournal(h).filter(x => x.method === 'initialize').length, 1)
    })
    await check('UI loss cancels the active turn and does not drain queued prompts when UI returns', async () => {
      const h = await setup(); await ready(h); consent(h)
      await send(h, 'FIXTURE_HANG')
      await until(() => journal(h).length === 1, 'hanging run')
      await send(h, 'queued before UI loss'); h.setLive(false)
      await settle(h); h.setLive(true); await sleep(80)
      assert.equal(journal(h).length, 1); assert.equal(h.backend.outbox.snapshot(h.id).paused, true)
    })
    await check('mode selection, file diff projection, history listing and full session/load replay work end-to-end', async () => {
      const h = await setup(); await ready(h); consent(h)
      await h.session.operations.options.set('mode', 'plan')
      await assert.rejects(h.session.operations.options.set('mode', 'nope'), code('invalid-request'))
      await assert.rejects(h.writes.selectModel(h.id, 'fx-sonnet[context=200k]'), code('unsupported'))
      assert.equal((await snapshot(h)).state.options[0].value, 'plan')

      await send(h, 'edit file'); let s = publicSnapshot(await settle(h))
      assert.match(assistantText(s), /你好🙂 echo: edit file mode: plan done/)
      assert.equal(s.messages.flatMap(m => m.blocks).find(b => b.kind === 'thinking').text, 'Synthetic reasoning')
      assert.deepEqual(s.tools[0].fileChanges.map(c => [c.kind, path.basename(c.path), c.afterText]), [['create', 'hello.txt', 'hi']])
      assert.equal(s.state.displayName, 'Cursor edit file...')
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))

      const reference = s.identity.reference
      const rows = await h.manager.catalog.list({ agentBackendId: 'cursor', cwd: h.cwd })
      assert.equal(rows.length, 1); assert.equal(rows[0].reference.locator, reference.locator); assert.equal(rows[0].label, 'Cursor edit file...')
      assert.deepEqual(await h.manager.catalog.list({ agentBackendId: 'cursor', cwd: path.join(h.dir, 'elsewhere') }), [])

      await h.manager.closeSession(h.id)
      const again = await setup({ dir: h.dir, cwd: h.cwd, reference })
      s = await ready(again)
      assert.deepEqual(s.messages.map(m => m.role), ['user', 'assistant'])
      assert.equal(s.messages[0].blocks[0].text, 'edit file')
      assert.match(assistantText(s), /你好🙂 echo: edit file mode: plan done/)
      assert.equal(s.tools[0].name, 'write_file'); assert.equal(s.tools[0].status, 'succeeded')
      await until(() => again.manager.currentSessionSnapshot(again.id).state.displayName === 'Cursor edit file...', 'reloaded native title')
      assert.equal(acpJournal(again).filter(x => x.method === 'session/load').length, 1)
    })
    await check('images, large prompts over 64 KiB, slash commands and optional usage updates work natively', async () => {
      const h = await setup({ markers: ['usage'] }); await ready(h); consent(h)
      await until(() => h.manager.currentSessionSnapshot(h.id).capabilities.optional.commands.level === 'supported', 'commands ready')
      const image = { mimeType: 'image/png', data: Buffer.from('png').toString('base64') }
      await send(h, 'look', [image]); let s = await settle(h)
      assert.match(assistantText(s), /images: 1 image\/png/)
      assert.equal(s.messages[0].blocks[0].kind, 'image')
      assert.deepEqual(s.state.contextUsage, { tokens: 1500, contextWindow: 300000, percent: 0.5 })
      assert.equal(s.capabilities.optional.contextUsage.level, 'supported')

      const longText = 'A'.repeat(70 * 1024)
      await send(h, longText); s = await settle(h, 2)
      assert.equal(journal(h)[1].prompt.length, 70 * 1024)

      await h.session.operations.commands.invoke('cursor-command:simplify', 'src/')
      s = await settle(h, 3)
      assert.equal(journal(h)[2].prompt, '/simplify src/')

      const noImg = await setup({ markers: ['no-images'] }); await ready(noImg); consent(noImg)
      await assert.rejects(send(noImg, 'look', [image]), code('unsupported'))
    })
    await check('prompts travel as literal ACP text; Outbox serializes edits and preserves idempotency', async () => {
      const h = await setup(); await ready(h); consent(h)
      await send(h, 'FIXTURE_WAIT', undefined, 'first-id')
      await until(() => journal(h).length === 1, 'first run started')
      await send(h, 'second', undefined, 'second-id'); await send(h, 'second', undefined, 'second-id')
      await until(() => h.backend.outbox.snapshot(h.id).items.some(i => i.text === 'second'), 'second queued')
      const item = h.backend.outbox.snapshot(h.id).items.find(i => i.text === 'second')
      h.writes.editPendingMessage(h.id, item.id, item.revision)
      const editing = h.backend.outbox.snapshot(h.id).items.find(i => i.id === item.id)
      h.writes.updatePendingMessage(h.id, item.id, editing.revision, '--force --yolo $(touch INJECTED)', [])
      fixtureMarker(h, 'release')
      await settle(h, 2)
      assert.deepEqual(journal(h).map(c => c.prompt), ['FIXTURE_WAIT', '--force --yolo $(touch INJECTED)'])
      for (const call of journal(h)) {
        assert.deepEqual(call.args, ['acp'])
        assert.equal(call.privateToken, false); assert.equal(call.nodePreload, false); assert.equal(call.browserDisabled, true)
      }
      assert.equal(fs.existsSync(path.join(h.cwd, 'INJECTED')), false)
      assert.equal(fs.existsSync(path.join(h.dir, 'cursor-fixture-subcommands.jsonl')), false)
    })
    await check('history delete only forgets sPi references, closes the live owner and runs no Cursor command', async () => {
      const h = await setup(); await ready(h); consent(h)
      await send(h, 'first'); await settle(h)
      const reference = h.session.identity.reference, upper = { ...reference, locator: reference.locator.toUpperCase() }
      assert.doesNotThrow(() => requireAgentOperation(h.backend.capabilities.optional.historyDelete, true, h.backend.operationScopes.historyDelete))
      assert.throws(() => requireAgentOperation(h.backend.capabilities.optional.historyRename, true, h.backend.operationScopes.historyRename), code('unsupported'))
      assert.deepEqual((await h.manager.catalog.resolve({ host: { kind: 'local' }, reference: upper })).reference, reference)
      await assert.rejects(h.backend.catalog.mutate({ ...reference, locator: '../chat' }, port => port.delete()), code('invalid-request'))
      await assert.rejects(h.backend.catalog.mutate(reference, port => port.rename('name')), code('unsupported'))
      await h.backend.catalog.mutate(upper, port => port.delete())
      assert.equal(h.backend.ownsSession(h.id), false)
      assert.equal(await h.backend.ownerForReference(reference), undefined)
      assert.equal(fs.existsSync(path.join(h.dir, 'cursor-fixture-subcommands.jsonl')), false)
    })
    await check('stalled list never blocks sidebar; timeout, auth failure, crash and bad traffic recover cleanly', async () => {
      const stalled = await setup({ markers: ['hang-list'], historyWaitMs: 200 }); await ready(stalled)
      const t0 = Date.now()
      assert.deepEqual(await stalled.manager.catalog.list({ agentBackendId: 'cursor' }), [])
      assert.ok(Date.now() - t0 < 2000)

      const auth = await setup({ markers: ['auth-error'] })
      await until(() => auth.manager.currentSessionSnapshot(auth.id).state.transport.status === 'exited', 'auth exited')
      assert.ok(notifications(auth).includes('cursor-auth-failed'))
      assert.ok(!JSON.stringify(auth.events).includes('PRIVATE_'))
      fixtureMarker(auth, 'auth-error', false)
      await auth.manager.recover({ sessionId: auth.id, generation: auth.target().generation }, lease)
      await ready(auth)

      const timed = await setup({ markers: ['hang-open'], connectTimeoutMs: 300 })
      await until(() => timed.manager.currentSessionSnapshot(timed.id).state.transport.status === 'exited', 'connect timeout')
      assert.ok(notifications(timed).includes('cursor-connect-timeout'))
      fixtureMarker(timed, 'hang-open', false)
      await timed.manager.recover({ sessionId: timed.id, generation: timed.target().generation }, lease)
      await ready(timed)

      const h = await setup({ rediscover: true }); await ready(h); consent(h)
      await send(h, 'before crash'); await settle(h)
      fixtureMarker(h, 'crash-on-prompt')
      await send(h, 'trigger crash'); const crashed = await settle(h, 2)
      assert.equal(crashed.state.task.outcome, 'failed'); assert.equal(crashed.state.transport.status, 'exited')
      assert.ok(notifications(h).includes('cursor-exited'))
      fixtureMarker(h, 'crash-on-prompt', false)
      // Simulate CLI self-update before recovery.
      fs.appendFileSync(h.launcher.path, '\n// self-updated\n')
      assert.throws(() => validateCursorLauncher(h.launcher), code('unavailable'))
      await h.manager.recover({ sessionId: h.id, generation: h.target().generation }, lease)
      const recovered = await ready(h)
      assert.match(assistantText(recovered), /echo: before crash/)

      const bad = await setup(); await ready(bad); consent(bad)
      await send(bad, 'FIXTURE_BAD_JSON'); const failed = await settle(bad)
      assert.equal(failed.state.task.outcome, 'failed')
      // Malformed traffic fails the turn at once; the transport reads exited once the process has gone.
      await until(() => bad.manager.currentSessionSnapshot(bad.id).state.transport.status === 'exited', 'malformed transport exited')
      assert.ok(!JSON.stringify([failed, bad.events]).includes('PRIVATE_'))
    })
    await check('provider error and future updates classify cleanly without echoing private native bodies', async () => {
      const h = await setup(); await ready(h); consent(h)
      await send(h, 'FIXTURE_PROVIDER_ERROR'); let s = await settle(h)
      assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.messages.find(m => m.role === 'assistant').ending.error.code, 'rate-limit')
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
      h.writes.resumePendingMessages(h.id)
      await send(h, 'FIXTURE_FUTURE'); s = await settle(h, 2)
      assert.equal(s.state.task.outcome, 'completed')
      assert.ok(h.events.some(e => e.change.type === 'diagnostic'))
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
    })
    await check('shutdown aborts in-flight discovery, negative discovery caches per PATH and env stays isolated', async () => {
      const previous = { ...process.env }
      try {
        process.env.SPI_PERMISSION_TOKEN = 'PRIVATE_TOKEN'; process.env.NODE_OPTIONS = '--private-test'; process.env.CURSOR_API_ENDPOINT = 'https://example.invalid'; process.env.ELECTRON_RUN_AS_NODE = '1'
        const env = cursorEnvironment()
        assert.equal(env.SPI_PERMISSION_TOKEN, undefined); assert.equal(env.NODE_OPTIONS, undefined); assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
        assert.equal(env.CURSOR_API_ENDPOINT, process.env.CURSOR_API_ENDPOINT); assert.equal(env.NO_OPEN_BROWSER, '1')
      } finally { for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]; Object.assign(process.env, previous) }

      const manager = new AgentManager(); managers.push(manager)
      let probes = 0
      const backend = new CursorAgentBackend({ manager, hasUi: () => true, resolveLauncher: async () => { probes++; throw Error('missing') } })
      assert.equal((await backend.detect()).status, 'unavailable')
      assert.equal((await backend.detect()).status, 'unavailable')
      assert.equal(probes, 1)
      const prevPath = process.env.PATH
      try { process.env.PATH = prevPath + path.delimiter + path.join(temp, 'new-path'); await backend.detect(); assert.equal(probes, 2) }
      finally { if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath }
    })
    await check('unsupported features remain unsupported; disposal closes owned servers cleanly', async () => {
      const h = await setup(); await ready(h); consent(h)
      await assert.rejects(h.writes.compact(h.id), code('unsupported'))
      await assert.rejects(h.writes.deliver(h.id, 'steer', 'steer', []), code('unsupported'))
      await send(h, 'FIXTURE_IGNORE_SIGNALS')
      await until(() => h.manager.currentSessionSnapshot(h.id).state.execution === 'running', 'running')
      const closing = h.manager.closeAll()
      await assert.rejects(send(h, 'late'), code('unavailable'))
      await closing
      assert.equal(h.backend.ownedSessionIds().length, 0)
    })
    await check('projection replays chunked history, bounds output and sanitizes permissions/titles', () => {
      const events = [], p = new CursorProjection('test', e => events.push(e))
      p.beginReplay()
      p.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'he' } })
      p.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'llo' } })
      p.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })
      p.update({ sessionUpdate: 'tool_call', toolCallId: 'a', name: 'run_command', status: 'in_progress', rawInput: {} })
      p.endReplay()
      assert.deepEqual(events.map(e => e.type), ['history'])
      assert.equal(events[0].tools[0].status, 'cancelled')
      p.begin('live', [])
      p.update({ sessionUpdate: 'tool_call', toolCallId: 'b', kind: 'execute', status: 'in_progress', rawInput: {} })
      p.update({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'x'.repeat(200000) } }] })
      assert.ok(p.tools[1].output[0].text.length < 70000)
      const options = [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }, { optionId: 'b', name: 'Deny', kind: 'reject_once' }]
      const parsed = parseCursorPermission('x', { toolCall: { toolCallId: 't', title: 'uname -a', name: 'run_command' }, options }, 'tool-1')
      assert.equal(parsed.toolCallId, 'tool-1'); assert.equal(parsed.approval.toolName, 'run_command')
      assert.equal(cursorTitle('Cursor\uFFFD title\u0000'), 'Cursor title')
      assert.equal(cursorTitle('  \u0000 '), undefined)
    })
    completed = true; console.log('RESULT PASS', passed, 'Cursor ACP checks; synthetic subprocesses, zero real model calls')
  } finally { await Promise.allSettled(managers.map(manager => manager.closeAll())) }
})().catch(error => { console.error(error); process.exitCode = 1 })
