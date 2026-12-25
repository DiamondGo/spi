// Real Claude Code end-to-end check through the built, bundled adapter (requires `npm run build` and an
// installed, signed-in claude; makes a few short Haiku calls). Creates one conversation in a temporary
// directory and permanently deletes it at the end.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const root = path.resolve(__dirname, '..'), temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-claude-native-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, temp, module)
const { AgentManager } = load('src/main/agents/agentManager.ts')
const { ClaudeAgentBackend } = load('src/main/agents/backends/claude/claudeAgentBackend.ts')
const { findClaudeLauncher } = load('src/main/agents/backends/claude/runtime.ts')
const lease = { assertCurrent() {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(read, description, timeout = 180000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const value = await read(); if (value) return value; await sleep(100) }
  throw Error('Timeout: ' + description)
}
const step = (name, started = Date.now()) => console.log(`PASS ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`)
const assistantText = s => s.messages.filter(m => m.role === 'assistant').flatMap(m => m.blocks).filter(b => b.kind === 'text').map(b => b.text).join('')
;(async () => {
  const adapter = path.join(root, 'out/main/claudeAgentAcp.mjs')
  if (!fs.existsSync(adapter)) throw Error('Run npm run build first: ' + adapter)
  // Production runs the bundle with Electron in Node mode; use the same runner here.
  const launcher = await findClaudeLauncher({ runner: require('electron'), adapter })
  console.log('claude', launcher.version, launcher.claude)
  const cwd = path.join(temp, 'workspace'); fs.mkdirSync(cwd)
  const manager = new AgentManager()
  const backend = new ClaudeAgentBackend({ manager, hasUi: () => true, resolveLauncher: async () => launcher, connectTimeoutMs: 120000, historyWaitMs: 60000 })
  let locator
  const open = async (sessionId, reference) => {
    await manager.openSession({ identity: { agentBackendId: 'claude', profileId: 'acp', sessionId, ...(reference ? { reference } : {}) }, cwd })
    const s = await until(async () => { const value = await manager.getSessionSnapshot(sessionId); if (value.state.transport.status === 'exited') throw Error('Claude exited: ' + JSON.stringify(value.notifications)); return value.state.ready && value }, 'Claude connected')
    const target = manager.listSessionBindings().find(binding => binding.sessionId === sessionId)
    const challenge = manager.executionConsent({ sessionId, generation: target.generation }, 'native', 'native-challenge', lease)
    manager.confirmExecution({ sessionId, generation: target.generation }, 'native', challenge.challengeId, lease)
    return s
  }
  const writes = manager.getBackendOperations('claude')
  const send = (id, text) => writes.submitMessage(id, { clientId: 'native-' + Math.random().toString(36).slice(2), text })
  const settled = (id, n) => until(async () => { const s = await manager.getSessionSnapshot(id); return s.state.task?.status === 'settled' && s.state.task.id.endsWith(':task:' + n) && s }, 'turn ' + n)
  try {
    let started = Date.now()
    let s = await open('native-1')
    locator = s.identity.reference.locator
    const session = backend.session('native-1')
    const models = await session.operations.models.list()
    assert.ok(models.some(m => m.key === s.state.selectedModelKey))
    const mode = s.state.options.find(o => o.id === 'mode')
    assert.ok(mode && !mode.choices.some(c => c.id === 'bypassPermissions'))
    step(`new conversation connects with ${models.length} models, options ${s.state.options.map(o => o.id).join('/')} and identity ${locator}`, started)
    const cheap = models.find(m => m.key === 'haiku') ?? models.find(m => /haiku/i.test(m.key + m.label))
    assert.ok(cheap, 'Haiku model available')
    await session.operations.models.select(cheap.key)
    await session.operations.options.set('mode', 'default')
    started = Date.now(); await send('native-1', 'Reply with exactly: SPI_CLAUDE_OK')
    s = await settled('native-1', 1)
    assert.equal(s.state.task.outcome, 'completed'); assert.match(assistantText(s), /SPI_CLAUDE_OK/)
    await until(() => manager.currentSessionSnapshot('native-1').state.contextUsage?.contextWindow > 0, 'context usage')
    step('a turn completes on ' + cheap.key + ' and reports context usage', started)
    started = Date.now(); await send('native-1', 'Run the shell command `uname -s` with your Bash tool (no other tool). If it is denied, reply with exactly: DENIED')
    const approval = await until(() => manager.currentSessionSnapshot('native-1').interactions[0] ?? (manager.currentSessionSnapshot('native-1').state.task?.status === 'settled' && manager.currentSessionSnapshot('native-1').state.task.id.endsWith(':task:2') && 'none'), 'approval or settle')
    if (approval !== 'none') {
      assert.equal(approval.kind, 'tool-approval'); assert.deepEqual(approval.fields[0].choices.map(c => c.id).sort(), ['allow-once', 'reject'])
      await session.answer(approval.id, { kind: 'submit', values: { action: 'reject' } })
      s = await settled('native-1', 2); assert.equal(s.tools.at(-1).status, 'failed')
      step('a native permission request becomes a one-shot approval card and denial is honored', started)
    } else console.log('SKIP permission: Claude did not ask (allowed by the user\'s Claude Code settings)')
    started = Date.now(); await send('native-1', 'Without using any tools, write every integer from 1 to 3000 separated by spaces.')
    await until(() => manager.currentSessionSnapshot('native-1').messages.at(-1)?.role === 'assistant' && manager.currentSessionSnapshot('native-1').state.execution === 'running', 'streaming before stop')
    await sleep(1500); await session.cancel()
    s = await settled('native-1', 3); assert.equal(s.state.task.outcome, 'cancelled')
    writes.resumePendingMessages('native-1')
    await send('native-1', 'Reply with exactly: AFTER_STOP'); s = await settled('native-1', 4)
    assert.match(assistantText(s), /AFTER_STOP/)
    step('Stop cancels through session/cancel and the same conversation continues', started)
    started = Date.now(); await send('native-1', 'Without using any tools, write every integer from 1 to 400 separated by spaces, then stop.')
    await until(() => manager.currentSessionSnapshot('native-1').state.execution === 'running' && manager.currentSessionSnapshot('native-1').messages.at(-1)?.role === 'assistant', 'streaming before steer')
    const steered = await session.operations.steering.submit({ id: 'native-steer', text: 'After the numbers, also write the word STEERED_OK.', images: [] })
    assert.ok(['queued', 'started'].includes(steered.disposition))
    s = await until(async () => { const v = await manager.getSessionSnapshot('native-1'); return v.state.execution === 'idle' && v.state.task?.status === 'settled' && /STEERED_OK/.test(assistantText(v)) && v }, 'steered reply')
    assert.ok(s.messages.some(m => m.role === 'user' && m.blocks.some(b => b.text?.includes('STEERED_OK'))))
    step('steering (' + steered.disposition + ') reaches the model while it works', started)
    await manager.closeSession('native-1')
    started = Date.now()
    s = await open('native-2', { agentBackendId: 'claude', profileId: 'acp', locator })
    assert.match(assistantText(s), /SPI_CLAUDE_OK/); assert.ok(s.messages.some(m => m.role === 'user' && m.blocks.some(b => b.text?.includes('AFTER_STOP'))))
    assert.equal(s.state.selectedModelKey, cheap.key)
    step('reopening replays the history and Claude restores the selected model', started)
    await manager.closeSession('native-2')
    started = Date.now()
    const reference = { agentBackendId: 'claude', profileId: 'acp', locator }
    await backend.catalog.mutate(reference, mutation => mutation.rename('sPi native rename'))
    const rows = await manager.catalog.list({ agentBackendId: 'claude', cwd })
    assert.deepEqual(rows.map(row => row.reference.locator), [locator]); assert.equal(rows[0].label, 'sPi native rename')
    step('the closed conversation is renamed natively and listed for its directory', started)
    started = Date.now()
    await backend.catalog.mutate(reference, mutation => mutation.delete())
    assert.deepEqual(await manager.catalog.list({ agentBackendId: 'claude', cwd }), [])
    locator = undefined
    step('deletion permanently removes the Claude transcript', started)
    console.log('RESULT PASS real Claude Code end-to-end')
  } finally {
    if (locator) await backend.catalog.mutate({ agentBackendId: 'claude', profileId: 'acp', locator }, mutation => mutation.delete()).catch(() => {})
    await manager.closeAll().catch(() => {})
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
