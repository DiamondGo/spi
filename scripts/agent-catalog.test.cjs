const assert = require('node:assert/strict'), fs = require('node:fs'), fsp = require('node:fs/promises'), os = require('node:os'), path = require('node:path'), vm = require('node:vm'), esbuild = require('esbuild')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-catalog-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
const pathsModule = 'src/main/agents/backends/pi/sessionPaths.ts', historyModule = 'src/main/agents/backends/pi/sessionHistory.ts'
const P = load(pathsModule), { createPiSessionHistory } = load(historyModule), { AgentCatalog } = load('src/main/agents/agentCatalog.ts')
let checks = 0, profiles = 0, completed = false, fakeDirectory, constructed = 0
const backends = [], ticks = () => new Promise(resolve => setImmediate(resolve)), deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const ref = (locator, patch = {}) => ({ agentBackendId: 'pi', profileId: 'default', locator, ...patch })
process.once('beforeExit', () => { if (!completed) { console.error('FAIL catalog suite did not reach completion'); process.exitCode = 1 } })
function seed(file, cwd, extra = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, [JSON.stringify({ type: 'session', version: 3, id: path.basename(file), cwd, ...extra }), JSON.stringify({ type: 'message', id: 'first', parentId: null, message: { role: 'user', content: '历史中文🙂' } })].join('\n') + '\n')
}
function fixture(options = {}) {
  const base = path.join(tmp, 'profile-' + ++profiles), cwd = path.join(base, '工作'), other = path.join(base, 'peer'), home = path.join(base, 'home')
  for (const directory of [cwd, other, home]) fs.mkdirSync(directory, { recursive: true })
  const context = { platform: process.platform, cwd, home, agentDirectory: path.join(base, 'agent'), ...options.context }, trashed = [], events = []
  const history = createPiSessionHistory({ context: () => ({ ...context }), trash: async file => {
    options.beforeTrash?.(file); if (options.failTrash) throw Error('PRIVATE_TRASH_FAILURE')
    if (options.trashGate) await options.trashGate.promise
    const destination = path.join(base, 'recycle', path.basename(file)); fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.renameSync(file, destination); trashed.push(destination)
  } })
  return { base, cwd, other, home, context, history, trashed, events,
    settings(scope, value) { const file = scope === 'global' ? path.join(P.piAgentDirectory(context), 'settings.json') : path.join(cwd, '.pi/settings.json'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); return file },
    async seed(cwdValue = cwd, name = 'one.jsonl', extra) { const scope = await P.resolvePiSessionScope(context, cwdValue), directory = scope.layout === 'flat' ? scope.root : path.join(scope.root, P.piCwdSlug(scope.context.cwd)), file = path.join(directory, name); seed(file, scope.context.cwd, extra); return file }
  }
}
class FakePi {
  constructor(id, cwd, file, _pi, extension, token) {
    constructed++; this.id = id; this.cwd = cwd; this.sessionPath = file; this.commands = []; this.hasExited = false; this.closed = deferred()
    this.child = { stdin: { writable: true, write() {} } }; fs.mkdirSync(fakeDirectory, { recursive: true })
    this.state = { sessionFile: file || path.join(fakeDirectory, id + '.jsonl'), isStreaming: false, isCompacting: false, thinkingLevel: 'off' }
    queueMicrotask(() => {
      this.onEvent({ type: 'extension_ui_request', method: 'notify', message: 'spi-session-current:' + token + ':' + JSON.stringify({ cwd: this.cwd, file: this.state.sessionFile, reason: 'startup' }) })
      this.onEvent({ type: 'extension_ui_request', method: 'notify', message: 'spi-permission-ready:' + token })
    })
  }
  async readAtBoundary(type, capture) { return capture(await this.sendCommand(type)) }
  async sendCommand(type, fields = {}) {
    this.commands.push({ type, fields })
    if (this.hasExited) throw Error('exited')
    if (type === 'get_state') return { ...this.state }
    if (type === 'get_messages') return { messages: [] }
    if (type === 'get_available_models') return { models: [] }
    if (type === 'get_available_thinking_levels') return { levels: ['off'] }
    if (type === 'get_commands') return { commands: [] }
    if (type === 'set_session_name') { this.state.sessionName = fields.name; fs.appendFileSync(this.state.sessionFile, JSON.stringify({ type: 'session_info', id: 'native-name', parentId: 'first', name: fields.name }) + '\n'); return {} }
    if (type === 'clear_queue') return { steering: [], followUp: [] }
    if (type === 'compact' && this.allowCompact) return {}
    throw Error('Unexpected native operation ' + type)
  }
  exit() { if (this.hasExited) return; this.hasExited = true; this.onExit?.(0); this.onDrained?.(); this.closed.resolve() }
  async terminate() { this.terminateRequested = true; if (this.stopGate) await this.stopGate.promise; this.exit() }
  close() { if (!this.delayClose) this.exit() } kill() { this.exit() }
  async waitForExit() { if (!this.hasExited) await this.closed.promise }
}
const nativeMocks = { './piSession': { PiSession: FakePi } }
const { PiAgentBackend } = load('src/main/agents/backends/pi/piAgentBackend.ts', nativeMocks)
function backend(f, Backend = PiAgentBackend) {
  const extension = path.join(f.base, 'bridge.mjs'); fs.writeFileSync(extension, '// synthetic'); fs.writeFileSync(path.join(f.base, 'piContextProtocol.js'), '// synthetic protocol')
  fakeDirectory = f.context.sessionDirectory || path.join(P.piAgentDirectory(f.context), 'sessions', P.piCwdSlug(f.cwd))
  const value = new Backend({ piPath: process.execPath, extensionPath: extension, history: f.history, hasUi: () => true, nodePath: () => process.execPath, onNativeEvent: event => f.events.push(event), onNativeClosed() {} }); backends.push(value); return value
}
const invalid = error => error?.code === 'invalid-request', unavailable = error => error?.code === 'unavailable'
async function check(name, run) { await run(); checks++; console.log('PASS', name) }
async function main() { try {
  await check('catalog/manager imports and history construction are passive; the generic graph has no fs/path/Pi/remote imports', () => {
    const generic = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/agents/agentCatalog.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, metafile: true })
    const module = { exports: {} }; vm.runInNewContext(generic.outputFiles[0].text, { module, exports: module.exports, require(name) { throw Error('Unexpected generic dependency ' + name) } })
    assert.ok(new module.exports.AgentCatalog({ kind: 'local' }, () => []))
    const history = createPiSessionHistory({ context() { throw Error('construction must not select ambient paths') } }); assert.ok(history)
    assert.ok(Object.keys(generic.metafile.inputs).every(file => !/backends\/pi|\/pi\/|\/remote\/|config\//.test(file)))
  })
  await check('lazy native directories share canonical candidate identity through existing ancestor aliases without authorizing missing history', async () => {
    const f=fixture(),physical=path.join(f.base,'physical-agent'),alias=path.join(f.base,'agent-alias');fs.mkdirSync(physical);fs.symlinkSync(physical,alias,process.platform==='win32'?'junction':'dir');f.context.agentDirectory=alias
    const suffix=path.join('sessions','not-created','deeper','pending.jsonl'),logical=path.join(alias,suffix),expected=path.join(fs.realpathSync.native(physical),suffix)
    assert.equal(P.canonicalPiFileCandidate(logical),expected);assert.equal(f.history.sessionFileKey(logical),expected);assert.equal(fs.existsSync(path.dirname(logical)),false)
    await assert.rejects(f.history.checkedSessionFile(logical));seed(logical,f.cwd);assert.equal(P.canonicalPiFileCandidate(logical),expected);assert.equal(f.history.sessionFileKey(logical),expected)
    if(process.platform!=='win32')assert.throws(()=>P.canonicalPiFileCandidate('C:\\not-a-native-absolute-file'))
  })
  await check('POSIX selection covers default/relative/tilde/file-URL paths and CLI > env > project > global settings', () => {
    const c = { platform: 'linux', home: '/home/test', cwd: '/work/中文', agentDirectory: '~/agent' }
    assert.equal(P.selectPiSessionScope(c).root, '/home/test/agent/sessions'); assert.equal(P.selectPiSessionScope(c).layout, 'grouped')
    assert.equal(P.selectPiSessionScope(c, 'global', 'project').root, '/work/中文/project')
    assert.equal(P.selectPiSessionScope({ ...c, sessionDirectory: '~/env' }, 'global', 'project').root, '/home/test/env')
    assert.equal(P.selectPiSessionScope({ ...c, sessionDirectory: '~/env', cliSessionDirectory: '../cli' }, 'global', 'project').root, '/work/cli')
    assert.equal(P.selectPiSessionScope({ ...c, agentDirectory: '../agent' }).root, '/work/agent/sessions')
    assert.equal(P.resolvePiPath('file:///tmp/%E4%B8%AD%E6%96%87', c), '/tmp/中文')
    assert.equal(P.selectPiSessionScope(c, 'global', null).layout, 'grouped')
    assert.throws(() => P.selectPiSessionScope(c, {}, undefined), /Invalid/)
  })
  await check('synthetic Windows vectors preserve UNC and normalize drive/MSYS/Cygwin/WSL and tilde backslashes', () => {
    const c = { platform: 'win32', home: 'C:\\Users\\测试', cwd: 'D:\\work', agentDirectory: '~\\agent' }
    for (const value of ['/c/history', '/cygdrive/c/history', '/mnt/c/history', 'C:\\history']) assert.equal(P.resolvePiPath(value, c), 'C:\\history')
    assert.equal(P.resolvePiPath('~\\history', c), 'C:\\Users\\测试\\history')
    assert.equal(P.resolvePiPath('relative', c), 'D:\\work\\relative'); assert.equal(P.resolvePiPath('file:///C:/history', c), 'C:\\history')
    assert.equal(P.resolvePiPath('\\\\server\\share\\history', c), '\\\\server\\share\\history')
    assert.equal(P.selectPiSessionScope(c).root, 'C:\\Users\\测试\\agent\\sessions'); assert.equal(P.piCwdSlug('D:\\work'), '--D--work--')
    assert.equal(P.piPathKey('c:\\HISTORY', c), P.piPathKey('C:\\history', c))
  })
  await check('Windows async scope resolution preserves junction/subst/mapped-drive cwd and never realpaths the native cwd namespace', async () => {
    for (const [logical, physical] of [['C:\\junction\\proj', 'C:\\physical\\proj'], ['S:\\proj', 'C:\\physical\\proj'], ['Z:\\proj', '\\\\server\\share\\proj']]) {
      const calls = [], settings = [], c = { platform: 'win32', home: 'C:\\Users\\测试', cwd: logical, agentDirectory: 'C:\\Users\\测试\\.pi\\agent' }
      const resolver = load(pathsModule, { 'fs/promises': { ...fsp, async realpath(value) { calls.push(value); return physical } }, fs: { ...fs, readFileSync(file) { settings.push(file); return '{}' } } })
      const scope = await resolver.resolvePiSessionScope(c)
      assert.deepEqual(calls, [], 'Windows cwd must stay in the same namespace as child process.cwd()')
      assert.equal(scope.context.cwd, logical)
      // Independent string-only getDefaultSessionDirPath formula from Pi; no filesystem canonicalization.
      const nativeSlug = '--' + path.win32.resolve(logical).replace(/^[/\\\\]/, '').replace(/[/\\\\:]/g, '-') + '--'
      assert.equal(path.win32.join(scope.root, resolver.piCwdSlug(scope.context.cwd)), path.win32.join(c.agentDirectory, 'sessions', nativeSlug))
      assert.deepEqual(settings, [path.win32.join(c.agentDirectory, 'settings.json'), path.win32.join(logical, '.pi', 'settings.json')])
      const flat = await resolver.resolvePiSessionScope({ ...c, sessionDirectory: 'history' })
      assert.equal(flat.root, path.win32.join(logical, 'history')); assert.equal(flat.context.cwd, logical)
      assert.equal(resolver.piPathKey(logical, flat.context), resolver.piPathKey(flat.context.cwd, flat.context))
      assert.notEqual(resolver.piPathKey(logical, c), resolver.piPathKey(physical, c)); assert.deepEqual(calls, [])
    }
  })
  await check('POSIX async scope resolution still uses physical cwd and retains a deleted cwd when realpath fails', async () => {
    for (const platform of ['linux', 'darwin']) {
      const calls = [], c = { platform, home: '/home/test', cwd: '/alias/work', agentDirectory: '../agent' }
      const resolver = load(pathsModule, { 'fs/promises': { ...fsp, async realpath(value) { calls.push(value); return '/real/work' } }, fs: { ...fs, readFileSync() { return '{}' } } })
      const scope = await resolver.resolvePiSessionScope(c)
      assert.deepEqual(calls, ['/alias/work']); assert.equal(scope.context.cwd, '/real/work'); assert.equal(scope.root, '/real/agent/sessions')
      const flat = await resolver.resolvePiSessionScope({ ...c, sessionDirectory: 'history' }); assert.equal(flat.root, '/real/work/history')
    }
    const resolver = load(pathsModule, { 'fs/promises': { ...fsp, async realpath() { throw Object.assign(Error('gone'), { code: 'ENOENT' }) } }, fs: { ...fs, readFileSync() { return '{}' } } })
    const scope = await resolver.resolvePiSessionScope({ platform: 'linux', home: '/home/test', cwd: '/missing/work', agentDirectory: '../agent' })
    assert.equal(scope.context.cwd, '/missing/work'); assert.equal(scope.root, '/missing/agent/sessions')
  })
  await check('settings resolution is read-only, merges project sessionDir, accepts BOM and never creates missing config/locks', async () => {
    const f = fixture(), global = f.settings('global', { sessionDir: 'global', unrelated: true }), project = f.settings('project', '\uFEFF' + JSON.stringify({ sessionDir: '~/project' }))
    const before = [global, project].map(file => fs.readFileSync(file))
    assert.equal((await P.resolvePiSessionScope(f.context)).root, path.join(f.home, 'project'))
    assert.deepEqual([global, project].map(file => fs.readFileSync(file)), before)
    f.settings('project', { sessionDir: null }); assert.equal((await P.resolvePiSessionScope(f.context)).layout, 'grouped')
    f.settings('project', '{broken'); assert.equal((await P.resolvePiSessionScope(f.context)).root, path.join(f.cwd, 'global'))
    const nativeUtf8 = Buffer.concat([Buffer.from('{"sessionDir":"utf8-history","unrelated":"'), Buffer.from([0xff]), Buffer.from('"}')]); fs.writeFileSync(project, nativeUtf8)
    assert.equal((await P.resolvePiSessionScope(f.context)).root, path.join(f.cwd, 'utf8-history')); assert.deepEqual(fs.readFileSync(project), nativeUtf8)
    const missing = fixture(); await missing.history.scanRecent(); assert.equal(fs.existsSync(missing.context.agentDirectory), false)
    assert.ok(!fs.readdirSync(path.dirname(global)).some(name => name.endsWith('.lock')))
  })
  await check('flat custom directories list/filter by header cwd and preserve distinct same-cwd sessions', async () => {
    const f = fixture(); f.context.sessionDirectory = path.join(f.base, 'flat中文')
    const a = await f.seed(f.cwd, 'a.jsonl'), b = await f.seed(f.cwd, 'b.jsonl'), peer = await f.seed(f.other, 'peer.jsonl')
    assert.equal(path.dirname(a), f.context.sessionDirectory)
    assert.deepEqual(new Set((await f.history.scanSessions(f.cwd)).map(row => row.path)), new Set([a, b]))
    assert.deepEqual(new Set((await f.history.scanRecent()).map(row => row.path)), new Set([a, b, peer]))
    assert.deepEqual(await f.history.scanRecent(0), []); await assert.rejects(f.history.scanRecent(-1), /Invalid/)
  })
  await check('relative native Agent/session roots resolve against each selected workspace, not the GUI process cwd', async () => {
    const f = fixture({ context: { agentDirectory: '../agent', sessionDirectory: 'history' } })
    const a = await f.seed(f.cwd), b = await f.seed(f.other)
    assert.equal(a, path.join(f.cwd, 'history/one.jsonl')); assert.equal(b, path.join(f.other, 'history/one.jsonl'))
    await f.history.scanSessions(f.cwd); await f.history.scanSessions(f.other)
    assert.deepEqual(new Set((await f.history.scanRecent()).map(row => row.path)), new Set([a, b]))
    assert.equal(await f.history.checkedSessionFile(a), a); assert.equal(await f.history.checkedSessionFile(b), b)
  })
  await check('grouped roots require a valid header but preserve legacy directory names; invalid recent candidates do not hide valid rows', async () => {
    const f = fixture(), file = await f.seed(), bad = path.join(path.dirname(file), 'bad.jsonl')
    fs.writeFileSync(bad, '{}\n'); fs.utimesSync(bad, new Date(Date.now() + 10000), new Date(Date.now() + 10000))
    assert.equal((await f.history.scanRecent(1))[0].path, file)
    const wrong = path.join(f.context.agentDirectory, 'sessions/wrong/one.jsonl'); seed(wrong, f.cwd)
    assert.equal(await f.history.checkedSessionFile(wrong), wrong)
    assert.deepEqual(new Set((await f.history.scanRecent()).map(row => row.path)), new Set([file, wrong]))
  })
  await check('configured root directory aliases and dot/tilde spellings share identity, while file symlinks remain forbidden', async () => {
    const f = fixture(), file = await f.seed(), alias = path.join(f.base, 'agent-alias')
    fs.symlinkSync(f.context.agentDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir')
    f.context.agentDirectory = alias
    assert.equal((await f.history.scanRecent())[0].path, file)
    const aliasFile = path.join(alias, 'sessions', P.piCwdSlug(f.cwd), 'one.jsonl')
    assert.equal(await f.history.checkedSessionFile(aliasFile), file)
    await f.history.renameSessionFile(aliasFile, '别名命名'); assert.equal((await f.history.scanRecent())[0].name, '别名命名')
    const link = path.join(path.dirname(file), 'link.jsonl'); fs.symlinkSync(file, link)
    await assert.rejects(f.history.checkedSessionFile(link), /Invalid/)
  })
  await check('linked default/configured Agent roots align initial/live/recovery/compaction state, history rows and pin keys without changing native paths', async () => {
    for (const kind of ['pi', 'agent', 'environment']) {
      const f = fixture(), real = path.join(f.base, 'dotfiles', kind === 'pi' ? 'pi/agent' : 'pi-agent'); fs.mkdirSync(real, { recursive: true })
      if (kind === 'pi') { fs.symlinkSync(path.dirname(real), path.join(f.home, '.pi'), process.platform === 'win32' ? 'junction' : 'dir'); delete f.context.agentDirectory }
      else if (kind === 'agent') { fs.mkdirSync(path.join(f.home, '.pi')); fs.symlinkSync(real, path.join(f.home, '.pi/agent'), process.platform === 'win32' ? 'junction' : 'dir'); delete f.context.agentDirectory }
      else { const alias = path.join(f.base, 'agent-link'); fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir'); f.context.agentDirectory = alias }
      const b = backend(f), opened = await b.writes.open(f.cwd, undefined, 'linked-' + kind), pi = b.native.backendRuntime(opened.sessionId), raw = pi.state.sessionFile
      const canonical = path.join(fs.realpathSync(path.dirname(raw)), path.basename(raw))
      assert.notEqual(raw, canonical); assert.equal(fs.existsSync(raw), false, 'initial native file is not durable yet')
      assert.equal(opened.state.sessionFile, canonical, 'the initial live view must already use the future history row identity')
      assert.equal(pi.state.sessionFile, raw); assert.equal(pi.cwd, f.cwd)
      seed(raw, f.cwd)
      const current = await b.native.getState(opened.sessionId), rows = await f.history.scanSessions(f.cwd), recent = await f.history.scanRecent(), pin = f.history.existingSessionFileKey(raw)
      assert.equal(current.sessionFile, canonical); assert.equal(rows[0].path, canonical); assert.equal(pin, canonical)
      const live = { id: opened.sessionId, cwd: f.cwd, state: current, items: [], openedAt: 1 }
      await b.writes.checkHealth(live.id)
      assert.equal(f.events.filter(e => e.event.type === 'spi_session_health' && e.event.state).at(-1).event.state.sessionFile, canonical)
      pi.state.model = { id: 'controlled', provider: 'controlled' }; pi.allowCompact = true
      await b.writes.compact(live.id)
      assert.equal(f.events.filter(e => e.event.type === 'spi_session_compacted').at(-1).event.state.sessionFile, canonical)
      assert.equal(pi.state.sessionFile, raw, 'state presentation never mutates the native reply')
      const recovered = await b.writes.recover(live.id); assert.equal(recovered.state.sessionFile, canonical)
      assert.equal(f.events.filter(e => e.event.type === 'spi_session_health' && e.event.state).at(-1).event.state.sessionFile, canonical)
    }
  })
  await check('owner and pins use native realpath like the scanner even when a legacy sync walk preserves the alias namespace', async () => {
    const f = fixture(), real = path.join(f.base, 'physical-agent'), alias = path.join(f.base, 'mapped-agent'); fs.mkdirSync(real)
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir'); f.context.agentDirectory = alias
    let legacyCalls = 0, nativeCalls = 0
    const legacyWalk = value => { legacyCalls++; return value }
    legacyWalk.native = value => { nativeCalls++; return fs.realpathSync.native(value) }
    const mocks = { ...nativeMocks, fs: { ...fs, realpathSync: legacyWalk } }
    f.history = load(historyModule, mocks).createPiSessionHistory({ context: () => f.context })
    const Backend = load('src/main/agents/backends/pi/piAgentBackend.ts', mocks).PiAgentBackend, b = backend(f, Backend)
    const opened = await b.writes.open(f.cwd), raw = b.native.backendRuntime(opened.sessionId).state.sessionFile
    seed(raw, f.cwd)
    const state = await b.native.getState(opened.sessionId), row = (await f.history.scanSessions(f.cwd))[0], pin = f.history.existingSessionFileKey(raw)
    assert.equal(state.sessionFile, row.path); assert.equal(pin, row.path)
    assert.equal(legacyCalls, 0); assert.ok(nativeCalls > 0)
  })
  await check('multiple explicitly configured aliases retain authorization while recent results deduplicate the physical files', async () => {
    const f = fixture(), shared = path.join(f.base, 'shared'), alias = path.join(f.base, 'shared-alias'); fs.mkdirSync(shared)
    fs.symlinkSync(shared, alias, process.platform === 'win32' ? 'junction' : 'dir')
    f.settings('project', { sessionDir: shared })
    fs.mkdirSync(path.join(f.other, '.pi'), { recursive: true }); fs.writeFileSync(path.join(f.other, '.pi/settings.json'), JSON.stringify({ sessionDir: alias }))
    const file = path.join(shared, 'shared.jsonl'); seed(file, f.cwd)
    await f.history.scanSessions(f.cwd); await f.history.scanSessions(f.other)
    assert.equal(await f.history.checkedSessionFile(path.join(alias, 'shared.jsonl')), file)
    assert.equal((await f.history.scanRecent()).filter(row => row.path === file).length, 1)
  })
  await check('custom roots reject traversal, nested folders, malformed files and links; no arbitrary locator is opened for header discovery', async () => {
    const f = fixture(); f.context.sessionDirectory = path.join(f.base, 'flat'); const file = await f.seed(), outside = path.join(f.base, 'outside.jsonl')
    seed(outside, f.cwd); const nested = path.join(f.context.sessionDirectory, 'nested', 'n.jsonl'); seed(nested, f.cwd)
    await assert.rejects(f.history.checkedSessionFile(outside), /outside/); await assert.rejects(f.history.checkedSessionFile(nested), /outside/)
    const link = path.join(f.context.sessionDirectory, 'alias.jsonl'); fs.symlinkSync(outside, link)
    await assert.rejects(f.history.renameSessionFile(link, 'no'), /Invalid/)
    assert.deepEqual((await f.history.scanRecent()).map(row => row.path), [file])
    const calls = [], mocks = { 'fs/promises': { ...fsp, open(file, ...args) { calls.push(file); return fsp.open(file, ...args) } } }
    const checked = load('src/main/pi/sessionFiles.ts', mocks)
    await assert.rejects(checked.checkedSessionFile(outside, { root: f.context.sessionDirectory, layout: 'flat', context: f.context }), /outside/)
    assert.deepEqual(calls, []); assert.ok(fs.readFileSync(outside, 'utf8').includes('session'))
  })
  await check('grouped subdirectory symlinks never authorize an external history root', async () => {
    const f = fixture(), file = await f.seed(), external = path.join(f.base, 'external'), link = path.join(f.context.agentDirectory, 'sessions/alias')
    seed(path.join(external, 'outside.jsonl'), f.cwd); fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir')
    assert.deepEqual((await f.history.scanRecent()).map(row => row.path), [file])
    await assert.rejects(f.history.checkedSessionFile(path.join(link, 'outside.jsonl')), /link|outside/)
  })
  await check('headers larger than 8192 bytes are supported up to the bounded native header limit', async () => {
    const f = fixture(); f.context.sessionDirectory = path.join(f.base, 'flat'); const file = await f.seed(f.cwd, 'large.jsonl', { padding: 'x'.repeat(20000) })
    await f.history.renameSessionFile(file, '大头部'); assert.equal((await f.history.scanRecent())[0].name, '大头部')
    const huge = await f.seed(f.cwd, 'huge.jsonl', { padding: 'x'.repeat(1024 * 1024) }), before = fs.readFileSync(huge)
    await assert.rejects(f.history.renameSessionFile(huge, 'no'), /header/); assert.deepEqual(fs.readFileSync(huge), before)
  })
  await check('offline names append native parent-linked metadata without rewriting history, including missing final LF and Unicode', async () => {
    const f = fixture(); f.context.sessionDirectory = path.join(f.base, 'flat'); const file = await f.seed()
    fs.appendFileSync(file, JSON.stringify({ type: 'message', id: 'last', parentId: 'first', message: { role: 'assistant', content: '中文🙂' } }))
    const before = fs.readFileSync(file, 'utf8'); await f.history.renameSessionFile(file, '离线一'); await f.history.renameSessionFile(file, '离线二')
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(before)); const rows = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    assert.equal(rows.at(-2).parentId, 'last'); assert.equal(rows.at(-1).parentId, rows.at(-2).id)
    assert.equal((await f.history.scanRecent())[0].name, '离线二')
  })
  await check('prepared trash detects same-name replacement or changed header instead of deleting the new file', async () => {
    for (const replacement of ['inode', 'header']) {
      const f = fixture(), file = await f.seed(), remove = await f.history.prepareTrashSessionFile(file)
      if (replacement === 'inode') { fs.renameSync(file, file + '.old'); seed(file, f.cwd) }
      else seed(file, f.cwd, { id: 'replaced-id' })
      const before = fs.readFileSync(file); await assert.rejects(remove(), /changed/); assert.deepEqual(fs.readFileSync(file), before); assert.equal(f.trashed.length, 0)
    }
  })
  await check('settings changes revoke unobserved old roots; failed mutation releases the shared alias-aware lock', async () => {
    const f = fixture(); f.settings('project', { sessionDir: 'old-history' }); const old = await f.seed(); f.settings('project', { sessionDir: 'new-history' }); const fresh = await f.seed()
    assert.deepEqual((await f.history.scanSessions(f.cwd)).map(row => row.path), [fresh]); await assert.rejects(f.history.checkedSessionFile(old), /outside/)
    const gate = deferred(), held = f.history.mutateSessionFile(fresh, () => gate.promise)
    await assert.rejects(f.history.mutateSessionFile(path.join(path.dirname(fresh), './one.jsonl'), async () => {}), /already in progress/)
    gate.resolve(); await held
    await assert.rejects(f.history.mutateSessionFile(fresh, async () => { throw Error('failure') }), /failure/)
    await f.history.mutateSessionFile(fresh, file => f.history.renameSessionFile(file, 'retry'))
  })
  await check('generic catalogs preserve backend/profile/host identity and opaque locators, without cwd/text de-duplication', async () => {
    const calls = [], definitions = ['one', 'two'].map(agentBackendId => ({ agentBackendId, profiles: [{ id: '工作' }], catalog: { async list(profileId) { return [{ reference: { agentBackendId, profileId, locator: 'opaque:/same?中文\0' }, cwd: '/same', label: agentBackendId, updatedAt: 1 }] }, async resolve(r) { return r }, async rename(r, name) { calls.push([agentBackendId, r, name]) } } }))
    const local = new AgentCatalog({ kind: 'local' }, () => definitions), remote = new AgentCatalog({ kind: 'remote', hostId: 'host-a' }, () => definitions)
    const entries = await local.list(); assert.equal(entries.length, 2); assert.equal((await remote.list())[0].host.hostId, 'host-a')
    await local.rename(entries[0], 'name'); assert.equal(calls[0][1].locator, 'opaque:/same?中文\0')
    assert.deepEqual(await local.resolve(entries[0]), { host: { kind: 'local' }, reference: entries[0].reference })
    await assert.rejects(local.rename({ ...entries[0], host: { kind: 'remote', hostId: 'host-a' } }, 'no'), invalid)
    await assert.rejects(remote.rename({ ...entries[0], host: { kind: 'remote', hostId: 'host-b' } }, 'no'), invalid)
    await assert.rejects(local.rename({ ...entries[0], reference: { ...entries[0].reference, profileId: 'other' } }, 'no'), invalid); assert.equal(calls.length, 1)
    entries[0].reference.locator = 'mutated'; assert.equal((await local.list())[0].reference.locator, 'opaque:/same?中文\0')
  })
  await check('generic catalogs reject provider ownership mismatches, unknown queries and free-form native errors', async () => {
    const definition = { agentBackendId: 'one', profiles: [{ id: 'default' }], catalog: { async list() { return [{ reference: ref('/must-not-be-relayed') }] } } }, catalog = new AgentCatalog({ kind: 'local' }, () => [definition])
    await assert.rejects(catalog.list(), invalid)
    for (const query of [{ agentBackendId: 'missing' }, { profileId: 'other' }, { limit: -1 }, { remote: true }]) await assert.rejects(catalog.list(query), invalid)
    definition.catalog.list = async () => { throw Error('PRIVATE_NATIVE_ERROR') }; await assert.rejects(catalog.list(), error => unavailable(error) && !error.message.includes('PRIVATE'))
    delete definition.catalog; assert.deepEqual(await catalog.list(), []); await assert.rejects(catalog.delete({ host: { kind: 'local' }, reference: { agentBackendId: 'one', profileId: 'default', locator: 'opaque' } }), error => error.code === 'unsupported')
  })
  await check('standard Pi catalog and legacy views share one filesystem authority; listing/offline rename never starts a writer', async () => {
    const f = fixture(); f.context.sessionDirectory = path.join(f.base, 'flat'); const file = await f.seed(), before = constructed, b = backend(f)
    const entries = await b.manager.catalog.list({ cwd: f.cwd }); assert.equal(entries.length, 1); assert.equal(entries[0].reference.locator, file)
    await b.manager.catalog.rename(entries[0], '标准目录'); assert.equal((await f.history.scanRecent())[0].name, '标准目录'); assert.equal(constructed, before)
    await assert.rejects(b.catalog.list('foreign'), invalid); await assert.rejects(b.catalog.rename(ref(file, { profileId: 'foreign' }), 'no'), invalid)
    await assert.rejects(b.catalog.list('default', { limit: -1 }), invalid); await assert.rejects(b.catalog.rename(ref(file), ''), invalid)
    const outside = path.join(f.base, 'outside.jsonl'); seed(outside, f.cwd)
    await assert.rejects(b.catalog.delete(ref(outside)), unavailable); assert.equal(fs.existsSync(outside), true); assert.equal(constructed, before)
  })
  await check('Pi resolves saved directory/file aliases through the owner, but never resolves a foreign-root locator', async () => {
    const f = fixture(), file = await f.seed(), b = backend(f), alias = path.join(f.base, 'agent-alias')
    fs.symlinkSync(f.context.agentDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const spelling = path.join(alias, 'sessions', P.piCwdSlug(f.cwd), 'one.jsonl')
    assert.equal(await f.history.checkedSessionFile(spelling), file)
    const resolved = await b.manager.catalog.resolve({ host: { kind: 'local' }, reference: ref(spelling) }); assert.equal(resolved.reference.locator, file)
    await b.manager.catalog.rename(resolved, 'resolved'); assert.equal((await f.history.scanRecent())[0].name, 'resolved')
    const leaf = path.join(path.dirname(file), 'leaf.jsonl'); fs.symlinkSync(file, leaf)
    await assert.rejects(f.history.checkedSessionFile(leaf), /Invalid/)
    assert.equal((await b.catalog.resolve(ref(leaf))).locator, file)
    const outside = path.join(f.base, 'outside.jsonl'); seed(outside, f.cwd)
    await assert.rejects(b.catalog.resolve(ref(outside)), unavailable)
  })
  await check('saved-reference validation holds the shared file lease until native open completes', async () => {
    const f = fixture(); f.context.sessionDirectory = path.join(f.base, 'flat'); const file = await f.seed(), b = backend(f), entered = deferred(), release = deferred()
    const checked = f.history.checkedSessionFile
    f.history.checkedSessionFile = async value => { const actual = await checked(value); entered.resolve(); await release.promise; return actual }
    const opening = b.createSession({ identity: { sessionId: 'leased-open', agentBackendId: 'pi', profileId: 'default', reference: ref(file) }, cwd: f.cwd, emit() {} })
    await entered.promise
    try {
      assert.equal(f.history.isSessionFileLocked(file), true)
      await assert.rejects(b.catalog.delete(ref(file)), unavailable)
      await assert.rejects(f.history.mutateSessionFile(file, async () => { fs.unlinkSync(file) }), /already in progress/)
      assert.equal(fs.existsSync(file), true)
    } finally { release.resolve() }
    await opening; assert.equal(f.history.isSessionFileLocked(file), false)
  })
  await check('live catalog rename uses native RPC, trash waits for writer exit, and legacy/standard calls cannot overtake its lock', async () => {
    const gate = deferred(), f = fixture({ trashGate: gate, beforeTrash() { assert.equal(pi.hasExited, true) } }); f.context.sessionDirectory = path.join(f.base, 'flat')
    const file = await f.seed(), b = backend(f), session = await b.createSession({ identity: { sessionId: 'live', agentBackendId: 'pi', profileId: 'default', reference: ref(file) }, cwd: f.cwd, emit() {} }), pi = b.native.backendRuntime('live')
    await b.catalog.rename(ref(file), 'native'); assert.equal(pi.commands.filter(c => c.type === 'set_session_name').length, 1)
    const deletion = b.catalog.delete(ref(file)); for (const end = Date.now() + 5000; Date.now() < end && !pi.hasExited;) await ticks(); assert.equal(pi.hasExited, true)
    assert.equal(f.history.isSessionFileLocked(file), true)
    await assert.rejects(f.history.mutateSessionFile(file, p => f.history.renameSessionFile(p, 'race')), /already in progress/)
    await assert.rejects(b.catalog.rename(ref(file), 'race'), unavailable)
    gate.resolve(); await deletion; assert.equal(b.native.size, 0); assert.equal(f.trashed.length, 1)
    await assert.rejects(session.getSnapshot(), unavailable)
  })
  await check('managed and live history rename publish active displayName without relying on a native name event',async()=>{
    const f=fixture();f.context.sessionDirectory=path.join(f.base,'flat');const file=await f.seed(),b=backend(f)
    await b.manager.openSession({identity:{sessionId:'review-rename',agentBackendId:'pi',profileId:'default',reference:ref(file)},cwd:f.cwd})
    const target=b.manager.listSessionBindings()[0];await b.manager.getSessionSnapshot(target.sessionId)
    await b.manager.rename(target,'Managed title');assert.equal(b.manager.currentSessionSnapshot(target.sessionId).state.displayName,'Managed title')
    await b.catalog.rename(ref(file),'History title');assert.equal(b.manager.currentSessionSnapshot(target.sessionId).state.displayName,'History title')
  })
  await check('durable native directory aliases publish canonical locator and saved alias/canonical opens reuse the same binding',async()=>{
    const f=fixture();f.context.sessionDirectory=path.join(f.base,'physical');const file=await f.seed(),alias=path.join(f.base,'alias')
    fs.symlinkSync(f.context.sessionDirectory,alias,process.platform==='win32'?'junction':'dir');const logical=path.join(alias,path.basename(file)),b=backend(f),before=constructed
    await b.manager.openSession({identity:{sessionId:'review-alias',agentBackendId:'pi',profileId:'default',reference:ref(file)},cwd:f.cwd})
    const pi=b.native.backendRuntime('review-alias');pi.state.sessionFile=logical
    const snapshot=await b.manager.getSessionSnapshot('review-alias');assert.equal(snapshot.identity.reference.locator,fs.realpathSync.native(file))
    const lease={assertCurrent(){}}
    for(const locator of [logical,file]){const binding=await b.manager.openOrAttach({agentBackendId:'pi',profileId:'default',cwd:f.cwd,reference:ref(locator)},()=> 'must-not-create',lease);assert.equal(binding.sessionId,'review-alias')}
    assert.equal(constructed,before+1);assert.equal(b.native.getCwd('review-alias'),f.cwd)
  })
  await check('failed catalog trash preserves the exited tab/outbox and does not permanently hold its file lock', async () => {
    const options = { failTrash: true }, f = fixture(options); f.context.sessionDirectory = path.join(f.base, 'flat'); const file = await f.seed(), b = backend(f)
    await b.createSession({ identity: { sessionId: 'failed-trash', agentBackendId: 'pi', profileId: 'default', reference: ref(file) }, cwd: f.cwd, emit() {} })
    await assert.rejects(b.catalog.delete(ref(file)), unavailable); assert.equal(b.native.size, 1); assert.equal(b.native.sessionAlive('failed-trash'), false)
    assert.equal(b.native.getPendingMessages('failed-trash').paused, true); assert.equal(f.history.isSessionFileLocked(file), false); assert.equal(fs.existsSync(file), true)
    options.failTrash = false; await b.catalog.delete(ref(file)); assert.equal(b.native.size, 0)
  })
  await check('missing/empty/malformed saved references fail before creating a writer and never silently become new sessions', async () => {
    const f = fixture(); f.context.sessionDirectory = path.join(f.base, 'flat'); fs.mkdirSync(f.context.sessionDirectory, { recursive: true }); const b = backend(f), before = constructed
    for (const [name, text] of [['missing', null], ['empty', ''], ['invalid', '{}\n']]) {
      const file = path.join(f.context.sessionDirectory, name + '.jsonl'); if (text !== null) fs.writeFileSync(file, text)
      await assert.rejects(b.createSession({ identity: { sessionId: name, agentBackendId: 'pi', profileId: 'default', reference: ref(file) }, cwd: f.cwd, emit() {} }))
      assert.equal(constructed, before); if (text === null) assert.equal(fs.existsSync(file), false); else assert.equal(fs.readFileSync(file, 'utf8'), text)
    }
    await assert.rejects(b.createSession({ identity: { sessionId: 'bad-profile', agentBackendId: 'pi', profileId: 'foreign', reference: ref('/outside') }, cwd: f.cwd, emit() {} }), invalid)
  })
  await check('new sessions have no persistent reference until durable history exists; fresh native roots do not authorize arbitrary resumed locators', async () => {
    const f = fixture(); f.context.sessionDirectory = path.join(f.base, 'flat'); const b = backend(f), session = await b.createSession({ identity: { sessionId: 'new-empty', agentBackendId: 'pi', profileId: 'default' }, cwd: f.cwd, emit() {} })
    assert.equal(session.identity.reference, undefined)
    const file = b.native.sessionFile('new-empty'); seed(file, f.cwd); await session.getSnapshot(); assert.equal(session.identity.reference.locator, file)
    const outside = path.join(f.base, 'other-profile/history.jsonl'); seed(outside, f.cwd); const before = constructed
    await assert.rejects(b.createSession({ identity: { sessionId: 'foreign-root', agentBackendId: 'pi', profileId: 'default', reference: ref(outside) }, cwd: f.cwd, emit() {} }))
    assert.equal(constructed, before); await assert.rejects(f.history.checkedSessionFile(outside), /outside/)
    await b.manager.closeAll(); await assert.rejects(b.manager.catalog.list(), unavailable); await assert.rejects(b.catalog.list('default'), unavailable)
  })
  await check('observed default directories retain grouped link protection and do not authorize later redirected subdirectories', async () => {
    const f = fixture(), file = await f.seed(); f.history.observeNewSession(f.cwd, file)
    const directory = path.dirname(file), external = path.join(f.base, 'external'); seed(path.join(external, 'one.jsonl'), f.cwd)
    fs.renameSync(directory, path.join(f.base, 'old-group')); fs.symlinkSync(external, directory, process.platform === 'win32' ? 'junction' : 'dir')
    assert.deepEqual(await f.history.scanRecent(), []); await assert.rejects(f.history.checkedSessionFile(file), /link|outside/)
  })
  await check('native default buckets do not filter header cwd, while legacy Windows headers remain visible and offline-renamable', async () => {
    const f = fixture(), file = await f.seed(), peer = path.join(path.dirname(file), 'peer.jsonl'); seed(peer, f.other)
    assert.deepEqual(new Set((await f.history.scanSessions(f.cwd)).map(row => row.path)), new Set([file, peer]))
    f.context.sessionDirectory = path.dirname(file)
    assert.equal((await f.history.scanSessions(f.cwd)).length, 2, 'an explicit native default bucket keeps Pi list() semantics')
    delete f.context.sessionDirectory
    const foreign = path.join(f.context.agentDirectory, 'sessions', '--C--工作--', 'windows.jsonl'); seed(foreign, 'C:\\工作')
    assert.ok((await f.history.scanRecent()).some(row => row.path === foreign && row.cwd === 'C:\\工作'))
    await f.history.renameSessionFile(foreign, '跨平台旧历史'); assert.equal((await f.history.scanRecent()).find(row => row.path === foreign).name, '跨平台旧历史')
  })
  await check('stage-5 migration roundtrips preserve Windows/Chinese/host/profile references and source checks never mutate new state', async () => {
    const f = fixture(), directory = path.join(f.base, 'gui'), gui = path.join(directory, 'spi-config.json'), remote = path.join(directory, 'spi-remote-hosts.json'); fs.mkdirSync(directory)
    const windows = 'C:\\工作\\历史.jsonl'; fs.writeFileSync(gui, JSON.stringify({ pinned: [windows], layout: { sessions: [{ cwd: 'C:\\工作', sessionPath: windows }] } }))
    fs.writeFileSync(remote, JSON.stringify({ version: 1, layouts: { 'host-a': { sessions: [{ cwd: '/same', sessionPath: '/same/history' }] }, 'host-b': { sessions: [{ cwd: '/same', sessionPath: '/same/history' }] } } }))
    const importer = load('src/main/config/legacyAgentImport.ts').createLegacyAgentImport(directory), store = load('src/main/config/agentStateStore.ts').createAgentStateStore(directory)
    assert.equal(importer.importOnce().status, 'imported'); assert.equal(store.read().state.local.pinned[0].locator, windows)
    const standard = { agentBackendId: 'other', profileId: '工作', locator: 'urn:opaque:one' }
    store.saveLayout({ kind: 'remote', hostId: 'host-a' }, { sessions: [{ agentBackendId: 'other', profileId: '工作', cwd: '/same', reference: standard }] })
    const bytes = fs.readFileSync(store.file); load('src/main/config/legacyGuiConfig.ts').createLegacyGuiConfig(directory).saveLayout({ sessions: [{ cwd: '/old' }] })
    assert.equal(importer.checkForChanges().notices[0].code, 'legacy-source-changed'); importer.dismiss('gui'); assert.deepEqual(fs.readFileSync(store.file), bytes)
    assert.equal(store.read().state.remote['host-a'].layout.sessions[0].reference.locator, 'urn:opaque:one'); assert.equal(store.read().state.remote['host-b'].layout.sessions[0].reference.locator, '/same/history')
  })
} finally { for (const b of backends) await b.manager.closeAll(); fs.rmSync(tmp, { recursive: true, force: true }) }
  completed = true; console.log('RESULT PASS', checks, 'Agent catalog/path/roundtrip checks')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
