const assert = require('node:assert/strict'), fs = require('node:fs'), crypto = require('node:crypto'), os = require('node:os'), path = require('node:path'), vm = require('node:vm'), esbuild = require('esbuild')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-legacy-agent-import-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
const importerModule = 'src/main/config/legacyAgentImport.ts', storeModule = 'src/main/config/agentStateStore.ts'
const HOST_A = '0a1b-2c3d', HOST_B = '8899-aabb', UUID = '01234567-89ab-4cde-8123-456789abcdef'
const backupName = 'spi-agent-state.legacy-' + UUID + '.json', local = { kind: 'local' }
const ref = locator => ({ agentBackendId: 'pi', profileId: 'default', locator })
const tab = (cwd, locator) => ({ agentBackendId: 'pi', profileId: 'default', cwd, ...(locator ? { reference: ref(locator) } : {}) })
const goodGui = () => ({ piPath: 'PRIVATE_PI_EXECUTABLE', nodePath: 'PRIVATE_NODE_EXECUTABLE', unrelated: 'PRIVATE_UNRELATED', pinned: ['/history/z', '/history/a', '/history/a'], layout: { viewMode: 'recent', selectedDir: null, sidebarSplit: 0.4, sessions: [{ cwd: '/nonexistent/中文', sessionPath: '/history/a' }, { cwd: '/nonexistent/中文' }] } })
const goodRemote = () => ({ version: 1, hosts: [{ id: HOST_A, hostKey: 'PRIVATE_HOST_KEY', address: { token: 'PRIVATE_ADDRESS' } }], layouts: { [HOST_A]: { sessions: [{ cwd: 'C:\\工作\\目录', sessionPath: 'C:\\历史\\one.jsonl' }] } } })
let checks = 0, profiles = 0, completed = false
process.once('beforeExit', () => { if (!completed) { console.error('FAIL legacy Agent import suite did not reach completion'); process.exitCode = 1 } })
function fixture(mocks) {
  const directory = path.join(tmp, 'profile-' + ++profiles), file = path.join(directory, 'spi-agent-state.json'), gui = path.join(directory, 'spi-config.json'), remote = path.join(directory, 'spi-remote-hosts.json')
  const importer = load(importerModule, mocks).createLegacyAgentImport(directory), store = load(storeModule, mocks).createAgentStateStore(directory)
  return { directory, file, gui, remote, importer, store,
    seed(name, value) { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(this[name], typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)) },
    read() { return JSON.parse(fs.readFileSync(file, 'utf8')) },
    files() { return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [] },
    backups() { return this.files().filter(name => /^spi-agent-state\.legacy-.*\.json$/.test(name)) },
    fresh() { return load(importerModule, mocks).createLegacyAgentImport(directory) }
  }
}
function imported(f) { const result = f.importer.importOnce(); assert.equal(result.status, 'imported'); return result }
function codes(result) { assert.equal(result.status, 'ready'); return result.notices.map(item => [item.source, item.code]) }
function stateWriters(f) { return [() => f.store.saveLayout(local, { sidebarSplit: 0.5 }), () => f.store.saveLayout({ kind: 'remote', hostId: HOST_A }, {}), () => f.store.togglePinned(ref('/another')), () => f.store.savePiMetadata({ profileId: 'default', source: 'legacy-gui-config' }), () => f.store.forgetRemoteHost(HOST_A)] }
async function check(name, run) { await run(); checks++; console.log('PASS', name) }
async function main() { try {
  await check('importer import/create is passive and its graph has no Electron, native Pi, remote service or legacy reader', () => {
    const built = esbuild.buildSync({ absWorkingDir: root, entryPoints: [importerModule], bundle: true, platform: 'node', format: 'cjs', write: false, metafile: true })
    assert.ok(Object.keys(built.metafile.inputs).every(name => !/\/pi\/|\/backends\/|\/remote\/|legacyGuiConfig|electron/.test(name)))
    const blocked = () => { throw Error('unexpected construction side effect') }, module = { exports: {} }
    vm.runInNewContext(built.outputFiles[0].text, { module, exports: module.exports, require(name) {
      if (name === 'path') return path
      if (['fs', 'crypto'].includes(name)) return new Proxy({}, { get: () => blocked })
      throw Error('unexpected dependency ' + name)
    } }, { timeout: 1000 })
    assert.ok(module.exports.createLegacyAgentImport('/synthetic/profile'))
    const production = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/index.ts'], bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false, metafile: true })
    assert.ok(Object.keys(production.metafile.inputs).some(name => /legacyAgentImport/.test(name)))
    assert.ok(Object.keys(production.metafile.inputs).some(name => /agentStateStore/.test(name)))
  })
  await check('all ordinary writes refuse to initialize missing/empty state before legacy import, without losing old pins or tabs', () => {
    for (const empty of [false, true]) for (let index = 0; index < 5; index++) {
      const f = fixture(); f.seed('gui', { pinned: ['/old/pin'], layout: { sessions: [{ cwd: '/old/work', sessionPath: '/old/history' }] } })
      if (empty) f.seed('file', '{}')
      const sourceBytes = fs.readFileSync(f.gui)
      assert.throws(stateWriters(f)[index], /initialization required/i)
      if (empty) assert.equal(fs.readFileSync(f.file, 'utf8'), '{}')
      else assert.equal(fs.existsSync(f.file), false)
      assert.deepEqual(fs.readFileSync(f.gui), sourceBytes); assert.deepEqual(f.backups(), [])
      imported(f)
      assert.deepEqual(f.store.read().state.local.pinned, [ref('/old/pin')])
      assert.deepEqual(f.store.read().state.local.layout.sessions, [tab('/old/work', '/old/history')])
    }
  })
  await check('an early autosave through another store instance cannot beat a queued initialization or replay its stale snapshot', async () => {
    const f = fixture(); f.seed('gui', { pinned: ['/old/pin'], layout: { sessions: [{ cwd: '/old/work', sessionPath: '/old/history' }] } })
    const peer = load(storeModule).createAgentStateStore(f.directory), queued = Promise.resolve().then(() => f.importer.importOnce())
    assert.throws(() => peer.saveLayout(local, { sidebarSplit: 0.5 }), /initialization required/i)
    assert.equal(fs.existsSync(f.file), false); assert.equal((await queued).status, 'imported')
    const restored = peer.read().state.local
    assert.deepEqual(restored.pinned, [ref('/old/pin')]); assert.deepEqual(restored.layout.sessions, [tab('/old/work', '/old/history')])
    peer.saveLayout(local, { ...restored.layout, sidebarSplit: 0.5 })
    assert.deepEqual(peer.read().state.local, { pinned: restored.pinned, layout: { ...restored.layout, sidebarSplit: 0.5 } })
  })
  await check('failed source validation cannot initialize an empty object or enable ordinary writers', () => {
    const f = fixture(); f.seed('file', '{}'); f.seed('gui', '{PRIVATE_BROKEN')
    assert.deepEqual(f.importer.importOnce(), { status: 'source-unavailable', problems: [{ source: 'gui', status: 'invalid' }] })
    for (const write of stateWriters(f)) assert.throws(write, /initialization required/i)
    assert.equal(fs.readFileSync(f.file, 'utf8'), '{}'); assert.deepEqual(f.backups(), [])
    f.seed('gui', goodGui()); imported(f); assert.equal(f.store.read().state.local.pinned.length, 2)
  })
  await check('explicitly skipping an invalid source initializes writable state while retaining a persistent nonblocking warning', () => {
    const f = fixture(); f.seed('gui', { pinned: ['/SKIPPED_DO_NOT_IMPORT', ''], layout: { sessions: [{ cwd: '/SKIPPED_WORK', sessionPath: '/SKIPPED_HISTORY' }] } })
    assert.equal(f.importer.importOnce().status, 'source-unavailable')
    assert.throws(() => f.store.saveLayout(local, {}), /initialization required/i)
    assert.deepEqual(f.importer.importOnce({ skip: ['gui'] }), { status: 'initialized-with-skips', skipped: ['gui'] })
    assert.deepEqual(f.read().local, { layout: {}, pinned: [] }); assert.equal(f.read().legacyImport.outcome, 'skipped-sources')
    assert.deepEqual(f.read().legacyImport.sources.gui, { status: 'invalid' }); assert.deepEqual(f.backups(), [])
    f.store.saveLayout(local, { sidebarSplit: 0.5 }); f.store.togglePinned(ref('/new/pin'))
    const bytes = fs.readFileSync(f.file)
    assert.deepEqual(codes(f.importer.checkForChanges()), [['gui', 'legacy-source-invalid']])
    assert.deepEqual(codes(f.fresh().checkForChanges()), [['gui', 'legacy-source-invalid']])
    f.seed('gui', goodGui()); assert.deepEqual(f.fresh().checkForChanges(), { status: 'ready', notices: [{ source: 'gui', code: 'legacy-source-not-imported', blocking: false, action: 'continue-new-state' }] })
    assert.deepEqual(f.fresh().importOnce(), { status: 'existing-state' }); assert.deepEqual(fs.readFileSync(f.file), bytes)
    assert.deepEqual(f.store.read().state.local.pinned, [ref('/new/pin')])
  })
  await check('skip handles bad JSON, strict-field failures, future remote formats and unreadable sources without partial data', () => {
    const cases = [
      { name: 'gui', value: '{PRIVATE_BROKEN' },
      { name: 'gui', value: { pinned: ['/SKIPPED_PREFIX', ''], layout: { sessions: [{ cwd: '/SKIPPED_WORK', sessionPath: '/SKIPPED_HISTORY' }] } } },
      { name: 'remote', value: { version: 2, layouts: { [HOST_B]: { sessions: [{ cwd: '/SKIPPED_WORK' }] } } } },
      { name: 'remote', value: { version: 1, layouts: { [HOST_A]: { sessions: [{ cwd: '/SKIPPED_WORK' }] }, [HOST_B]: null } } },
      { name: 'gui', denied: true, value: { pinned: ['/SKIPPED_PREFIX'] } },
      { name: 'remote', denied: true, value: { version: 1, layouts: { [HOST_B]: { sessions: [{ cwd: '/SKIPPED_WORK' }] } } } }
    ]
    for (const sample of cases) for (const empty of [false, true]) {
      let denied = !!sample.denied
      const filename = sample.name === 'gui' ? 'spi-config.json' : 'spi-remote-hosts.json'
      const f = fixture({ fs: { ...fs, readFileSync(file, ...args) { if (denied && file.endsWith(filename)) throw Object.assign(Error('PRIVATE_ACCESS'), { code: 'EACCES' }); return fs.readFileSync(file, ...args) } } })
      f.seed('gui', goodGui()); f.seed('remote', goodRemote()); f.seed(sample.name, sample.value)
      if (empty) f.seed('file', '{}')
      const original = fs.readFileSync(f[sample.name]), status = denied ? 'unreadable' : 'invalid'
      assert.deepEqual(f.importer.importOnce(), { status: 'source-unavailable', problems: [{ source: sample.name, status }] })
      const result = f.importer.importOnce({ skip: [sample.name] }); assert.equal(result.status, 'initialized-with-skips')
      assert.deepEqual(result.skipped, [sample.name]); assert.equal(typeof result.backupFile, 'string')
      const saved = f.read(), backup = JSON.parse(fs.readFileSync(path.join(f.directory, result.backupFile), 'utf8'))
      assert.equal(saved.legacyImport.outcome, 'skipped-sources'); assert.deepEqual(saved.legacyImport.sources[sample.name], { status })
      assert.deepEqual(backup.local, saved.local); assert.deepEqual(backup.remote, saved.remote)
      if (sample.name === 'gui') {
        assert.deepEqual(saved.local, { layout: {}, pinned: [] }); assert.deepEqual(saved.remote[HOST_A].layout.sessions, [tab('C:\\工作\\目录', 'C:\\历史\\one.jsonl')])
      } else {
        assert.deepEqual(saved.remote, {}); assert.deepEqual(saved.local.pinned, [ref('/history/a'), ref('/history/z')])
      }
      for (const file of [f.file, path.join(f.directory, result.backupFile)]) assert.ok(!/SKIPPED_|PRIVATE_/.test(fs.readFileSync(file, 'utf8')))
      for (const write of stateWriters(f)) write()
      const bytes = fs.readFileSync(f.file), backupBytes = fs.readFileSync(path.join(f.directory, result.backupFile))
      for (let n = 0; n < 2; n++) assert.deepEqual(codes(f.importer.checkForChanges()), [[sample.name, 'legacy-source-' + status]])
      assert.deepEqual(fs.readFileSync(f[sample.name]), original)
      denied = false; f.seed(sample.name, sample.name === 'gui' ? goodGui() : goodRemote())
      assert.deepEqual(codes(f.fresh().checkForChanges()), [[sample.name, 'legacy-source-not-imported']])
      assert.deepEqual(f.fresh().importOnce({ skip: [sample.name] }), { status: 'existing-state' })
      assert.deepEqual(fs.readFileSync(f.file), bytes); assert.deepEqual(fs.readFileSync(path.join(f.directory, result.backupFile)), backupBytes)
    }
  })
  await check('skip is per-source explicit intent: defaults, dismissals and incomplete choices never authorize a partial initialization', () => {
    const f = fixture(); f.seed('gui', '{PRIVATE_BAD_GUI'); f.seed('remote', { version: 2 })
    f.importer.dismiss('gui')
    assert.deepEqual(f.importer.importOnce({}), { status: 'source-unavailable', problems: [{ source: 'gui', status: 'invalid' }, { source: 'remote', status: 'invalid' }] })
    assert.deepEqual(f.importer.importOnce({ skip: ['gui'] }), { status: 'source-unavailable', problems: [{ source: 'remote', status: 'invalid' }] })
    assert.equal(fs.existsSync(f.file), false); assert.deepEqual(f.backups(), [])
    for (const write of stateWriters(f)) assert.throws(write, /initialization required/i)
    assert.deepEqual(f.importer.importOnce({ skip: ['remote', 'gui', 'gui'] }), { status: 'initialized-with-skips', skipped: ['gui', 'remote'] })
    assert.deepEqual(f.read().local, { layout: {}, pinned: [] }); assert.deepEqual(f.read().remote, {}); assert.deepEqual(f.backups(), [])
    assert.deepEqual(codes(f.fresh().checkForChanges()), [['gui', 'legacy-source-invalid'], ['remote', 'legacy-source-invalid']])
  })
  await check('skip notices persist through repair/missing/restarts and only dismiss in memory, never advancing a false baseline', () => {
    const f = fixture(); f.seed('gui', '{PRIVATE_BAD'); f.importer.importOnce({ skip: ['gui'] })
    const bytes = fs.readFileSync(f.file)
    f.importer.dismiss('gui'); assert.deepEqual(codes(f.importer.checkForChanges()), [])
    assert.deepEqual(codes(f.fresh().checkForChanges()), [['gui', 'legacy-source-invalid']])
    // Never imported, so its deletion gets its own notice rather than the imported-source "missing" one.
    fs.unlinkSync(f.gui); assert.deepEqual(codes(f.fresh().checkForChanges()), [['gui', 'legacy-source-skipped-missing']])
    f.seed('gui', goodGui()); assert.deepEqual(codes(f.fresh().checkForChanges()), [['gui', 'legacy-source-not-imported']])
    assert.deepEqual(f.importer.importOnce(), { status: 'existing-state' }); assert.deepEqual(fs.readFileSync(f.file), bytes)
  })
  await check('invalid skip requests are refused before I/O, and valid/missing/recovered sources cannot be accidentally discarded', () => {
    const blocked = fixture({ fs: { ...fs, readFileSync() { throw Error('unexpected I/O') } } })
    const cyclic = {}; cyclic.skip = cyclic
    for (const options of [null, [], 'gui', { skip: null }, { skip: 'gui' }, { skip: [null] }, { skip: ['../gui'] }, { skip: ['__proto__'] }, { skip: ['other'] }, { skip: ['gui'], extra: true }, cyclic]) {
      assert.throws(() => blocked.importer.importOnce(options), /Invalid legacy Agent import options/)
      assert.equal(fs.existsSync(blocked.directory), false)
    }
    for (const present of [false, true]) {
      const f = fixture(); if (present) f.seed('gui', goodGui())
      assert.deepEqual(f.importer.importOnce({ skip: ['gui'] }), { status: 'skip-not-applicable', sources: ['gui'] })
      assert.equal(fs.existsSync(f.file), false); assert.deepEqual(f.backups(), [])
    }
    const recovered = fixture(); recovered.seed('gui', '{BAD'); assert.equal(recovered.importer.importOnce().status, 'source-unavailable')
    recovered.seed('gui', goodGui()); assert.deepEqual(recovered.importer.importOnce({ skip: ['gui'] }), { status: 'skip-not-applicable', sources: ['gui'] })
    imported(recovered); assert.equal(recovered.store.read().state.local.pinned.length, 2)
  })
  await check('skipping old sources never bypasses new-state damage, version or unmarked-data protections', () => {
    for (const [value, reason] of [['{BAD_NEW_STATE', 'invalid'], [{ schemaVersion: 2 }, 'unsupported-version'], [{ schemaVersion: 1, future: true }, 'initialization-required']]) {
      const f = fixture(); f.seed('file', value); f.seed('gui', '{BAD_OLD_SOURCE'); const bytes = fs.readFileSync(f.file)
      assert.deepEqual(f.importer.importOnce({ skip: ['gui'] }), { status: 'state-unavailable', reason })
      assert.deepEqual(fs.readFileSync(f.file), bytes); assert.deepEqual(f.backups(), [])
      for (const write of stateWriters(f)) assert.throws(write)
    }
  })
  await check('skip initialization failures do not persist authorization or relax the write gate; explicit retry is required', () => {
    for (const mode of ['backup', 'target', 'empty', 'all-skipped']) {
      let fail = true
      const f = fixture({ fs: { ...fs,
        linkSync(from, to) { if (fail && ((mode === 'backup' && to.includes('.legacy-')) || (mode !== 'backup' && to.endsWith('spi-agent-state.json')))) throw Error('synthetic skip publication'); fs.linkSync(from, to) },
        renameSync(from, to) { if (fail && mode === 'empty' && to.endsWith('spi-agent-state.json')) throw Error('synthetic skip publication'); fs.renameSync(from, to) }
      } })
      f.seed('gui', '{PRIVATE_BAD'); if (mode !== 'all-skipped') f.seed('remote', goodRemote())
      if (mode === 'empty') f.seed('file', '{}')
      assert.throws(() => f.importer.importOnce({ skip: ['gui'] }), /synthetic skip publication/)
      if (mode === 'empty') assert.equal(fs.readFileSync(f.file, 'utf8'), '{}'); else assert.equal(fs.existsSync(f.file), false)
      assert.equal(f.fresh().importOnce().status, 'source-unavailable')
      for (const write of stateWriters(f)) assert.throws(write, /initialization required/i)
      assert.ok(!f.files().some(name => name.endsWith('.tmp')))
      fail = false; assert.equal(f.fresh().importOnce({ skip: ['gui'] }).status, 'initialized-with-skips'); f.store.togglePinned(ref('/new'))
    }
  })
  await check('a skipped source repaired during backup aborts initialization and requires a fresh, lossless import decision', () => {
    let f
    f = fixture({ fs: { ...fs, linkSync(from, to) { fs.linkSync(from, to); if (to.includes('.legacy-')) f.seed('gui', goodGui()) } } })
    f.seed('gui', '{PRIVATE_BAD'); f.seed('remote', goodRemote())
    assert.throws(() => f.importer.importOnce({ skip: ['gui'] }), /sources changed during backup/)
    assert.equal(fs.existsSync(f.file), false); assert.equal(f.backups().length, 1)
    for (const write of stateWriters(f)) assert.throws(write, /initialization required/i)
    assert.deepEqual(f.importer.importOnce({ skip: ['gui'] }), { status: 'skip-not-applicable', sources: ['gui'] })
    imported(f); assert.equal(f.read().legacyImport.outcome, 'imported'); assert.equal(f.read().local.pinned.length, 2)
  })
  await check('incoherent skip records or fabricated hashes fail closed in every ordinary writer', () => {
    const f = fixture(); f.seed('gui', '{BAD'); f.seed('remote', goodRemote()); assert.equal(f.importer.importOnce({ skip: ['gui'] }).status, 'initialized-with-skips')
    const saved = f.read(), record = saved.legacyImport, hash = '0'.repeat(64)
    for (const invalid of [
      { ...record, outcome: 'imported' }, { ...record, outcome: undefined }, { ...record, outcome: 'no-source' },
      { ...record, backupFile: undefined }, { ...record, backupFile: '../bad' },
      { ...record, sources: { ...record.sources, gui: { status: 'invalid', sha256: hash } } },
      { ...record, sources: { gui: { status: 'ready', sha256: hash }, remote: record.sources.remote } },
      { ...record, sources: { gui: { status: 'invalid' }, remote: { status: 'unreadable' } } },
      { ...record, sources: { ...record.sources, gui: { status: 'unsupported' } } }
    ]) {
      f.seed('file', { ...saved, legacyImport: invalid }); const bytes = fs.readFileSync(f.file)
      assert.equal(f.store.read().status, 'invalid')
      for (const write of stateWriters(f)) assert.throws(write, /Invalid agent state/)
      assert.deepEqual(fs.readFileSync(f.file), bytes)
    }
  })
  await check('checks/dismissals are passive; missing sources still commit an explicit, idempotent no-source initialization', () => {
    const f = fixture(); assert.deepEqual(f.importer.checkForChanges(), { status: 'state-unavailable', reason: 'initialization-required' })
    f.importer.dismiss('gui'); assert.equal(fs.existsSync(f.directory), false)
    assert.throws(() => f.importer.dismiss('../source'), /Invalid legacy Agent source/)
    assert.deepEqual(f.importer.importOnce(), { status: 'no-source' })
    const baseline = fs.readFileSync(f.file), record = f.read().legacyImport
    assert.equal(record.outcome, 'no-source'); assert.equal(record.backupFile, undefined)
    assert.equal(record.sources.gui.status, 'missing'); assert.equal(record.sources.remote.status, 'missing')
    assert.deepEqual(codes(f.importer.checkForChanges()), []); assert.deepEqual(f.fresh().importOnce(), { status: 'existing-state' })
    assert.deepEqual(fs.readFileSync(f.file), baseline); assert.deepEqual(f.files(), ['spi-agent-state.json'])
    f.seed('gui', { piPath: 'PRIVATE_PATH' }); assert.deepEqual(codes(f.fresh().checkForChanges()), [])
    f.seed('gui', goodGui()); assert.deepEqual(codes(f.fresh().checkForChanges()), [['gui', 'legacy-source-changed']])
    assert.deepEqual(fs.readFileSync(f.file), baseline)
    f.store.togglePinned(ref('/new')); assert.deepEqual(f.store.read().state.local.pinned, [ref('/new')])
  })
  await check('explicit import converts to Pi/default without existence probing and preserves local/remote/unsaved identity', () => {
    const f = fixture(); f.seed('gui', goodGui()); f.seed('remote', goodRemote())
    const gui = fs.readFileSync(f.gui), remote = fs.readFileSync(f.remote), result = imported(f), saved = f.read()
    assert.deepEqual(saved.agentBackends, { pi: { profileId: 'default', source: 'legacy-gui-config' } })
    assert.deepEqual(saved.local, { layout: { viewMode: 'recent', selectedDir: null, sidebarSplit: 0.4, sessions: [tab('/nonexistent/中文', '/history/a'), tab('/nonexistent/中文')] }, pinned: [ref('/history/a'), ref('/history/z')] })
    assert.deepEqual(saved.remote, { [HOST_A]: { layout: { sessions: [tab('C:\\工作\\目录', 'C:\\历史\\one.jsonl')] } } })
    assert.equal(saved.legacyImport.version, 1); assert.equal(saved.legacyImport.backupFile, result.backupFile)
    const backup = JSON.parse(fs.readFileSync(path.join(f.directory, result.backupFile), 'utf8'))
    assert.deepEqual(backup, { format: 'spi-legacy-agent-import', version: 1, local: saved.local, remote: saved.remote, sources: saved.legacyImport.sources })
    assert.equal(f.store.read().status, 'ready'); assert.deepEqual(codes(f.importer.checkForChanges()), [])
    assert.deepEqual(fs.readFileSync(f.gui), gui); assert.deepEqual(fs.readFileSync(f.remote), remote)
    for (const file of [f.file, path.join(f.directory, result.backupFile)]) {
      assert.ok(!/PRIVATE_|piPath|nodePath|hostKey|command|args|env/.test(fs.readFileSync(file, 'utf8')))
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    }
    assert.equal(f.files().length, 4); assert.ok(!f.files().some(name => name.endsWith('.tmp')))
  })
  await check('each legacy source can be absent independently; missing sources have stable empty baselines', () => {
    for (const name of ['gui', 'remote']) {
      const f = fixture(); f.seed(name, name === 'gui' ? goodGui() : goodRemote()); imported(f)
      const other = name === 'gui' ? 'remote' : 'gui'
      assert.equal(f.read().legacyImport.sources[other].status, 'missing'); assert.deepEqual(codes(f.importer.checkForChanges()), [])
      f.seed(other, other === 'gui' ? { piPath: 'PRIVATE_CHANGED_PATH' } : { version: 1, hosts: [{ name: 'unrelated' }] })
      assert.deepEqual(codes(f.importer.checkForChanges()), [], 'unrelated file creation is not a data change')
      f.seed(other, other === 'gui' ? goodGui() : goodRemote())
      assert.deepEqual(codes(f.importer.checkForChanges()), [[other, 'legacy-source-changed']])
    }
  })
  await check('path spellings and tab order are preserved, same-cwd sessions are not collapsed, and unknown fields are not copied', () => {
    const f = fixture(), sessions = [{ cwd: '~/中文', sessionPath: '~/one' }, { cwd: '~/中文', sessionPath: '/alias/../two' }, { cwd: 'D:\\work', sessionPath: 'D:\\history\\x' }, { cwd: '//server/share' }]
    f.seed('gui', { layout: { unknown: 'PRIVATE_LAYOUT', sessions: sessions.map(entry => ({ ...entry, unknown: 'PRIVATE_TAB' })) } })
    imported(f); assert.deepEqual(f.read().local.layout.sessions, sessions.map(entry => tab(entry.cwd, entry.sessionPath)))
    assert.ok(!fs.readFileSync(f.file, 'utf8').includes('PRIVATE_'))
  })
  await check('only completed initialization records qualify as existing-state; nonempty unmarked files are preserved and visibly blocked', () => {
    const initialized = fixture(); assert.deepEqual(initialized.importer.importOnce(), { status: 'no-source' }); const record = initialized.read().legacyImport
    for (const marked of [false, true]) for (const data of [{ schemaVersion: 1, future: true }, { schemaVersion: 1, local: { layout: { sessions: [tab('/new', 'urn:new')] } } }]) {
      const mocks = { fs: { ...fs, readFileSync(file, ...args) { if (/spi-(config|remote-hosts)\.json$/.test(file)) throw Error('legacy should not be read'); return fs.readFileSync(file, ...args) } } }, f = fixture(mocks)
      f.seed('file', marked ? { ...data, legacyImport: record } : data); const bytes = fs.readFileSync(f.file)
      assert.deepEqual(f.importer.importOnce(), marked ? { status: 'existing-state' } : { status: 'state-unavailable', reason: 'initialization-required' })
      if (!marked) {
        assert.deepEqual(f.importer.checkForChanges(), { status: 'state-unavailable', reason: 'initialization-required' })
        for (const write of stateWriters(f)) assert.throws(write, /initialization required/i)
      }
      assert.deepEqual(fs.readFileSync(f.file), bytes); assert.deepEqual(f.files(), ['spi-agent-state.json'])
    }
  })
  await check('previous version-1 import records without outcome remain initialized and never trigger re-import', () => {
    const f = fixture(); f.seed('gui', goodGui()); imported(f)
    const previous = f.read(); delete previous.legacyImport.outcome; f.seed('file', previous); const bytes = fs.readFileSync(f.file)
    assert.equal(f.store.read().state.legacyImport.outcome, 'imported'); assert.deepEqual(f.importer.importOnce(), { status: 'existing-state' })
    assert.deepEqual(codes(f.importer.checkForChanges()), []); assert.deepEqual(fs.readFileSync(f.file), bytes)
    f.store.saveLayout(local, { viewMode: 'dir' }); assert.deepEqual(f.store.read().state.local.pinned, previous.local.pinned)
  })
  await check('damaged/newer/unreadable new state is never reset, backed up or treated as missing', () => {
    for (const [value, reason] of [['{PRIVATE_BAD_STATE', 'invalid'], [{ schemaVersion: 2 }, 'unsupported-version']]) {
      const f = fixture(); f.seed('file', value); f.seed('gui', goodGui()); const before = fs.readFileSync(f.file)
      assert.deepEqual(f.importer.importOnce(), { status: 'state-unavailable', reason }); assert.deepEqual(f.importer.checkForChanges(), { status: 'state-unavailable', reason })
      assert.deepEqual(fs.readFileSync(f.file), before); assert.deepEqual(f.backups(), [])
    }
    const f = fixture({ fs: { ...fs, readFileSync(file, ...args) { if (file.endsWith('spi-agent-state.json')) throw Object.assign(Error('PRIVATE_ERROR'), { code: 'EACCES' }); return fs.readFileSync(file, ...args) } } })
    f.seed('gui', goodGui()); assert.deepEqual(f.importer.importOnce(), { status: 'state-unavailable', reason: 'unreadable' }); assert.deepEqual(f.backups(), [])
  })
  await check('invalid legacy data refuses the whole import, without partial state, source writes, backups or private error text', () => {
    const damaged = ['{PRIVATE_BAD_CONFIG', 'null', '[]', Buffer.from([0xff]), { layout: [] }, { layout: { sessions: [{}] } },
      { layout: { sessions: [{ cwd: '/w', sessionPath: null }] } }, { layout: { sessions: [{ cwd: '/w', sessionPath: '' }] } },
      { layout: { sessions: [{ cwd: '/w', sessionPath: '/x\0y' }] } }, { layout: { sidebarSplit: '0.4' } }, { pinned: [7] }, { pinned: [''] }]
    const previous = console.warn, warnings = []; console.warn = (...args) => warnings.push(args)
    try {
      for (const value of damaged) {
        const f = fixture(); f.seed('gui', value); f.seed('remote', goodRemote()); const bytes = fs.readFileSync(f.gui)
        assert.deepEqual(f.importer.importOnce(), { status: 'source-unavailable', problems: [{ source: 'gui', status: 'invalid' }] })
        assert.equal(fs.existsSync(f.file), false); assert.deepEqual(f.backups(), []); assert.deepEqual(fs.readFileSync(f.gui), bytes)
      }
      for (const value of [{ version: 2 }, { layouts: [] }, { layouts: { [HOST_A]: null } }, { layouts: { '../host': {} } }, '{"layouts":{"__proto__":{}}}']) {
        const f = fixture(); f.seed('gui', goodGui()); f.seed('remote', value)
        assert.deepEqual(f.importer.importOnce(), { status: 'source-unavailable', problems: [{ source: 'remote', status: 'invalid' }] }); assert.deepEqual(f.backups(), [])
      }
      assert.deepEqual(warnings, [])
    } finally { console.warn = previous }
  })
  await check('unreadable legacy sources refuse import with source classification, not sensitive native errors', () => {
    const f = fixture({ fs: { ...fs, readFileSync(file, ...args) { if (file.endsWith('spi-config.json')) throw Object.assign(Error('PRIVATE_NATIVE_ERROR'), { code: 'EACCES' }); return fs.readFileSync(file, ...args) } } })
    f.seed('remote', goodRemote()); assert.deepEqual(f.importer.importOnce(), { status: 'source-unavailable', problems: [{ source: 'gui', status: 'unreadable' }] })
    assert.deepEqual(f.backups(), []); assert.equal(fs.existsSync(f.file), false)
  })
  await check('BOM, JSON key order, formatting, unrelated settings/host records/mtime and pin-set ordering do not cause warnings', () => {
    const f = fixture(); f.seed('gui', goodGui()); f.seed('remote', goodRemote()); imported(f)
    const original = fs.readFileSync(f.file), gui = goodGui(), remote = goodRemote()
    gui.piPath = 'PRIVATE_OTHER_PI'; gui.nodePath = null; gui.unrelated = { arbitrary: true }; gui.pinned.reverse(); gui.layout.future = { keep: true }
    remote.hosts = [{ id: HOST_B, name: 'New name', address: 'PRIVATE_NEW_ADDRESS' }]
    const text = JSON.stringify({ unrelated: gui.unrelated, layout: { sessions: gui.layout.sessions, future: gui.layout.future, sidebarSplit: 0.4, selectedDir: null, viewMode: 'recent' }, pinned: gui.pinned, nodePath: gui.nodePath, piPath: gui.piPath }, null, 4)
    f.seed('gui', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)])); f.seed('remote', remote)
    fs.utimesSync(f.gui, new Date(123456), new Date(987654)); fs.utimesSync(f.remote, new Date(654321), new Date(876543))
    assert.deepEqual(codes(f.importer.checkForChanges()), []); assert.deepEqual(fs.readFileSync(f.file), original)
  })
  await check('new-to-old-to-new keeps new references and emits a nonblocking not-imported-change notice without rewriting any new bytes', () => {
    const f = fixture(); f.seed('gui', goodGui()); f.seed('remote', goodRemote()); const result = imported(f)
    f.store.saveLayout(local, { sessions: [{ agentBackendId: 'pi', profileId: '工作', cwd: '/new', reference: { agentBackendId: 'pi', profileId: '工作', locator: 'urn:keep-new-reference' } }] })
    const newBytes = fs.readFileSync(f.file), backupPath = path.join(f.directory, result.backupFile), backupBytes = fs.readFileSync(backupPath)
    const legacy = load('src/main/config/legacyGuiConfig.ts').createLegacyGuiConfig(f.directory)
    legacy.saveLayout({ sessions: [{ cwd: '/old-edited', sessionPath: '/old-edited/h' }] }); legacy.togglePinned('/old-edited/pin')
    const sourceBytes = fs.readFileSync(f.gui)
    const notice = { source: 'gui', code: 'legacy-source-changed', blocking: false, action: 'continue-new-state' }
    for (let n = 0; n < 3; n++) {
      assert.deepEqual(f.importer.checkForChanges(), { status: 'ready', notices: [notice] }); assert.deepEqual(f.importer.importOnce(), { status: 'existing-state' })
    }
    assert.deepEqual(fs.readFileSync(f.file), newBytes); assert.deepEqual(fs.readFileSync(backupPath), backupBytes); assert.deepEqual(fs.readFileSync(f.gui), sourceBytes)
    f.importer.dismiss('gui'); assert.deepEqual(codes(f.importer.checkForChanges()), [])
    assert.deepEqual(codes(f.fresh().checkForChanges()), [['gui', 'legacy-source-changed']]); assert.deepEqual(fs.readFileSync(f.file), newBytes)
    assert.equal(f.backups().length, 1)
  })
  await check('remote changes include host ownership and tab order; changing one host cannot rewrite or merge another', () => {
    const f = fixture(); f.seed('remote', goodRemote()); imported(f); const before = fs.readFileSync(f.file), remote = goodRemote()
    remote.layouts[HOST_B] = remote.layouts[HOST_A]; delete remote.layouts[HOST_A]; f.seed('remote', remote)
    assert.deepEqual(codes(f.importer.checkForChanges()), [['remote', 'legacy-source-changed']]); assert.deepEqual(fs.readFileSync(f.file), before)
    assert.deepEqual(Object.keys(f.store.read().state.remote), [HOST_A])
    const g = fixture(); g.seed('gui', { layout: { sessions: [{ cwd: '/a' }, { cwd: '/b' }] } }); imported(g)
    g.seed('gui', { layout: { sessions: [{ cwd: '/b' }, { cwd: '/a' }] } }); assert.deepEqual(codes(g.importer.checkForChanges()), [['gui', 'legacy-source-changed']])
  })
  await check('source missing, invalid and unreadable each have distinct read-only notices; restoring the baseline clears them', () => {
    let denied = ''
    const f = fixture({ fs: { ...fs, readFileSync(file, ...args) { if (denied === file) throw Object.assign(Error('PRIVATE_ACCESS'), { code: 'EACCES' }); return fs.readFileSync(file, ...args) } } })
    f.seed('gui', goodGui()); f.seed('remote', goodRemote()); imported(f); const bytes = fs.readFileSync(f.file)
    for (const name of ['gui', 'remote']) {
      const original = fs.readFileSync(f[name]); fs.unlinkSync(f[name])
      assert.deepEqual(codes(f.importer.checkForChanges()), [[name, 'legacy-source-missing']])
      f.seed(name, '{PRIVATE_BROKEN_SOURCE'); assert.deepEqual(codes(f.importer.checkForChanges()), [[name, 'legacy-source-invalid']])
      denied = f[name]; assert.deepEqual(codes(f.importer.checkForChanges()), [[name, 'legacy-source-unreadable']]); denied = ''
      f.seed(name, original); assert.deepEqual(codes(f.importer.checkForChanges()), [])
    }
    assert.deepEqual(fs.readFileSync(f.file), bytes)
  })
  await check('same cwd/locator on different hosts stays scoped, and two userData instances never share notices or state', () => {
    const f = fixture(), other = fixture(), layouts = { [HOST_A]: { sessions: [{ cwd: '/same', sessionPath: '/same/h' }] }, [HOST_B]: { sessions: [{ cwd: '/same', sessionPath: '/same/h' }] } }
    f.seed('remote', { version: 1, layouts }); other.seed('gui', { pinned: ['/other'] }); imported(f); imported(other)
    f.store.saveLayout({ kind: 'remote', hostId: HOST_A }, {})
    assert.deepEqual(f.store.read().state.remote[HOST_B].layout.sessions, [tab('/same', '/same/h')])
    other.seed('gui', { pinned: ['/other-changed'] }); f.importer.dismiss('gui')
    assert.deepEqual(codes(other.importer.checkForChanges()), [['gui', 'legacy-source-changed']]); assert.deepEqual(codes(f.importer.checkForChanges()), [])
  })
  await check('invalid import records fail closed in reads and every writer, without rewriting the document', () => {
    const f = fixture(); f.seed('gui', goodGui()); imported(f); const saved = f.read(), record = saved.legacyImport
    for (const broken of [null, {}, { ...record, version: 2 }, { ...record, backupFile: '../unsafe' }, { ...record, command: '/pi' },
      { ...record, sources: { gui: record.sources.gui } }, { ...record, sources: { ...record.sources, gui: { status: 'ready', sha256: 'bad' } } },
      { ...record, outcome: 'unknown' }, { ...record, outcome: 'no-source' }, { ...record, backupFile: undefined },
      { version: 1, outcome: 'no-source', sources: record.sources }]) {
      f.seed('file', { ...saved, legacyImport: broken }); const before = fs.readFileSync(f.file)
      assert.equal(f.store.read().status, 'invalid'); assert.deepEqual(f.importer.importOnce(), { status: 'state-unavailable', reason: 'invalid' })
      for (const write of stateWriters(f)) assert.throws(write, /Invalid agent state/)
      assert.deepEqual(fs.readFileSync(f.file), before)
    }
  })
  await check('a complete fsynced backup is published before the complete target and its completion marker', () => {
    const events = [], f = fixture({ fs: { ...fs,
      openSync(file, flags, mode) { events.push(['open', path.basename(file), flags, mode]); return fs.openSync(file, flags, mode) },
      fsyncSync(fd) { events.push(['fsync']); fs.fsyncSync(fd) },
      linkSync(from, to) {
        if (to.endsWith('spi-agent-state.json')) {
          assert.equal(events.filter(event => event[0] === 'link').length, 1)
          // Backup file, then (POSIX) its directory entry, then the candidate target file.
          assert.equal(events.filter(event => event[0] === 'fsync').length, process.platform === 'win32' ? 2 : 3)
          const candidate = JSON.parse(fs.readFileSync(from, 'utf8')), backup = path.join(path.dirname(to), candidate.legacyImport.backupFile)
          assert.ok(fs.existsSync(backup)); assert.deepEqual(candidate.local, JSON.parse(fs.readFileSync(backup, 'utf8')).local)
          assert.equal(fs.existsSync(to), false)
        }
        events.push(['link', path.basename(to)]); fs.linkSync(from, to)
      } } })
    f.seed('gui', goodGui()); imported(f)
    assert.equal(events.filter(event => event[0] === 'link').length, 2)
    const opens = events.filter(event => event[0] === 'open'), directoryOpens = opens.filter(event => event[2] === 'r')
    for (const event of opens.filter(event => event[2] !== 'r')) { assert.equal(event[2], 'wx'); assert.equal(event[3], 0o600) }
    assert.equal(directoryOpens.length, process.platform === 'win32' ? 0 : 2); for (const event of directoryOpens) assert.equal(event[1], path.basename(f.directory))
  })
  await check('backup write/sync/publication failures leave sources intact, no target/marker, and permit a clean explicit retry', () => {
    for (const fault of ['openSync', 'writeFileSync', 'fsyncSync', 'linkSync']) {
      let fail = true
      const mockFs = { ...fs, [fault](...args) { if (fail) throw Error('synthetic backup ' + fault); return fs[fault](...args) } }, f = fixture({ fs: mockFs })
      f.seed('gui', goodGui()); const sourceBytes = fs.readFileSync(f.gui)
      assert.throws(() => f.importer.importOnce(), /synthetic backup/); assert.equal(fs.existsSync(f.file), false)
      assert.deepEqual(f.backups(), []); assert.deepEqual(fs.readFileSync(f.gui), sourceBytes); assert.ok(!f.files().some(name => name.endsWith('.tmp')))
      fail = false; imported(f); assert.equal(f.store.read().status, 'ready')
    }
  })
  await check('backup name collisions never remove or replace the foreign backup and never publish a completion marker', () => {
    const f = fixture({ crypto: { ...crypto, randomUUID: () => UUID } }); f.seed('gui', goodGui())
    const backup = path.join(f.directory, backupName); fs.writeFileSync(backup, 'FOREIGN_BACKUP')
    assert.throws(() => f.importer.importOnce(), /backup already exists/); assert.equal(fs.readFileSync(backup, 'utf8'), 'FOREIGN_BACKUP'); assert.equal(fs.existsSync(f.file), false)
  })
  await check('target write/publication failures retain the complete scoped backup, never a partial state, and allow retry', () => {
    for (const fault of ['write', 'sync', 'link']) {
      let fail = true, activeFile = ''
      const f = fixture({ fs: { ...fs,
        openSync(file, ...args) { activeFile = file; return fs.openSync(file, ...args) },
        writeFileSync(...args) { if (fail && fault === 'write' && activeFile.includes('spi-agent-state.json.')) throw Error('synthetic target write'); return fs.writeFileSync(...args) },
        fsyncSync(fd) { if (fail && fault === 'sync' && activeFile.includes('spi-agent-state.json.')) throw Error('synthetic target sync'); return fs.fsyncSync(fd) },
        linkSync(from, to) { if (fail && fault === 'link' && to.endsWith('spi-agent-state.json')) throw Error('synthetic target link'); fs.linkSync(from, to) }
      } })
      f.seed('gui', goodGui()); assert.throws(() => f.importer.importOnce(), /synthetic target/)
      assert.equal(fs.existsSync(f.file), false); assert.equal(f.backups().length, 1)
      assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory, f.backups()[0]), 'utf8')).format, 'spi-legacy-agent-import')
      assert.ok(!f.files().some(name => name.endsWith('.tmp'))); fail = false; imported(f)
    }
  })
  await check('a late competing target, even invalid/newer, is never overwritten by first-import publication', () => {
    for (const [winner, reason] of [['{FOREIGN_INVALID', 'invalid'], ['{"schemaVersion":2}', 'unsupported-version'], ['{"schemaVersion":1,"future":"winner"}', 'initialization-required']]) {
      const f = fixture({ fs: { ...fs, linkSync(from, to) { if (to.endsWith('spi-agent-state.json')) fs.writeFileSync(to, winner); fs.linkSync(from, to) } } })
      f.seed('gui', goodGui()); assert.deepEqual(f.importer.importOnce(), { status: 'state-unavailable', reason })
      assert.equal(fs.readFileSync(f.file, 'utf8'), winner); assert.ok(!f.files().some(name => name.endsWith('.tmp')))
    }
  })
  await check('relevant source changes during backup abort publication; unrelated changes are harmless', () => {
    for (const relevant of [true, false]) {
      let f
      f = fixture({ fs: { ...fs, linkSync(from, to) { fs.linkSync(from, to); if (to.includes('.legacy-')) f.seed('gui', relevant ? { pinned: ['/changed'] } : { ...goodGui(), piPath: 'PRIVATE_NEW_PI' }) } } })
      f.seed('gui', goodGui())
      if (relevant) { assert.throws(() => f.importer.importOnce(), /sources changed during backup/); assert.equal(fs.existsSync(f.file), false); assert.equal(f.backups().length, 1) }
      else { imported(f); assert.deepEqual(codes(f.importer.checkForChanges()), []) }
    }
  })
  await check('failed no-source initialization remains unwritable, never publishes a marker, and permits an explicit retry', () => {
    for (const empty of [false, true]) for (const fault of ['write', 'sync', 'publish']) {
      let fail = true
      const f = fixture({ fs: { ...fs,
        writeFileSync(...args) { if (fail && fault === 'write') throw Error('synthetic initialization write'); return fs.writeFileSync(...args) },
        fsyncSync(fd) { if (fail && fault === 'sync') throw Error('synthetic initialization sync'); fs.fsyncSync(fd) },
        linkSync(...args) { if (fail && fault === 'publish') throw Error('synthetic initialization publish'); fs.linkSync(...args) },
        renameSync(...args) { if (fail && fault === 'publish') throw Error('synthetic initialization publish'); fs.renameSync(...args) }
      } })
      if (empty) f.seed('file', '\uFEFF {}\n')
      assert.throws(() => f.importer.importOnce(), /synthetic initialization/)
      if (empty) assert.equal(fs.readFileSync(f.file, 'utf8'), '\uFEFF {}\n')
      else assert.equal(fs.existsSync(f.file), false)
      assert.deepEqual(f.backups(), []); assert.ok(!f.files().some(name => name.endsWith('.tmp')))
      for (const write of stateWriters(f)) assert.throws(write, /initialization required/i)
      fail = false; assert.deepEqual(f.importer.importOnce(), { status: 'no-source' }); f.store.togglePinned(ref('/after-retry'))
    }
  })
  await check('empty-object initialization preserves original bytes on rename failure and never replaces newly added state', () => {
    let fail = true
    const f = fixture({ fs: { ...fs, renameSync(...args) { if (fail) throw Error('synthetic empty rename'); fs.renameSync(...args) } } })
    f.seed('file', ' { } '); f.seed('gui', goodGui()); assert.throws(() => f.importer.importOnce(), /synthetic empty rename/)
    assert.equal(fs.readFileSync(f.file, 'utf8'), ' { } '); assert.equal(f.backups().length, 1)
    for (const write of stateWriters(f)) assert.throws(write, /initialization required/i)
    fail = false; imported(f); assert.equal(f.store.read().state.local.pinned.length, 2)
    let raced
    raced = fixture({ fs: { ...fs, linkSync(from, to) { fs.linkSync(from, to); if (to.includes('.legacy-')) raced.seed('file', { schemaVersion: 1, future: 'winner' }) } } })
    raced.seed('file', '{}'); raced.seed('gui', goodGui())
    assert.deepEqual(raced.importer.importOnce(), { status: 'state-unavailable', reason: 'initialization-required' })
    assert.deepEqual(raced.read(), { schemaVersion: 1, future: 'winner' }); assert.ok(!raced.files().some(name => name.endsWith('.tmp')))
  })
  await check('create-only refuses asynchronous preparation and preserves foreign temporary-name collisions', async () => {
    const atomic = load('src/main/config/atomicJson.ts'), f = fixture(), unhandled = []
    const listener = error => unhandled.push(error); process.on('unhandledRejection', listener)
    try {
      assert.throws(() => atomic.createJsonObject(f.file, async () => { throw Error('synthetic async rejection') }), /synchronous object/)
      await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(unhandled, [])
      assert.equal(fs.existsSync(f.directory), false)
      assert.equal(atomic.createJsonObject(f.file, () => ({ kept: true })), true)
    } finally { process.off('unhandledRejection', listener) }
    const g = fixture(), mockAtomic = load('src/main/config/atomicJson.ts', { crypto: { ...crypto, randomUUID: () => UUID } })
    fs.mkdirSync(g.directory, { recursive: true }); const foreign = g.file + '.' + UUID + '.tmp'; fs.writeFileSync(foreign, 'FOREIGN_TEMP')
    assert.throws(() => mockAtomic.createJsonObject(g.file, () => ({ candidate: true })), /EEXIST/)
    assert.equal(fs.readFileSync(foreign, 'utf8'), 'FOREIGN_TEMP'); assert.equal(fs.existsSync(g.file), false)
  })
  await check('first-run import and create-only publication work on a filesystem without hard links', () => {
    const noLinks = { fs: { ...fs, linkSync() { throw Object.assign(Error('operation not supported'), { code: 'ENOTSUP' }) } } }
    const f = fixture(noLinks); f.seed('gui', goodGui()); imported(f)
    assert.equal(f.read().legacyImport.outcome, 'imported'); assert.equal(f.backups().length, 1); assert.ok(!f.files().some(name => name.endsWith('.tmp')))
    const atomic = load('src/main/config/atomicJson.ts', noLinks), g = fixture()
    assert.equal(atomic.createJsonObject(g.file, () => ({ first: true })), true)
    assert.equal(atomic.createJsonObject(g.file, () => ({ second: true })), false); assert.deepEqual(JSON.parse(fs.readFileSync(g.file, 'utf8')), { first: true })
    const broken = load('src/main/config/atomicJson.ts', { fs: { ...fs, linkSync() { throw Object.assign(Error('disk failure'), { code: 'EIO' }) } } }), h = fixture()
    assert.throws(() => broken.createJsonObject(h.file, () => ({})), /disk failure/); assert.equal(fs.existsSync(h.file), false)
  })
  await check('create-only and regular writes share one guard, including aliases, and rejected reentry does not poison it', () => {
    let f, attempted = false
    f = fixture({ fs: { ...fs, linkSync(from, to) {
      if (to.includes('.legacy-') && !attempted) { attempted = true; assert.throws(() => f.store.saveLayout(local, {}), /already in progress/) }
      fs.linkSync(from, to)
    } } })
    f.seed('gui', goodGui()); imported(f); f.store.saveLayout(local, { viewMode: 'dir' }); assert.equal(f.store.read().state.local.layout.viewMode, 'dir')
    const atomic = load('src/main/config/atomicJson.ts'), g = fixture()
    assert.equal(atomic.createJsonObject(g.file, () => null), false); assert.equal(fs.existsSync(g.directory), false)
    assert.equal(atomic.createJsonObject(g.file, () => { assert.throws(() => atomic.updateJsonObject(g.file, () => {}), /already in progress/); return { test: true } }), true)
    assert.equal(atomic.createJsonObject(g.file, () => { throw Error('must not prepare an existing target') }), false)
    if (process.platform !== 'win32') {
      const alias = path.join(tmp, 'directory-alias'); fs.symlinkSync(g.directory, alias, 'dir')
      atomic.updateJsonObject(g.file, () => { assert.throws(() => atomic.createJsonObject(path.join(alias, 'spi-agent-state.json'), () => ({})), /already in progress/) })
    }
  })
} finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  completed = true; console.log('RESULT PASS', checks, 'legacy Agent import/notice checks')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
