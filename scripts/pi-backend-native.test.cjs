// Native integration of the actual production backend build; no core recompilation or fake backend.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http')
const { spawnSync, execFileSync } = require('node:child_process'), { pathToFileURL } = require('node:url'), { createHash } = require('node:crypto')
const root = path.resolve(__dirname, '..')
if (process.argv[2] !== '--isolated') {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-native-backend-')))
  try {
    const pi = process.env.SPI_TEST_PI_PATH || execFileSync(process.platform === 'win32' ? 'where' : 'which', ['pi'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
    const env = { HOME: sandbox, USERPROFILE: sandbox, PI_CODING_AGENT_DIR: path.join(sandbox, 'agent'), XDG_CONFIG_HOME: path.join(sandbox, 'config'), XDG_DATA_HOME: path.join(sandbox, 'data'), XDG_CACHE_HOME: path.join(sandbox, 'cache'), TMPDIR: sandbox, TMP: sandbox, TEMP: sandbox, APPDATA: path.join(sandbox, 'appdata'), LOCALAPPDATA: path.join(sandbox, 'localappdata'), CI: '1' }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'SHELL']) if (process.env[key] !== undefined) env[key] = process.env[key]
    const actualAgent = path.join(sandbox, 'dotfiles/pi-agent'); fs.mkdirSync(actualAgent, { recursive: true })
    fs.symlinkSync(actualAgent, env.PI_CODING_AGENT_DIR, process.platform === 'win32' ? 'junction' : 'dir')
    for (const dir of Object.values(env).filter(value => typeof value === 'string' && value.startsWith(sandbox))) fs.mkdirSync(dir, { recursive: true })
    const run = spawnSync(process.execPath, [__filename, '--isolated', sandbox, pi], { cwd: root, env, stdio: 'inherit', timeout: 120_000 })
    if (run.error) throw run.error
    process.exitCode = run.status === 0 ? 0 : 1
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }) }
} else {
  const sandbox = process.argv[3], pi = process.argv[4], workspace = path.join(sandbox, 'workspace')
  const reportDir = path.join(root, '.pi', 'verification', 'pi-backend-native', new Date().toISOString().replace(/[:.]/g, '-'))
  const results = [], events = [], legacy = [], closed = [], holdersDirectory = path.join(sandbox, 'output-holders'); let backend, server
  const releaseOutputHolders = () => {
    if (fs.existsSync(holdersDirectory)) for (const file of fs.readdirSync(holdersDirectory)) fs.unlinkSync(path.join(holdersDirectory, file))
  }
  let stopping = false, modelCalls = 0, releaseLiveStream, heldLiveStream = false
  const interrupt = async () => {
    if (stopping) return
    stopping = true
    // Only this host's owned native writer is signalled; never kill by process name.
    const runtime = backend?.native.backendRuntime('native-integration')
    if (runtime) await runtime.terminate().catch(() => {})
    try { await backend?.writes.shutdown() } catch { /* Interrupt still releases only this host's server. */ }
    releaseOutputHolders()
    server?.closeAllConnections(); server?.close()
    process.exit(1)
  }
  process.once('SIGTERM', interrupt); process.once('SIGINT', interrupt)
  const waitFor = async (fn, label) => { const deadline = Date.now() + 15_000; while (Date.now() < deadline) { if (fn()) return; await new Promise(resolve => setTimeout(resolve, 20)) } throw Error('Native integration timeout: ' + label) }
  const pass = name => { results.push(name); console.log('PASS', name) }
  ;(async () => { try {
    fs.mkdirSync(workspace); fs.mkdirSync(holdersDirectory); fs.mkdirSync(reportDir, { recursive: true })
    fs.writeFileSync(path.join(workspace, 'native.txt'), 'PI_NATIVE_TOOL_OUTPUT中文🙂')
    fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ compaction: { enabled: false, reserveTokens: 512, keepRecentTokens: 1 } }))
    server = http.createServer(async (req, res) => {
      modelCalls++
      let raw = ''; for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw), naming = raw.includes('SPI_SESSION_TITLE')
      if (!naming && raw.includes('FAIL_REQUEST')) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'PRIVATE_PROVIDER_BODY Authentication rejected', type: 'authentication_error' } })); return }
      const last = body.messages.at(-1), content = naming ? '本地会话标题' : 'NATIVE_LOOPBACK_OK中文🙂\u2028\u2029'
      let call
      if (!naming && last.role === 'user') call = { id: 'native-read', name: 'read', input: { path: 'native.txt' } }
      else if (!naming && last.role === 'tool' && last.tool_call_id === 'native-read') call = { id: 'native-edit', name: 'edit', input: { path: 'native.txt', edits: [{ oldText: 'PI_NATIVE_TOOL_OUTPUT中文🙂', newText: 'PI_NATIVE_EDITED中文🙂' }] } }
      const chunks = call
        ? [{ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } }] }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }]
        : [{ choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const chunk of chunks) {
        res.write('data: ' + JSON.stringify({ id: 'native-response', object: 'chat.completion.chunk', created: 1, model: 'native-fixture', ...chunk }) + '\n\n')
        if (!call && !naming && !heldLiveStream) { heldLiveStream = true; await new Promise(resolve => { releaseLiveStream = resolve }) }
      }
      res.end('data: [DONE]\n\n')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const provider = path.join(sandbox, 'provider.mjs'), wrapper = path.join(sandbox, 'pi'), compactionsFile = path.join(sandbox, 'compactions.jsonl')
    const compactions = () => fs.existsSync(compactionsFile) ? fs.readFileSync(compactionsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
    // Each owned holder exits when its sandbox marker disappears (also on interrupted cleanup).
    // No signals by PID/name, user descendants, or lasting daemons. The 30s cap is a final fallback.
    const holderProgram = `const fs=require('node:fs');setInterval(()=>{if(!fs.existsSync(process.argv[1]))process.exit(0)},50);setTimeout(()=>process.exit(0),30000)`
    fs.writeFileSync(provider, `import {spawn} from 'node:child_process';import {writeFileSync,appendFileSync} from 'node:fs';import {randomUUID} from 'node:crypto';import {join} from 'node:path';
export default function(pi){
  pi.on('session_before_compact',async event=>{
    appendFileSync(${JSON.stringify(compactionsFile)},JSON.stringify({instructions:event.customInstructions})+'\\n');
    await new Promise(resolve=>setTimeout(resolve,250));
    return{compaction:{summary:'NATIVE_LOOPBACK_OK中文🙂 compacted summary '+(event.customInstructions||'default'),firstKeptEntryId:event.preparation.firstKeptEntryId,tokensBefore:event.preparation.tokensBefore}};
  });
  pi.registerCommand('native-notify',{description:'native integration',handler:async(_args,ctx)=>ctx.ui.notify('公开通知','warning')});
  for(const exit of [false,true])pi.registerCommand(exit?'native-hold-output-exit':'native-hold-output',{description:'isolated inherited stdout fixture',handler:async(_args,ctx)=>{
    const marker=join(${JSON.stringify(holdersDirectory)},randomUUID());writeFileSync(marker,'owned output holder');
    const child=spawn(process.execPath,['-e',${JSON.stringify(holderProgram)},marker],{stdio:['ignore','inherit','ignore']});child.unref();
    ctx.ui.notify('NATIVE_HELD_STDOUT中文🙂','warning');if(exit)setTimeout(()=>process.exit(0),25);
  }});
  pi.registerProvider('spi-native',{api:'openai-completions',baseUrl:'http://127.0.0.1:${server.address().port}/v1',apiKey:'local-fixture',models:[{id:'native-fixture',name:'Native loopback',reasoning:false,input:['text'],contextWindow:32768,maxTokens:4096,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]})}`)
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec ' + quote(pi) + ' --no-extensions --extension ' + quote(provider) + ' --provider spi-native --model native-fixture "$@"\n', { mode: 0o700 })
    const artifact = path.join(root, 'out/main/piAgentBackend.js')
    const { PiAgentBackend } = await import(pathToFileURL(artifact).href)
    backend = new PiAgentBackend({ piPath: wrapper, extensionPath: path.join(root, 'out/main/permissionExtension.js'), hasUi: () => true, nodePath: () => process.execPath, onNativeEvent: event => legacy.push(event), onNativeClosed: id => closed.push(id) })
    const session = await backend.createSession({ identity: { sessionId: 'native-integration', agentBackendId: 'pi', profileId: 'default' }, cwd: workspace, emit: event => events.push(event) })
    assert.equal(backend.native.size, 1)
    assert.equal(backend.native.constructor.name, 'PiManager')
    assert.equal(backend.manager, backend.manager)
    assert.equal(backend.manager.listBackends()[0], backend)
    assert.equal(backend.manager.hasBackend('pi'), true)
    assert.equal(backend.manager.getCompaction('pi'), backend.native.compactions, 'formal backend and legacy facade share the manager-owned compaction coordinator')
    assert.equal(backend.manager.getLifecycle('pi'), backend.native.lifecycle, 'formal backend and legacy facade share the manager-owned lifecycle coordinator')
    assert.equal(backend.manager.getOutbox('pi'), backend.native.messages, 'formal backend and legacy facade share the manager-owned neutral outbox')
    assert.equal(backend.manager.getInteractions('pi'), backend.native.extensionUi.interactions, 'formal backend and legacy facade share the manager-owned interaction arbiter')
    const snapshot = await session.getSnapshot(); assert.equal(snapshot.state.ready, true)
    assert.ok(snapshot.state.selectedModelKey)
    await session.operations.models.select(snapshot.state.selectedModelKey)
    assert.equal((await session.getSnapshot()).state.selectedModelKey, snapshot.state.selectedModelKey, 'public descriptor key resolves through the private selection to a real model RPC')
    if (snapshot.identity.reference) assert.ok(fs.existsSync(snapshot.identity.reference.locator), 'an initial reference must already be durable')
    pass('production manager/facade/backend binding opens one real Pi with an isolated native history/bridge')
    const rawFileState = await backend.native.backendRuntime('native-integration').sendCommand('get_state'), viewFileState = await backend.native.getState('native-integration')
    assert.ok(rawFileState.sessionFile.startsWith(process.env.PI_CODING_AGENT_DIR + path.sep))
    const physicalAgent = fs.realpathSync(process.env.PI_CODING_AGENT_DIR)
    assert.notEqual(physicalAgent, process.env.PI_CODING_AGENT_DIR); assert.ok(viewFileState.sessionFile.startsWith(physicalAgent + path.sep))
    assert.notEqual(rawFileState.sessionFile, viewFileState.sessionFile); assert.equal(backend.native.getCwd('native-integration'), workspace)
    pass('real Pi linked Agent root keeps its raw RPC spelling while the initial owner view uses physical file identity')
    const ack = await session.submit({ id: 'native-prompt', text: 'Run the deterministic native read and edit fixture', images: [] })
    assert.equal(ack.disposition, 'started')
    await waitFor(() => releaseLiveStream && events.some(event => event.change.type === 'message' && !event.change.message.complete && event.change.message.blocks.some(block => block.kind === 'text' && block.text.includes('NATIVE_LOOPBACK_OK')) || event.change.type === 'block' && (event.change.operation === 'append' ? event.change.text : event.change.block.text || '').includes('NATIVE_LOOPBACK_OK')), 'held real partial output')
    const liveCalls = modelCalls, live = await session.getSnapshot(), partial = live.messages.find(message => !message.complete && message.role === 'assistant')
    assert.ok(partial); assert.equal(partial.blocks.filter(block => block.kind === 'text').map(block => block.text).join(''), 'NATIVE_LOOPBACK_OK中文🙂\u2028\u2029')
    const again = await session.getSnapshot(); assert.equal(again.messages.find(message => !message.complete && message.role === 'assistant').id, partial.id)
    assert.equal(modelCalls, liveCalls); releaseLiveStream(); releaseLiveStream = undefined
    pass('real active Pi snapshot retains full partial output and stable identity without another model call')
    await waitFor(() => events.some(event => event.change.type === 'state' && event.change.state.task?.status === 'settled'), 'task settled')
    const after = await session.getSnapshot()
    assert.ok(after.identity.reference?.locator.startsWith(physicalAgent), 'a real persisted conversation publishes its canonical durable reference')
    const liveFileState = await backend.native.getState('native-integration'), historyRows = await backend.history.scanSessions(workspace), recentRows = await backend.history.scanRecent()
    assert.ok(historyRows.some(row => row.path === liveFileState.sessionFile)); assert.ok(recentRows.some(row => row.path === liveFileState.sessionFile))
    assert.equal(backend.history.existingSessionFileKey(rawFileState.sessionFile), liveFileState.sessionFile)
    assert.equal((await backend.native.backendRuntime('native-integration').sendCommand('get_state')).sessionFile, rawFileState.sessionFile)
    await backend.writes.checkHealth('native-integration')
    assert.equal(legacy.filter(event => event.event.type === 'spi_session_health' && event.event.state).at(-1).event.state.sessionFile, liveFileState.sessionFile)
    pass('real Pi linked-root live state, directory/recent rows and legacy pin identity agree without rewriting native state')
    assert.ok(after.tools.some(tool => tool.output.some(block => block.kind === 'text' && block.text.includes('PI_NATIVE_TOOL_OUTPUT中文🙂'))))
    assert.ok(after.messages.some(message => message.blocks.some(block => block.kind === 'text' && block.text.includes('NATIVE_LOOPBACK_OK中文🙂\u2028\u2029'))))
    assert.equal(backend.native.pendingMessageCount, 0)
    pass('real prompt ACK, private execution gate, tool output, Unicode and settled project to standard DTOs')
    assert.equal(fs.readFileSync(path.join(workspace, 'native.txt'), 'utf8'), 'PI_NATIVE_EDITED中文🙂')
    const edited = after.tools.find(tool => tool.id === 'native-edit' && tool.name === 'edit')
    assert.ok(edited && edited.status === 'succeeded'); assert.ok(Array.isArray(edited.input.edits), 'real Pi uses the modern edits array')
    assert.equal(edited.fileChanges.length, 1)
    const change = edited.fileChanges[0]
    assert.equal(change.path, 'native.txt'); assert.equal(change.beforeText, 'PI_NATIVE_TOOL_OUTPUT中文🙂'); assert.equal(change.afterText, 'PI_NATIVE_EDITED中文🙂')
    assert.ok(change.diff.includes('PI_NATIVE_TOOL_OUTPUT中文🙂') && change.diff.includes('PI_NATIVE_EDITED中文🙂'))
    assert.ok(events.some(event => event.change.type === 'tool' && event.change.tool.id === 'native-edit' && event.change.tool.fileChanges.some(item => item.id === change.id && item.diff === change.diff)), 'live events and history expose the same actual edit diff')
    pass('real Pi edit-array format changes disk content and retains the native diff in live events and rebuilt history')
    const commands = await session.operations.commands.list(), notify = commands.find(command => command.label === '/native-notify')
    assert.ok(notify); assert.equal((await session.operations.commands.invoke(notify.id, '')).disposition, 'handled')
    await waitFor(() => events.some(event => event.change.type === 'notification' && event.change.notification.message === '公开通知' && event.change.notification.level === 'warning'), 'public notification')
    const count = (await session.getSnapshot()).messages.length
    assert.equal(await session.operations.naming.suggest('zh'), '本地会话标题')
    assert.equal((await session.getSnapshot()).messages.length, count)
    pass('real discovered command handled/notify and AI name bridge retain level without transcript pollution')
    const instructions = '保留已验证的工具结果。\n/compact is literal instruction data', beforeCompactCalls = modelCalls
    const compact = backend.writes.compact('native-integration', instructions)
    assert.equal(compact, backend.writes.compact('native-integration', instructions))
    const standardCompact = session.operations.compaction.compact(instructions)
    await assert.rejects(backend.writes.compact('native-integration', 'different'), /different instructions/)
    await waitFor(() => compactions().length === 1, 'native compact entered the isolated summary hook')
    await backend.writes.submitMessage('native-integration', { clientId: 'compact-priority', text: 'do not send while compacting', priority: true, images: [{ mimeType: 'image/png', data: 'YQ==' }] })
    const queued = backend.native.getPendingMessages('native-integration').items[0]
    backend.writes.editPendingMessage('native-integration', queued.id, queued.revision)
    await Promise.all([compact, standardCompact])
    assert.deepEqual(compactions(), [{ instructions }]); assert.equal(modelCalls, beforeCompactCalls)
    const editing = backend.native.getPendingMessages('native-integration').items[0]
    assert.equal(editing.status, 'editing'); assert.equal(editing.images[0].data, 'YQ==')
    assert.equal(legacy.filter(event => event.event.type === 'spi_session_compacted').length, 1)
    assert.equal(legacy.find(event => event.event.type === 'spi_session_compacted').event.state.sessionFile, liveFileState.sessionFile)
    assert.ok((await session.getSnapshot()).messages.some(message => message.blocks.some(block => block.kind === 'text' && block.text.includes(instructions))))
    await assert.rejects(backend.writes.compact('native-integration'), /pending messages/)
    backend.writes.cancelPendingMessage('native-integration', editing.id, editing.revision)
    pass('formal shared compaction coalesces native compact, forwards literal instructions and refreshes history while preserving queued editing/images without a prompt')
    const previousTask = events.findLast(event => event.change.type === 'state' && event.change.state.task)?.change.state.task.id
    const start = events.length
    await session.submit({ id: 'native-error', text: 'FAIL_REQUEST', images: [] })
    // Late metadata from the preceding compacted task is not this prompt's completion.
    await waitFor(() => events.slice(start).some(event => event.change.type === 'state' && event.change.state.task?.status === 'settled' && event.change.state.task.id !== previousTask), 'new failed task actually settled')
    const failed = await session.getSnapshot()
    assert.ok(failed.messages.some(message => message.ending?.reason === 'error' && message.ending.error.code === 'auth'))
    assert.ok(!JSON.stringify(events).includes('PRIVATE_PROVIDER_BODY')); assert.ok(!JSON.stringify(failed).includes('PRIVATE_PROVIDER_BODY'))
    const cancellation = await session.cancel(); assert.equal(cancellation.status, 'requested'); assert.deepEqual(cancellation.returnedMessages, [])
    pass('real provider error stays code-only in events/history; native clear_queue receipt is distinct from stop confirmation')
    const oldRuntime = backend.native.backendRuntime('native-integration'), calls = modelCalls
    const recovery = backend.writes.recover('native-integration')
    assert.equal(recovery, backend.writes.recover('native-integration'))
    const recovered = await recovery
    assert.equal(recovered.health.status, 'healthy'); assert.equal(oldRuntime.hasExited, true); assert.equal(oldRuntime.drainNotified, true)
    assert.equal(events.filter(event => event.change.type === 'state' && event.change.state.transport.status === 'exited').length, 1)
    await assert.rejects(session.getSnapshot(), error => error.code === 'unavailable')
    const boundary = events.length, freshEvents = []
    const reopen = () => backend.createSession({ identity: session.identity, cwd: workspace, emit: event => freshEvents.push(event) })
    let fresh = await reopen()
    const freshSnapshot = await fresh.getSnapshot()
    assert.equal(freshSnapshot.state.ready, true); assert.equal(freshSnapshot.state.transport.status, 'healthy')
    assert.ok(freshSnapshot.messages.some(message => message.blocks.some(block => block.kind === 'text' && block.text.includes('NATIVE_LOOPBACK_OK'))))
    assert.equal(backend.native.size, 1); assert.equal(events.length, boundary); assert.equal(modelCalls, calls, 'recovery/history rebinding must not replay a model task')
    pass('real recovery drains/retire-notifies the old generation once and rebinds saved history without task replay or a second live writer')
    const holdOutput = async (target, exit) => {
      const runtime = backend.native.backendRuntime('native-integration'), diagnostics = [], stderr = runtime.onStderr
      runtime.onStderr = message => { diagnostics.push(message); stderr(message) }
      const commands = await target.operations.commands.list(), command = commands.find(command => command.label === (exit ? '/native-hold-output-exit' : '/native-hold-output'))
      assert.ok(command)
      await target.operations.commands.invoke(command.id, '').catch(error => { if (!exit || !['unavailable', 'delivery-uncertain'].includes(error.code)) throw error })
      if (exit) await waitFor(() => runtime.hasExited, 'actual fixture Pi exit')
      assert.equal(runtime.drainNotified, false, 'inherited stdout remains open before the grace deadline')
      return { runtime, diagnostics }
    }
    const assertTruncated = ({ runtime, diagnostics }) => {
      assert.equal(runtime.hasExited, true); assert.equal(runtime.child.stdout.destroyed, true); assert.equal(runtime.drainNotified, true)
      assert.equal(diagnostics.filter(message => message.includes('tail output may be truncated')).length, 1)
      assert.ok(legacy.some(event => event.event.message === 'NATIVE_HELD_STDOUT中文🙂'))
      assert.equal(modelCalls, calls, 'lifecycle operations must not replay a model task')
      releaseOutputHolders()
    }
    let held = await holdOutput(fresh, false), closeBoundary = closed.length
    await backend.writes.close('native-integration')
    await waitFor(() => backend.native.size === 0, 'running-session close after inherited stdout cutoff')
    assertTruncated(held); assert.equal(closed.length, closeBoundary + 1)
    pass('closing a running real Pi with inherited stdout eventually closes its tab after one bounded truncation')
    fresh = await reopen(); held = await holdOutput(fresh, true); closeBoundary = closed.length
    await backend.writes.close('native-integration')
    assert.equal(backend.native.size, 0); assertTruncated(held); assert.equal(closed.length, closeBoundary + 1)
    pass('closing an already-exited real Pi with inherited stdout releases its owner without a permanent closing/outbox ghost')
    fresh = await reopen(); held = await holdOutput(fresh, true)
    assert.equal((await backend.writes.recover('native-integration')).health.status, 'healthy'); assertTruncated(held)
    await assert.rejects(fresh.getSnapshot(), error => error.code === 'unavailable')
    fresh = await reopen(); assert.equal((await fresh.getSnapshot()).state.ready, true)
    assert.equal(backend.native.getPendingMessages('native-integration').paused, true)
    pass('real recovery cuts off an inherited old stdout before replacement and permits a new healthy standard binding without replay')
    held = await holdOutput(fresh, false)
    const shutdown = backend.writes.shutdown()
    assert.equal(shutdown, backend.writes.shutdown()); await shutdown
    assertTruncated(held); assert.equal(backend.native.size, 0)
    pass('formal native shutdown bounds inherited stdout after actual exit and shares one cleanup Promise')
    // Reuse the production entry's actual history factory, never recompile/mock shared catalog modules.
    const serviceImport = /import\(["'](\.\/chunks\/applicationServices-[^"']+\.js)["']\)/.exec(fs.readFileSync(path.join(root, 'out/main/index.js'), 'utf8'))?.[1]
    assert.ok(serviceImport)
    const { createApplicationServices } = await import(pathToFileURL(path.resolve(root, 'out/main', serviceImport)).href)
    const services = createApplicationServices({ userData: path.join(sandbox, 'catalog-profile') })
    const oldCwd = process.cwd(), previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
    process.chdir(sandbox)
    try {
      const globalSettings = path.join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), projectSettings = path.join(workspace, '.pi/settings.json')
      fs.mkdirSync(path.dirname(projectSettings), { recursive: true })
      fs.writeFileSync(globalSettings, JSON.stringify({ compaction: { enabled: false }, sessionDir: 'unused-global-history' }))
      fs.writeFileSync(projectSettings, JSON.stringify({ sessionDir: 'unused-project-history' }))
      for (const mode of ['environment', 'CLI']) {
        process.env.PI_CODING_AGENT_SESSION_DIR = 'custom-中文'
        const expectedRoot = mode === 'environment' ? path.join(workspace, 'custom-中文') : path.join(sandbox, 'catalog-cli-中文')
        const selectedWrapper = path.join(sandbox, 'catalog-pi-' + mode)
        fs.writeFileSync(selectedWrapper, '#!/bin/sh\nexec ' + quote(wrapper) + (mode === 'CLI' ? ' --session-dir ' + quote('~/catalog-cli-中文') : '') + ' "$@"\n', { mode: 0o700 })
        const recycle = path.join(sandbox, 'catalog-recycle-' + mode); fs.mkdirSync(recycle)
        const history = services.createPiSessionHistory({ trash: async file => {
          const writer = backend.native.backendRuntime('native-integration'); assert.ok(!writer || writer.hasExited, 'real writer exits before the trusted trash callback')
          fs.renameSync(file, path.join(recycle, path.basename(file)))
        } })
        const catalogEvents = []
        backend = new PiAgentBackend({ piPath: selectedWrapper, extensionPath: path.join(root, 'out/main/permissionExtension.js'), history, hasUi: () => true, nodePath: () => process.execPath, onNativeEvent() {}, onNativeClosed() {} })
        let catalogSession = await backend.createSession({ identity: { sessionId: 'native-integration', agentBackendId: 'pi', profileId: 'default' }, cwd: workspace, emit: event => catalogEvents.push(event) })
        fs.writeFileSync(path.join(workspace, 'native.txt'), 'PI_NATIVE_TOOL_OUTPUT中文🙂')
        await catalogSession.submit({ id: 'catalog-task', text: 'Run the deterministic native fixture', images: [] })
        await waitFor(() => catalogEvents.some(event => event.change.type === 'state' && event.change.state.task?.status === 'settled'), 'custom-root task settled')
        const state = await catalogSession.getSnapshot(), locator = state.identity.reference?.locator
        assert.ok(locator); assert.equal(path.dirname(locator), expectedRoot, 'the reference resolves relative native paths against its child cwd')
        const configBefore = [globalSettings, projectSettings].map(file => fs.readFileSync(file)), modelBoundary = modelCalls
        const rows = await backend.manager.catalog.list({ cwd: workspace }), entry = rows.find(row => row.reference.locator === locator)
        assert.ok(entry); assert.deepEqual(entry.host, { kind: 'local' }); assert.equal(path.dirname(entry.reference.locator), expectedRoot)
        await backend.manager.catalog.rename(entry, '原生目录 ' + mode)
        assert.equal((await history.scanSessions(workspace)).find(row => row.path === locator).name, '原生目录 ' + mode)
        assert.equal(modelCalls, modelBoundary)
        pass('real Pi ' + mode + ' session directory is cataloged with native live rename and no extra model calls')
        await catalogSession.dispose()
        await backend.manager.catalog.rename(entry, '离线目录 ' + mode)
        assert.equal((await history.scanRecent()).find(row => row.path === locator).name, '离线目录 ' + mode)
        const outside = path.join(workspace, 'outside-' + mode + '.jsonl'); fs.copyFileSync(locator, outside); const outsideBytes = fs.readFileSync(outside)
        await assert.rejects(backend.catalog.delete({ agentBackendId: 'pi', profileId: 'default', locator: outside }))
        assert.deepEqual(fs.readFileSync(outside), outsideBytes)
        catalogSession = await backend.createSession({ identity: { ...state.identity, sessionId: 'native-integration' }, cwd: workspace, emit() {} })
        await backend.manager.catalog.delete(entry)
        assert.equal(backend.native.size, 0); assert.equal(fs.existsSync(locator), false); assert.ok(fs.existsSync(path.join(recycle, path.basename(locator))))
        pass('real Pi ' + mode + ' flat history supports offline name, protected writer-first recycle and outside-locator refusal')
        await assert.rejects(backend.createSession({ identity: state.identity, cwd: workspace, emit() {} }), error => error.code === 'unavailable')
        assert.equal(backend.native.size, 0); assert.equal(fs.existsSync(locator), false); assert.equal(modelCalls, modelBoundary)
        assert.deepEqual([globalSettings, projectSettings].map(file => fs.readFileSync(file)), configBefore)
        pass('real Pi ' + mode + ' missing saved history never becomes a new writer/file and catalog operations leave settings untouched')
        await backend.manager.closeAll()
      }
    } finally {
      process.chdir(oldCwd)
      if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir
    }
    backend = new PiAgentBackend({ piPath: wrapper, extensionPath: path.join(root, 'out/main/permissionExtension.js'), hasUi: () => true, nodePath: () => process.execPath, onNativeEvent() {}, onNativeClosed() {} })
    const beforeOwnerCalls = modelCalls
    await backend.manager.openSession({ identity: { sessionId: 'owner-projection', agentBackendId: 'pi', profileId: 'default' }, cwd: workspace })
    let owner = await backend.manager.getSessionSnapshot('owner-projection')
    assert.equal(owner.synchronization.status, 'ready'); assert.equal(owner.state.lifecycle, 'open'); assert.ok(owner.generation > 0 && owner.revision > 0)
    assert.equal(backend.native.size, 1); assert.deepEqual(owner.queue.items, backend.native.getPendingMessages('owner-projection').items)
    backend.writes.setAutomationEnabled('owner-projection', true)
    owner = await backend.manager.getSessionSnapshot('owner-projection'); assert.equal(owner.automation.effective, true)
    const downgradedEvents = []; backend.manager.subscribeSession('owner-projection', event => {
      const automation = event.automation ?? (event.change.type === 'snapshot' ? event.change.snapshot.automation : event.change.type === 'automation' ? event.change.automation : undefined)
      if (automation) downgradedEvents.push({ type: event.change.type, automation })
    })
    backend.capabilities.safety.oneShotApproval.level = 'unknown'
    owner = await backend.manager.getSessionSnapshot('owner-projection')
    assert.deepEqual(owner.automation, { enabled: true, available: false, effective: false, reason: 'unknown-safety' })
    assert.ok(downgradedEvents.some(event => event.type === 'capabilities') && downgradedEvents.some(event => event.type === 'state'), 'real capability/state deltas, not only full snapshots, must carry atomic automation')
    assert.ok(downgradedEvents.every(event => event.automation.available === false && event.automation.effective === false), 'no intervening state event advertises ordinary enabled automation after downgrade')
    assert.equal(modelCalls, beforeOwnerCalls); await backend.manager.closeSession('owner-projection'); assert.equal(backend.native.size, 0); await backend.manager.closeAll()
    pass('formal manager owner snapshot uses one real writer/outbox and exposes selected-but-unavailable YOLO with read-only resync')
    const productionFiles = fs.readdirSync(path.join(root, 'out/main'), { recursive: true }).filter(file => file.endsWith('.js')).map(file => ({ file, sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'out/main', file))).digest('hex') }))
    fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify({ passed: true, results, productionFiles, scope: 'real production backend artifact + real Pi + isolated loopback; not GUI or installed package' }, null, 2) + '\n')
    console.log('Native backend report:', path.relative(root, reportDir)); console.log('RESULT PASS', results.length, 'real Pi backend integration checks')
  } catch (error) { console.error(error); console.error('Native fixture diagnostics:', { modelCalls, heldLiveStream, pendingStream: !!releaseLiveStream, standardTypes: Object.fromEntries([...new Set(events.map(event => event.change.type))].map(type => [type, events.filter(event => event.change.type === type).length])) }); fs.mkdirSync(reportDir, { recursive: true }); fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify({ passed: false, results, error: 'native-integration-failed' }, null, 2)); process.exitCode = 1 }
  finally { releaseLiveStream?.(); try { await backend?.writes.shutdown() } finally { releaseOutputHolders(); if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } } }
  })()
}
