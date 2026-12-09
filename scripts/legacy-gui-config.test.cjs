const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm'), esbuild = require('esbuild')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-legacy-config-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
const configModule = 'src/main/config/legacyGuiConfig.ts', atomicModule = 'src/main/config/atomicJson.ts', launcherModule = 'src/main/agents/backends/pi/launcher.ts'
let checks = 0, profiles = 0, completed = false
process.once('beforeExit', () => { if (!completed) { console.error('FAIL legacy config suite did not reach its completion marker'); process.exitCode = 1 } })
function fixture(mocks) {
  const directory = path.join(tmp, 'profile-' + ++profiles), file = path.join(directory, 'spi-config.json')
  const cfg = load(configModule, mocks).createLegacyGuiConfig(directory)
  return { cfg, directory, file, seed(value) { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)) }, read() { return JSON.parse(fs.readFileSync(file, 'utf8')) } }
}
function backupFiles(f) { return fs.readdirSync(f.directory).filter(file => file.startsWith('spi-config.json.corrupt-') && !file.endsWith('.tmp')).map(file => path.join(f.directory, file)) }
function withWarnings(run) {
  const original = console.warn, messages = []; console.warn = (...args) => messages.push(args)
  try { return run(messages) } finally { console.warn = original }
}
async function check(name, run) { await run(); checks++; console.log('PASS', name) }
async function main() { try {
  await check('legacy config and native launcher imports/creation are passive; config graph has no Pi/probe/Electron dependency', () => {
    const blocked = () => { throw Error('unexpected import/create side effect') }
    for (const [entry, factory] of [[configModule, 'createLegacyGuiConfig'], [launcherModule, 'createPiLauncher']]) {
      const built = esbuild.buildSync({ absWorkingDir: root, entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, metafile: true })
      if (entry === configModule) assert.ok(Object.keys(built.metafile.inputs).every(file => !/\/pi\/|\/backends\/|electron/.test(file)))
      const module = { exports: {} }
      vm.runInNewContext(built.outputFiles[0].text, { module, exports: module.exports, require(name) {
        if (name === 'path') return require('node:path')
        if (['fs', 'crypto', 'child_process', 'os'].includes(name)) return new Proxy({}, { get: () => blocked })
        throw Error('unexpected dependency: ' + name)
      } }, { timeout: 1000 })
      const service = module.exports[factory](entry === configModule ? '/synthetic/profile' : { loadManualPiPath: blocked, loadManualNodePath: blocked, saveManualNodePath: blocked })
      assert.ok(service); if (entry === configModule) assert.equal(service.findPi, undefined)
    }
  })
  await check('missing configuration reads never create directories, files or defaults', () => {
    const f = fixture(); assert.equal(fs.existsSync(f.directory), false)
    assert.equal(f.cfg.loadManualPiPath(), null); assert.equal(f.cfg.loadManualNodePath(), null)
    assert.deepEqual(f.cfg.loadPinned(), []); assert.deepEqual(f.cfg.loadLayout(), {}); assert.equal(fs.existsSync(f.directory), false)
  })
  await check('UTF-8 BOM files remain readable and writable without losing unknown fields or creating a corruption backup', () => {
    const f = fixture(); f.seed({ pinned: ['/a'], piPath: '/opt/pi', future: { keep: '中文🙂' } })
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(f.file)])
    fs.writeFileSync(f.file, original)
    assert.deepEqual(f.cfg.loadPinned(), ['/a']); assert.equal(f.cfg.loadManualPiPath(), '/opt/pi')
    assert.deepEqual(fs.readFileSync(f.file), original, 'reading must not normalize or repair bytes')
    f.cfg.saveManualPiPath('/new/pi'); f.cfg.togglePinned('/b')
    assert.deepEqual(f.read(), { pinned: ['/a', '/b'], piPath: '/new/pi', future: { keep: '中文🙂' } })
    assert.equal(fs.readFileSync(f.file)[0], 0x7b); assert.deepEqual(fs.readdirSync(f.directory), ['spi-config.json'])
  })
  await check('all four legacy writers atomically replace a complete private document and preserve unknown keys', () => {
    const events = [], mockFs = { ...fs, openSync(file, flags, mode) { const descriptor = fs.openSync(file, flags, mode); events.push(['open', file, flags, mode]); return descriptor },
      fsyncSync(fd) { events.push(['sync']); fs.fsyncSync(fd) }, renameSync(from, to) {
        assert.deepEqual(JSON.parse(fs.readFileSync(to, 'utf8')).unrelated, { keep: '中文🙂' })
        assert.deepEqual(JSON.parse(fs.readFileSync(from, 'utf8')).unrelated, { keep: '中文🙂' }); events.push(['rename']); fs.renameSync(from, to)
      } }
    const f = fixture({ fs: mockFs }); f.seed({ unrelated: { keep: '中文🙂' } })
    for (const write of [() => f.cfg.saveManualPiPath('/launcher'), () => f.cfg.saveManualNodePath('/validated-node'), () => f.cfg.togglePinned('/history.jsonl'), () => f.cfg.saveLayout({ viewMode: 'recent', sessions: [] })]) {
      const offset = events.length; write(); const calls = events.slice(offset)
      // POSIX also fsyncs the directory entry after the rename.
      assert.deepEqual(calls.map(call => call[0]), process.platform === 'win32' ? ['open', 'sync', 'rename'] : ['open', 'sync', 'rename', 'open', 'sync']); assert.equal(calls[0][2], 'wx'); assert.equal(calls[0][3], 0o600)
      if (process.platform !== 'win32') { assert.equal(calls[3][1], f.directory); assert.equal(calls[3][2], 'r') }
      assert.deepEqual(f.read().unrelated, { keep: '中文🙂' }); assert.deepEqual(fs.readdirSync(f.directory), ['spi-config.json'])
      if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600)
    }
    assert.deepEqual(f.read(), { unrelated: { keep: '中文🙂' }, piPath: '/launcher', nodePath: '/validated-node', pinned: ['/history.jsonl'], layout: { viewMode: 'recent', sessions: [] } })
  })
  await check('independent instances read the latest document and keep layout/pins/Pi/Node updates isolated by profile', async () => {
    const f = fixture(), peer = load(configModule).createLegacyGuiConfig(f.directory), other = fixture()
    f.seed({ unknown: { enabled: true } }); other.seed({ peer: true })
    await Promise.all(Array.from({ length: 12 }, (_, n) => Promise.resolve().then(() => (n % 2 ? peer : f.cfg).togglePinned('session-' + n))))
    peer.saveManualPiPath('/new-pi'); f.cfg.saveManualNodePath('/new-node'); peer.saveLayout({ viewMode: 'recent' })
    assert.equal(f.cfg.loadPinned().length, 12); assert.equal(f.read().piPath, '/new-pi'); assert.equal(f.read().nodePath, '/new-node')
    assert.deepEqual(f.read().unknown, { enabled: true }); assert.deepEqual(other.read(), { peer: true })
    f.cfg.saveManualNodePath(null); assert.equal(Object.hasOwn(f.read(), 'nodePath'), false); assert.equal(f.read().pinned.length, 12)
  })
  await check('layout snapshots replace known fields but retain future keys, while read pruning never writes the source', () => {
    const f = fixture(), workspace = path.join(tmp, '中文 workspace'); fs.mkdirSync(workspace)
    f.seed({ layout: { viewMode: 'dir', selectedDir: workspace, sessions: [{ cwd: workspace }], future: { keep: '未知' } }, unrelated: 1 })
    f.cfg.saveLayout({ viewMode: 'recent' })
    assert.deepEqual(f.read().layout, { future: { keep: '未知' }, viewMode: 'recent' })
    f.seed({ layout: { selectedDir: '/synthetic-missing', sessions: [null, { cwd: workspace }, { cwd: '/synthetic-missing' }] } })
    const before = fs.readFileSync(f.file, 'utf8'), layout = f.cfg.loadLayout()
    assert.deepEqual(layout.sessions, [{ cwd: workspace }]); assert.equal(layout.selectedDir, null); assert.equal(fs.readFileSync(f.file, 'utf8'), before)
    for (const layout of [null, 42, [], false]) { f.seed({ layout }); assert.deepEqual(f.cfg.loadLayout(), {}) }
  })
  await check('invalid JSON/UTF-8/root reads and default generic updates stay strict and never create a recovery backup', () => {
    const f = fixture(), { readJsonObject, updateJsonObject } = load(atomicModule)
    withWarnings(messages => { for (const value of ['{PRIVATE_DAMAGED_CONFIG', 'null', '[]', '42', '"text"', Buffer.from([0xff])]) {
      f.seed(value); const original = fs.readFileSync(f.file)
      assert.deepEqual(f.cfg.loadPinned(), []); assert.equal(f.cfg.loadManualPiPath(), null); assert.deepEqual(f.cfg.loadLayout(), {})
      assert.throws(() => readJsonObject(f.file), /Invalid GUI configuration/)
      for (const options of [undefined, { recoverCorrupt: false }, { recoverCorrupt: 'true' }]) assert.throws(() => updateJsonObject(f.file, data => { data.bad = true }, options), /Invalid GUI configuration/)
      assert.deepEqual(fs.readFileSync(f.file), original); assert.deepEqual(backupFiles(f), []); assert.deepEqual(messages, [])
    } })
  })
  await check('all four legacy writers rebuild invalid configuration only after retaining a byte-exact private backup', () => {
    const damagedUtf8 = Buffer.concat([Buffer.from('{"unknown":"'), Buffer.from([0xff]), Buffer.from('"}')])
    const writes = [f => f.cfg.saveManualPiPath('/new'), f => f.cfg.saveManualNodePath('/node'), f => f.cfg.togglePinned('pin'), f => f.cfg.saveLayout({ viewMode: 'recent' })]
    const expected = [{ piPath: '/new' }, { nodePath: '/node' }, { pinned: ['pin'] }, { layout: { viewMode: 'recent' } }]
    for (const value of ['{PRIVATE_DAMAGED_CONFIG', 'null', '[]', '42', '"text"', damagedUtf8]) for (let n = 0; n < writes.length; n++) {
      const f = fixture(); f.seed(value); const original = fs.readFileSync(f.file)
      withWarnings(messages => {
        writes[n](f); assert.deepEqual(f.read(), expected[n])
        const backups = backupFiles(f); assert.equal(backups.length, 1); assert.deepEqual(fs.readFileSync(backups[0]), original)
        assert.equal(messages.length, 1); assert.equal(messages[0][1], backups[0]); assert.ok(!messages.flat().join(' ').includes('PRIVATE_DAMAGED_CONFIG'))
        if (process.platform !== 'win32') { assert.equal(fs.statSync(backups[0]).mode & 0o777, 0o600); assert.equal(fs.statSync(f.file).mode & 0o777, 0o600) }
        f.cfg.togglePinned('later'); assert.equal(backupFiles(f).length, 1); assert.equal(messages.length, 1)
        assert.equal(fs.readdirSync(f.directory).some(file => file.endsWith('.tmp')), false)
      })
    }
  })
  await check('a complete backup is published and logged before replacing configuration; a broken logger cannot prevent recovery', () => {
    const events = []; let f
    const mockFs = { ...fs, renameSync(from, to) {
      assert.equal(fs.readFileSync(f.file, 'utf8'), '{PRIVATE_ORIGINAL')
      if (to === f.file) {
        assert.deepEqual(events, ['backup', 'log']); assert.equal(fs.readFileSync(backupFiles(f)[0], 'utf8'), '{PRIVATE_ORIGINAL')
        events.push('config')
      } else { assert.equal(fs.readFileSync(from, 'utf8'), '{PRIVATE_ORIGINAL'); events.push('backup') }
      fs.renameSync(from, to)
    } }
    f = fixture({ fs: mockFs }); f.seed('{PRIVATE_ORIGINAL')
    const warn = console.warn, messages = []; console.warn = (...args) => { events.push('log'); messages.push(args); throw Error('synthetic logger failure') }
    try { f.cfg.saveManualPiPath('/recovered') } finally { console.warn = warn }
    assert.deepEqual(events, ['backup', 'log', 'config']); assert.deepEqual(f.read(), { piPath: '/recovered' })
    assert.ok(!messages.flat().join(' ').includes('PRIVATE_ORIGINAL'))
  })
  await check('failed preparation/backup publication keeps the original; failed final rename keeps a complete backup for recovery', () => {
    for (const phase of ['main-write', 'backup-open', 'backup-write', 'backup-sync', 'backup-reserve', 'backup-rename', 'config-rename']) {
      let fail = true, f; const descriptors = new Map()
      const mockFs = { ...fs, openSync(file, flags, mode) {
        if (fail && file.includes('.corrupt-') && ((phase === 'backup-open' && file.endsWith('.tmp')) || (phase === 'backup-reserve' && !file.endsWith('.tmp')))) throw Error('synthetic backup open failure')
        const fd = fs.openSync(file, flags, mode); descriptors.set(fd, file); return fd
      }, writeFileSync(fd, ...args) {
        const backup = descriptors.get(fd)?.includes('.corrupt-')
        if (fail && ((phase === 'main-write' && !backup) || (phase === 'backup-write' && backup))) throw Error('synthetic write failure')
        return fs.writeFileSync(fd, ...args)
      }, fsyncSync(fd) { if (fail && phase === 'backup-sync' && descriptors.get(fd)?.includes('.corrupt-')) throw Error('synthetic sync failure'); fs.fsyncSync(fd) },
      renameSync(from, to) { if (fail && ((phase === 'backup-rename' && to !== f.file) || (phase === 'config-rename' && to === f.file))) throw Error('synthetic rename failure'); fs.renameSync(from, to) } }
      f = fixture({ fs: mockFs }); f.seed('{PRIVATE_ORIGINAL'); const original = fs.readFileSync(f.file)
      withWarnings(messages => {
        assert.throws(() => f.cfg.saveManualPiPath('/new'), error => phase.startsWith('backup-') ? error.message.includes(f.file) && /Cannot back up/.test(error.message) : /synthetic/.test(error.message))
        assert.deepEqual(fs.readFileSync(f.file), original)
        assert.equal(fs.readdirSync(f.directory).some(file => file.endsWith('.tmp')), false)
        assert.equal(backupFiles(f).length, phase === 'config-rename' ? 1 : 0); assert.equal(messages.length, phase === 'config-rename' ? 1 : 0)
        if (phase === 'config-rename') assert.deepEqual(fs.readFileSync(backupFiles(f)[0]), original)
        fail = false; f.cfg.saveManualPiPath('/retry'); assert.deepEqual(f.read(), { piPath: '/retry' })
        for (const backup of backupFiles(f)) assert.deepEqual(fs.readFileSync(backup), original)
      })
    }
  })
  await check('backup-name collisions never overwrite or remove a foreign backup and leave the invalid source unchanged', () => {
    let foreign
    const mockFs = { ...fs, openSync(file, ...args) {
      if (file.includes('.corrupt-') && !file.endsWith('.tmp')) { foreign = file; fs.writeFileSync(file, 'foreign sentinel'); throw Object.assign(Error('exists'), { code: 'EEXIST' }) }
      return fs.openSync(file, ...args)
    } }
    const f = fixture({ fs: mockFs }); f.seed('{original')
    withWarnings(messages => { assert.throws(() => f.cfg.togglePinned('new'), /Cannot back up/); assert.deepEqual(messages, []) })
    assert.equal(fs.readFileSync(f.file, 'utf8'), '{original'); assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign sentinel')
    assert.equal(fs.readdirSync(f.directory).some(file => file.endsWith('.tmp')), false)
  })
  await check('unreadable existing files fail closed instead of creating a replacement document', () => {
    const mockFs = { ...fs, readFileSync() { throw Object.assign(Error('synthetic access denied'), { code: 'EACCES' }) } }, f = fixture({ fs: mockFs })
    f.seed({ keep: 'original' }); const before = fs.readFileSync(f.file, 'utf8')
    assert.throws(() => f.cfg.saveManualPiPath('/new'), error => /Cannot read GUI configuration/.test(error.message) && error.message.includes(f.file))
    assert.equal(fs.readFileSync(f.file, 'utf8'), before); assert.deepEqual(fs.readdirSync(f.directory), ['spi-config.json'])
  })
  await check('write/fsync/rename failures preserve the original bytes, close descriptors, clean owned temps and release locks', () => {
    for (const phase of ['write', 'sync', 'rename']) {
      let fail = true, closed = 0
      const mockFs = { ...fs, writeFileSync(...args) { if (fail && phase === 'write') throw Error('synthetic write failure'); return fs.writeFileSync(...args) },
        fsyncSync(...args) { if (fail && phase === 'sync') throw Error('synthetic sync failure'); return fs.fsyncSync(...args) },
        renameSync(...args) { if (fail && phase === 'rename') throw Error('synthetic rename failure'); return fs.renameSync(...args) },
        closeSync(fd) { closed++; fs.closeSync(fd) } }
      const f = fixture({ fs: mockFs }); f.seed({ unknown: 'untouched' }); const before = fs.readFileSync(f.file, 'utf8')
      assert.throws(() => f.cfg.togglePinned('new'), /synthetic/)
      assert.equal(fs.readFileSync(f.file, 'utf8'), before); assert.equal(closed, 1); assert.deepEqual(fs.readdirSync(f.directory), ['spi-config.json'])
      fail = false; assert.deepEqual(f.cfg.togglePinned('retry'), ['retry']); assert.equal(f.read().unknown, 'untouched')
    }
  })
  await check('exclusive temp creation never removes a preexisting foreign collision file', () => {
    const f = fixture({ crypto: { randomUUID: () => 'collision' } }); f.seed({ original: true })
    const collision = f.file + '.collision.tmp'; fs.writeFileSync(collision, 'foreign sentinel')
    assert.throws(() => f.cfg.saveManualPiPath('/new'), error => error.code === 'EEXIST')
    assert.deepEqual(f.read(), { original: true }); assert.equal(fs.readFileSync(collision, 'utf8'), 'foreign sentinel')
  })
  await check('same-file reentry is refused across instances without losing either completed update', () => {
    let nested, cfg, entered = false
    const mockFs = { ...fs, renameSync(from, to) { if (!entered) { entered = true; assert.throws(() => nested.togglePinned('reentrant'), /already in progress/) }; fs.renameSync(from, to) } }
    const mocks = { fs: mockFs }, f = fixture(mocks); cfg = f.cfg; nested = load(configModule, mocks).createLegacyGuiConfig(f.directory)
    cfg.saveManualPiPath('/first'); assert.deepEqual(nested.togglePinned('after'), ['after']); assert.equal(f.read().piPath, '/first')
  })
  await check('directory aliases share one transaction guard', () => {
    if (process.platform === 'win32') return // Symlink privileges are not assumed on Windows.
    let aliasCfg, entered = false
    const mockFs = { ...fs, renameSync(from, to) { if (!entered) { entered = true; assert.throws(() => aliasCfg.saveLayout({}), /already in progress/) }; fs.renameSync(from, to) } }
    const mocks = { fs: mockFs }, f = fixture(mocks); fs.mkdirSync(f.directory)
    const alias = f.directory + '-alias'; fs.symlinkSync(f.directory, alias)
    aliasCfg = load(configModule, mocks).createLegacyGuiConfig(alias); f.cfg.saveManualPiPath('/first'); assert.equal(aliasCfg.loadManualPiPath(), '/first')
  })
  await check('atomic writes intentionally replace a config-file symlink, leaving its target unchanged', () => {
    if (process.platform === 'win32') return
    const f = fixture(), target = path.join(tmp, 'dotfile-target.json'); fs.mkdirSync(f.directory)
    fs.writeFileSync(target, JSON.stringify({ pinned: ['/a'], future: true })); fs.symlinkSync(target, f.file)
    f.cfg.togglePinned('/b')
    assert.equal(fs.lstatSync(f.file).isSymbolicLink(), false)
    assert.deepEqual(f.read(), { pinned: ['/a', '/b'], future: true })
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { pinned: ['/a'], future: true })
  })
  await check('caller serialization reentry occurs before read-modify-write, and invalid/cyclic input does not poison locks', () => {
    const f = fixture(); f.seed({ unknown: true })
    f.cfg.saveLayout({ toJSON() { f.cfg.togglePinned('during snapshot'); return { viewMode: 'recent' } } })
    assert.deepEqual(f.read().pinned, ['during snapshot']); assert.equal(f.read().layout.viewMode, 'recent')
    const circular = {}; circular.self = circular
    for (const invalid of [null, [], 3, circular]) assert.throws(() => f.cfg.saveLayout(invalid))
    f.cfg.saveManualPiPath('/still-writable'); assert.equal(f.read().unknown, true)
  })
  await check('async transaction callbacks are rejected before commit, including their later rejection', async () => {
    const f = fixture(); f.seed({ original: true })
    const { updateJsonObject } = load(atomicModule)
    assert.throws(() => updateJsonObject(f.file, async data => { data.bad = true; throw Error('private async failure') }), /must be synchronous/)
    await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(f.read(), { original: true })
    f.cfg.togglePinned('after'); assert.deepEqual(f.read().pinned, ['after'])
  })
  await check('invalid input and failed or async legacy recovery updates do not create backups or rewrite the source', async () => {
    const f = fixture(), { updateJsonObject } = load(atomicModule); f.seed('{PRIVATE_ORIGINAL')
    withWarnings(messages => {
      assert.throws(() => f.cfg.saveLayout(null), /Invalid layout/)
      assert.throws(() => f.cfg.saveManualNodePath({}), /Invalid Node/)
      assert.throws(() => updateJsonObject(f.file, () => { throw Error('bad updater') }, { recoverCorrupt: true }), /bad updater/)
      assert.throws(() => updateJsonObject(f.file, async data => { data.partial = true; throw Error('private async failure') }, { recoverCorrupt: true }), /must be synchronous/)
      assert.deepEqual(messages, []); assert.deepEqual(backupFiles(f), [])
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fs.readFileSync(f.file, 'utf8'), '{PRIVATE_ORIGINAL'); assert.deepEqual(fs.readdirSync(f.directory), ['spi-config.json'])
  })
  await check('native launcher construction is passive; only explicit find/read/save calls touch its config and probes', async () => {
    const calls = [], { createPiLauncher } = load(launcherModule, { './discovery': { discoverPi: async manual => { calls.push(['discover', manual]); return '/resolved' } }, './invocation': { validateNodePath: value => { calls.push(['validate', value]); if (value !== '/valid-node') throw Error('invalid executable'); return value } } })
    const launcher = createPiLauncher({ loadManualPiPath() { calls.push(['load-pi']); return '/manual' }, loadManualNodePath() { calls.push(['load-node']); return null }, saveManualNodePath(value) { calls.push(['save-node', value]) } })
    assert.deepEqual(calls, []); assert.equal(await launcher.findPi(), '/resolved'); assert.equal(launcher.loadManualNodePath(), null)
    assert.deepEqual(calls.slice(0, 3), [['load-pi'], ['discover', '/manual'], ['load-node']]); calls.length = 0
    for (const value of [{}, 12]) assert.throws(() => launcher.saveManualNodePath(value), /Invalid Node/)
    assert.deepEqual(calls, []); assert.throws(() => launcher.saveManualNodePath('/bad'), /invalid executable/)
    assert.deepEqual(calls, [['validate', '/bad']]); calls.length = 0
    launcher.saveManualNodePath('/valid-node'); launcher.saveManualNodePath(null); launcher.saveManualNodePath('')
    assert.deepEqual(calls, [['validate', '/valid-node'], ['save-node', '/valid-node'], ['save-node', null], ['save-node', null]])
  })
  await check('native validation precedes a fresh config transaction, preserving changes made during validation', () => {
    const f = fixture(); f.seed({ future: { keep: true } })
    const { createPiLauncher } = load(launcherModule, { './discovery': { discoverPi() { throw Error('must not discover') } }, './invocation': { validateNodePath(value) { f.cfg.togglePinned('during validation'); return value } } })
    createPiLauncher(f.cfg).saveManualNodePath('/validated')
    assert.deepEqual(f.read(), { future: { keep: true }, pinned: ['during validation'], nodePath: '/validated' })
    assert.equal(fs.existsSync(path.join(f.directory, 'spi-agent-state.json')), false)
  })
  // Standard launcher settings and failures are exercised by the Agent GUI launcher smoke.
} finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  completed = true; console.log('RESULT PASS', checks, 'legacy GUI configuration/launcher checks')
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
