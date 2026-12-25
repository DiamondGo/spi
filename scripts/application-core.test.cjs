// Directly loads the formal core + production service chunk. Never recompiles/replaces the core.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events'), { spawnSync } = require('node:child_process'), { pathToFileURL, fileURLToPath } = require('node:url'), { createHash } = require('node:crypto')
const root = path.resolve(__dirname, '..'), out = path.join(root, 'out/main'), artifact = path.join(out, 'applicationCore.js')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
function pathsFor(home) { return { userData: path.join(home, 'profile'), home, dataHome: path.join(home, 'data'), piSessions: path.join(home, 'agent/sessions'), mainDirectory: out, resourcesDirectory: path.join(home, 'resources') } }
function environment(home) { return { platform: process.platform, arch: process.arch, execPath: process.execPath, argv: ['application'], cwd: home, hostName: 'synthetic-host', remoteTestMode: 'loopback' } }

if (process.argv[2] !== '--isolated' && process.argv[2] !== '--import-probe') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-core-host-')))
  try {
    const env = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, 'agent'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'), TMPDIR: home, TMP: home, TEMP: home, CI: '1' }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL']) if (process.env[key] !== undefined) env[key] = process.env[key]
    const run = spawnSync(process.execPath, [__filename, '--isolated'], { env, stdio: 'inherit', timeout: 120000 })
    if (run.error) throw run.error
    process.exitCode = run.status === 0 ? 0 : 1
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
} else if (process.argv[2] === '--import-probe') {
  ;(async () => {
    const home = process.argv[3], calls = [], restore = []
    const sentinel = path.join(home, 'sentinel.json'), original = fs.readFileSync(sentinel, 'utf8')
    const codeFile = value => {
      if (value instanceof URL) value = fileURLToPath(value)
      return typeof value === 'string' && ((value.startsWith(out + path.sep) && /\.js$/.test(value)) || value === path.join(root, 'package.json'))
    }
    const trap = (object, key, moduleRead = false) => {
      const previous = object[key]
      object[key] = (...args) => { if (moduleRead && codeFile(args[0])) return previous.apply(object, args); calls.push(key); throw Error('Unexpected import/create effect: ' + key) }
      restore.push(() => { object[key] = previous })
    }
    for (const key of ['readFileSync', 'existsSync', 'statSync', 'realpathSync']) trap(fs, key, true)
    for (const key of ['writeFileSync', 'mkdirSync', 'renameSync', 'rmSync', 'readdirSync', 'createReadStream']) trap(fs, key)
    for (const key of ['readFile', 'stat', 'realpath']) trap(fs.promises, key, true)
    for (const key of ['writeFile', 'mkdir', 'rename', 'rm', 'readdir']) trap(fs.promises, key)
    for (const key of ['spawn', 'execFile', 'execFileSync']) trap(require('node:child_process'), key)
    for (const key of ['request', 'get']) { trap(require('node:http'), key); trap(require('node:https'), key) }
    for (const key of ['connect', 'createConnection', 'createServer']) trap(require('node:net'), key)
    for (const key of ['homedir', 'hostname']) trap(os, key)
    for (const key of ['setTimeout', 'setInterval', 'setImmediate', 'fetch']) trap(global, key)
    try {
      const { createApplicationCore } = await import(pathToFileURL(artifact).href)
      const block = () => { calls.push('application-service'); throw Error('Unexpected application service') }
      const core = createApplicationCore({ electron: new Proxy({}, { get: block }), paths: pathsFor(home), environment: environment(home), createServices: block, onProcessExit: block })
      assert.equal(core.state, 'created'); await core.dispose(); assert.equal(core.state, 'disposed')
      assert.deepEqual(calls, [])
    } finally { for (const fn of restore.reverse()) fn() }
    assert.equal(fs.readFileSync(sentinel, 'utf8'), original)
    assert.deepEqual(fs.readdirSync(home), ['sentinel.json'])
    console.log('PASS formal core import/create/dispose-before-start has zero external calls and zero file changes')
  })().catch(error => { console.error(error); process.exitCode = 1 })
} else {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-core-test-')))
  const allWindows = [], cores = []; let nextWindow = 0, checks = 0, completed = false
  process.once('beforeExit', () => { if (!completed) { console.error('FAIL formal core suite did not reach its completion marker'); process.exitCode = 1 } })
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.messages = []; this.dead = false; this.max = false
      this.webContents = new EventEmitter(); Object.assign(this.webContents, { id: ++nextWindow, mainFrame: {}, isDestroyed: () => this.dead, isCrashed: () => false, getOSProcessId: () => 1000 + nextWindow, send: (channel, value) => this.messages.push({ channel, value }) })
      allWindows.push(this)
    }
    static getAllWindows() { return allWindows.filter(win => !win.dead) }
    static getFocusedWindow() { return Window.getAllWindows().at(-1) }
    static fromWebContents(contents) { return allWindows.find(win => win.webContents === contents) }
    isDestroyed() { return this.dead } isMinimized() { return false } isFullScreen() { return false } isMaximized() { return this.max }
    getNormalBounds() { return { x: this.options.x ?? 0, y: this.options.y ?? 0, width: this.options.width, height: this.options.height } }
    maximize() { this.max = true } restore() {} show() {} focus() {} loadFile(file) { this.file = file } loadURL(url) { this.url = url }
    setBackgroundColor(value) { this.color = value } setTitleBarOverlay(value) { this.overlay = value }
    close() { if (this.throwOnClose) throw Error('Synthetic native window failure'); const event = { preventDefault() { this.prevented = true } }; this.emit('close', event); if (!event.prevented) this.destroy() }
    destroy() { if (this.dead) return; this.dead = true; this.emit('closed') }
  }
  function quitDeadlineClock() {
    const set = global.setTimeout, clear = global.clearTimeout, handle = { unref() {} }
    let callback, pending = false, scheduled = 0
    global.setTimeout = (fn, delay, ...args) => {
      if (delay !== 5000) return set(fn, delay, ...args)
      assert.equal(++scheduled, 1, 'one bounded timer per committed quit'); pending = true; callback = () => fn(...args); return handle
    }
    global.clearTimeout = timer => { if (timer === handle) pending = false; else clear(timer) }
    return { get pending() { return pending }, fire() { assert.equal(typeof callback, 'function', 'production must schedule the 5000ms quit deadline'); callback() }, restore() { global.setTimeout = set; global.clearTimeout = clear } }
  }
  const pass = async (name, fn) => { await fn(); checks++; console.log('PASS', name) }
  ;(async () => { try {
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'applicationCore.dependencies.json'), 'utf8'))
    assert.equal(manifest.entry, 'applicationCore.js')
    for (const chunk of manifest.chunks) {
      assert.equal(createHash('sha256').update(fs.readFileSync(path.join(out, chunk.file))).digest('hex'), chunk.sha256)
      assert.ok(chunk.modules.every(module => !/index\.ts$|applicationServices|scripts\/fixtures|piFinder/.test(module)), 'core must not indirectly import its entry/composition/fixtures')
    }
    const mainSource = fs.readFileSync(path.join(out, 'index.js'), 'utf8')
    const serviceImport = /import\(["'](\.\/chunks\/applicationServices-[^"']+\.js)["']\)/.exec(mainSource)?.[1]
    assert.ok(serviceImport, 'load exactly the production entry\'s service chunk, not a stale out/ file')
    const { createApplicationCore } = await import(pathToFileURL(artifact).href)
    const { createApplicationServices } = await import(pathToFileURL(path.resolve(out, serviceImport)).href)
    const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, sandbox, module)
    const { FixtureAgentBackend } = load('scripts/fixtures/fixtureAgentBackend.ts')
    function fixture(name, options = {}) {
      const home = path.join(sandbox, name); fs.mkdirSync(home)
      const selectedPaths = pathsFor(home), env = environment(home), app = new EventEmitter(), handlers = new Map(), sends = new Map(), exitListeners = new Set()
      const stats = { factories: 0, getPath: 0, locks: 0, backends: [], discoveries: 0, opens: 0, stopped: 0, quitCalls: 0, terminalClosed: 0, remoteStopped: 0, clientClosed: 0, disconnects: 0, resumes: 0, updateChecks: 0, tracked: 0, untracked: 0, detached: 0, dialogs: 0 }
      Object.assign(app, { isPackaged: !!options.packaged, getPath() { stats.getPath++; throw Error('core must not look up a path') }, getVersion: () => 'fixture-version', requestSingleInstanceLock() { stats.locks++; throw Error('entry owns locking') },
        quit() { stats.quitCalls++; const event = { preventDefault() { this.prevented = true } }; app.emit('before-quit', event); if (!event.prevented) app.didQuit = true }, relaunch(value) { app.relaunchOptions = value } })
      const electron = { app, BrowserWindow: Window, nativeTheme: {}, safeStorage: {}, screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1280, height: 800 } }] },
        shell: { trashItem: file => options.trashGate ? options.trashGate.promise.then(() => fs.rmSync(file)) : Promise.resolve(fs.rmSync(file)) },
        dialog: { showMessageBox: async () => { stats.dialogs++; return { response: options.dialogResponse ?? 1 } }, showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        ipcMain: { handle(channel, callback) { if (options.failBinding && handlers.size === 2) throw Error('Synthetic IPC binding failure'); assert.ok(!handlers.has(channel)); handlers.set(channel, callback) }, removeHandler(channel) { handlers.delete(channel) },
          on(channel, callback) { sends.set(channel, callback) }, removeListener(channel, callback) { if (sends.get(channel) === callback) sends.delete(channel) } } }
      class RecordingBackend {
        constructor(config) {
          stats.backends.push(config)
          const live = new Map(), backend = new FixtureAgentBackend('pi',[{id:'default',label:'Pi'}])
          const open = async (cwd, sessionPath, sessionId) => { await config.resolveLauncher(); stats.opens++; live.set(sessionId,cwd); config.yolo.open(sessionId); config.yolo.ready(sessionId); return {sessionId,state:{isStreaming:false,sessionFile:sessionPath}} }
          const create = backend.createSession.bind(backend)
          backend.createSession = async ctx => { await open(ctx.cwd,ctx.identity.reference?.locator,ctx.identity.sessionId); const session=await create(ctx), retire=session.dispose.bind(session); session.dispose=async()=>{live.delete(ctx.identity.sessionId);config.yolo.close(ctx.identity.sessionId);await retire()};return session }
          backend.ownedSessionIds = () => [...live.keys()]
          for(const key of ['historyRename','historyDelete'])backend.capabilities.optional[key]={...backend.capabilities.optional[key],level:'supported'}
          const ref = locator => ({agentBackendId:'pi',profileId:'default',locator})
          backend.catalog = {
            list: async (_profile,query)=> (query.cwd ? await config.history.scanSessions(query.cwd) : await config.history.scanRecent(query.limit)).map(row=>({reference:ref(row.path),label:row.name,cwd:row.cwd,updatedAt:row.mtime})),
            resolve: async reference => ref(await config.history.checkedSessionFile(reference.locator)),
            mutate: async (reference,action)=>config.history.mutateSessionFile(reference.locator,async file=>action({reference:ref(file),rename:name=>config.history.renameSessionFile(file,name),delete:async()=> (await config.history.prepareTrashSessionFile(file))()}))
          }
          const shutdown=()=>{stats.stopped++;live.clear();options.onShutdown?.();return options.shutdown?.()}
          const unavailable = () => { throw Error('Unused synthetic core operation') }
          config.manager.registerBackend(backend, {
            open, shutdown,
            close: unavailable, closeAndWait: unavailable, checkHealth: unavailable, recover: unavailable,
            legacyPrompt: unavailable, deliver: unavailable, stop: unavailable, cancel: unavailable, submitMessage: unavailable,
            editPendingMessage: unavailable, updatePendingMessage: unavailable, finishEditingMessage: unavailable,
            cancelPendingMessage: unavailable, resumePendingMessages: unavailable, renameSession: unavailable,
            deleteHistory: unavailable, suggestName: unavailable, compact: unavailable, answerInteraction: unavailable,
            selectModel: unavailable, setOption: unavailable, setAutomationEnabled: (id, enabled) => config.yolo.setEnabled(id, enabled)
          })
        }
      }
      const callbacks = []
      class Host {
        connectedDevices = 0
        constructor(config) { stats.hostOptions = config; if (options.changeOnStart) config.changed() }
        snapshot() { return { enabled: false, state: 'off', devices: [] } } resume() { stats.resumes++ }
        async stop() { stats.remoteStopped++; if (options.hostStopGate) await options.hostStopGate.promise }
      }
      class Client {
        constructor(config) { stats.clientOptions = config }
        hosts() { return [] }
        async connect(hostId) {
          if (options.connectGate) return options.connectGate.promise
          return { hostId, hostName: 'synthetic-host', state: 'connected', access: 'control', onEvent(callback) { callbacks.push(callback); return () => { stats.detached++ } }, onState(callback) { callbacks.push(callback); return () => { stats.detached++ } }, invoke: async () => null, send() {} }
        }
        async disconnect() { stats.disconnects++ } async closeAll() { stats.clientClosed++; if (options.clientCloseGate) await options.clientCloseGate.promise }
      }
      const deps = { electron, paths: selectedPaths, environment: env, onProcessExit(callback) { exitListeners.add(callback); return () => exitListeners.delete(callback) }, createServices(paths) {
        stats.factories++; stats.selected = paths
        const services = createApplicationServices(paths)
        return { ...services,
          // Explicit metadata sandbox only; production must not infer a native root from paths.piSessions.
          createPiSessionHistory: config => services.createPiSessionHistory({ ...config, context: () => ({ platform: process.platform, home, cwd: env.cwd, agentDirectory: path.dirname(selectedPaths.piSessions) }) }),
          findPi: () => { stats.discoveries++; return options.findGate ? options.findGate.promise : Promise.resolve(options.findPath ?? 'synthetic-pi') },
          // Cursor discovery in this isolated core fixture must not execute a host-installed CLI.
          CursorAgentBackend: class extends services.CursorAgentBackend {
            constructor(config) { super({ ...config, resolveLauncher: async () => { throw Error('isolated Cursor unavailable') } }) }
          },
          AgyAgentBackend: class extends services.AgyAgentBackend {
            constructor(config) { super({ ...config, resolveLauncher: async () => { throw Error('isolated agy unavailable') } }) }
          },
          ClaudeAgentBackend: class extends services.ClaudeAgentBackend {
            constructor(config) { super({ ...config, resolveLauncher: async () => { throw Error('isolated Claude unavailable') } }) }
          },
          // Sandbox overrides are a test-host composition choice, not a default core policy.
          PiAgentBackend: options.runtimeEnvironment ? class extends RecordingBackend {
            constructor(config) { super({ ...config, runtimeEnvironment: { ...options.runtimeEnvironment } }) }
          } : RecordingBackend,
          RemoteHostService: Host, RemoteClientService: Client, createAgentRemoteClient: config => new Client(config), electronSecretStorage: () => ({ problem: () => null }),
          TerminalManager: class { closeAll() { stats.terminalClosed++ } },
          AppUpdates: class { busy = false; constructor(config) { stats.updateOptions = config } check() { stats.updateChecks++; return Promise.resolve({}) } snapshot() { return {} } restartExecutable() { return options.restartExecutable } },
          updateRoot: (_executable, _platform, _home, dataHome) => path.join(dataHome, 'spi'), trackManagedRuntime: () => { stats.tracked++; return () => { stats.untracked++ } } }
      } }
      const core = createApplicationCore(deps); cores.push(core)
      const firstWindow = allWindows.length
      return { core, deps, stats, app, handlers, sends, selectedPaths, home, callbacks, exitListeners, options,
        get windows() { return allWindows.slice(firstWindow).filter(win => win.options.icon.startsWith(selectedPaths.resourcesDirectory) || win.file?.startsWith(out)) },
        call(channel, ...args) { const handler = handlers.get(channel); assert.ok(handler, channel); const win = allWindows.find(win => !win.dead && win.file && win.coreName === name); return Promise.resolve().then(() => handler(win ? { sender: win.webContents, senderFrame: win.webContents.mainFrame } : {}, ...args)) },
        async open() { const result=await this.call('agent:open',{agentBackendId:'pi',profileId:'default',cwd:home});assert.equal(result.ok,true,JSON.stringify(result));return result.value },
        start() { const before = allWindows.length; core.start(); for (const win of allWindows.slice(before)) win.coreName = name; return allWindows[before] } }
    }
    await pass('formal core dependency manifest binds the actual artifact and excludes entry/composition modules', () => assert.ok(manifest.chunks.length))
    await pass('formal core import/create never touches Electron, user paths, files, processes, network or timers', () => {
      const home = path.join(sandbox, 'probe'); fs.mkdirSync(home); fs.writeFileSync(path.join(home, 'sentinel.json'), '{"unchanged":true}\n')
      const run = spawnSync(process.execPath, [__filename, '--import-probe', home], { encoding: 'utf8', timeout: 15000 })
      assert.equal(run.status, 0, run.stdout + run.stderr); console.log(run.stdout.trim())
    })
    await pass('create is inert, start is single-use/idempotent and dispose-before-start forbids later startup', async () => {
      const a = fixture('inert'); assert.equal(a.stats.factories, 0); assert.equal(a.handlers.size, 0); assert.equal(fs.existsSync(a.selectedPaths.userData), false)
      await a.core.dispose(); await a.core.dispose(); assert.throws(() => a.start(), /disposed/); assert.equal(a.stats.factories, 0)
      const b = fixture('once'); b.start(); const windows = allWindows.length; b.core.start(); assert.equal(allWindows.length, windows); assert.equal(b.stats.factories, 1); assert.equal(fs.existsSync(b.selectedPaths.userData), true)
      assert.equal(b.stats.getPath, 0); assert.equal(b.stats.locks, 0)
      const target = { sessionId: 'missing', generation: 1 }
      assert.equal((await b.call('agent:automation', { target, enabled: true })).ok, false)
      assert.deepEqual(await b.call('agent:automation', { target, enabled: 'true' }), { ok: false, error: { code: 'invalid-request' } })
      assert.equal(b.stats.backends.length, 1, 'Pi is passively registered even before discovery')
      assert.equal(b.stats.backends[0].manager.hasBackend('cursor'), true, 'Cursor is registered through production composition without starting a task')
      assert.equal(b.stats.discoveries, 0, 'an invalid switch cannot discover Pi'); assert.equal(b.stats.opens, 0, 'an invalid switch cannot start a writer')
      await b.core.dispose()
    })
    await pass('monotonic launcher revision rejects A-B-A even when path values match; failed saves do not revoke selection',async()=>{
      let release;const gate=new Promise(resolve=>{release=resolve}),f=fixture('launcher-revision',{findGate:{promise:gate}})
      f.start();await f.call('pi:set-path','/synthetic/a')
      const pending=f.stats.backends[0].resolveLauncher();await f.call('pi:set-path','/synthetic/b');await f.call('pi:set-path','/synthetic/a');release('/synthetic/a')
      await assert.rejects(pending,/unavailable|changed/)
      f.options.findGate=undefined;const selection=await f.stats.backends[0].resolveLauncher();await assert.rejects(f.call('node:set-path',{}),/Invalid Node/);assert.doesNotThrow(()=>selection.validate())
      await f.call('node:set-path',process.execPath);await f.call('node:set-path',null);assert.throws(()=>selection.validate(),/changed/);assert.equal(f.stats.opens,0);await f.core.dispose()
    })
    await pass('sequential standard opens and repeated spawn selection reuse discovery; settings changes or removed paths rediscover',async()=>{
      const f=fixture('discovery-cache'),a=path.join(f.home,'pi-a'),b=path.join(f.home,'pi-b'),c=path.join(f.home,'pi-c')
      for(const file of [a,b,c])fs.writeFileSync(file,'synthetic launcher')
      f.options.findPath=a;f.start();assert.equal(f.stats.discoveries,0)
      assert.equal(await f.call('pi:find'),a)
      for(let i=0;i<10;i++)await f.open()
      await f.stats.backends[0].resolveLauncher();await f.stats.backends[0].resolveLauncher()
      assert.equal(f.stats.opens,10);assert.equal(f.stats.discoveries,2,'one explicit GUI discovery plus one shared automatic discovery for all tabs/recovery selections')
      await f.call('pi:set-path',b);f.options.findPath=b;assert.equal((await f.stats.backends[0].resolveLauncher()).piPath,b);assert.equal(f.stats.discoveries,3)
      await f.call('node:set-path',process.execPath);await f.call('node:set-path',null);await f.stats.backends[0].resolveLauncher();assert.equal(f.stats.discoveries,4)
      fs.unlinkSync(b);f.options.findPath=c;assert.equal((await f.stats.backends[0].resolveLauncher()).piPath,c);await f.stats.backends[0].resolveLauncher();assert.equal(f.stats.discoveries,5)
      assert.equal(await f.call('pi:find'),c);assert.equal(f.stats.discoveries,6,'explicit lookup remains a fresh retry')
      await assert.rejects(f.call('node:set-path',{}),/Invalid Node/);await f.stats.backends[0].resolveLauncher();assert.equal(f.stats.discoveries,6)
      assert.equal(f.stats.opens,10,'cache invalidation must not restart existing writers');await f.core.dispose()
    })
    await pass('two temporary cores isolate config/unknown keys/layout/pins/history and never capture ambient Agent roots', async () => {
      const a = fixture('a'), b = fixture('b'), workspace = path.join(sandbox, 'workspace'); fs.mkdirSync(workspace)
      const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = path.join(sandbox, 'unrelated-agent')
      try {
        for (const f of [a, b]) {
          fs.mkdirSync(f.selectedPaths.userData, { recursive: true }); fs.writeFileSync(path.join(f.selectedPaths.userData, 'spi-config.json'), JSON.stringify({ unrelated: f.home }))
          const slug = '--' + workspace.replace(/^\//, '').replace(/[\/\\:]/g, '-') + '--', folder = path.join(f.selectedPaths.piSessions, slug); fs.mkdirSync(folder, { recursive: true })
          fs.writeFileSync(path.join(folder, 'same.jsonl'), JSON.stringify({ type: 'session', id: 'same-native-id', cwd: workspace }) + '\n' + JSON.stringify({ type: 'session_info', name: f.home }) + '\n')
          f.start()
        }
        await a.call('settings:update', { language: 'zh', confirmOnExit: false }); await b.call('settings:update', { language: 'en' })
        assert.equal(a.handlers.has('layout:save'),false)
        assert.equal(a.handlers.has('pins:toggle'),false)
        for(const f of [a,b]){
          assert.equal((await f.call('agent-state:get')).ok,true)
          const begun=(await f.call('agent-state:restore-begin')).value;assert.equal(begun.status,'granted');assert.equal((await f.call('agent-state:restore-complete',{lease:begun.lease})).value.status,'ready')
        }
        const view=(await a.call('agent-state:get')).value,lease=(await a.call('agent-state:autosave-acquire',{version:view.version})).value
        assert.equal((await a.call('agent-state:layout-save',{lease:lease.lease,version:lease.version,layout:{selectedDir:workspace,sessions:[]}})).value.status,'saved')
        assert.equal(JSON.parse(fs.readFileSync(path.join(a.selectedPaths.userData,'spi-agent-state.json'))).local.layout.selectedDir,workspace)
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(b.selectedPaths.userData,'spi-agent-state.json'))).local.layout,{})
        assert.equal((await a.call('settings:get')).language, 'zh'); assert.equal((await b.call('settings:get')).language, 'en')
        await a.call('remote:status'); await b.call('remote:status')
        assert.equal(a.stats.hostOptions.dataDir, a.selectedPaths.userData); assert.equal(b.stats.hostOptions.dataDir, b.selectedPaths.userData)
        assert.equal(a.stats.clientOptions.dataDir, a.selectedPaths.userData); assert.equal(b.stats.clientOptions.dataDir, b.selectedPaths.userData)
        assert.deepEqual((await b.call('agent-state:get')).value.layout,{})
        assert.equal(b.handlers.has('pins:get'),false); assert.equal(b.handlers.has('layout:load'),false)
        assert.equal((await a.call('agent:history-list',{cwd:workspace})).value[0].label, a.home); assert.equal((await b.call('agent:history-list',{cwd:workspace})).value[0].label, b.home)
        assert.equal((await a.call('agent:history-list',{})).value[0].label, a.home)
        assert.equal(JSON.parse(fs.readFileSync(path.join(a.selectedPaths.userData, 'spi-config.json'))).unrelated, a.home)
        const peer = (await b.call('agent:history-list',{cwd:workspace})).value[0]
        assert.equal((await a.call('agent:history-rename',{reference:peer.reference,name:'not-allowed'})).ok,false)
        assert.equal((await b.call('agent:history-list',{cwd:workspace})).value[0].label, b.home)
      } finally { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; await a.core.dispose(); await b.core.dispose() }
    })
    await pass('legacy pins remain read-only; standard delete never rewrites old shortcuts or unknown config fields', async () => {
      const f = fixture('pin-alias'), workspace = path.join(f.home, 'workspace'); fs.mkdirSync(workspace)
      const folder = path.join(f.selectedPaths.piSessions, '--' + workspace.replace(/^\//, '').replace(/[/\\:]/g, '-') + '--'), file = path.join(folder, 'history.jsonl')
      fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'pin-alias', cwd: workspace }) + '\n')
      const alias = path.join(f.home, 'agent-alias'); fs.symlinkSync(path.dirname(f.selectedPaths.piSessions), alias, process.platform === 'win32' ? 'junction' : 'dir')
      const aliasFile = path.join(alias, 'sessions', path.basename(folder), 'history.jsonl'), config = path.join(f.selectedPaths.userData, 'spi-config.json')
      fs.mkdirSync(f.selectedPaths.userData, { recursive: true }); fs.writeFileSync(config, JSON.stringify({ pinned: [aliasFile], future: { keep: true } }))
      const before = fs.readFileSync(config); f.start()
      assert.equal((await f.call('agent-state:get')).ok,true)
      const imported=JSON.parse(fs.readFileSync(path.join(f.selectedPaths.userData,'spi-agent-state.json')))
      assert.deepEqual(imported.local.pinned,[{agentBackendId:'pi',profileId:'default',locator:aliasFile}]); assert.deepEqual(fs.readFileSync(config), before)
      assert.equal((await f.call('agent:history-list',{cwd:workspace})).value[0].reference.locator, file)
      assert.equal(f.handlers.has('pins:toggle'),false);assert.deepEqual(fs.readFileSync(config),before)
      const begun=(await f.call('agent-state:restore-begin')).value
      assert.equal((await f.call('agent-state:restore-complete',{lease:begun.lease})).value.status,'ready')
      fs.writeFileSync(config, JSON.stringify({ pinned: [], layout: { sessions: {} }, future: { keep: true } }))
      const errors = [], original = console.error; console.error = (...args) => errors.push(args)
      try { assert.equal((await f.call('agent:history-delete',{agentBackendId:'pi',profileId:'default',locator:file})).ok,true) } finally { console.error = original }
      assert.equal(fs.existsSync(file), false);assert.equal(errors.length,0)
      assert.deepEqual(JSON.parse(fs.readFileSync(config)),{pinned:[],layout:{sessions:{}},future:{keep:true}})
      assert.equal(f.stats.backends.length, 1); assert.equal(f.stats.discoveries, 0); assert.equal(f.stats.opens, 0); await f.core.dispose()
    })
    await pass('only launcher fields remain legacy-writable; old layout/pins stay unchanged without starting Pi', async () => {
      const f = fixture('legacy-atomic'), file = path.join(f.selectedPaths.userData, 'spi-config.json')
      fs.mkdirSync(f.selectedPaths.userData, { recursive: true })
      fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ unrelated: { keep: '中文🙂' }, pinned: ['initial'], layout: { future: { keep: true } } }))]))
      f.start()
      try {
        await f.call('pi:set-path', '/synthetic/pi')
        await f.call('node:set-path', process.execPath)
        assert.equal(f.handlers.has('pins:toggle'),false)
        assert.equal(f.handlers.has('layout:save'),false)
        const data = JSON.parse(fs.readFileSync(file, 'utf8'))
        assert.deepEqual(data, { unrelated: { keep: '中文🙂' }, piPath: '/synthetic/pi', nodePath: process.execPath, pinned: ['initial'], layout: { future: { keep: true } } })
        if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
        const before = fs.readFileSync(file, 'utf8')
        await assert.rejects(f.call('node:set-path', {}), /Invalid Node/); assert.equal(fs.readFileSync(file, 'utf8'), before)
        await f.call('node:set-path', null); assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')), 'nodePath'), false)
        assert.equal(fs.readdirSync(f.selectedPaths.userData).some(name => name.startsWith('spi-config.json.corrupt-')), false, 'a valid BOM must not be treated as corruption')
        fs.writeFileSync(file, '{damaged legacy source')
        await f.call('pi:set-path', '/recovered/pi')
        const backups = fs.readdirSync(f.selectedPaths.userData).filter(name => name.startsWith('spi-config.json.corrupt-') && !name.endsWith('.tmp'))
        assert.equal(backups.length, 1); assert.equal(fs.readFileSync(path.join(f.selectedPaths.userData, backups[0]), 'utf8'), '{damaged legacy source')
        assert.equal(f.handlers.has('layout:save'),false)
        assert.equal(f.handlers.has('pins:toggle'),false)
        assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{piPath:'/recovered/pi'})
        assert.equal(f.stats.backends.length, 1); assert.equal(f.stats.discoveries, 0); assert.equal(f.stats.opens, 0); assert.equal(fs.existsSync(path.join(f.selectedPaths.userData, 'spi-agent-state.json')), false)
        assert.equal(fs.readdirSync(f.selectedPaths.userData).some(name => name.endsWith('.tmp')), false)
      } finally { await f.core.dispose() }
    })
    await pass('directory listings are deterministic and bounded to the remote protocol limit', async () => {
      const f = fixture('bounded-directories'), create = f.deps.createServices
      f.deps.createServices = paths => ({ ...create(paths), readdir: async () => [
        { name: '.private', isDirectory: () => true }, { name: 'file', isDirectory: () => false },
        ...Array.from({ length: 10005 }, (_, i) => ({ name: 'dir-' + String(10004 - i).padStart(5, '0'), isDirectory: () => true }))
      ] })
      f.start(); const directories = await f.call('fs:list-dirs', f.home)
      assert.equal(directories.length, 10000); assert.equal(directories[0], 'dir-00000'); assert.equal(directories.at(-1), 'dir-09999')
      await f.core.dispose()
    })
    await pass('sessions/services/IPC/windows are instance-owned and disposing one does not close or broadcast to another', async () => {
      const a = fixture('owners-a'), b = fixture('owners-b'); const wa = a.start(), wb = b.start()
      const sa = await a.open(), sb = await b.open()
      assert.notEqual(sa.sessionId, sb.sessionId); assert.equal(a.stats.backends[0].hasUi(), true)
      assert.notEqual(a.stats.backends[0].manager, b.stats.backends[0].manager)
      assert.equal(a.stats.backends[0].manager.hasBackend('pi'), true)
      const ownerA = a.stats.backends[0], ownerB = b.stats.backends[0]
      ownerA.manager.getBackendOperations('pi').setAutomationEnabled(sa.sessionId, true)
      assert.equal(ownerA.yolo.isEnabled(sa.sessionId), true)
      assert.equal(ownerB.yolo.isEnabled(sb.sessionId), false)
      assert.equal(Object.hasOwn(a.stats.backends[0], 'runtimeEnvironment'), false, 'default core composition must preserve the native inherited environment')
      assert.equal(Object.hasOwn(b.stats.backends[0], 'runtimeEnvironment'), false)
      await a.call('settings:update', { language: 'zh' }); const before = wb.messages.length
      assert.ok(wa.messages.some(message => message.channel === 'settings:changed')); assert.equal(wb.messages.length, before)
      const retained = a.handlers.get('settings:update'), closing = a.core.dispose(); assert.strictEqual(a.core.dispose(), closing); await closing
      assert.equal(wa.dead, true); assert.equal(wb.dead, false); assert.equal(a.handlers.size, 0); assert.equal(a.sends.size, 0)
      assert.doesNotThrow(() => a.core.handleLaunch(['spi'], a.home), 'late second-instance requests after dispose are harmless')
      assert.equal(a.stats.stopped, 1); assert.equal(b.stats.stopped, 0); assert.equal(a.app.listenerCount('before-quit'), 0)
      assert.throws(() => retained({}, { language: 'en' }), /disposed/); assert.equal((await b.call('settings:get')).language, 'en')
      assert.equal(a.stats.remoteStopped, 1); await b.core.dispose()
    })
    await pass('test hosts may explicitly inject a sandbox native environment without making it production policy', async () => {
      const selected = { home: path.join(sandbox, 'explicit-home'), agentDirectory: path.join(sandbox, 'explicit-agent') }
      const f = fixture('explicit-native', { runtimeEnvironment: selected }); f.start(); await f.open()
      assert.deepEqual(f.stats.backends[0].runtimeEnvironment, selected)
      assert.notEqual(selected.agentDirectory, path.dirname(f.selectedPaths.piSessions), 'the test explicitly selects the sandbox instead of relying on a core-derived override')
      await f.core.dispose()
    })
    await pass('caller path/environment mutation cannot redirect an already created core', async () => {
      const f = fixture('snapshot'), chosen = f.selectedPaths.userData
      f.deps.paths.userData = path.join(sandbox, 'wrong-profile'); f.deps.environment.argv.push('--cwd', path.join(sandbox, 'missing'))
      f.start(); await f.call('settings:update', { language: 'zh' })
      assert.equal(f.stats.selected.userData, chosen); assert.ok(fs.existsSync(path.join(chosen, 'spi-settings.json')))
      assert.equal(fs.existsSync(path.join(sandbox, 'wrong-profile')), false); assert.equal(await f.call('app:launch-request'), null)
      await f.core.dispose()
    })
    await pass('late Pi discovery and late remote connection cannot start a writer/window after dispose', async () => {
      const find = deferred(), f = fixture('late-pi', { findGate: find }); f.start()
      const pending=f.call('agent:open',{agentBackendId:'pi',profileId:'default',cwd:f.home}); await delay(0); await f.core.dispose(); find.resolve('synthetic-pi')
      assert.equal((await pending).ok,false); assert.equal(f.stats.backends.length, 1); assert.equal(f.stats.opens, 0)
      const connect = deferred(), g = fixture('late-remote', { connectGate: connect }); g.start()
      const opening = g.call('remote:connect', 'synthetic-host'); await delay(0); const windows = allWindows.length
      await g.core.dispose(); connect.resolve({ hostName: 'Late host' }); await assert.rejects(opening, /disposed/)
      assert.equal(allWindows.length, windows); assert.equal(g.stats.disconnects, 1)
    })
    await pass('dispose detaches remote subscriptions and removes only owned event handlers', async () => {
      const f = fixture('subscriptions'); f.start(); await f.call('remote:connect', 'synthetic-host')
      const remote = allWindows.at(-1), before = remote.messages.length
      await f.core.dispose(); assert.equal(f.stats.detached, 2); assert.equal(remote.dead, true)
      f.callbacks[0]('synthetic:event', {}); f.callbacks[1](true)
      assert.equal(remote.messages.length, before); assert.equal(f.stats.clientClosed, 1)
    })
    await pass('partial start failure unregisters already bound IPC and allows a fresh core to start', async () => {
      const f = fixture('failed', { failBinding: true }); assert.throws(() => f.start(), /binding failure/)
      await f.core.dispose(); assert.equal(f.core.state, 'disposed'); assert.equal(f.handlers.size, 0); assert.equal(f.app.listenerCount('before-quit'), 0)
      assert.equal(fs.existsSync(f.selectedPaths.userData), false)
      f.options.failBinding = false
      const replacement = createApplicationCore(f.deps); cores.push(replacement); replacement.start()
      assert.ok(f.handlers.size > 0); await replacement.dispose(); assert.equal(f.handlers.size, 0)
    })
    await pass('a crashed renderer cannot bypass last-owned-window confirmation or trigger a duplicate activation window', async () => {
      const f = fixture('crashed-window'), win = f.start(); await f.open()
      win.webContents.isDestroyed = () => true
      assert.equal(f.stats.backends[0].hasUi(), false)
      const count = allWindows.length; f.app.emit('activate'); assert.equal(allWindows.length, count)
      win.close(); await delay(0)
      assert.equal(f.stats.dialogs, 1); assert.equal(win.dead, false, 'Cancel must retain the native window even when its renderer is gone')
      assert.equal(f.stats.stopped, 0); await f.core.dispose()
    })
    await pass('native close failure still destroys the owned window and cleans IPC/services', async () => {
      const f = fixture('close-failure'), win = f.start(); await f.open(); win.throwOnClose = true
      await f.core.dispose(); assert.equal(win.dead, true); assert.equal(f.handlers.size, 0); assert.equal(f.stats.stopped, 1); assert.equal(f.stats.remoteStopped, 1)
    })
    await pass('formal core dispose waits for async native failure and slow services, including synchronous reentrant dispose', async () => {
      const gate = deferred(), f = fixture('async-close', { shutdown: () => Promise.reject(Error('synthetic asynchronous shutdown')), clientCloseGate: gate })
      try {
        const win = f.start(); await f.open(); await f.call('remote:status')
        let nested, done = false, deniedDuringClose = false; f.options.onShutdown = () => { nested = f.core.dispose() }
        win.on('close', () => { deniedDuringClose = !f.stats.backends[0].manager.canAnswerInteraction(() => ({ generation: 1, lifecycle: 'open', health: 'healthy', ready: true, liveUi: true, stopping: false, held: false, retired: false, exited: false })).allowed })
        const closing = f.core.dispose(), checked = assert.rejects(closing, /cleanup failed/)
        void checked.then(() => { done = true }, () => {})
        assert.equal(nested, closing); assert.equal(f.core.dispose(), closing); assert.equal(deniedDuringClose, true, 'window callbacks must already see manager-wide denial')
        assert.equal(f.handlers.size, 0); assert.equal(f.stats.stopped, 1); assert.equal(f.stats.clientClosed, 1); assert.equal(f.stats.remoteStopped, 1)
        await delay(0); assert.equal(done, false, 'a rejected backend cannot make core.dispose finish before slow services')
        gate.resolve(); await checked; assert.equal(done, true)
      } finally { gate.resolve() }
    })
    await pass('confirmed ordinary Quit freezes immediately and cancels its deadline when cleanup settles first', async () => {
      const gate = deferred(), f = fixture('async-quit', { shutdown: () => gate.promise }), clock = quitDeadlineClock()
      try {
        f.start(); await f.open(); await f.call('settings:update', { confirmOnExit: false })
        assert.equal(await f.call('app:quit'), true); await new Promise(resolve => setImmediate(resolve))
        assert.equal(f.stats.stopped, 1); assert.equal(f.app.didQuit, undefined); assert.equal(clock.pending, true)
        const before = allWindows.length
        assert.doesNotThrow(() => f.core.handleLaunch(['spi', '--cwd=' + f.home], f.home))
        f.app.emit('activate'); assert.equal(allWindows.length, before, 'committed Quit must not open another window')
        gate.resolve(); await new Promise(resolve => setImmediate(resolve)); assert.equal(f.app.didQuit, true)
        assert.equal(clock.pending, false); clock.fire(); assert.equal(f.stats.quitCalls, 1, 'a late timeout cannot dispatch a second quit')
      } finally { gate.resolve(); try { await f.core.dispose().catch(() => {}) } finally { clock.restore() } }
    })
    await pass('Quit and restart dispatch after 5000ms of unsettled cleanup, report only pending services, and leave dispose waiting', async () => {
      for (const restart of [false, true]) {
        const gate = deferred(), host = deferred(), client = deferred(), warnings = [], error = console.error
        const f = fixture('quit-deadline-' + restart, { shutdown: () => gate.promise, hostStopGate: host, clientCloseGate: client,
          dialogResponse: 0, restartExecutable: restart ? path.join(sandbox, 'synthetic-new-executable') : undefined })
        const clock = quitDeadlineClock(); console.error = (...values) => { warnings.push(values.join(' ')) }
        try {
          f.start(); await f.open(); await f.call('remote:status'); await f.call('settings:update', { confirmOnExit: false })
          assert.equal(await f.call(restart ? 'updates:restart' : 'app:quit'), true); await new Promise(resolve => setImmediate(resolve))
          assert.equal(f.stats.quitCalls, 0); assert.equal(clock.pending, true)
          if (restart) assert.equal(f.app.relaunchOptions.execPath, f.options.restartExecutable)
          clock.fire(); assert.equal(f.stats.quitCalls, 1); assert.equal(clock.pending, false)
          assert.equal(warnings.length, 1); assert.match(warnings[0], /5000ms/)
          for (const name of ['agent-manager', 'remote-host', 'remote-client']) assert.ok(warnings[0].includes(name), name)
          assert.ok(!warnings[0].includes('terminals')); assert.ok(!warnings[0].includes('PRIVATE'))
          let disposed = false
          const closing = f.core.dispose(), checked = assert.rejects(closing, /cleanup failed/)
          void checked.then(() => { disposed = true }, () => {})
          host.resolve(); client.resolve(); await delay(0); assert.equal(disposed, false, 'dispose must not reuse the quit deadline as successful cleanup')
          gate.reject(Error('PRIVATE_LATE_SHUTDOWN_BODY')); await checked
          await new Promise(resolve => setImmediate(resolve)); assert.equal(disposed, true); assert.equal(f.stats.quitCalls, 1); assert.equal(warnings.length, 1)
        } finally {
          gate.resolve(); host.resolve(); client.resolve()
          try { await f.core.dispose().catch(() => {}) } finally { clock.restore(); console.error = error }
        }
      }
    })
    await pass('explicit dispose cancels a committed quit deadline but still awaits its original cleanup', async () => {
      const gate = deferred(), f = fixture('dispose-quit-deadline', { shutdown: () => gate.promise }), clock = quitDeadlineClock()
      try {
        f.start(); await f.open(); await f.call('settings:update', { confirmOnExit: false })
        await f.call('app:quit'); await new Promise(resolve => setImmediate(resolve)); assert.equal(clock.pending, true)
        let disposed = false; const closing = f.core.dispose().then(() => { disposed = true })
        assert.equal(clock.pending, false); clock.fire(); await delay(0); assert.equal(f.stats.quitCalls, 0); assert.equal(disposed, false)
        gate.resolve(); await closing; assert.equal(disposed, true); assert.equal(f.stats.quitCalls, 0)
      } finally { gate.resolve(); try { await f.core.dispose().catch(() => {}) } finally { clock.restore() } }
    })
    await pass('packaged polling/runtime records and pending remote notifications are disposed without external effects', async () => {
      const f = fixture('packaged', { packaged: true, changeOnStart: true }), intervals = [], cleared = [], set = global.setInterval, clear = global.clearInterval
      global.setInterval = (...args) => { const handle = set(...args); intervals.push(handle); return handle }
      global.clearInterval = handle => { cleared.push(handle); return clear(handle) }
      try {
        f.start(); assert.equal(f.exitListeners.size, 1); assert.equal(f.stats.updateChecks, 1); assert.equal(intervals.length, 1)
        assert.equal(f.stats.updateOptions.home, f.home); assert.equal(f.stats.updateOptions.root, path.join(f.selectedPaths.dataHome, 'spi'))
        await f.core.dispose(); assert.ok(cleared.includes(intervals[0])); assert.equal(f.exitListeners.size, 0); assert.equal(f.stats.tracked, 1); assert.equal(f.stats.untracked, 1)
      } finally { global.setInterval = set; global.clearInterval = clear }
    })
  } finally { for (const core of cores) await core.dispose().catch(() => {}); fs.rmSync(sandbox, { recursive: true, force: true }) } })().then(() => {
    completed = true; console.log('RESULT PASS', checks, 'formal application core isolation/lifecycle checks')
  }).catch(error => { console.error(error); process.exitCode = 1 })
}
