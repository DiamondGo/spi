const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm'), esbuild = require('esbuild')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-state-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
const storeModule = 'src/main/config/agentStateStore.ts', legacyModule = 'src/main/config/legacyGuiConfig.ts'
let checks = 0, profiles = 0, completed = false
process.once('beforeExit', () => { if (!completed) { console.error('FAIL agent state suite did not reach its completion marker'); process.exitCode = 1 } })
const local = { kind: 'local' }, remote = hostId => ({ kind: 'remote', hostId })
const HOST_A = '0a1b-2c3d-4e5f-6071', HOST_B = '8899-aabb-ccdd-eeff'
const ref = (locator, patch = {}) => ({ agentBackendId: 'pi', profileId: 'default', locator, ...patch })
const tab = (cwd, reference, patch = {}) => ({ agentBackendId: 'pi', profileId: 'default', cwd, ...(reference ? { reference } : {}), ...patch })
function fixture(mocks) {
  const directory = path.join(tmp, 'profile-' + ++profiles), file = path.join(directory, 'spi-agent-state.json')
  const store = load(storeModule, mocks).createAgentStateStore(directory)
  return {
    store, directory, file,
    seed(value) { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)) },
    seedInitialized(value) { const base = initialize(this); this.seed({ ...value, legacyImport: base.legacyImport }); return base.legacyImport },
    read() { return JSON.parse(fs.readFileSync(file, 'utf8')) },
    files() { return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [] }
  }
}
function initialize(f) {
  assert.deepEqual(load('src/main/config/legacyAgentImport.ts').createLegacyAgentImport(f.directory).importOnce(), { status: 'no-source' })
  return f.read()
}
function writes(f) {
  return [
    () => f.store.saveLayout(local, { viewMode: 'recent' }),
    () => f.store.saveLayout(remote(HOST_A), { viewMode: 'dir' }),
    () => f.store.togglePinned(ref('/history/a.jsonl')),
    () => f.store.savePiMetadata({ profileId: 'default', source: 'legacy-gui-config' }),
    () => f.store.forgetRemoteHost(HOST_A)
  ]
}
function withWarnings(run) {
  const original = console.warn, messages = []; console.warn = (...args) => messages.push(args)
  try { return run(messages) } finally { console.warn = original }
}
async function check(name, run) { await run(); checks++; console.log('PASS', name) }
async function main() { try {
  await check('import/creation are passive and the store graph has no Electron, Pi, remote or legacy-config dependency', () => {
    const built = esbuild.buildSync({ absWorkingDir: root, entryPoints: [storeModule], bundle: true, platform: 'node', format: 'cjs', write: false, metafile: true })
    assert.ok(Object.keys(built.metafile.inputs).every(file => !/\/pi\/|\/backends\/|\/remote\/|legacyGuiConfig|electron/.test(file)))
    const blocked = () => { throw Error('unexpected import/create side effect') }, module = { exports: {} }
    vm.runInNewContext(built.outputFiles[0].text, { module, exports: module.exports, require(name) {
      if (name === 'path') return require('node:path')
      if (['fs', 'crypto'].includes(name)) return new Proxy({}, { get: () => blocked })
      throw Error('unexpected dependency: ' + name)
    } }, { timeout: 1000 })
    const store = module.exports.createAgentStateStore('/synthetic/profile')
    assert.equal(store.file, path.join('/synthetic/profile', 'spi-agent-state.json')); assert.equal(module.exports.AGENT_STATE_SCHEMA_VERSION, 1)
  })
  await check('production entry wires the initialized Agent store and bootstrap at the coherent M3 cutover', () => {
    const production = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/index.ts'], bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false, metafile: true })
    const inputs = Object.keys(production.metafile.inputs).map(name => name.replaceAll('\\', '/'))
    assert.ok(inputs.includes('src/main/config/legacyGuiConfig.ts'))
    assert.ok(inputs.some(name => name.endsWith('agentStateStore.ts')))
    assert.ok(inputs.some(name => name.endsWith('agentBootstrap.ts')))
    assert.ok(inputs.some(name => name.endsWith('agentWorkspace.ts')))
    assert.ok(inputs.some(name => name.endsWith('agentClientProtocol.ts')))
  })
  await check('missing state reads are passive and every ordinary writer refuses to bypass initialization', () => {
    const f = fixture()
    assert.deepEqual(f.store.read(), { status: 'missing', state: { local: { layout: {}, pinned: [] }, remote: {} } })
    for (const write of writes(f)) assert.throws(write, /initialization required/i)
    assert.equal(fs.existsSync(f.directory), false)
  })
  await check('explicit no-source initialization precedes ordinary writes to a private schemaVersion 1 document', () => {
    const f = fixture(), base = initialize(f); f.store.saveLayout(local, { viewMode: 'recent', selectedDir: null, sidebarSplit: 0.4, sessions: [tab('/work', ref('/history/a.jsonl')), tab('/work')] })
    assert.deepEqual(f.read(), { ...base, local: { pinned: [], layout: { viewMode: 'recent', selectedDir: null, sidebarSplit: 0.4, sessions: [tab('/work', ref('/history/a.jsonl')), tab('/work')] } } })
    if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600)
    assert.deepEqual(f.files(), ['spi-agent-state.json'])
    const state = f.store.read(); assert.equal(state.status, 'ready'); assert.deepEqual(state.state.local.layout.sessions[1], tab('/work'))
  })
  await check('local and per-host remote layouts are isolated even for identical cwd/reference; forgetting a host removes only that host', () => {
    const f = fixture(), same = [tab('/same', ref('/same/history.jsonl'))]; initialize(f)
    f.store.saveLayout(local, { viewMode: 'dir', sessions: same }); f.store.saveLayout(remote(HOST_A), { viewMode: 'recent', sessions: same }); f.store.saveLayout(remote(HOST_B), { selectedDir: '/b' })
    f.store.saveLayout(remote(HOST_A), { viewMode: 'dir' })
    let state = f.store.read().state
    assert.deepEqual(state.local.layout, { viewMode: 'dir', sessions: same })
    assert.deepEqual(state.remote, { [HOST_A]: { layout: { viewMode: 'dir' } }, [HOST_B]: { layout: { selectedDir: '/b' } } })
    assert.equal(f.store.forgetRemoteHost(HOST_A), true); assert.equal(f.store.forgetRemoteHost(HOST_A), false)
    state = f.store.read().state
    assert.deepEqual(Object.keys(state.remote), [HOST_B]); assert.deepEqual(state.local.layout, { viewMode: 'dir', sessions: same })
  })
  await check('pins toggle by exact backend/profile/locator identity and are independent from layout saves', () => {
    const f = fixture(), a = ref('/history/a.jsonl'), otherProfile = ref('/history/a.jsonl', { profileId: 'work' }), otherBackend = ref('/history/a.jsonl', { agentBackendId: 'fixture' }); initialize(f)
    assert.deepEqual(f.store.togglePinned(a), [a]); assert.deepEqual(f.store.togglePinned(otherProfile), [a, otherProfile]); assert.deepEqual(f.store.togglePinned(otherBackend), [a, otherProfile, otherBackend])
    f.store.saveLayout(local, { viewMode: 'recent' })
    assert.deepEqual(f.store.togglePinned(a), [otherProfile, otherBackend]); assert.deepEqual(f.read().local, { pinned: [otherProfile, otherBackend], layout: { viewMode: 'recent' } })
  })
  await check('backend/profile/locator rules match the Agent registry: whatever registers is storable and whatever it refuses is not', () => {
    const { AgentBackendRegistry } = load('src/main/agents/agentBackendRegistry.ts'), f = fixture(); initialize(f)
    const registers = (agentBackendId, profileId) => { try { new AgentBackendRegistry([{ agentBackendId, profiles: [{ id: profileId, label: 'P' }] }]); return true } catch { return false } }
    const stores = (agentBackendId, profileId) => {
      const pin = { agentBackendId, profileId, locator: 'opaque ?#中文\0' }
      try { f.store.togglePinned(pin) } catch (error) { assert.match(error.message, /Invalid pinned reference/); return false }
      assert.deepEqual(f.store.togglePinned(pin), []); return true
    }
    for (const backendId of ['pi', 'fixture-memory', 'a'.repeat(64), 'a'.repeat(65), 'Pi', 'p_i', 'pi.x', '1pi', '', '__proto__', 7])
      for (const profileId of ['default', '工作', 'account:personal', 'work profile', '_private', '__proto__', 'nul\0inside', 'x'.repeat(300), '', 7, null])
        assert.equal(stores(backendId, profileId), registers(backendId, profileId), JSON.stringify([backendId, profileId]))
    const profiled = fixture(), work = ref('urn:any locator', { profileId: 'work profile' })
    profiled.seedInitialized({ schemaVersion: 1, local: { pinned: [ref('/p', { profileId: '工作' })], layout: { sessions: [tab('/w', ref('/h', { profileId: 'account:personal' }), { profileId: 'account:personal' })] } } })
    assert.equal(profiled.store.read().status, 'ready')
    profiled.store.saveLayout(remote(HOST_A), { viewMode: 'dir' }); assert.deepEqual(profiled.store.togglePinned(work), [ref('/p', { profileId: '工作' }), work])
    profiled.store.saveLayout(local, { sessions: [tab('/w', work, { profileId: 'work profile' })] })
    assert.deepEqual(profiled.store.read().state.local.layout.sessions, [tab('/w', work, { profileId: 'work profile' })])
  })
  await check('unknown root/section/host/layout keys are kept; known layout fields are snapshot-replaced; stored entry extensions are tolerated', () => {
    const f = fixture()
    const legacyImport = f.seedInitialized({ schemaVersion: 1, future: { keep: '中文🙂' }, local: { extra: 1, layout: { viewMode: 'dir', sidebarSplit: 0.3, futureLayout: true, sessions: [{ ...tab('/w'), futureEntry: 1 }] }, pinned: [{ ...ref('/p'), futurePin: true }] }, remote: { [HOST_A]: { extraHost: 'x' } } })
    const state = f.store.read(); assert.equal(state.status, 'ready')
    assert.deepEqual(state.state.local.layout.sessions, [tab('/w')]); assert.deepEqual(state.state.local.pinned, [ref('/p')]); assert.deepEqual(state.state.remote[HOST_A], { layout: {} })
    f.store.saveLayout(local, { viewMode: 'recent' }); f.store.togglePinned(ref('/q')); f.store.saveLayout(remote(HOST_A), { viewMode: 'dir' })
    assert.deepEqual(f.read(), { schemaVersion: 1, legacyImport, future: { keep: '中文🙂' },
      local: { extra: 1, layout: { futureLayout: true, viewMode: 'recent' }, pinned: [{ ...ref('/p'), futurePin: true }, ref('/q')] },
      remote: { [HOST_A]: { extraHost: 'x', layout: { viewMode: 'dir' } } } })
  })
  await check('Pi metadata contains identity/source only, preserves unrelated state, and rejects all invocation-shaped data', () => {
    const metadata = { profileId: 'default', source: 'legacy-gui-config' }, f = fixture()
    for (const bad of [null, {}, { ...metadata, profileId: 'other' }, { ...metadata, source: '/path/to/pi' },
      ...['piPath', 'nodePath', 'path', 'command', 'args', 'env', 'cachedInvocation', 'future'].map(key => ({ ...metadata, [key]: 'PRIVATE_EXECUTABLE' }))]) {
      assert.throws(() => f.store.savePiMetadata(bad), /Invalid Pi Agent metadata/)
      const stored = fixture(); stored.seed({ schemaVersion: 1, agentBackends: { pi: bad } })
      assert.equal(stored.store.read().status, 'invalid')
      for (const write of writes(stored)) assert.throws(write, /Invalid agent state/)
    }
    assert.equal(fs.existsSync(f.directory), false)
    const legacyImport = f.seedInitialized({ schemaVersion: 1, future: true, agentBackends: { other: { future: 1 } }, local: { pinned: [ref('/h')] }, remote: { [HOST_A]: { layout: {} } } })
    f.store.savePiMetadata(metadata)
    assert.deepEqual(f.store.read().state.agentBackends, { pi: metadata })
    assert.deepEqual(f.read(), { schemaVersion: 1, legacyImport, future: true, agentBackends: { other: { future: 1 }, pi: metadata }, local: { pinned: [ref('/h')] }, remote: { [HOST_A]: { layout: {} } } })
  })
  await check('invalid caller input, including the legacy tab shape and Pi path fields, is rejected before any file change', () => {
    const f = fixture()
    const layouts = [null, [], { piPath: '/opt/pi' }, { nodePath: '/node' }, { sessions: [{ cwd: '/legacy', sessionPath: '/legacy/h.jsonl' }] },
      { sessions: [tab('/w', ref('/h', { agentBackendId: 'fixture' }))] }, { sessions: [tab('/w', ref('/h', { profileId: 'other' }))] },
      { sessions: [tab('/w', { ...ref('/h'), extra: 1 })] }, { sessions: [{ ...tab('/w'), sessionPath: '/h' }] }, { sessions: [tab('')] }, { sessions: [tab('/w\0x')] },
      { sessions: [tab('/w', ref(''))] }, { sessions: [tab('/w', null, { agentBackendId: '__proto__' })] }, { sessions: {} },
      { viewMode: '' }, { viewMode: 'x'.repeat(65) }, { viewMode: 3 }, { selectedDir: '' }, { sidebarSplit: Infinity }, { sidebarSplit: '0.4' }]
    const cyclic = {}; cyclic.self = cyclic; layouts.push(cyclic)
    for (const value of layouts) assert.throws(() => f.store.saveLayout(local, value), /Invalid agent layout/)
    for (const host of [null, {}, { kind: 'remote' }, remote(''), remote('__proto__'), remote('constructor x'), remote('../x'), { kind: 'peer', hostId: HOST_A }]) assert.throws(() => f.store.saveLayout(host, {}), /Invalid agent host/)
    for (const pin of [null, {}, ref(''), ref('/p', { profileId: '' }), { ...ref('/p'), extra: true }, { agentBackendId: 'pi', profileId: 'default' }]) assert.throws(() => f.store.togglePinned(pin), /Invalid pinned reference/)
    for (const hostId of ['', '__proto__', 7]) assert.throws(() => f.store.forgetRemoteHost(hostId), /Invalid agent host/)
    assert.equal(fs.existsSync(f.directory), false)
    initialize(f); f.store.saveLayout(local, { viewMode: 'dir' }); const before = fs.readFileSync(f.file)
    for (const value of layouts) assert.throws(() => f.store.saveLayout(local, value))
    assert.deepEqual(fs.readFileSync(f.file), before); assert.deepEqual(f.files(), ['spi-agent-state.json'])
  })
  await check('damaged documents read as invalid and every writer refuses without rewriting, backing up or logging', () => {
    const damaged = ['{PRIVATE_DAMAGED_STATE', 'null', '[]', '"text"', Buffer.from([0xff]),
      { local: {} }, { schemaVersion: 0 }, { schemaVersion: '1' }, { schemaVersion: 1.5 }, { schemaVersion: 1, local: [] },
      { schemaVersion: 1, local: { pinned: {} } }, { schemaVersion: 1, local: { pinned: [ref('')] } },
      { schemaVersion: 1, local: { layout: { sessions: [{ cwd: '/legacy', sessionPath: '/h' }] } } },
      { schemaVersion: 1, local: { layout: { sessions: [tab('/w', ref('/h', { agentBackendId: 'other' }))] } } },
      { schemaVersion: 1, remote: [] }, { schemaVersion: 1, remote: { [HOST_A]: null } }, '{"schemaVersion":1,"remote":{"__proto__":{}}}']
    withWarnings(messages => { for (const value of damaged) {
      const f = fixture(); f.seed(value); const original = fs.readFileSync(f.file)
      assert.deepEqual(f.store.read(), { status: 'invalid' })
      for (const write of writes(f)) assert.throws(write, error => /Invalid (agent state|GUI configuration)/.test(error.message) && error.message.includes(f.file) && !error.message.includes('PRIVATE_DAMAGED_STATE'))
      assert.deepEqual(fs.readFileSync(f.file), original); assert.deepEqual(f.files(), ['spi-agent-state.json'])
    } assert.deepEqual(messages, []) })
  })
  await check('a newer schema is reported, not parsed, and is never overwritten by this version', () => {
    const f = fixture(); f.seed({ schemaVersion: 2, local: { layout: 'a different shape' } }); const original = fs.readFileSync(f.file)
    assert.deepEqual(f.store.read(), { status: 'unsupported-version', schemaVersion: 2 })
    for (const write of writes(f)) assert.throws(write, /schema 2 from a newer sPi; file was not changed/)
    assert.deepEqual(fs.readFileSync(f.file), original); assert.deepEqual(f.files(), ['spi-agent-state.json'])
  })
  await check('UTF-8 BOM records are readable; only the coordinator can initialize an existing empty object', () => {
    const f = fixture(), base = initialize(f); f.seed(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ schemaVersion: 1, legacyImport: base.legacyImport, local: { pinned: [ref('/p')] } }))]))
    assert.deepEqual(f.store.read().state.local.pinned, [ref('/p')]); f.store.togglePinned(ref('/q'))
    assert.deepEqual(f.read(), { schemaVersion: 1, legacyImport: base.legacyImport, local: { pinned: [ref('/p'), ref('/q')] } })
    const empty = fixture(); empty.seed('{}'); assert.equal(empty.store.read().status, 'ready')
    for (const write of writes(empty)) assert.throws(write, /initialization required/i)
    assert.equal(fs.readFileSync(empty.file, 'utf8'), '{}')
    const initialized = initialize(empty)
    empty.store.saveLayout(remote(HOST_B), {}); assert.deepEqual(empty.read(), { ...initialized, remote: { [HOST_B]: { layout: {} } } })
  })
  await check('unreadable state is reported separately and writes fail closed', () => {
    const mockFs = { ...fs, readFileSync() { throw Object.assign(Error('synthetic access denied'), { code: 'EACCES' }) } }, f = fixture({ fs: mockFs })
    f.seed({ schemaVersion: 1, keep: true }); const before = fs.readFileSync(f.file)
    assert.deepEqual(f.store.read(), { status: 'unreadable' })
    for (const write of writes(f)) assert.throws(write, error => /Cannot read GUI configuration/.test(error.message) && error.message.includes(f.file))
    assert.deepEqual(fs.readFileSync(f.file), before); assert.deepEqual(f.files(), ['spi-agent-state.json'])
  })
  await check('new and legacy files never write through: legacy writers leave new bytes intact and new writers leave legacy layout/pins/remote layouts intact', () => {
    const f = fixture(), legacy = load(legacyModule).createLegacyGuiConfig(f.directory); initialize(f)
    const legacyFile = path.join(f.directory, 'spi-config.json'), remoteFile = path.join(f.directory, 'spi-remote-hosts.json')
    fs.mkdirSync(f.directory, { recursive: true })
    fs.writeFileSync(legacyFile, JSON.stringify({ piPath: '/opt/pi', nodePath: '/opt/node', pinned: ['/legacy/a.jsonl'], layout: { viewMode: 'dir', sessions: [{ cwd: '/legacy', sessionPath: '/legacy/a.jsonl' }] } }))
    fs.writeFileSync(remoteFile, JSON.stringify({ version: 1, hosts: [], layouts: { [HOST_A]: { viewMode: 'recent', sessions: [{ cwd: '/remote' }] } } }))
    const legacyBefore = fs.readFileSync(legacyFile), remoteBefore = fs.readFileSync(remoteFile)
    f.store.saveLayout(local, { viewMode: 'recent', sessions: [tab('/new', ref('/new/h.jsonl'))] }); f.store.togglePinned(ref('/new/h.jsonl')); f.store.saveLayout(remote(HOST_A), { viewMode: 'dir' }); f.store.forgetRemoteHost(HOST_A)
    assert.deepEqual(fs.readFileSync(legacyFile), legacyBefore); assert.deepEqual(fs.readFileSync(remoteFile), remoteBefore)
    const newBefore = fs.readFileSync(f.file), newState = f.store.read()
    legacy.saveLayout({ viewMode: 'dir', sessions: [] }); legacy.togglePinned('/legacy/b.jsonl'); legacy.saveManualPiPath('/other/pi'); legacy.saveManualNodePath(null)
    fs.writeFileSync(legacyFile, '{an old binary corrupted its own file')
    assert.deepEqual(fs.readFileSync(f.file), newBefore); assert.deepEqual(f.store.read(), newState)
    assert.deepEqual(Object.keys(f.read()).sort(), ['agentBackends', 'legacyImport', 'local', 'remote', 'schemaVersion'])
    assert.ok(!/piPath|nodePath|\/opt\/pi|\/other\/pi|\/opt\/node/.test(fs.readFileSync(f.file, 'utf8')))
  })
  await check('caller serialization that re-enters the store runs before the transaction and both updates commit', () => {
    const f = fixture(); initialize(f)
    f.store.saveLayout(local, { toJSON() { f.store.togglePinned(ref('/during-snapshot')); return { viewMode: 'recent' } } })
    assert.deepEqual(f.read().local, { pinned: [ref('/during-snapshot')], layout: { viewMode: 'recent' } })
    f.store.togglePinned({ toJSON() { f.store.saveLayout(remote(HOST_A), {}); return ref('/pin') } })
    assert.deepEqual(f.read().remote, { [HOST_A]: { layout: {} } }); assert.deepEqual(f.read().local.pinned, [ref('/during-snapshot'), ref('/pin')])
  })
  await check('write failures preserve the previous document, clean owned temporaries and release the shared file guard', () => {
    let fail = true
    const mockFs = { ...fs, renameSync(from, to) { if (fail && to.endsWith('spi-agent-state.json')) throw Error('synthetic rename failure'); fs.renameSync(from, to) } }
    const f = fixture({ fs: mockFs }); f.seedInitialized({ schemaVersion: 1, local: { layout: { viewMode: 'dir' } } }); const before = fs.readFileSync(f.file)
    assert.throws(() => f.store.togglePinned(ref('/p')), /synthetic rename failure/)
    assert.deepEqual(fs.readFileSync(f.file), before); assert.deepEqual(f.files(), ['spi-agent-state.json'])
    fail = false; assert.deepEqual(f.store.togglePinned(ref('/p')), [ref('/p')])
  })
} finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  completed = true; console.log('RESULT PASS', checks, 'agent state store checks')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
