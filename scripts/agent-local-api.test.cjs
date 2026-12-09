// Formal built core + preload, injected test backend ONLY here; real encrypted v2 loopback.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm')
const { EventEmitter } = require('node:events'), { spawnSync } = require('node:child_process'), { pathToFileURL } = require('node:url'), { createHash } = require('node:crypto')
const root = path.resolve(__dirname, '..'), out = path.join(root, 'out'), hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
if (process.argv[2] !== '--isolated') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-api-home-')))
  try {
    const env = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, 'agent'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'), TMPDIR: home, TMP: home, TEMP: home, CI: '1' }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL']) if (process.env[key] !== undefined) env[key] = process.env[key]
    const run = spawnSync(process.execPath, [__filename, '--isolated'], { cwd: root, env, stdio: 'inherit', timeout: 120000 }); if (run.error) throw run.error; process.exitCode = run.status === 0 ? 0 : 1
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
} else {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-api-'))), reportDir = path.join(root, '.pi/verification/agent-local-api', new Date().toISOString().replace(/[:.]/g, '-'))
  const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, sandbox, module)
  const retiredChannels = ['session:open','session:close','session:prompt','session:abort','session:get-state','session:get-messages','session:check','session:recover','sessions:live','sessions:scan','sessions:scan-recent','sessions:rename','sessions:delete','sessions:generate-name','messages:get']
  const { FixtureAgentBackend } = load('scripts/fixtures/fixtureAgentBackend.ts'), { AGENT_CHANNELS, AGENT_UNSUBSCRIBE, AGENT_EVENT, agentErrorText } = load('src/shared/agent/api.ts')
  const windows = [], fixtures = [], clients = [], results = []; let nextWindow = 0, completed = false
  process.once('beforeExit', () => { if (!completed) { console.error('FAIL local API test completion marker missing'); process.exitCode = 1 } })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms)), waitFor = async (predicate, label) => { const end = Date.now() + 10000; while (Date.now() < end) { if (predicate()) return; await wait(10) } throw Error('Timeout: ' + label) }
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.messages = []; this.dead = false; this.crashed = false; this.webContents = new EventEmitter()
      Object.assign(this.webContents, { id: ++nextWindow, mainFrame: {}, isDestroyed: () => this.dead, isCrashed: () => this.crashed, getOSProcessId: () => 1000 + this.webContents.id,
        send: (channel, value) => { const payload = structuredClone(value); this.messages.push({ channel, payload }); this.renderer?.emit(channel, {}, payload) } }); windows.push(this)
    }
    static getFocusedWindow() { return windows.find(window => !window.dead) } static fromWebContents(contents) { return windows.find(window => window.webContents === contents) }
    isDestroyed() { return this.dead } isMinimized() { return false } isFullScreen() { return false } isMaximized() { return false }
    getNormalBounds() { return { x: 0, y: 0, width: 1200, height: 800 } } maximize() {} restore() {} show() {} focus() {} setBackgroundColor() {} setTitleBarOverlay() {}
    loadFile(file) { this.file = file } loadURL(url) { this.url = url } close() { this.destroy() } destroy() { if (!this.dead) { this.dead = true; this.emit('closed') } }
  }
  const check = async (name, action) => { await action(); results.push(name); console.log('PASS', name) }
  ;(async () => { try {
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'main/applicationCore.dependencies.json')))
    for (const file of manifest.chunks) { assert.equal(hash(path.join(out, 'main', file.file)), file.sha256); assert.ok(file.modules.every(name => !name.includes('scripts/fixtures'))) }
    const entry = fs.readFileSync(path.join(out, 'main/index.js'), 'utf8'), servicesImport = /import\(["'](\.\/chunks\/applicationServices-[^"']+\.js)["']\)/.exec(entry)?.[1]
    assert.ok(servicesImport)
    const { createApplicationCore } = await import(pathToFileURL(path.join(out, 'main/applicationCore.js')).href)
    const { createApplicationServices } = await import(pathToFileURL(path.resolve(out, 'main', servicesImport)).href)
    const originalHashes = Object.fromEntries(manifest.chunks.map(file => [file.file, hash(path.join(out, 'main', file.file))]))
    function host(name) {
      const home = path.join(sandbox, name); fs.mkdirSync(home)
      const paths = { userData: path.join(home, 'profile'), home, dataHome: path.join(home, 'data'), mainDirectory: path.join(out, 'main'), resourcesDirectory: path.join(home, 'resources') }
      const handlers = new Map(), sends = new Map(), app = new EventEmitter(), stats = { registrations: [], executions: [], sources: [], apiSends: 0, created: 0, busy: true, operations: [] }
      Object.assign(app, { isPackaged: false, getVersion: () => '0.0.0-test', quit() {}, relaunch() {} })
      let services, manager, definition, sessionMap, queue, realHost, core
      const boundary = { app, BrowserWindow: Window, nativeTheme: {}, safeStorage: {}, screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1280, height: 800 } }] }, shell: { trashItem: async () => {} },
        dialog: { showMessageBox: async () => ({ response: 1 }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        ipcMain: { handle(channel, fn) { handlers.set(channel, fn) }, removeHandler(channel) { handlers.delete(channel) }, on(channel, fn) { sends.set(channel, fn) }, removeListener(channel, fn) { if (sends.get(channel) === fn) sends.delete(channel) } } }
      const preload = window => {
        const renderer = new EventEmitter(); window.renderer = renderer; let api
        const ipc = { invoke: (channel, ...args) => Promise.resolve().then(() => { const handler = handlers.get(channel); assert.ok(handler, channel); return handler({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, ...structuredClone(args)) }).then(value => structuredClone(value)),
          send: (channel, ...args) => { const handler = sends.get(channel); assert.ok(handler, channel); handler({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, ...structuredClone(args)) }, on: (channel, fn) => renderer.on(channel, fn), removeListener: (channel, fn) => renderer.removeListener(channel, fn) }
        vm.runInNewContext(fs.readFileSync(path.join(out, 'preload/index.cjs'), 'utf8'), { require: name => { assert.equal(name, 'electron'); return { ipcRenderer: ipc, contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'spi'); api = value } } } }, console }, { filename: 'formal-preload.cjs' })
        return api
      }
      const dependencies = { electron: boundary, paths, environment: { platform: process.platform, arch: process.arch, execPath: process.execPath, argv: ['application'], cwd: home, hostName: name, remoteTestMode: 'loopback' }, onProcessExit: () => () => {}, createServices(selected) {
        services = createApplicationServices(selected)
        class Registry extends services.ApiRegistry {
          handle(channel, fn, options) { stats.registrations.push({ channel, kind: 'invoke', remote: options?.remote }); super.handle(channel, (...args) => { stats.executions.push(channel); return fn(...args) }, options) }
          on(channel, fn, options) { stats.registrations.push({ channel, kind: 'send', remote: options?.remote }); super.on(channel, (...args) => { stats.executions.push(channel); return fn(...args) }, options) }
        }
        class Host extends services.RemoteHostService { constructor(options, protocol) { super(options, protocol); realHost = this } }
        class CompositionBackend {
          constructor(options) {
            manager = options.manager; definition = new FixtureAgentBackend(); sessionMap = new Map(); stats.backendOptions = options
            const fileFor = id => path.join(home, id + '.jsonl')
            stats.fileFor = fileFor
            definition.ownsSession = id => sessionMap.has(id)
            definition.capabilities.PRIVATE_FIELD = 'PRIVATE_API_MARKER'; definition.capabilities.core.submit.PRIVATE_FIELD = 'PRIVATE_API_MARKER'
            definition.operationScopes = Object.fromEntries(Object.entries({ ...definition.capabilities.core, ...definition.capabilities.optional }).filter(([, value]) => value.scope).map(([key, value]) => [key, value.scope[0]]))
            for (const key of ['history', 'historyRename', 'historyDelete']) definition.capabilities.optional[key].level = 'supported'
            definition.catalog = { list: async profileId => [{ reference: { agentBackendId: definition.agentBackendId, profileId, locator: 'urn:shared-native-id' }, label: name, PRIVATE_FIELD: 'PRIVATE_API_MARKER' }], resolve: async ref => ({ ...ref, PRIVATE_FIELD: 'PRIVATE_API_MARKER' }), rename: async () => {}, delete: async () => {} }
            queue = manager.createOutbox(definition.agentBackendId, { state: async () => ({ busy: stats.busy, activeRun: stats.busy }), changed() {}, deliver: async (id, item, handoff) => {
              if (!handoff.canHandoff() || !handoff.commit()) return { status: 'not-sent' }; await sessionMap.get(id).submit({ id: item.id, text: item.text, images: item.images }); return { status: 'accepted', disposition: 'started' }
            } })
            const create = definition.createSession.bind(definition)
            definition.createSession = async context => {
              stats.created++; const session = await create(context), snapshot = session.getSnapshot.bind(session), dispose = session.dispose.bind(session), models = session.operations.models.list
              sessionMap.set(context.identity.sessionId, session); queue.open(context.identity.sessionId)
              fs.writeFileSync(fileFor(context.identity.sessionId), JSON.stringify({ type: 'session', id: 'synthetic-native', cwd: home }) + '\n')
              options.yolo.open(context.identity.sessionId); options.yolo.ready(context.identity.sessionId)
              session.getSnapshot = async () => { const result = await snapshot(); result.PRIVATE_FIELD = 'PRIVATE_API_MARKER'; result.state.PRIVATE_FIELD = 'PRIVATE_API_MARKER'; result.state.transport.PRIVATE_FIELD = 'PRIVATE_API_MARKER'; result.interactions = result.interactions.filter(item => item.status === 'pending'); return result }
              session.operations.models.list = async () => (await models()).map(model => ({ ...model, provider: { key: 'PRIVATE_API_MARKER' } }))
              session.operations.contextUsage = { get: async () => { stats.readonlyProbes = (stats.readonlyProbes ?? 0) + 1; const caps = structuredClone(session.capabilities); caps.optional.contextUsage.level = 'supported'; session.replaceCapabilities(caps); return { tokens: 10, contextWindow: 1000, percent: 1 } } }
              session.dispose = async () => { await dispose(); sessionMap.delete(context.identity.sessionId); queue.close(context.identity.sessionId); options.yolo.close(context.identity.sessionId); options.manager.closedSession(context.identity.sessionId) }
              return session
            }
            const unused = async () => { throw Error('PRIVATE_API_MARKER') }, port = Object.fromEntries(['open', 'close', 'closeAndWait', 'checkHealth', 'recover', 'legacyPrompt', 'deliver', 'stop', 'selectModel', 'setOption', 'answerInteraction', 'renameSession', 'deleteHistory', 'suggestName', 'compact'].map(key => [key, unused]))
            Object.assign(port, { shutdown: async () => { for (const session of [...sessionMap.values()]) await session.dispose() }, cancel: unused,
              submitMessage: (id, message) => queue.submit(id, message), editPendingMessage: (id, messageId, revision) => queue.edit(id, messageId, revision), updatePendingMessage: (id, messageId, revision, text, images) => queue.update(id, messageId, revision, text, images),
              finishEditingMessage: (id, messageId, revision) => queue.finishEditing(id, messageId, revision), cancelPendingMessage: (id, messageId, revision) => queue.cancel(id, messageId, revision), resumePendingMessages: id => queue.resume(id),
              setAutomationEnabled: (id, enabled) => { options.yolo.setEnabled(id, enabled); manager.observeAutomation(definition.agentBackendId, id, enabled) } })
            manager.registerBackend(definition, port, caps => caps.safety.oneShotApproval.level === 'unknown' ? { allowed: false, reason: 'unknown-safety' } : { allowed: true })
          }
        }
        return { ...services, ApiRegistry: Registry, PiAgentBackend: CompositionBackend, RemoteHostService: Host, findPi: async () => 'synthetic-no-native-executable', randomUUID: () => 'same-runtime' }
      } }
      core = createApplicationCore(dependencies); const before = windows.length; core.start(); const window = windows[before], api = preload(window)
      const fixture = { core, window, api, preload, handlers, sends, paths, home, stats, get manager() { return manager }, get definition() { return definition }, get sessions() { return sessionMap }, get queue() { return queue }, get host() { return realHost }, get services() { return services },
        raw(channel, args, sender = window.webContents, mainFrame = true) { return handlers.get(channel)({ sender, senderFrame: mainFrame ? sender.mainFrame : {} }, ...args) } }
      fixtures.push(fixture); return fixture
    }
    const a = host('host-a'), b = host('host-b')
    const success = async promise => { const result = await promise; assert.equal(result.ok, true, JSON.stringify(result)); return result.value }
    let binding, target
    await check('official core and preload expose reviewed v3 Agent methods while bootstrap and machine settings remain local-only', async () => {
      const registrations = a.stats.registrations.filter(item => item.channel.startsWith('agent:'))
      assert.deepEqual(registrations.map(item => item.channel).sort(), [...Object.values(AGENT_CHANNELS), AGENT_UNSUBSCRIBE].sort()); assert.ok(registrations.every(item => item.remote === true));assert.ok(a.stats.registrations.filter(item=>item.channel.startsWith('agent-state:')||['pi:find','pi:set-path','node:get-path','node:set-path'].includes(item.channel)).every(item=>item.remote===false))
      assert.deepEqual(Object.keys(a.api.agent).sort(), [...Object.keys(AGENT_CHANNELS), 'unsubscribe', 'onEvent', 'onBindingReplaced', 'onCatalogChanged', 'onPinsChanged'].sort())
      assert.equal(a.stats.created, 0); assert.equal(await a.api.getHome(), a.home)
      assert.equal((await success(a.api.agent.backends()))[0].agentBackendId, 'fixture-memory')
    })
    await check('strict open/target/input contracts reject command/env/native selections before side effects', async () => {
      const open = { agentBackendId: 'fixture-memory', profileId: 'test-profile', cwd: a.home }
      for (const extra of [{ command: 'ignored' }, { env: {} }, { generation: 10 }, { sessionId: 'chosen' }]) assert.equal((await a.api.agent.open({ ...open, ...extra })).error.code, 'invalid-request')
      assert.equal(a.stats.created, 0)
      binding = await success(a.api.agent.open(open)); target = { sessionId: binding.sessionId, generation: binding.generation }
      assert.equal(binding.sessionId, 'same-runtime'); assert.equal((await a.api.agent.snapshot({ ...target, native: true })).error.code, 'invalid-request')
      assert.equal((await a.api.agent.selectModel({ target, key: 'fast', provider: 'raw-native' })).error.code, 'invalid-request')
      assert.equal((await a.api.agent.snapshot({ ...target, generation: target.generation + 1 })).error.code, 'conflict')
    })
    await check('public DTO allowlists strip native/provider/error extras from descriptors, snapshots and model results', async () => {
      const values = [await success(a.api.agent.backends()), await success(a.api.agent.snapshot(target)), await success(a.api.agent.models(target))]
      assert.equal(JSON.stringify(values).includes('PRIVATE_API_MARKER'), false)
      await success(a.api.agent.selectModel({ target, key: 'fast' })); await success(a.api.agent.setOption({ target, optionId: 'style', value: 'brief' }))
      assert.equal((await success(a.api.agent.snapshot(target))).state.selectedModelKey, 'fast')
      assert.equal((await a.api.agent.compact({ target })).error.code, 'unsupported')
      assert.notEqual(agentErrorText('conflict', 'zh'), agentErrorText('conflict', 'en'))
    })
    await check('official preload subscription delivers scoped deltas/atomic companions locally, idempotently', async () => {
      const events = [], off = a.api.agent.onEvent(event => events.push(event)); await success(a.api.agent.subscribe(target)); await success(a.api.agent.subscribe(target))
      const session = a.sessions.get(target.sessionId)
      session.replaceMessage({ id: 'visible', role: 'assistant', complete: false, blocks: [{ id: 'text', messageId: 'visible', kind: 'text', text: 'visible', complete: false }], PRIVATE_FIELD: 'PRIVATE_API_MARKER' })
      session.appendText('visible', 'text', ' + delta')
      assert.equal(events.filter(event => event.change.type === 'message').length, 1); assert.equal(events.filter(event => event.change.type === 'block').length, 1)
      await success(a.api.agent.setAutomation({ target, enabled: true }))
      const caps = structuredClone(session.capabilities); caps.safety.oneShotApproval.level = 'unknown'; session.replaceCapabilities(caps)
      const downgrade = events.findLast(event => event.change.type === 'capabilities'); assert.equal(downgrade.automation.enabled, true); assert.equal(downgrade.automation.available, false)
      assert.equal(JSON.stringify(events).includes('PRIVATE_API_MARKER'), false)
      const beforeQueue = a.queue.pendingCount, previousGate = caps.safety.gateWithoutLiveUi.level
      caps.safety.gateWithoutLiveUi.level = 'unknown'; session.replaceCapabilities(caps)
      assert.equal((await a.api.agent.submit({ target, message: { clientId: 'unknown-safety', text: 'must not enqueue' } })).error.code, 'unsupported')
      assert.equal(a.queue.pendingCount, beforeQueue)
      caps.safety.gateWithoutLiveUi.level = previousGate; caps.safety.oneShotApproval.level = 'partial'; session.replaceCapabilities(caps)
      const before = events.length; a.api.agent.unsubscribe(target); session.appendText('visible', 'text', ' not delivered'); assert.equal(events.length, before); off()
    })
    await check('explicit verified read probes can learn unknown availability, but unknown writes never execute', async () => {
      assert.deepEqual(await success(a.api.agent.contextUsage(target)), { tokens: 10, contextWindow: 1000, percent: 1 }); assert.equal(a.stats.readonlyProbes, 1)
      const session = a.sessions.get(target.sessionId), caps = structuredClone(session.capabilities)
      caps.optional.compaction.level = 'unknown'; session.replaceCapabilities(caps)
      let executed = 0; session.operations.compaction = { compact: async () => { executed++ } }
      assert.equal((await a.api.agent.compact({ target })).error.code, 'unsupported'); assert.equal(executed, 0)
      caps.optional.compaction.level = 'unsupported'; session.replaceCapabilities(caps)
    })
    await check('leased Outbox writes revalidate the backend after capability callbacks retire its owner', async () => {
      const session = a.sessions.get(target.sessionId), capabilities = session.capabilities, before = a.queue.pendingCount
      Object.defineProperty(session, 'capabilities', { configurable: true, get() { session.disposed = true; return capabilities } })
      try { assert.equal((await a.api.agent.submit({ target, message: { clientId: 'retired-owner', text: 'must not enqueue' } })).error.code, 'unavailable') }
      finally { delete session.capabilities; session.disposed = false }
      assert.equal(a.queue.pendingCount, before)
    })
    await check('malformed backend frames request scoped read resync instead of leaking data or silently detaching', async () => {
      const events = [], off = a.api.agent.onEvent(event => events.push(event)); await success(a.api.agent.subscribe(target))
      const session = a.sessions.get(target.sessionId); session.setCompaction({ status: 'PRIVATE_API_MARKER' })
      assert.equal(events.at(-1).change.type, 'synchronization'); assert.equal(events.at(-1).change.synchronization.reason, 'malformed'); assert.equal(JSON.stringify(events).includes('PRIVATE_API_MARKER'), false)
      session.setCompaction({ status: 'idle' }); assert.equal(events.at(-1).change.type, 'state')
      await success(a.api.agent.snapshot(target)); a.api.agent.unsubscribe(target); off()
    })
    await check('same real Outbox keeps images, edit revisions and pause without snapshot operation replay', async () => {
      await success(a.api.agent.submit({ target, message: { clientId: 'queued-one', text: 'queued', images: [{ mimeType: 'image/png', data: 'AQID' }] } })); await wait(0)
      const item = (await success(a.api.agent.snapshot(target))).queue.items[0]
      await success(a.api.agent.editMessage({ target, messageId: item.id, revision: item.revision })); a.queue.pause(target.sessionId)
      let current = (await success(a.api.agent.snapshot(target))).queue; assert.equal(current.paused, true); assert.equal(current.items[0].status, 'editing'); assert.equal(current.items[0].images[0].data, 'AQID')
      assert.equal((await a.api.agent.cancelMessage({ target, messageId: item.id, revision: item.revision })).ok, false)
      await success(a.api.agent.updateMessage({ target, messageId: item.id, revision: current.items[0].revision, text: 'edited', images: current.items[0].images }))
      current = (await success(a.api.agent.snapshot(target))).queue; await success(a.api.agent.cancelMessage({ target, messageId: item.id, revision: current.items[0].revision }))
      assert.equal(a.sessions.get(target.sessionId).submissions.length, 0)
    })
    await check('interaction answers consume once; native cancellation return content is a one-call receipt only', async () => {
      const session = a.sessions.get(target.sessionId)
      session.request({ id: 'question', kind: 'feedback', status: 'pending', title: 'Synthetic?', fields: [{ id: 'confirm', kind: 'confirm', label: 'Confirm', required: true }] })
      assert.equal((await a.api.agent.answer({ target, interactionId: 'question', answer: { kind: 'submit', values: { unknown: true } } })).error.code, 'invalid-request')
      await success(a.api.agent.answer({ target, interactionId: 'question', answer: { kind: 'submit', values: { confirm: true } } }))
      assert.equal((await a.api.agent.answer({ target, interactionId: 'question', answer: { kind: 'cancel' } })).error.code, 'conflict'); assert.equal(session.answers.length, 1)
      session.setCancellationResult({ status: 'requested', returnedMessages: [{ kind: 'follow-up', text: 'duplicate' }, { kind: 'follow-up', text: 'duplicate' }] })
      const receipt = await success(a.api.agent.cancel(target)); assert.equal(receipt.returnedMessages.length, 2)
      assert.equal(Object.hasOwn(await success(a.api.agent.snapshot(target)), 'returnedMessages'), false)
      assert.equal((await success(a.api.agent.cancel(target))).returnedMessages, undefined)
    })
    await check('catalog preserves opaque backend/profile references; failed native reads expose code-only localized errors', async () => {
      const rows = await success(a.api.agent.historyList({})); assert.equal(rows.length, 2); assert.notEqual(rows[0].reference.profileId, rows[1].reference.profileId)
      assert.equal((await success(a.api.agent.historyResolve(rows[0].reference))).locator, 'urn:shared-native-id')
      assert.equal(JSON.stringify(rows).includes('PRIVATE_API_MARKER'), false)
      const session = a.sessions.get(target.sessionId), get = session.operations.models.list; session.operations.models.list = async () => { throw Error('PRIVATE_API_MARKER') }
      assert.deepEqual(await a.api.agent.models(target), { ok: false, error: { code: 'unavailable' } }); session.operations.models.list = get
    })
    await check('two formal cores isolate equal runtime IDs and reject foreign windows/subframes', async () => {
      const other = await success(b.api.agent.open({ agentBackendId: 'fixture-memory', profileId: 'other-profile', cwd: b.home }))
      assert.equal(other.sessionId, binding.sessionId); assert.equal((await success(b.api.agent.snapshot({ sessionId: other.sessionId, generation: other.generation }))).messages.length, 0)
      assert.equal((await a.raw(AGENT_CHANNELS.list, [], b.window.webContents)).error.code, 'unavailable')
      assert.equal((await a.raw(AGENT_CHANNELS.list, [], a.window.webContents, false)).error.code, 'unavailable')
    })
    await check('v2 is incompatible; v3 viewer cannot enter any standard control handler, and legacy routes stay unavailable', async () => {
      await a.api.setRemoteHostEnabled(true)
      const clientDir = path.join(sandbox, 'controller'); fs.mkdirSync(clientDir)
      const key = a.services.loadOrCreateIdentity(path.join(clientDir, 'identity.json'), a.services.electronSecretStorage({}, process.platform, true))
      const deps={dataDir:clientDir,backend:new a.services.LoopbackBackend(),identity:()=>key,deviceName:()=> 'Core v3 controller',changed(){}}
      const makeClient=(directory,identity)=>a.services.createAgentRemoteClient({...deps,dataDir:directory,identity:()=>identity},{metadata:a.services.createAgentRemoteMetadata(directory),state:a.services.createAgentStateStore(directory)})
      const client=makeClient(clientDir,key);clients.push(client);const paired=await client.pair((await a.api.createPairingCode()).code),connection=await client.connect(paired.id);assert.equal(connection.access,'control')
      await assert.rejects(connection.peer.call('remote.hello',{deviceName:'Old protocol',protocol:2}),/incompatible/)
      const viewerDir=path.join(sandbox,'viewer');fs.mkdirSync(viewerDir);const viewerKey=a.services.loadOrCreateIdentity(path.join(viewerDir,'identity.json'),a.services.electronSecretStorage({},process.platform,true)),viewer=makeClient(viewerDir,viewerKey);clients.push(viewer);const viewerPair=await viewer.pair((await a.api.createPairingCode()).code),read=await viewer.connect(viewerPair.id);assert.equal(read.access,'read-only')
      const visible=await success(connection.invoke('agent:list',[]));assert.ok(visible.some(binding=>binding.sessionId===target.sessionId));await success(read.invoke('agent:list',[]))
      const raw=(c,name,args)=>c.peer.call('ipc.invoke',{channel:name,args,connectionId:c.connectionId,roleVersion:c.roleVersion}),local=[]
      const off=a.api.agent.onEvent(event=>local.push(event));await success(a.api.agent.subscribe(target))
      const reference = { agentBackendId: 'fixture-memory', profileId: 'test-profile', locator: 'urn:shared-native-id' }, message = { clientId: 'remote-attempt', text: 'must not execute', images: [] }
      const samples = { backends: [], list: [], open: [{ agentBackendId: 'fixture-memory', profileId: 'test-profile', cwd: a.home }], snapshot: [target], eventsSince: [{ target, revision: 0 }], subscribe: [target], close: [target], submit: [{ target, message }], steer: [{ target, message }], followUp: [{ target, message }], cancel: [target],
        answer: [{ target, interactionId: 'question', answer: { kind: 'cancel' } }], setAutomation: [{ target, enabled: true }], editMessage: [{ target, messageId: 'queue-item', revision: 1 }], updateMessage: [{ target, messageId: 'queue-item', revision: 1, text: 'must not execute', images: [] }], finishEditing: [{ target, messageId: 'queue-item', revision: 1 }], cancelMessage: [{ target, messageId: 'queue-item', revision: 1 }], resumeMessages: [target], models: [target], selectModel: [{ target, key: 'fast' }], setOption: [{ target, optionId: 'style', value: 'brief' }], commands: [target], invokeCommand: [{ target, commandId: 'opaque-command', argumentsText: '' }], contextUsage: [target], compact: [{ target }], suggestName: [{ target, language: 'zh' }], historyList: [{}], historyResolve: [reference], historyRename: [{ reference, name: 'not applied' }], historyDelete: [reference] }
      Object.assign(samples, { checkHealth: [target], recover: [target], rename: [{ target, name: 'denied' }], pins: [], togglePin: [reference], cleanupDeleted: [{ cleanupId: 'denied' }], executionConsent: [target], acknowledgeExecution: [{ target, challengeId: 'denied' }] })
      assert.deepEqual(Object.keys(samples).sort(), Object.keys(AGENT_CHANNELS).sort())
      const policy=load('src/main/remote/agentProtocol.ts').AGENT_CALL_POLICY
      for(const [method,channel]of Object.entries(AGENT_CHANNELS)){
        const before=a.stats.executions.length,result=await raw(read,channel,samples[method])
        if(policy[method]==='control'){assert.equal(result.ok,false);assert.equal(a.stats.executions.length,before,channel+' viewer entered handler')}
        else{assert.equal(a.stats.executions.length,before+1,channel+' read did not enter handler');assert.equal(JSON.stringify(result).includes('PRIVATE_API_MARKER'),false)}
      }
      read.send(AGENT_UNSUBSCRIBE,[target]);await wait(30)
      await check('raw v3 cannot enter legacy handlers using native IDs, aliases, paths or one-way terminal sends', async () => {
      const executionsBefore = a.stats.executions.length
      for(const method of ['open','attach','get','close','write','resize','ack']){
        assert.equal(a.handlers.has('terminal:'+method),false)
        assert.equal(a.sends.has('terminal:'+method),false)
      }
      for(const method of ['openTerminal','attachTerminal','getTerminal','closeTerminal','writeTerminal','resizeTerminal','acknowledgeTerminal','onTerminalEvent'])assert.equal(Object.hasOwn(a.api,method),false)
      for(const channel of ['yolo:get','yolo:set','yolo:changed']){assert.equal(a.handlers.has(channel),false);assert.equal(a.sends.has(channel),false)}
      for(const method of ['getYoloState','setYolo','onYoloChanged'])assert.equal(Object.hasOwn(a.api,method),false)
      for(const channel of ['layout:load','layout:save','pins:get','pins:toggle'])assert.equal(a.handlers.has(channel),false)
      for(const method of ['loadLayout','saveLayout','getPinned','togglePin'])assert.equal(Object.hasOwn(a.api,method),false)
      for(const channel of ['session:models','session:thinking-levels','session:set-model','session:set-thinking','session:context-usage'])assert.equal(a.handlers.has(channel),false)
      for(const method of ['getAvailableModels','getAvailableThinkingLevels','setModel','setThinkingLevel','getContextUsage'])assert.equal(Object.hasOwn(a.api,method),false)
      for(const channel of ['session:commands','session:compact','session:answer-ui','session:pending-ui','messages:submit','messages:edit','messages:update','messages:finish-edit','messages:cancel','messages:resume'])assert.equal(a.handlers.has(channel),false)
      for(const method of ['getCommands', 'submitMessage', 'editPendingMessage', 'updatePendingMessage', 'finishEditingMessage', 'cancelPendingMessage', 'resumePendingMessages', 'compactSession', 'answerExtensionUi'])assert.equal(Object.hasOwn(a.api,method),false)
      for (const channel of retiredChannels) assert.equal((await raw(connection,channel,[target.sessionId])).ok,false)
      for (const channel of ['sessions:rename', 'sessions:delete']) for (const address of [{ sessionId: target.sessionId }, { path: a.stats.fileFor(target.sessionId) }]) assert.equal((await raw(connection,channel,[address,'denied'])).ok,false)
      const alias = path.join(a.home, 'history-alias'); fs.symlinkSync(a.home, alias, process.platform === 'win32' ? 'junction' : 'dir')
      const candidates = [a.stats.fileFor(target.sessionId), path.join(alias, target.sessionId + '.jsonl'), target.sessionId + '.jsonl', pathToFileURL(a.stats.fileFor(target.sessionId)).href]
      if (process.platform !== 'win32') { const leaf = path.join(a.home, 'session-alias.jsonl'); fs.symlinkSync(a.stats.fileFor(target.sessionId), leaf); candidates.push(leaf) }
      for (const sessionPath of candidates) assert.equal((await raw(connection,'session:open',[{cwd:a.home,sessionPath}])).ok,false)
      for(const channel of ['terminal:write','terminal:resize','terminal:ack'])await connection.peer.emit('ipc.send',{channel,args:[target.sessionId,'denied',1,1],connectionId:connection.connectionId,roleVersion:connection.roleVersion})
      await wait(30); assert.equal(a.stats.executions.length, executionsBefore)
      for(const channel of ['yolo:get','sessions:live','session:get-messages'])assert.equal((await raw(connection,channel,['legacy-session'])).ok,false)
      for(const channel of retiredChannels){assert.equal(a.handlers.has(channel),false);assert.equal(a.sends.has(channel),false)}
      for(const method of ['openSession','closeSession','sendPrompt','abortSession','getState','getMessages','checkSession','recoverSession','listLiveSessions','scanSessions','scanRecent','renameSession','deleteSession','generateSessionName','getPendingMessages','onPiEvent','onSessionClosed','onSessionsChanged'])assert.equal(Object.hasOwn(a.api,method),false)
      a.window.crashed = true
      try{assert.equal(a.stats.backendOptions.hasUi(target.sessionId),false);assert.equal(a.stats.backendOptions.hasUi('legacy-session'),false);await success(connection.invoke('agent:subscribe',[target]));assert.equal(a.stats.backendOptions.hasUi(target.sessionId),true);connection.send(AGENT_UNSUBSCRIBE,[target]);await wait(30)}finally{a.window.crashed=false}
      for (const method of ['broadcast', 'sendToOwner']) assert.equal(method in a.services.RemoteHostService.prototype, false, method)
      assert.equal(a.stats.backendOptions.onNativeEvent, undefined, 'formal Core must not install a native event outlet')
      })
      a.sessions.get(target.sessionId).replaceMessage({ id: 'after-remote-denial', role: 'user', complete: true, blocks: [] })
      assert.ok(local.length > 0, 'remote one-way unsubscribe did not touch the local interest')
      await success(a.api.agent.snapshot(target))
      const created=a.stats.created
      await success(a.api.agent.close(target))
      assert.equal((await raw(connection,'session:get-state',[target.sessionId])).ok,false)
      binding = await success(a.api.agent.open({ agentBackendId: 'fixture-memory', profileId: 'test-profile', cwd: a.home })); target = { sessionId: binding.sessionId, generation: binding.generation }
      assert.equal(a.stats.created,created+1)
      await success(a.api.agent.snapshot(target))
      off(); a.api.agent.unsubscribe(target); await viewer.closeAll(); await client.closeAll()
    })
    await check('remote application windows proxy only standard host data and keep state local to the paired scope', async () => {
      await b.api.setRemoteHostEnabled(true); const code = await b.api.createPairingCode(), paired = await a.api.pairRemoteHost(code.code)
      const before = windows.length; await a.api.connectRemoteHost(paired.id); const window = windows[before], remoteApi = a.preload(window)
      const bindings=await success(remoteApi.agent.list());assert.equal(bindings[0].identity.profileId,'other-profile');remoteApi.agent.unsubscribe(target)
      assert.equal((await remoteApi.agentState.get()).value.scope,'remote');assert.equal((await remoteApi.setPiPath('/must-not-change-client-or-host')).ok,false)
      const local = []; const off = a.api.agent.onEvent(event => local.push(event)); await success(a.api.agent.subscribe(target))
      a.sessions.get(target.sessionId).replaceMessage({ id: 'only-local', role: 'user', complete: true, blocks: [] })
      assert.ok(local.length > 0); assert.equal(window.messages.some(message => message.channel === AGENT_EVENT), false)
      off(); a.api.agent.unsubscribe(target); window.destroy()
    })
    await check('renderer loss detaches subscriptions; closed sessions reject old generations and do not leak handlers on dispose', async () => {
      const events = [], off = a.api.agent.onEvent(event => events.push(event)); await success(a.api.agent.subscribe(target)); a.window.webContents.emit('render-process-gone')
      a.sessions.get(target.sessionId).replaceMessage({ id: 'after-crash', role: 'user', complete: true, blocks: [] }); assert.equal(events.length, 0)
      await success(a.api.agent.close(target)); const next = await success(a.api.agent.open({ agentBackendId: 'fixture-memory', profileId: 'test-profile', cwd: a.home }))
      assert.ok(next.generation > target.generation); assert.equal((await a.api.agent.cancel(target)).error.code, 'conflict'); off()
      await a.core.dispose(); assert.equal(a.handlers.size, 0); assert.equal(a.sends.size, 0)
    })
    for (const [file, sha] of Object.entries(originalHashes)) assert.equal(hash(path.join(out, 'main', file)), sha)
    for (const file of fs.readdirSync(path.join(out, 'main'), { recursive: true }).filter(file => file.endsWith('.js'))) { const code = fs.readFileSync(path.join(out, 'main', file), 'utf8'); assert.equal(code.includes('fixture-memory'), false); assert.equal(code.includes('PRIVATE_API_MARKER'), false) }
    fs.mkdirSync(reportDir, { recursive: true }); fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify({ passed: true, results, invokeChannels: Object.values(AGENT_CHANNELS), sendChannels: [AGENT_UNSUBSCRIBE], artifacts: [...Object.keys(originalHashes).map(file => ({ file: 'main/' + file, sha256: originalHashes[file] })), { file: 'preload/index.cjs', sha256: hash(path.join(out, 'preload/index.cjs')) }], scope: 'formal core+preload with boundary-only Electron and test-only backend composition; real Noise/v3 loopback scope/control and v2/legacy denial, not standard GUI/package acceptance' }, null, 2) + '\n')
    completed = true; console.log('Agent API report:', path.relative(root, reportDir)); console.log('RESULT PASS', results.length, 'formal local/v3 API scope and legacy isolation checks')
  } finally { for (const client of clients) await client.closeAll(); for (const fixture of fixtures.reverse()) await fixture.core.dispose(); fs.rmSync(sandbox, { recursive: true, force: true }) } })().catch(error => { console.error(error); process.exitCode = 1 })
}
