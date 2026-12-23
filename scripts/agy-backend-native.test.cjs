// Real agy end-to-end check (requires an installed, signed-in agy; makes a few short model calls).
// Creates one conversation in a temporary directory and permanently deletes it at the end.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const root = path.resolve(__dirname, '..'), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agy-native-'))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, temp, module)
const { AgentManager } = load('src/main/agents/agentManager.ts')
const { AgyAgentBackend } = load('src/main/agents/backends/agy/agyAgentBackend.ts')
const { findAgyLauncher, agyRun } = load('src/main/agents/backends/agy/runtime.ts')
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
  const launcher = await findAgyLauncher()
  console.log('agy', launcher.version, launcher.path)
  const cwd = path.join(temp, 'workspace'); fs.mkdirSync(cwd)
  const manager = new AgentManager()
  const backend = new AgyAgentBackend({ manager, hasUi: () => true, resolveLauncher: async () => launcher, settingsFile: path.join(temp, 'agy-sessions.json'), connectTimeoutMs: 120000, historyWaitMs: 60000 })
  let locator
  const open = async (sessionId, reference) => {
    await manager.openSession({ identity: { agentBackendId: 'agy', profileId: 'acp', sessionId, ...(reference ? { reference } : {}) }, cwd })
    const s = await until(async () => { const value = await manager.getSessionSnapshot(sessionId); if (value.state.transport.status === 'exited') throw Error('agy exited: ' + JSON.stringify(value.notifications)); return value.state.ready && value }, 'agy connected')
    const target = manager.listSessionBindings().find(binding => binding.sessionId === sessionId)
    const challenge = manager.executionConsent({ sessionId, generation: target.generation }, 'native', 'native-challenge', lease)
    manager.confirmExecution({ sessionId, generation: target.generation }, 'native', challenge.challengeId, lease)
    return s
  }
  const writes = manager.getBackendOperations('agy')
  const send = (id, text) => writes.submitMessage(id, { clientId: 'native-' + Math.random().toString(36).slice(2), text })
  const settled = (id, n) => until(async () => { const s = await manager.getSessionSnapshot(id); return s.state.task?.status === 'settled' && s.state.task.id.endsWith(':task:' + n) && s }, 'turn ' + n)
  try {
    let started = Date.now()
    let s = await open('native-1')
    locator = s.identity.reference.locator
    const session = backend.session('native-1')
    const models = await session.operations.models.list()
    assert.ok(models.length > 0); assert.ok(models.some(m => m.key === s.state.selectedModelKey))
    assert.equal(s.state.options[0]?.id, 'mode')
    step('new conversation connects with models ' + models.length + ', mode and identity ' + locator, started)
    const cheap = models.find(m => /hydrogen-low/.test(m.key)) ?? models.find(m => /-low$/.test(m.key)) ?? models[0]
    await session.operations.models.select(cheap.key)
    started = Date.now(); await send('native-1', 'Reply with exactly: SPI_AGY_OK')
    s = await settled('native-1', 1)
    assert.equal(s.state.task.outcome, 'completed'); assert.match(assistantText(s), /SPI_AGY_OK/)
    assert.ok(s.state.contextUsage?.contextWindow > 0)
    step('a turn completes on ' + cheap.key + ' and reports context usage', started)
    started = Date.now(); await send('native-1', 'Run the shell command `uname -s` with your command tool (no other tool). If it is denied, reply with exactly: DENIED')
    const approval = await until(() => manager.currentSessionSnapshot('native-1').interactions[0] ?? (manager.currentSessionSnapshot('native-1').state.task?.status === 'settled' && 'none'), 'approval or settle')
    if (approval !== 'none') {
      assert.equal(approval.kind, 'tool-approval')
      await session.answer(approval.id, { kind: 'submit', values: { action: approval.approval.actions.find(a => a.effect === 'deny-once').id } })
      s = await settled('native-1', 2); assert.equal(s.tools.at(-1).status, 'failed')
      step('a native permission request becomes an approval card and denial is honored', started)
    } else console.log('SKIP permission: agy did not ask (allowed by the user\'s agy settings)')
    started = Date.now(); await send('native-1', 'Without using any tools, write every integer from 1 to 2000 separated by spaces.')
    await until(() => manager.currentSessionSnapshot('native-1').messages.at(-1)?.role === 'assistant' && manager.currentSessionSnapshot('native-1').state.execution === 'running', 'streaming before stop')
    await sleep(1500); await session.cancel()
    s = await settled('native-1', 3); assert.equal(s.state.task.outcome, 'cancelled')
    writes.resumePendingMessages('native-1')
    await send('native-1', 'Reply with exactly: AFTER_STOP'); s = await settled('native-1', 4)
    assert.match(assistantText(s), /AFTER_STOP/)
    step('Stop cancels through session/cancel and the same conversation continues', started)
    await manager.closeSession('native-1')
    started = Date.now()
    s = await open('native-2', { agentBackendId: 'agy', profileId: 'acp', locator })
    assert.match(assistantText(s), /SPI_AGY_OK/); assert.ok(s.messages.some(m => m.role === 'user' && m.blocks.some(b => b.text?.includes('AFTER_STOP'))))
    assert.equal(s.state.selectedModelKey, cheap.key)
    step('reopening replays the history and restores the selected model', started)
    started = Date.now()
    const rows = await manager.catalog.list({ agentBackendId: 'agy', cwd })
    assert.deepEqual(rows.map(row => row.reference.locator), [locator]); assert.ok(rows[0].label)
    step('the conversation is listed for its directory as "' + rows[0].label + '"', started)
    started = Date.now()
    await backend.catalog.mutate({ agentBackendId: 'agy', profileId: 'acp', locator }, mutation => mutation.delete())
    assert.equal(backend.ownsSession('native-2'), false)
    const check = await agyRun(launcher.path, ['conversations', 'clean', '--dry-run', locator])
    assert.equal(check.code, 1); assert.match(check.stderr, /not found/)
    locator = undefined
    step('deletion closes the tab and permanently removes the agy conversation', started)
    console.log('RESULT PASS real agy end-to-end')
  } finally {
    await manager.closeAll().catch(() => {})
    if (locator) await agyRun(launcher.path, ['conversations', 'clean', '--yes', locator], undefined, 30000).catch(() => {})
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
