const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..'), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-cursor-test-'))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, temp, module)
const { AgentManager } = load('src/main/agents/agentManager.ts')
const { CursorAgentBackend } = load('src/main/agents/backends/cursor/cursorAgentBackend.ts')
const { CursorProjection } = load('src/main/agents/backends/cursor/projection.ts')
const { findCursorLauncher, validateCursorLauncher, cursorEnvironment, cursorPromptRoute, runCursor } = load('src/main/agents/backends/cursor/runtime.ts')
const { publicEvent, publicSnapshot } = load('src/main/agents/agentApiCodec.ts')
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
function journal(h) { const f = path.join(h.cwd, 'cursor-fixture-invocations.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [] }
// Extra synthetic producers for stop/limit regressions. Every other prompt is delegated to the shared fixture.
const wrapperSource = fixture => `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto')
const args = process.argv.slice(2), at = args.indexOf('--'), prompt = at >= 0 ? args.slice(at + 1).join(' ') : ''
const special = ['FIXTURE_PARTIAL_HANG', 'FIXTURE_PARTIAL_EXIT', 'FIXTURE_PRE_INIT_HANG', 'FIXTURE_TOOL_FLOOD', 'FIXTURE_STREAM_FLOOD']
if (!special.includes(prompt)) { require(${JSON.stringify(fixture)}); return }
fs.appendFileSync(path.join(process.cwd(), 'cursor-fixture-invocations.jsonl'), JSON.stringify({ args, prompt, cwd: process.cwd() }) + '\\n')
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : undefined, id = resume || randomUUID()
const emit = e => process.stdout.write(JSON.stringify({ session_id: id, ...e }) + '\\n')
process.on('SIGINT', () => process.exit(130)); process.on('SIGTERM', () => process.exit(143))
const init = () => emit({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'Fixture Model', permissionMode: 'default' })
;(async () => {
  if (prompt === 'FIXTURE_PRE_INIT_HANG') { process.stdout.write(JSON.stringify({ type: 'connection', subtype: 'connecting' }) + '\\n'); setInterval(() => {}, 100); return }
  init()
  if (prompt === 'FIXTURE_PARTIAL_HANG' || prompt === 'FIXTURE_PARTIAL_EXIT') {
    process.stdout.write('{"type":"assistant","message":{"content":[{"type":"te')
    if (prompt === 'FIXTURE_PARTIAL_EXIT') return
    setInterval(() => {}, 100); return
  }
  if (prompt === 'FIXTURE_TOOL_FLOOD') {
    for (let i = 0; i < 1100; i++) emit({ type: 'tool_call', subtype: 'started', call_id: 'flood-' + i, tool_call: { shellToolCall: { args: { command: 'true' } } } })
    setInterval(() => {}, 100); return
  }
  const pad = 'x'.repeat(512 * 1024), line = JSON.stringify({ type: 'connection', pad }) + '\\n'
  for (;;) await new Promise(resolve => process.stdout.write(line, resolve))
})()
`
async function setup(options = {}) {
  const cwd = path.join(temp, 'workspace-' + ++count), bin = path.join(cwd, 'bin'); fs.mkdirSync(bin, { recursive: true })
  const launcherPath = path.join(bin, 'cursor-agent'), fixture = path.join(root, 'scripts/fixtures/cursor-cli-fixture.cjs')
  if (options.extra) fs.writeFileSync(launcherPath, wrapperSource(fixture)); else fs.copyFileSync(fixture, launcherPath)
  fs.chmodSync(launcherPath, 0o755)
  // Exercise the exact cap paths with bounded fixtures; publishing 1024 full tool snapshots obscures the guard with O(n²) test work.
  const mocks = options.scaledLimits ? { './limits': { ...load('src/main/agents/backends/cursor/limits.ts'), CURSOR_TOOL_CALL_LIMIT: 4, CURSOR_STREAM_LIMIT: 256 * 1024 } } : undefined
  const Manager = mocks ? load('src/main/agents/agentManager.ts', mocks).AgentManager : AgentManager
  const Backend = mocks ? load('src/main/agents/backends/cursor/cursorAgentBackend.ts', mocks).CursorAgentBackend : CursorAgentBackend
  const launcher = await findCursorLauncher([bin]), manager = new Manager(); managers.push(manager)
  let live = true
  const backend = new Backend({ manager, hasUi: () => live, resolveLauncher: options.rediscover ? () => findCursorLauncher([bin]) : async () => launcher })
  const identity = { agentBackendId: 'cursor', profileId: options.profileId ?? 'default', sessionId: 'cursor-session-' + count }
  await manager.openSession({ identity, cwd })
  const target = manager.listSessionBindings()[0], events = []
  manager.subscribeSession(identity.sessionId, event => events.push(publicEvent(event)))
  await manager.getSessionSnapshot(identity.sessionId)
  const h = { cwd, bin, launcher, manager, backend, target, id: identity.sessionId, events, setLive(value) { live = value }, writes: manager.getBackendOperations('cursor'), session: backend.session(identity.sessionId) }
  return h
}
function consent(h) {
  const target = { sessionId: h.id, generation: h.target.generation }
  const challenge = h.manager.executionConsent(target, 'test-principal', 'test-challenge', lease)
  h.manager.confirmExecution(target, 'test-principal', challenge.challengeId, lease)
}
const snapshot = h => h.manager.getSessionSnapshot(h.id)
const settle = h => until(async () => { const s = await snapshot(h); return s.state.task?.status === 'settled' && s }, 'task settled')
const send = (h, text, clientId = 'message-' + Math.random().toString(36).slice(2)) => h.writes.submitMessage(h.id, { clientId, text })
const acpJournal = h => fs.readFileSync(path.join(h.cwd, 'cursor-acp-fixture.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
const marker = h => fs.existsSync(path.join(h.cwd, 'cursor-acp-marker'))
const pending = h => until(() => h.manager.currentSessionSnapshot(h.id).interactions[0], 'ACP approval card')
process.once('beforeExit', () => { if (!completed) { console.error('FAIL cursor test completion marker missing'); process.exitCode = 1 } })
;(async () => {
  try {
    await check('ACP manual approval preserves consent, projects options and replies exactly once', async () => {
      const h = await setup({ profileId: 'acp' })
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
    await check('ACP YOLO trusts option kind, ignores labels and never writes a persistent choice', async () => {
      const h = await setup({ profileId: 'acp' }); consent(h); h.writes.setAutomationEnabled(h.id, true)
      await send(h, 'auto'); assert.equal((await settle(h)).state.task.outcome, 'completed'); assert.equal(marker(h), true)
      assert.ok(h.events.some(e => e.change.type === 'interaction-result' && e.change.result.resolution === 'auto-allow-once'))
      const nativeId = h.session.identity.reference.locator
      await send(h, 'direct'); await until(() => h.manager.currentSessionSnapshot(h.id).messages.some(m => m.role === 'assistant' && m.complete && m.blocks.some(b => b.text?.includes('done'))), 'second ACP turn')
      assert.deepEqual(acpJournal(h).filter(x => x.method === 'session/load').map(x => x.params.sessionId), [nativeId])
      assert.equal(JSON.stringify(await snapshot(h)).includes('HISTORY REPLAY'), false)
    })
    await check('ACP manual denial reaches the current request without executing the tool', async () => {
      const h = await setup({ profileId: 'acp' }); consent(h); await send(h, 'deny')
      const approval = await pending(h)
      await h.session.answer(approval.id, { kind: 'submit', values: { action: 'deny' } })
      assert.equal((await settle(h)).state.task.outcome, 'completed'); assert.equal(marker(h), false)
      assert.deepEqual(acpJournal(h).filter(x => x.response).map(x => x.response.outcome), [{ outcome: 'selected', optionId: 'deny' }])
    })
    await check('ACP stops waiting for approval on UI loss or Stop without sending an allow', async () => {
      for (const trigger of ['ui', 'stop']) {
        const h = await setup({ profileId: 'acp' }); consent(h); await send(h, 'wait'); const request = await pending(h)
        if (trigger === 'ui') h.setLive(false); else await h.session.cancel()
        const s = await settle(h); assert.equal(s.state.task.outcome, 'cancelled'); assert.deepEqual(s.interactions, [])
        await assert.rejects(h.session.answer(request.id, { kind: 'submit', values: { action: 'one' } }), code('conflict'))
        assert.equal(marker(h), false); assert.equal(acpJournal(h).some(x => x.response), false)
      }
    })
    await check('ACP never grants malformed, ambiguous or foreign approval requests', async () => {
      for (const mode of ['ambiguous', 'foreign']) {
        const h = await setup({ profileId: 'acp' }); consent(h); h.writes.setAutomationEnabled(h.id, true); await send(h, mode)
        const s = await settle(h); assert.equal(s.state.task.outcome, mode === 'foreign' ? 'failed' : 'completed'); assert.equal(marker(h), false)
        assert.deepEqual(acpJournal(h).filter(x => x.response).map(x => x.response.outcome), mode === 'foreign' ? [] : [{ outcome: 'cancelled' }])
      }
    })
    await check('construction/discovery do not start a task; native launcher replacement is fenced', async () => {
      const h = await setup()
      assert.equal(journal(h).length, 0)
      assert.equal((await h.backend.detect()).status, 'available')
      assert.deepEqual(h.manager.listBackends().map(b => b.agentBackendId), ['cursor'])
      assert.equal(h.backend.capabilities.safety.preExecutionGate.level, 'unsupported')
      assert.equal((await snapshot(h)).automation.available, false)
      fs.appendFileSync(h.launcher.path, '\n// changed\n')
      assert.throws(() => validateCursorLauncher(h.launcher), code('unavailable'))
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
    await check('prompt route discovery fails closed for absent/ambiguous chat action help', async () => {
      const rootHelp = 'Commands:\n  agent [prompt...]  Start the Cursor Agent\n  help [command]  Help'
      const chatHelp = 'Usage: cursor-agent agent [options] [prompt...]\nStart the Cursor Agent\nOptions:\n  --help  Help'
      assert.equal(cursorPromptRoute(rootHelp, chatHelp), 'agent')
      for (const [root, chat] of [['Cursor Agent', chatHelp], [rootHelp, 'Usage: cursor-agent [options] [command] [prompt...]'], [rootHelp, chatHelp + '\nCommands:\n  logout  Unsafe']]) assert.throws(() => cursorPromptRoute(root, chat), code('unavailable'))
      const h = await setup()
      assert.throws(() => runCursor({ ...h.launcher, promptRoute: undefined }, h.cwd, undefined, 'help', () => {}), code('unavailable'))
      assert.equal(journal(h).length, 0)
    })
    await check('fixture exposes the original Commander root-dispatch bug even after --', async () => {
      const h = await setup()
      const run = spawnSync(h.launcher.path, ['--print', '--output-format', 'stream-json', '--stream-partial-output', '--', 'help'], { cwd: h.cwd, env: cursorEnvironment(), encoding: 'utf8', timeout: 5000 })
      assert.equal(run.status, 0); assert.ok(run.stdout.includes('Usage: cursor-agent'))
      const dispatched = fs.readFileSync(path.join(h.cwd, 'cursor-fixture-subcommands.jsonl'), 'utf8')
      assert.equal(JSON.parse(dispatched.trim()).command, 'help')
      assert.equal(journal(h).length, 0, 'root help was dispatched instead of starting a chat')
    })
    await check('all visible/alias/hidden root command names remain literal chat prompts through the dedicated action', async () => {
      const h = await setup(); consent(h)
      const prompts = ['help', 'status', 'whoami', 'logout', 'update', 'upgrade', 'install-shell-integration', 'uninstall-shell-integration', 'login', 'persist', 'create-chat', 'worker', 'models', 'about', 'ls', 'resume', 'mcp', 'plugin', 'generate-rule', 'rule', 'bedrock', 'agent', 'hidden-fixture-side-effect']
      for (let i = 0; i < prompts.length; i++) {
        await send(h, prompts[i]); await until(() => journal(h).length === i + 1 && !h.session.busy, 'literal reserved prompt: ' + prompts[i])
        const call = journal(h)[i], delimiter = call.args.indexOf('--')
        assert.equal(call.args[delimiter - 1], 'agent'); assert.equal(call.prompt, prompts[i])
      }
      assert.equal(fs.existsSync(path.join(h.cwd, 'cursor-fixture-subcommands.jsonl')), false, 'no root command side effects may occur')
      assert.deepEqual(journal(h).map(call => call.prompt), prompts)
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
    await check('unprotected execution requires current explicit consent and a live UI; unsupported YOLO cannot send', async () => {
      const h = await setup()
      await assert.rejects(send(h, 'before consent'), code('unavailable'))
      assert.throws(() => h.writes.setAutomationEnabled(h.id, true), code('unsupported'))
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
      assert.equal(s.messages.flatMap(m => m.blocks).filter(b => b.kind === 'text' && b.messageId.includes('assistant')).map(b => b.text).join(''), '你好🙂 done')
      assert.equal(s.messages.flatMap(m => m.blocks).find(b => b.kind === 'thinking').text, 'Synthetic reasoning')
      assert.equal(s.tools.length, 1); assert.equal(s.tools[0].status, 'succeeded'); assert.equal(s.tools[0].output[0].text, 'SYNTHETIC_OUTPUT')
      assert.ok(s.identity.reference.locator); assert.equal(h.events.filter(e => e.change.type === 'identity').length, 1)
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
      assert.equal(journal(h).length, 1)
    })
    await check('prompts are literal argv after --, no shell/approval/trust/sandbox bypass flags are introduced', async () => {
      const h = await setup(); consent(h)
      const prompt = '--force --trust $(touch INJECTED) ; echo "中文"\n--yolo'
      await send(h, prompt); await settle(h)
      const call = journal(h)[0], delimiter = call.args.indexOf('--')
      assert.equal(call.args.length, delimiter + 2); assert.equal(call.args.at(-1), prompt)
      assert.equal(call.privateToken, false); assert.equal(call.nodePreload, false); assert.equal(call.browserDisabled, true)
      for (const flag of ['--force', '--yolo', '--trust', '--sandbox', '--approve-mcps', '--api-key', '--continue']) assert.ok(!call.args.slice(0, delimiter).includes(flag))
      assert.equal(fs.existsSync(path.join(h.cwd, 'INJECTED')), false)
    })
    await check('second turn resumes the exact native ID; repeated native tool IDs do not collide', async () => {
      const h = await setup(); consent(h)
      await send(h, 'turn one'); const one = await settle(h), nativeId = one.identity.reference.locator
      await send(h, 'turn two'); await until(() => journal(h).length === 2 && !h.session.busy, 'second turn')
      const two = await snapshot(h), calls = journal(h)
      assert.equal(calls[0].args.includes('--resume'), false)
      assert.equal(calls[1].args[calls[1].args.indexOf('--resume') + 1], nativeId)
      assert.equal(two.tools.length, 2); assert.notEqual(two.tools[0].id, two.tools[1].id)
      assert.equal(two.messages.filter(m => m.role === 'user').length, 2)
    })
    await check('model parser matches native current/default formatting and rejects unknown/error output', () => {
      const { parseCursorModelList } = load('src/main/agents/backends/cursor/models.ts')
      assert.deepEqual(parseCursorModelList('\u001b[2mAvailable models\u001b[0m\n\nauto - Auto (default)\nmodel-one - One (current, default)\nmodel-two (current)\n\nTip: use --model <id> to switch.'), [
        { id: 'auto', label: 'Auto', current: false }, { id: 'model-one', label: 'One', current: true }, { id: 'model-two', label: 'model-two', current: true }
      ])
      for (const output of ['ERROR - PRIVATE_AUTH_BODY', 'Available models\n--force - injection', 'Available models\nmodel - One\nmodel - Duplicate', 'No models available for this account.']) assert.throws(() => parseCursorModelList(output), code('unsupported'))
    })
    await check('reading the current model never overrides native model parameters without an explicit user selection', async () => {
      const h = await setup(); await h.session.operations.models.list(); consent(h)
      await send(h, '--help'); await settle(h)
      assert.equal(journal(h).length, 1, 'literal prompt must not invoke CLI help')
      assert.equal(journal(h)[0].args.includes('--model'), false)
    })
    await check('model choices originate from CLI discovery, use opaque keys and cannot inject arbitrary IDs/options', async () => {
      const h = await setup(), models = await h.session.operations.models.list()
      assert.deepEqual(models.map(m => m.label), ['Auto', 'Fixture Model'])
      assert.ok(models.every(m => m.key.startsWith('cursor-model:')))
      await assert.rejects(h.session.operations.models.select('--force'), code('invalid-request'))
      await h.session.operations.models.select(models[1].key); consent(h)
      await send(h, 'model selection'); await settle(h)
      const call = journal(h)[0]
      assert.equal(call.args[call.args.indexOf('--model') + 1], 'fixture-model')
      assert.equal(journal(h).length, 1, 'model enumeration is not a model task')
    })
    await check('closing a session cancels and reaps an in-flight read-only model query', async () => {
      const h = await setup(); fs.writeFileSync(path.join(h.cwd, 'cursor-fixture-model-hang'), '')
      const reading = h.session.operations.models.list().then(() => null, error => error)
      await until(() => fs.existsSync(path.join(h.cwd, 'cursor-fixture-model-pid')), 'model query started')
      const pid = Number(fs.readFileSync(path.join(h.cwd, 'cursor-fixture-model-pid'), 'utf8'))
      await h.manager.closeSession(h.id)
      assert.equal((await reading).code, 'unavailable')
      assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH')
      assert.equal(h.backend.ownsSession(h.id), false); assert.equal(journal(h).length, 0)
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
      await until(() => journal(h).length === 2 && !h.session.busy, 'one queued delivery')
      assert.deepEqual(journal(h).map(c => c.prompt), ['FIXTURE_WAIT', 'edited second'])
      assert.equal(h.backend.outbox.snapshot(h.id).items.length, 0)
    })
    await check('a result event does not settle a still-running CLI; Stop pauses Outbox and never claims confirmed tool cancellation', async () => {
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
    await check('UI loss stops the owned CLI and cannot drain a queued prompt after UI returns', async () => {
      const h = await setup(); consent(h)
      await send(h, 'FIXTURE_HANG'); await until(() => journal(h).length === 1, 'hanging run')
      await send(h, 'queued before UI loss'); h.setLive(false)
      await settle(h); h.setLive(true); await sleep(100)
      assert.equal(journal(h).length, 1); assert.equal(h.backend.outbox.snapshot(h.id).paused, true)
    })
    await check('same durable chat attaches to one writer, conflicting cwd/foreign references are refused and close releases ownership', async () => {
      const h = await setup(); consent(h); await send(h, 'persist native identity'); const s = await settle(h), reference = s.identity.reference
      const attached = await h.manager.openOrAttach({ agentBackendId: 'cursor', profileId: 'default', cwd: h.cwd, reference }, () => 'must-not-create', lease)
      assert.equal(attached.sessionId, h.id)
      const alias = await h.manager.openOrAttach({ agentBackendId: 'cursor', profileId: 'default', cwd: h.cwd, reference: { ...reference, locator: reference.locator.toUpperCase() } }, () => 'uppercase-must-not-spawn', lease)
      assert.equal(alias.sessionId, h.id)
      await assert.rejects(h.manager.openOrAttach({ agentBackendId: 'cursor', profileId: 'default', cwd: temp, reference }, () => 'different-cwd', lease), code('conflict'))
      await assert.rejects(h.backend.resolveOpenReference({ ...reference, locator: '../private/path' }, h.cwd), code('invalid-request'))
      await h.manager.closeSession(h.id)
      assert.equal(h.backend.ownsSession(h.id), false); assert.equal(await h.backend.ownerForReference(reference), undefined)
      const next = await h.manager.openOrAttach({ agentBackendId: 'cursor', profileId: 'default', cwd: h.cwd, reference }, () => 'reopened', lease)
      assert.equal(next.identity.reference.locator, reference.locator); assert.equal(journal(h).length, 1, 'restore must not replay any message')
    })
    for (const mode of ['FIXTURE_BAD_JSON', 'FIXTURE_WRONG_SESSION', 'FIXTURE_LARGE_FRAME', 'FIXTURE_CONFLICTING_RESULT']) await check('bad CLI traffic fails closed without raw JSON or replay: ' + mode, async () => {
      const h = await setup(); consent(h); await send(h, mode); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.state.ready, false); assert.equal(s.state.transport.status, 'exited')
      assert.equal(s.queue.paused, true); assert.equal(journal(h).length, 1)
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
      await assert.rejects(send(h, 'no implicit recovery'), code('unavailable'))
    })
    await check('Stop mid-frame is a clean cancellation: the truncated tail is discarded and the next turn resumes the same chat', async () => {
      const h = await setup({ extra: true }); consent(h)
      await send(h, 'FIXTURE_PARTIAL_HANG'); await until(() => journal(h).length === 1 && h.session.nativeId, 'init received before the cut frame')
      await sleep(80)
      await h.session.cancel(); const s = await settle(h), nativeId = s.identity.reference.locator
      assert.equal(s.state.task.outcome, 'cancelled'); assert.equal(s.state.ready, true); assert.equal(s.state.transport.status, 'healthy')
      await send(h, 'turn after stop'); await until(() => journal(h).length === 2 && !h.session.busy, 'next turn after Stop')
      const call = journal(h)[1]; assert.equal(call.args[call.args.indexOf('--resume') + 1], nativeId)
      const next = await snapshot(h); assert.equal(next.state.task.outcome, 'completed'); assert.equal(next.state.transport.status, 'healthy')
    })
    await check('Stop before system/init (no native chat yet) does not permanently disable the session', async () => {
      const h = await setup({ extra: true }); consent(h)
      await send(h, 'FIXTURE_PRE_INIT_HANG'); await until(() => journal(h).length === 1, 'run started')
      await sleep(80); await h.session.cancel()
      const s = await settle(h); assert.equal(s.state.task.outcome, 'cancelled'); assert.equal(s.state.ready, true); assert.equal(s.state.transport.status, 'healthy')
      await send(h, 'fresh chat after early stop'); await until(() => journal(h).length === 2 && !h.session.busy, 'next turn after early Stop')
      assert.equal(journal(h)[1].args.includes('--resume'), false)
      assert.equal((await snapshot(h)).state.task.outcome, 'completed')
    })
    await check('a truncated frame WITHOUT an owned stop is still corrupt traffic and fails closed', async () => {
      const h = await setup({ extra: true }); consent(h); await send(h, 'FIXTURE_PARTIAL_EXIT'); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.state.ready, false); assert.equal(s.state.transport.status, 'exited')
      await assert.rejects(send(h, 'no implicit recovery'), code('unavailable'))
    })
    await check('production resource guards retain the 64 MiB / 1024 tool-call limits', () => {
      const { CURSOR_TOOL_CALL_LIMIT, CURSOR_STREAM_LIMIT, CursorLimitError } = load('src/main/agents/backends/cursor/limits.ts')
      assert.equal(CURSOR_TOOL_CALL_LIMIT, 1024); assert.equal(CURSOR_STREAM_LIMIT, 64 * 1024 * 1024)
      const projection = new CursorProjection('tool-boundary', () => {}, () => {})
      projection.begin('boundary')
      for (let i = 0; i <= CURSOR_TOOL_CALL_LIMIT; i++) {
        const event = { type: 'tool_call', subtype: 'started', call_id: 'tool-' + i, tool_call: { shellToolCall: { args: { command: 'true' } } } }
        if (i < CURSOR_TOOL_CALL_LIMIT) projection.receive(event)
        else assert.throws(() => projection.receive(event), error => error instanceof CursorLimitError && error.limit === 'tool-count-limit')
      }
    })
    for (const [mode, label] of [['FIXTURE_TOOL_FLOOD', 'tool count'], ['FIXTURE_STREAM_FLOOD', 'stream bytes']]) await check('exceeding the per-turn resource cap (' + label + ', scaled fixture) stops that turn only; the session stays retryable', async () => {
      const h = await setup({ extra: true, scaledLimits: true }); consent(h)
      await send(h, mode); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'failed'); assert.equal(s.state.ready, true); assert.equal(s.state.transport.status, 'healthy')
      assert.equal(s.queue.paused, true); assert.ok(h.events.some(e => e.change.type === 'notification' && e.change.notification.code === 'cursor-turn-limit'))
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
      await send(h, 'retry after limit'); await until(() => journal(h).length === 2 && !h.session.busy, 'retry after limit')
      const call = journal(h)[1]; assert.equal(call.args[call.args.indexOf('--resume') + 1], s.identity.reference.locator)
      assert.equal((await snapshot(h)).state.task.outcome, 'completed')
    })
    await check('a launcher replaced after the tab opened (CLI self-update) is re-selected before sending', async () => {
      const h = await setup({ rediscover: true }); consent(h)
      fs.appendFileSync(h.launcher.path, '\n// self-updated\n')
      assert.throws(() => validateCursorLauncher(h.launcher), code('unavailable'))
      await send(h, 'after self-update'); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'completed'); assert.equal(s.state.transport.status, 'healthy'); assert.equal(journal(h).length, 1)
    })
    await check('model discovery refreshes a self-updated launcher before any chat message is sent', async () => {
      const h = await setup({ rediscover: true })
      fs.appendFileSync(h.launcher.path, '\n// self-updated before model picker\n')
      assert.throws(() => validateCursorLauncher(h.launcher), code('unavailable'))
      const models = await h.session.operations.models.list()
      assert.ok(models.length > 0); assert.equal(journal(h).length, 0, 'a model read never starts a chat')
      assert.equal((await snapshot(h)).state.transport.status, 'healthy')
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
    await check('missing result is a failure; classified provider/auth errors never echo their native body', async () => {
      for (const mode of ['FIXTURE_MISSING_RESULT', 'FIXTURE_PROVIDER_ERROR', 'FIXTURE_AUTH_ERROR']) {
        const h = await setup(); consent(h); await send(h, mode); const s = await settle(h)
        assert.equal(s.state.task.outcome, 'failed'); assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
        const ending = s.messages.find(m => m.role === 'assistant').ending
        assert.equal(ending.reason, 'error'); assert.equal(ending.error.code, mode === 'FIXTURE_AUTH_ERROR' ? 'auth' : mode === 'FIXTURE_PROVIDER_ERROR' ? 'rate-limit' : 'unknown')
      }
    })
    await check('unknown events are bounded standard diagnostics, not raw transcript blobs', async () => {
      const h = await setup(); consent(h); await send(h, 'FIXTURE_FUTURE'); const s = await settle(h)
      assert.equal(s.state.task.outcome, 'completed')
      assert.equal(h.events.filter(e => e.change.type === 'diagnostic').length, 1)
      assert.ok(!JSON.stringify([s, h.events]).includes('PRIVATE_'))
    })
    await check('unsupported features are not emulated by prompts, permissions or model calls', async () => {
      const h = await setup()
      await assert.rejects(h.session.answer('unknown', { kind: 'cancel' }), code('unsupported'))
      await assert.rejects(h.writes.compact(h.id), code('unsupported'))
      await assert.rejects(h.writes.legacyPrompt(h.id, '/compact', 'normal'), code('unsupported'))
      consent(h)
      await assert.rejects(h.session.submit({ id: 'image', text: 'image', images: [{ mimeType: 'image/png', data: 'AQ==' }] }), code('unsupported'))
      await assert.rejects(send(h, 'x'.repeat(65537)), code('invalid-request'))
      assert.equal(journal(h).length, 0)
    })
    await check('disposal waits for owned process death, escalates ignored signals and cannot reopen the backend on shutdown', async () => {
      const h = await setup(); consent(h); await send(h, 'FIXTURE_IGNORE_SIGNALS')
      await until(() => journal(h).length === 1 && h.events.some(e => e.change.type === 'block'), 'signal-resistant CLI ready')
      const closing = h.manager.closeAll()
      await assert.rejects(send(h, 'shutdown race'), code('unavailable'))
      await closing
      assert.equal(h.backend.ownedSessionIds().length, 0); assert.equal(journal(h).length, 1)
    })
    await check('segment summaries are reconciled without losing identical repeated deltas at native flush boundaries', () => {
      const p = new CursorProjection('repeated', () => {}, () => {})
      const text = value => p.receive({ type: 'assistant', message: { content: [{ type: 'text', text: value }] } })
      p.begin('repeat'); text('哈'); text('哈'); text('哈'); text('哈哈哈')
      p.receive({ type: 'retry', subtype: 'scheduled' })
      text(' tail'); text(' tail')
      p.receive({ type: 'result', subtype: 'success', is_error: false, result: '哈哈哈 tail' }); p.finish('completed')
      assert.equal(p.messages[1].blocks.filter(b => b.kind === 'text').map(b => b.text).join(''), '哈哈哈 tail')
      p.begin('unsupported stream'); text('delta without its required summary')
      assert.throws(() => p.receive({ type: 'result', subtype: 'success', is_error: false, result: 'delta without its required summary' }))
    })
    await check('projection refuses duplicate/conflicting finals and bounds repeated thinking, with unique IDs across runs', () => {
      const events = [], p = new CursorProjection('test', e => events.push(e), () => {})
      p.begin('one'); p.receive({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } })
      p.receive({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } })
      p.receive({ type: 'result', subtype: 'success', is_error: false, result: 'partial suffix' })
      assert.throws(() => p.receive({ type: 'result', subtype: 'success', is_error: false, result: 'partial suffix' }))
      p.finish('completed'); assert.equal(p.messages[1].blocks[0].text, 'partial suffix')
      p.begin('two'); p.receive({ type: 'thinking', subtype: 'delta', text: 'x'.repeat(1024 * 1024) })
      assert.throws(() => p.receive({ type: 'thinking', subtype: 'delta', text: 'x' }))
      assert.equal(new Set(p.messages.map(m => m.id)).size, p.messages.length)
    })
    completed = true; console.log('RESULT PASS', passed, 'Cursor CLI checks; synthetic subprocesses, zero real model calls')
  } finally { await Promise.allSettled(managers.map(manager => manager.closeAll())) }
})().catch(error => { console.error(error); process.exitCode = 1 })
