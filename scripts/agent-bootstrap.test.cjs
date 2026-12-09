// Prepared bootstrap/state bridge: real temporary files, production importer/store/registry. No HOME, Pi, Electron or network.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), esbuild = require('esbuild')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-bootstrap-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
const { createAgentBootstrap } = load('src/main/config/agentBootstrap.ts')
const { createAgentStateStore } = load('src/main/config/agentStateStore.ts')
const { createLegacyAgentImport } = load('src/main/config/legacyAgentImport.ts')
const { createAgentRemoteMetadata, createAgentRemoteForget } = load('src/main/config/agentRemoteMetadata.ts')
const { registerAgentStateApi } = load('src/main/agents/agentStateApi.ts')
const { ApiRegistry } = load('src/main/api/registry.ts')
const shared = load('src/shared/agent/bootstrap.ts')

const LOCAL = { kind: 'local' }, HOST_A = '0a1b-2c3d-4e5f-6071', HOST_B = '8899-aabb-ccdd-eeff'
const remote = hostId => ({ kind: 'remote', hostId })
const ref = locator => ({ agentBackendId: 'pi', profileId: 'default', locator })
const tab = (cwd, locator) => ({ agentBackendId: 'pi', profileId: 'default', cwd, ...(locator ? { reference: ref(locator) } : {}) })
const goodGui = () => ({ piPath: 'PRIVATE_PI', pinned: ['/history/a'], layout: { viewMode: 'recent', sessions: [{ cwd: '/work/a', sessionPath: '/history/a' }, { cwd: '/work/b', sessionPath: '/history/b' }, { cwd: '/work/new' }] } })
const record = (id, patch = {}) => ({ id, name: 'Synthetic', hostKey: 'SYNTHETIC_KEY', address: { kind: 'loopback', port: 1 }, pairedAt: 1, ...patch })
const target = (sessionId = 's1') => ({ sessionId, generation: 1 })
let checks = 0, profiles = 0, completed = false
process.once('beforeExit', () => { if (!completed) { console.error('FAIL agent bootstrap suite did not reach its completion marker'); process.exitCode = 1 } })

function fixture(options = {}) {
  const directory = path.join(tmp, 'profile-' + ++profiles)
  const file = path.join(directory, 'spi-agent-state.json'), gui = path.join(directory, 'spi-config.json'), hosts = path.join(directory, 'spi-remote-hosts.json')
  const store = createAgentStateStore(directory), importer = createLegacyAgentImport(directory)
  const calls = [], paired = new Set([HOST_A, HOST_B]), faults = {}
  let ids = 0
  const bootstrap = createAgentBootstrap(directory, {
    isPairedHost: hostId => paired.has(hostId), id: () => 'id-' + ++ids,
    store: { ...store, saveLayout(...args) { if (faults.save) throw Error('SECRET_PATH write failure'); return store.saveLayout(...args) } },
    importer: { ...importer, importOnce(value) { calls.push(value); if (faults.import) throw Error('SECRET_PATH import failure'); return importer.importOnce(value) } },
    ...options
  })
  const write = (name, value) => { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(name, typeof value === 'string' ? value : JSON.stringify(value)) }
  return { directory, file, gui, hosts, store, bootstrap, calls, paired, faults, write,
    read: (name = file) => JSON.parse(fs.readFileSync(name, 'utf8')), bytes: (name = file) => fs.readFileSync(name, 'utf8'),
    layout: () => store.read().state.local.layout }
}
/** Drive one scope to ready; `fail` lists cwd values whose restore is reported unavailable. */
async function ready(f, owner = 'w1', host = LOCAL, fail = []) {
  await f.bootstrap.prepare()
  const begun = f.bootstrap.beginRestore(owner, host)
  assert.equal(begun.status, 'granted')
  for (const item of begun.items.filter(item => item.status === 'pending')) {
    assert.equal(f.bootstrap.claimRestore(owner, host, begun.lease, item.itemId).status, 'claimed')
    const outcome = fail.includes(item.entry.cwd) ? { status: 'unavailable', code: 'unavailable' } : { status: 'restored', target: target(item.itemId) }
    assert.deepEqual(f.bootstrap.reportRestore(owner, host, begun.lease, item.itemId, outcome), { status: 'recorded' })
  }
  assert.deepEqual(f.bootstrap.completeRestore(owner, host, begun.lease), { status: 'ready' })
  return autosave(f, owner, host)
}
function autosave(f, owner = 'w1', host = LOCAL) {
  const view = f.bootstrap.view(owner, host)
  assert.equal(view.phase, 'ready')
  const granted = f.bootstrap.acquireAutosave(owner, host, view.version)
  assert.equal(granted.status, 'granted')
  return { lease: granted.lease, version: granted.version, view }
}
const save = (f, auto, layout, owner = 'w1', host = LOCAL) => f.bootstrap.saveLayout(owner, host, auto.lease, auto.version, layout)

function bridge(f) {
  const api = new ApiRegistry(), events = [], dead = new Set()
  const bindings = { 'local:1': LOCAL, 'local:2': LOCAL, 'local:3': remote(HOST_A) }
  const registration = registerAgentStateApi({
    api, bootstrap: f.bootstrap,
    requireLocal: caller => { if (caller.kind !== 'local' || !caller.mainFrame || dead.has(caller.owner)) throw Error('SECRET_PATH closed window') },
    windowHost: caller => bindings[caller.owner],
    emitLocal: (caller, channel) => events.push([caller.owner, channel])
  })
  const caller = (owner, mainFrame = true) => ({ kind: 'local', owner, sender: {}, mainFrame })
  const call = (owner, method, ...args) => api.invoke(shared.AGENT_STATE_CHANNELS[method], caller(owner), args)
  return { api, events, dead, registration, caller, call }
}
async function check(name, run) { await run(); checks++; console.log('PASS', name) }

async function main() { try {
  await check('creation is passive; the prepared graph has no Electron/Pi/legacy writer and production does not import it', () => {
    const f = fixture()
    assert.equal(fs.existsSync(f.directory), false)
    assert.deepEqual(f.calls, [])
    const entries = ['src/main/agents/agentStateApi.ts', 'src/main/config/agentRemoteMetadata.ts']
    const built = esbuild.buildSync({ absWorkingDir: root, entryPoints: entries, bundle: true, platform: 'node', format: 'cjs', write: false, outdir: path.join(tmp, 'unused'), metafile: true })
    assert.ok(Object.keys(built.metafile.inputs).every(name => !/\/pi\/|\/backends\/|legacyGuiConfig|clientService|node_modules\/electron/.test(name)))
    const production = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/index.ts'], bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false, metafile: true })
    // M3 C cutover: the production graph now links the new state/bootstrap/workspace ports. The original
    // protection stays, inverted: they must arrive linked, and the state ports themselves must still be
    // reachable without Electron, a Pi backend or a legacy writer.
    const linked = Object.keys(production.metafile.inputs)
    assert.ok(linked.some(name => /agentBootstrap/.test(name)), 'production must link the new bootstrap coordinator')
    assert.ok(linked.some(name => /agentStateApi/.test(name)), 'production must link the local-only state bridge')
    assert.ok(linked.some(name => /legacyGuiConfig/.test(name)) && linked.some(name => /clientService/.test(name)), 'their production owners stay linked')
    const ports = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/agents/agentStateApi.ts', 'src/main/config/agentBootstrap.ts'], bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false, outdir: path.join(tmp, 'ports'), metafile: true })
    assert.ok(Object.keys(ports.metafile.inputs).every(name => !/node_modules\/electron|\/backends\/|legacyGuiConfig|clientService/.test(name)), 'the state ports themselves stay free of Electron/Pi/legacy/remote')
  })

  await check('every agent-state channel is local only, strict, and accepts no caller host ID', async () => {
    const f = fixture(), b = bridge(f), channels = Object.values(shared.AGENT_STATE_CHANNELS)
    assert.deepEqual([...b.api.invokeChannels].sort(), [...channels].sort())
    for (const channel of channels) assert.throws(() => b.api.invoke(channel, { kind: 'remote', owner: 'remote:d', deviceId: 'd' }, []), /Unavailable operation/)
    assert.deepEqual(await b.api.invoke(channels[0], b.caller('local:1', false), []), { ok: false, error: { code: 'unavailable' } })
    const bad = [['get', { hostId: HOST_B }], ['beginRestore', { hostId: HOST_B }], ['saveLayout', { lease: 'x', version: 1, layout: {}, hostId: HOST_B }], ['skipSources', { decisionId: 1, sources: [] }],
      ['reportRestore', { lease: 'x', itemId: 'y', outcome: { status: 'restored', target: { sessionId: 's', generation: 1 }, extra: 1 } }], ['reportRestore', { lease: 'x', itemId: 'y', outcome: { status: 'unavailable', code: 'SECRET' } }]]
    for (const [method, request] of bad) assert.deepEqual(await b.call('local:1', method, request), { ok: false, error: { code: 'invalid-request' } }, method)
    assert.deepEqual(await b.call('local:1', 'get', undefined, 'extra'), { ok: false, error: { code: 'invalid-request' } })
    assert.equal(fs.existsSync(f.file), false)
  })

  await check('early restore/autosave is refused without starting initialization, and is never replayed', async () => {
    const f = fixture(), b = bridge(f); f.write(f.gui, goodGui())
    assert.deepEqual((await b.call('local:1', 'saveLayout', { lease: 'early', version: 1, layout: { sessions: [] } })).value, { status: 'rejected', reason: 'not-ready' })
    assert.deepEqual((await b.call('local:1', 'beginRestore')).value, { status: 'refused', reason: 'not-ready' })
    assert.equal(f.bootstrap.view('local:1', LOCAL).phase, 'checking')
    assert.equal(fs.existsSync(f.file), false); assert.deepEqual(f.calls, [])
    assert.equal((await b.call('local:1', 'get')).value.phase, 'initialized')
    assert.equal(f.layout().sessions.length, 3)
  })

  await check('concurrent windows and remounts share one import; scopes see only their own layout', async () => {
    const f = fixture(), b = bridge(f); f.write(f.gui, goodGui())
    f.write(f.hosts, { version: 1, hosts: [record(HOST_A)], layouts: { [HOST_A]: { selectedDir: '/a-only' }, [HOST_B]: { selectedDir: '/b-only' } } })
    const views = await Promise.all(['local:1', 'local:1', 'local:2', 'local:3'].map(owner => b.call(owner, 'get')))
    assert.deepEqual(views.map(view => view.value.phase), ['initialized', 'initialized', 'initialized', 'initialized'])
    assert.equal(f.calls.length, 1)
    assert.equal(fs.readdirSync(f.directory).filter(name => name.startsWith('spi-agent-state.legacy-')).length, 1)
    assert.deepEqual(views[3].value.layout, { selectedDir: '/a-only' }); assert.equal(views[3].value.scope, 'remote')
    assert.ok(!JSON.stringify(views[3].value).includes('/b-only') && !JSON.stringify(views[3].value).includes('/work/a'))
    assert.ok(!JSON.stringify(views).includes('PRIVATE_PI') && !JSON.stringify(views).includes('SYNTHETIC_KEY') && !JSON.stringify(views).includes(HOST_B))
    await b.call('local:2', 'get'); assert.equal(f.calls.length, 1)
  })

  await check('bad sources are listed completely; only a current local decision skips, and a partial choice is not remembered', async () => {
    const f = fixture(), b = bridge(f); f.write(f.gui, '{ broken'); f.write(f.hosts, '{ broken')
    const first = (await b.call('local:1', 'get')).value
    assert.equal(first.phase, 'needs-user-decision'); assert.equal(first.canDecide, true)
    assert.deepEqual(first.problems, [{ source: 'gui', status: 'invalid' }, { source: 'remote', status: 'invalid' }])
    assert.equal((await b.call('local:2', 'get')).value.decisionId, first.decisionId); assert.equal(f.calls.length, 1)
    const other = (await b.call('local:3', 'get')).value
    assert.equal(other.canDecide, false)
    assert.deepEqual((await b.call('local:3', 'skipSources', { decisionId: first.decisionId, sources: ['gui', 'remote'] })).value, { status: 'rejected', reason: 'not-permitted' })
    assert.equal(fs.existsSync(f.file), false); assert.equal((await b.call('local:1', 'beginRestore')).value.status, 'refused')
    const partial = (await b.call('local:1', 'skipSources', { decisionId: first.decisionId, sources: ['gui'] })).value
    assert.equal(partial.view.phase, 'needs-user-decision'); assert.notEqual(partial.view.decisionId, first.decisionId); assert.equal(fs.existsSync(f.file), false)
    assert.deepEqual(partial.view.problems, first.problems, 'a partial choice still lists every bad source')
    assert.deepEqual(f.calls, [undefined, { skip: ['gui'] }, undefined])
    assert.deepEqual((await b.call('local:2', 'skipSources', { decisionId: first.decisionId, sources: ['gui', 'remote'] })).value, { status: 'rejected', reason: 'stale-decision' })
    await b.call('local:1', 'retry'); assert.equal(f.calls.at(-1), undefined)
    const current = (await b.call('local:1', 'get')).value
    const done = (await b.call('local:1', 'skipSources', { decisionId: current.decisionId, sources: ['gui', 'remote'] })).value
    assert.equal(done.view.phase, 'initialized')
    assert.ok(done.view.notices.some(notice => notice.code === 'legacy-sources-skipped'))
    assert.ok(done.view.notices.some(notice => notice.code === 'legacy-source-invalid'))
    assert.equal(f.bytes(f.gui), '{ broken')
    const before = f.bytes()
    await b.call('local:1', 'dismissNotice', { source: 'gui' })
    const after = (await b.call('local:1', 'dismissNotice', { source: 'remote' })).value
    assert.deepEqual(after.notices, []); assert.equal(f.bytes(), before)
  })

  await check('a source that recovered before the answer is imported, not discarded', async () => {
    const f = fixture(); f.write(f.gui, '{ broken'); await f.bootstrap.prepare()
    const view = f.bootstrap.view('w1', LOCAL); assert.equal(view.phase, 'needs-user-decision')
    assert.deepEqual(await f.bootstrap.skipSources('w1', LOCAL, view.decisionId, ['remote']), { status: 'rejected', reason: 'invalid-selection' })
    f.write(f.gui, goodGui())
    const result = await f.bootstrap.skipSources('w1', LOCAL, view.decisionId, ['gui'])
    assert.equal(result.view.phase, 'initialized'); assert.equal(result.view.layout.sessions.length, 3)
    assert.ok(result.view.notices.some(notice => notice.code === 'legacy-skip-not-applicable'))
    assert.deepEqual(f.calls, [undefined, { skip: ['gui'] }, undefined])
  })

  await check('initialization failure blocks without native error text and retries only on request', async () => {
    const f = fixture(), b = bridge(f); f.faults.import = true
    const view = (await b.call('local:1', 'get')).value
    assert.equal(view.reason, 'initialization-failed'); assert.ok(!JSON.stringify(view).includes('SECRET'))
    f.faults.import = false
    assert.equal((await b.call('local:1', 'get')).value.phase, 'blocked'); assert.equal(f.calls.length, 1)
    assert.equal((await b.call('local:1', 'retry')).value.phase, 'initialized')
  })

  await check('damaged, newer and unmarked documents stay byte-identical and block restore, autosave and pins', async () => {
    for (const [bytes, reason] of [['{ broken', 'state-invalid'], ['{"schemaVersion":9}', 'state-unsupported-version'], ['{"schemaVersion":1,"local":{}}', 'state-initialization-required']]) {
      const f = fixture(); f.write(f.file, bytes); await f.bootstrap.prepare()
      assert.equal(f.bootstrap.view('w1', LOCAL).reason, reason)
      assert.deepEqual(f.bootstrap.beginRestore('w1', LOCAL), { status: 'refused', reason: 'state-unavailable' })
      assert.deepEqual(f.bootstrap.saveLayout('w1', LOCAL, 'x', 1, {}), { status: 'rejected', reason: 'state-unavailable' })
      assert.deepEqual(f.bootstrap.availability(), { ok: false, reason })
      assert.equal(f.bootstrap.pins.toggle(ref('/x')).status, 'unavailable')
      assert.deepEqual(f.bootstrap.removeReferences(LOCAL, [ref('/x')]), { status: 'pending', reason })
      await f.bootstrap.retry(); assert.equal(f.bytes(), bytes)
    }
  })

  await check('one window owns restore; items are claimed once even between two loops, and completion needs every result', async () => {
    const f = fixture(); f.write(f.gui, goodGui()); await f.bootstrap.prepare()
    const begun = f.bootstrap.beginRestore('w1', LOCAL)
    assert.equal(begun.items.length, 3)
    assert.deepEqual(f.bootstrap.beginRestore('w2', LOCAL), { status: 'held' })
    assert.equal(f.bootstrap.beginRestore('w1', LOCAL).lease, begun.lease)
    assert.equal(f.bootstrap.view('w2', LOCAL).held, false)
    const item = begun.items[0].itemId
    assert.deepEqual(f.bootstrap.claimRestore('w2', LOCAL, begun.lease, item), { status: 'refused', reason: 'stale-lease' })
    assert.equal(f.bootstrap.claimRestore('w1', LOCAL, begun.lease, item).status, 'claimed')
    assert.deepEqual(f.bootstrap.claimRestore('w1', LOCAL, begun.lease, item), { status: 'refused', reason: 'not-claimable' })
    assert.deepEqual(f.bootstrap.reportRestore('w1', LOCAL, begun.lease, begun.items[1].itemId, { status: 'restored', target: target() }), { status: 'refused', reason: 'not-claimable' })
    assert.deepEqual(f.bootstrap.completeRestore('w1', LOCAL, begun.lease), { status: 'refused', reason: 'incomplete' })
    assert.deepEqual(f.bootstrap.acquireAutosave('w1', LOCAL, f.bootstrap.view('w1', LOCAL).version), { status: 'rejected', reason: 'not-ready' })
    assert.deepEqual(f.bootstrap.saveLayout('w1', LOCAL, begun.lease, 1, { sessions: [] }), { status: 'rejected', reason: 'not-ready' })
    assert.equal(f.layout().sessions.length, 3)
  })

  await check('a released restorer leaves local progress; reported tabs are not opened twice', async () => {
    const f = fixture(); f.write(f.gui, goodGui()); await f.bootstrap.prepare()
    const first = f.bootstrap.beginRestore('w1', LOCAL), [a, b] = first.items
    f.bootstrap.claimRestore('w1', LOCAL, first.lease, a.itemId); f.bootstrap.reportRestore('w1', LOCAL, first.lease, a.itemId, { status: 'restored', target: target('live') })
    f.bootstrap.claimRestore('w1', LOCAL, first.lease, b.itemId); f.bootstrap.release('w1')
    const next = f.bootstrap.beginRestore('w2', LOCAL)
    assert.notEqual(next.lease, first.lease)
    assert.deepEqual(next.items.map(item => [item.itemId, item.status, item.busy]), first.items.map((item, i) => [item.itemId, i ? 'pending' : 'restored', false]))
    assert.deepEqual(next.items[0].target, target('live'))
    assert.deepEqual(f.bootstrap.claimRestore('w2', LOCAL, next.lease, a.itemId), { status: 'refused', reason: 'not-claimable' })
    assert.deepEqual(f.bootstrap.reportRestore('w1', LOCAL, first.lease, b.itemId, { status: 'restored', target: target() }), { status: 'refused', reason: 'stale-lease' })
  })

  await check('a ready local scope is never restored again; stale snapshots are dropped and need a fresh read', async () => {
    const f = fixture(); f.write(f.gui, goodGui())
    const one = await ready(f), two = autosave(f, 'w2')
    assert.deepEqual(f.bootstrap.beginRestore('w2', LOCAL), { status: 'ready' })
    const saved = save(f, one, { viewMode: 'dir', sessions: [tab('/work/a', '/history/a')] })
    assert.equal(saved.status, 'saved')
    const disk = f.bytes()
    assert.deepEqual(save(f, two, { sessions: [] }, 'w2'), { status: 'rejected', reason: 'stale-version' })
    assert.deepEqual(save(f, { ...two, version: saved.version }, { sessions: [] }, 'w2'), { status: 'rejected', reason: 'stale-lease' })
    assert.deepEqual(save(f, one, { sessions: [] }), { status: 'rejected', reason: 'stale-version' })
    assert.deepEqual(f.bootstrap.acquireAutosave('w2', LOCAL, two.version), { status: 'rejected', reason: 'stale-version' })
    assert.equal(f.bytes(), disk)
    f.bootstrap.release('w1'); assert.equal(f.bootstrap.view('w3', LOCAL).phase, 'ready')
    assert.deepEqual(save(f, { lease: one.lease, version: saved.version }, { sessions: [] }), { status: 'rejected', reason: 'stale-lease' })
    assert.equal(f.bytes(), disk)
  })

  await check('failed saved tabs survive empty autosaves, keep position through placeholders and go only by explicit discard', async () => {
    const f = fixture(); f.write(f.gui, goodGui())
    let auto = await ready(f, 'w1', LOCAL, ['/work/b', '/work/new'])
    const [b, fresh] = auto.view.items.filter(item => item.status === 'unavailable')
    const apply = layout => { const result = save(f, auto, layout); assert.equal(result.status, 'saved'); auto = { lease: auto.lease, version: result.version } }
    apply({ sessions: [] }); assert.deepEqual(f.layout().sessions, [tab('/work/b', '/history/b'), tab('/work/new')])
    apply({}); assert.equal(f.layout().sessions.length, 2)
    apply({ sessions: [{ unavailableItemId: fresh.itemId }, tab('/work/c'), { unavailableItemId: b.itemId }] })
    assert.deepEqual(f.layout().sessions, [tab('/work/new'), tab('/work/c'), tab('/work/b', '/history/b')])
    apply({ sessions: [tab('/work/b', '/history/b')] })
    assert.deepEqual(f.layout().sessions, [tab('/work/b', '/history/b'), tab('/work/new')], 'a saved reference is not duplicated')
    apply({ sessions: [] }); assert.deepEqual(f.layout().sessions.map(item => item.cwd).sort(), ['/work/b', '/work/new'])
    for (const sessions of [[{ unavailableItemId: 'nope' }], [{ unavailableItemId: b.itemId }, { unavailableItemId: b.itemId }], [{ ...tab('/x'), extra: 1 }]]) assert.throws(() => save(f, auto, { sessions }), { code: 'invalid-request' })
    assert.throws(() => save(f, auto, { hostId: HOST_A }), { code: 'invalid-request' })
    const dropped = f.bootstrap.discardUnavailable('w1', LOCAL, auto.lease, auto.version, fresh.itemId)
    assert.equal(dropped.status, 'saved'); auto.version = dropped.version
    assert.deepEqual(f.layout().sessions, [tab('/work/b', '/history/b')])
    apply({ sessions: [] }); assert.deepEqual(f.layout().sessions, [tab('/work/b', '/history/b')])
  })

  await check('discarding a hidden duplicate leaves the live tab that saves the same reference', async () => {
    const f = fixture(); f.write(f.gui, goodGui())
    const auto = await ready(f, 'w1', LOCAL, ['/work/b'])
    const failed = auto.view.items.find(item => item.status === 'unavailable')
    const saved = save(f, auto, { sessions: [tab('/work/b', '/history/b')] })
    assert.equal(f.bootstrap.discardUnavailable('w1', LOCAL, auto.lease, saved.version, failed.itemId).status, 'saved')
    assert.deepEqual(f.layout().sessions, [tab('/work/b', '/history/b')])
  })

  await check('explicit retry is claimed once, invalidates older snapshots and releases protection only on success', async () => {
    const f = fixture(); f.write(f.gui, goodGui())
    const one = await ready(f, 'w1', LOCAL, ['/work/b']), two = autosave(f, 'w2')
    const failed = one.view.items.find(item => item.status === 'unavailable')
    assert.equal(f.bootstrap.claimRestore('w1', LOCAL, one.lease, failed.itemId).status, 'claimed')
    assert.deepEqual(f.bootstrap.claimRestore('w2', LOCAL, two.lease, failed.itemId), { status: 'refused', reason: 'not-claimable' })
    assert.deepEqual(f.bootstrap.discardUnavailable('w2', LOCAL, two.lease, two.version, failed.itemId), { status: 'rejected', reason: 'not-claimable' })
    f.bootstrap.reportRestore('w1', LOCAL, one.lease, failed.itemId, { status: 'restored', target: target('retried') })
    assert.deepEqual(save(f, two, { sessions: [] }, 'w2'), { status: 'rejected', reason: 'stale-version' })
    assert.equal(save(f, autosave(f), { sessions: [] }).status, 'saved')
    assert.deepEqual(f.layout().sessions, [])
  })

  await check('write failures are reported once and not queued', async () => {
    const f = fixture(); f.write(f.gui, goodGui()); const auto = await ready(f), before = f.bytes()
    f.faults.save = true
    assert.deepEqual(save(f, auto, { sessions: [] }), { status: 'rejected', reason: 'write-failed' })
    f.faults.save = false
    await new Promise(resolve => setImmediate(resolve)); assert.equal(f.bytes(), before)
  })

  await check('damage after initialization kills leases; repair needs a new transaction without reopening live tabs', async () => {
    const f = fixture(); f.write(f.gui, goodGui()); const auto = await ready(f), good = f.bytes()
    f.write(f.file, '{ broken')
    assert.deepEqual(save(f, auto, { sessions: [] }), { status: 'rejected', reason: 'state-unavailable' })
    assert.equal(f.bytes(), '{ broken'); assert.equal(f.bootstrap.view('w1', LOCAL).reason, 'state-invalid')
    const repaired = JSON.parse(good); repaired.local.layout.sessions.push(tab('/work/added', '/history/added'))
    f.write(f.file, repaired); await f.bootstrap.retry()
    assert.equal(f.bootstrap.view('w1', LOCAL).phase, 'initialized')
    assert.deepEqual(save(f, auto, { sessions: [] }), { status: 'rejected', reason: 'not-ready' })
    const again = f.bootstrap.beginRestore('w1', LOCAL)
    assert.deepEqual(again.items.map(item => item.status), ['restored', 'restored', 'restored', 'pending'])
  })

  await check('a deleted document is not recreated until retry; re-import keeps outcomes and creates no new writer', async () => {
    const f = fixture(); f.write(f.gui, goodGui()); const auto = await ready(f)
    // The user keeps only the first tab: another referenced tab and the one without a reference are closed.
    const saved = save(f, auto, { sessions: [tab('/work/a', '/history/a')] })
    assert.equal(saved.status, 'saved')
    fs.rmSync(f.file)
    assert.deepEqual(save(f, { ...auto, version: saved.version }, { sessions: [] }), { status: 'rejected', reason: 'state-unavailable' })
    assert.equal(fs.existsSync(f.file), false)
    await f.bootstrap.retry()
    const again = f.bootstrap.beginRestore('w1', LOCAL)
    assert.deepEqual(again.items.map(item => [item.entry.cwd, item.status]), [['/work/a', 'restored'], ['/work/b', 'pending'], ['/work/new', 'unavailable']])
  })

  await check('a block during restore never reopens a claimed tab without a reference', async () => {
    const f = fixture(); f.write(f.gui, goodGui()); await f.bootstrap.prepare()
    const begun = f.bootstrap.beginRestore('w1', LOCAL), good = f.bytes()
    const [a, , fresh] = begun.items
    for (const item of [a, fresh]) assert.equal(f.bootstrap.claimRestore('w1', LOCAL, begun.lease, item.itemId).status, 'claimed')
    f.write(f.file, '{ broken')
    assert.deepEqual(f.bootstrap.reportRestore('w1', LOCAL, begun.lease, fresh.itemId, { status: 'restored', target: target() }), { status: 'refused', reason: 'state-unavailable' })
    f.write(f.file, good); await f.bootstrap.retry()
    assert.deepEqual(f.bootstrap.reportRestore('w1', LOCAL, begun.lease, fresh.itemId, { status: 'restored', target: target() }), { status: 'refused', reason: 'stale-lease' })
    const next = f.bootstrap.beginRestore('w1', LOCAL)
    assert.deepEqual(next.items.map(item => [item.status, item.code, item.busy]), [['pending', undefined, false], ['pending', undefined, false], ['unavailable', 'delivery-uncertain', false]])
  })

  await check('closing the last remote window mid-restore keeps one transaction; late async work cannot duplicate writers', async () => {
    const f = fixture(), host = remote(HOST_A); await f.bootstrap.prepare()
    f.store.saveLayout(host, { sessions: [tab('/r/done'), tab('/r/claimed'), tab('/r/waiting'), tab('/r/claimed-ref', '/h/1'), tab('/r/waiting-ref', '/h/2')] })
    const disk = f.bytes(), opened = []
    const first = f.bootstrap.beginRestore('ra', host)
    const [done, claimed, waiting, claimedRef] = first.items
    /** A renderer restore step whose host open resolves only when the test says so. */
    function start(owner, lease, item) {
      assert.equal(f.bootstrap.claimRestore(owner, host, lease, item.itemId).status, 'claimed')
      opened.push(item.entry.cwd)
      let finish
      const gate = new Promise(resolve => { finish = resolve })
      return { finish, result: gate.then(() => f.bootstrap.reportRestore(owner, host, lease, item.itemId, { status: 'restored', target: target(item.itemId) })) }
    }
    const completedOpen = start('ra', first.lease, done); completedOpen.finish()
    assert.deepEqual(await completedOpen.result, { status: 'recorded' })
    const late = [start('ra', first.lease, claimed), start('ra', first.lease, claimedRef)]
    f.bootstrap.release('ra')
    assert.equal(f.bootstrap.view('ra2', host).phase, 'initialized')
    const second = f.bootstrap.beginRestore('ra2', host)
    assert.deepEqual(second.items.map(item => item.itemId), first.items.map(item => item.itemId))
    assert.deepEqual(second.items.map(item => [item.status, item.code, item.busy]), [
      ['restored', undefined, false], ['unavailable', 'delivery-uncertain', false], ['unavailable', 'unavailable', false], ['pending', undefined, false], ['pending', undefined, false]])
    for (const step of late) { step.finish(); assert.deepEqual(await step.result, { status: 'refused', reason: 'stale-lease' }) }
    assert.deepEqual(f.bootstrap.claimRestore('ra', host, first.lease, waiting.itemId), { status: 'refused', reason: 'stale-lease' })
    assert.deepEqual(f.bootstrap.completeRestore('ra', host, first.lease), { status: 'refused', reason: 'stale-lease' })
    for (const item of second.items.filter(item => item.status === 'pending')) {
      const step = start('ra2', second.lease, item); step.finish(); assert.deepEqual(await step.result, { status: 'recorded' })
    }
    // The only reference opened twice is the abandoned one, which the host's open-or-attach converges.
    assert.deepEqual(opened, ['/r/done', '/r/claimed', '/r/claimed-ref', '/r/claimed-ref', '/r/waiting-ref'])
    assert.deepEqual(f.bootstrap.completeRestore('ra2', host, second.lease), { status: 'ready' })
    assert.equal(f.bytes(), disk)

    // Explicit retry interrupted by closing the last window again.
    const auto = autosave(f, 'ra2', host)
    assert.equal(f.bootstrap.claimRestore('ra2', host, auto.lease, waiting.itemId).status, 'claimed')
    f.bootstrap.release('ra2')
    const reopened = f.bootstrap.view('ra3', host)
    assert.equal(reopened.phase, 'ready')
    assert.deepEqual(reopened.items.map(item => [item.status, item.code, item.busy]), [
      ['restored', undefined, false], ['unavailable', 'delivery-uncertain', false], ['unavailable', 'delivery-uncertain', false], ['restored', undefined, false], ['restored', undefined, false]])
    assert.deepEqual(f.bootstrap.beginRestore('ra3', host), { status: 'ready' })
    assert.deepEqual(f.bootstrap.reportRestore('ra2', host, auto.lease, waiting.itemId, { status: 'restored', target: target() }), { status: 'refused', reason: 'stale-lease' })
    assert.deepEqual(save(f, auto, { sessions: [] }, 'ra2', host), { status: 'rejected', reason: 'stale-lease' })
    assert.equal(f.bytes(), disk)
    assert.equal(save(f, autosave(f, 'ra3', host), { sessions: [] }, 'ra3', host).status, 'saved')
    assert.deepEqual(f.store.read().state.remote[HOST_A].layout.sessions, [tab('/r/claimed'), tab('/r/waiting')])

    // Only an explicit forget starts over.
    f.bootstrap.dropHost(HOST_A)
    assert.equal(f.bootstrap.view('ra4', host).phase, 'initialized')
    assert.deepEqual(f.bootstrap.beginRestore('ra4', host).items.map(item => item.status), ['pending', 'pending'])
  })

  await check('a state block during a remote restore leaves no tab without a reference to be opened automatically', async () => {
    const f = fixture(), host = remote(HOST_A); await f.bootstrap.prepare()
    f.store.saveLayout(host, { sessions: [tab('/r/new'), tab('/r/ref', '/h/1')] })
    f.bootstrap.beginRestore('ra', host); const good = f.bytes()
    f.write(f.file, '{ broken'); assert.equal(f.bootstrap.view('ra', host).phase, 'blocked')
    f.write(f.file, good); await f.bootstrap.retry()
    assert.deepEqual(f.bootstrap.beginRestore('ra', host).items.map(item => item.status), ['unavailable', 'pending'])
  })

  await check('remote hosts restore and save independently; a reopened host window stays ready; unpaired hosts cannot write', async () => {
    const f = fixture(); await f.bootstrap.prepare()
    f.store.saveLayout(remote(HOST_A), { sessions: [tab('C:\\work', 'C:\\history')] })
    const local = await ready(f), a = await ready(f, 'ra', remote(HOST_A), ['C:\\work']), b = await ready(f, 'rb', remote(HOST_B))
    assert.equal(save(f, b, { selectedDir: '/b' }, 'rb', remote(HOST_B)).status, 'saved')
    assert.equal(save(f, a, { sessions: [] }, 'ra', remote(HOST_A)).status, 'saved')
    assert.equal(save(f, local, { viewMode: 'dir' }).status, 'saved')
    assert.equal(f.store.read().state.remote[HOST_A].layout.sessions.length, 1)
    assert.deepEqual(f.store.read().state.local.layout, { viewMode: 'dir' })
    f.bootstrap.release('ra')
    assert.equal(f.bootstrap.view('ra2', remote(HOST_A)).phase, 'ready')
    assert.deepEqual(f.bootstrap.beginRestore('ra2', remote(HOST_A)), { status: 'ready' })
    const late = autosave(f, 'rb', remote(HOST_B)), before = f.bytes()
    f.paired.delete(HOST_B)
    assert.deepEqual(save(f, late, { sessions: [] }, 'rb', remote(HOST_B)), { status: 'rejected', reason: 'host-not-paired' })
    assert.equal(f.bootstrap.view('rb', remote(HOST_B)).reason, 'host-not-paired')
    assert.equal(f.bytes(), before)
  })

  await check('pins wait for local restore; history cleanup is atomic, scoped and invalidates older snapshots', async () => {
    const f = fixture(); f.write(f.gui, goodGui()); await f.bootstrap.prepare()
    assert.deepEqual(f.bootstrap.availability(), { ok: true })
    assert.deepEqual(f.bootstrap.pins.read(), { status: 'ok', pinned: [ref('/history/a')] })
    assert.deepEqual(f.bootstrap.pins.toggle(ref('/history/b')), { status: 'unavailable', reason: 'not-ready' })
    const auto = await ready(f, 'w1', LOCAL, ['/work/b'])
    assert.equal(f.bootstrap.pins.toggle(ref('/history/b')).pinned.length, 2)
    assert.deepEqual(f.bootstrap.removeReferences(LOCAL, [ref('/history/b')]), { status: 'complete', pinsChanged: true, layoutChanged: true })
    assert.deepEqual(save(f, auto, { sessions: [tab('/work/b', '/history/b')] }), { status: 'rejected', reason: 'stale-version' })
    assert.equal(save(f, autosave(f), { sessions: [] }).status, 'saved'); assert.deepEqual(f.layout().sessions, [])
  })

  await check('removeReferences keeps unknown keys, other entries and the other owners; a no-op does not write', () => {
    const f = fixture(); assert.throws(() => f.store.removeReferences(LOCAL, [ref('/a')]), /initialization required/i); assert.equal(fs.existsSync(f.file), false)
    createLegacyAgentImport(f.directory).importOnce()
    const kept = { ...tab('/keep', '/k'), future: 1 }, gone = tab('/gone', '/a'), other = { ...tab('/p', '/a'), profileId: 'other', reference: { ...ref('/a'), profileId: 'other' } }
    const layout = () => ({ futureLayout: true, sessions: [kept, gone, other, tab('/new')] })
    f.write(f.file, { ...f.read(), futureTop: 1, local: { futureLocal: 2, pinned: [{ ...ref('/a'), future: 3 }, { ...ref('/k'), future: 4 }], layout: layout() }, remote: { [HOST_A]: { futureHost: 5, layout: layout() }, [HOST_B]: { layout: layout() } } })
    const compact = f.bytes()
    assert.deepEqual(f.store.removeReferences(LOCAL, [ref('/missing')]), { pinsChanged: false, layoutChanged: false })
    assert.deepEqual(f.store.removeReferences(remote('constructor'), [ref('/a')]), { pinsChanged: false, layoutChanged: false })
    assert.throws(() => f.store.removeReferences(LOCAL, [{ ...ref('/a'), extra: 1 }]), /Invalid session references/)
    assert.equal(f.bytes(), compact)
    const before = f.read()
    assert.deepEqual(f.store.removeReferences(LOCAL, [ref('/a')]), { pinsChanged: true, layoutChanged: true })
    const local = f.read()
    assert.deepEqual(local.local, { futureLocal: 2, pinned: [{ ...ref('/k'), future: 4 }], layout: { futureLayout: true, sessions: [kept, other, tab('/new')] } })
    assert.deepEqual(local.remote, before.remote); assert.equal(local.futureTop, 1)
    assert.deepEqual(f.store.removeReferences(remote(HOST_A), [ref('/a')]), { pinsChanged: false, layoutChanged: true })
    const after = f.read()
    assert.deepEqual(after.local, local.local); assert.deepEqual(after.remote[HOST_B], before.remote[HOST_B])
    assert.deepEqual(after.remote[HOST_A], { futureHost: 5, layout: { futureLayout: true, sessions: [kept, other, tab('/new')] } })
  })

  await check('change signals follow scope; a window released during initialization regains nothing', async () => {
    const f = fixture(), b = bridge(f)
    const inFlight = b.call('local:2', 'get'), survivor = b.call('local:1', 'get')
    b.registration.release('local:2')
    assert.deepEqual(await inFlight, { ok: false, error: { code: 'unavailable' } })
    assert.equal((await survivor).value.phase, 'initialized')
    await b.call('local:3', 'get'); b.events.length = 0
    const begun = (await b.call('local:1', 'beginRestore')).value
    assert.deepEqual(b.events, [['local:1', shared.AGENT_STATE_CHANGED]])
    b.dead.add('local:1'); b.registration.release('local:1')
    assert.equal(begun.status, 'granted'); assert.equal((await b.call('local:2', 'beginRestore')).value.status, 'granted')
    b.registration.close()
    assert.deepEqual(await b.call('local:2', 'get'), { ok: false, error: { code: 'unavailable' } })
    assert.equal(f.bootstrap.beginRestore('direct', LOCAL).status, 'granted')
  })

  await check('pair, connect, rename and forget read the current disk and keep layouts absent or exact with unknown keys', async () => {
    for (const layouts of [undefined, {}, { [HOST_A]: { sessions: [{ cwd: '/old', sessionPath: '/h' }], future: 1 } }]) {
      const f = fixture(), metadata = createAgentRemoteMetadata(f.directory)
      assert.deepEqual(metadata.read(), { status: 'missing', hosts: [] }); assert.equal(metadata.remove(HOST_A), false); assert.equal(metadata.patch(HOST_A, { name: 'x' }), false)
      assert.equal(fs.existsSync(f.hosts), false)
      if (layouts !== undefined) f.write(f.hosts, { version: 1, hosts: [], layouts })
      metadata.pair(record(HOST_A))
      const edited = f.read(f.hosts); edited.futureTop = { keep: true }; edited.hosts[0].futureHost = 7; edited.hosts.push({ odd: true }); f.write(f.hosts, edited)
      metadata.pair(record(HOST_B)); metadata.pair(record(HOST_A, { pairedAt: 2 }))
      assert.equal(metadata.patch(HOST_A, { name: 'Renamed' }), true); assert.equal(metadata.patch(HOST_A, { address: { kind: 'loopback', port: 9 } }), true)
      let disk = f.read(f.hosts)
      assert.deepEqual(disk.hosts.find(host => host.id === HOST_A), { ...record(HOST_A, { pairedAt: 2, name: 'Renamed', address: { kind: 'loopback', port: 9 } }), futureHost: 7 })
      assert.equal(metadata.remove(HOST_A), true); assert.equal(metadata.patch(HOST_A, { name: 'late' }), false)
      disk = f.read(f.hosts)
      assert.deepEqual(disk.hosts, [{ odd: true }, record(HOST_B)]); assert.deepEqual(disk.futureTop, { keep: true })
      assert.equal(Object.hasOwn(disk, 'layouts'), layouts !== undefined); assert.deepEqual(disk.layouts, layouts)
    }
    for (const bytes of ['{ broken', '{"version":2,"hosts":[]}', '{"version":1,"hosts":{}}']) {
      const f = fixture(), metadata = createAgentRemoteMetadata(f.directory); f.write(f.hosts, bytes)
      for (const write of [() => metadata.pair(record(HOST_A)), () => metadata.patch(HOST_A, { name: 'x' }), () => metadata.remove(HOST_A)]) assert.throws(write)
      assert.equal(metadata.has(HOST_A), false); assert.equal(f.bytes(f.hosts), bytes)
    }
  })

  function forgetFixture() {
    const f = fixture(), metadata = createAgentRemoteMetadata(f.directory), closed = [], dropped = []
    metadata.pair(record(HOST_A)); metadata.pair(record(HOST_B))
    const control = {}
    const forget = createAgentRemoteForget({ metadata, state: f.store, closeHost: async id => { closed.push(id); if (control.fail) throw Error('close failed'); control.during?.() }, forgotten: id => { dropped.push(id); f.bootstrap.dropHost(id) } })
    return { f, metadata, forget, closed, dropped, control }
  }
  await check('forget removes pairing first and reports skipped cleanup without creating or changing unusable state', async () => {
    for (const [bytes, reason] of [[null, 'state-initialization-required'], ['{}', 'state-initialization-required'], ['{ broken', 'state-invalid'], ['{"schemaVersion":9}', 'state-unsupported-version']]) {
      const { f, metadata, forget } = forgetFixture(); if (bytes !== null) f.write(f.file, bytes)
      assert.deepEqual(await forget.forget(HOST_A), { status: 'forgotten', notices: [{ code: 'layout-cleanup-skipped', reason }] })
      assert.equal(metadata.has(HOST_A), false); assert.equal(metadata.has(HOST_B), true)
      assert.equal(bytes === null ? fs.existsSync(f.file) : f.bytes(), bytes === null ? false : bytes)
    }
  })

  await check('forget cleans only that host, is single flight, fails honestly and cleans later only on request', async () => {
    const { f, metadata, forget, closed, dropped, control } = forgetFixture()
    createLegacyAgentImport(f.directory).importOnce()
    f.store.saveLayout(remote(HOST_A), { viewMode: 'dir' }); f.store.saveLayout(remote(HOST_B), { viewMode: 'recent' })
    control.fail = true
    await assert.rejects(forget.forget(HOST_A), /close failed/); assert.equal(metadata.has(HOST_A), true); assert.deepEqual(dropped, [])
    assert.throws(() => forget.cleanupLayout(HOST_A), /still paired/)
    control.fail = false
    await assert.rejects(forget.forget('unknown'), /Unknown remote host/)
    closed.length = 0
    const one = forget.forget(HOST_A); assert.equal(forget.forget(HOST_A), one)
    assert.deepEqual(await one, { status: 'forgotten', notices: [] }); assert.deepEqual(closed, [HOST_A]); assert.deepEqual(dropped, [HOST_A])
    assert.deepEqual(Object.keys(f.store.read().state.remote), [HOST_B])
    // State damaged after the initial checks of an earlier session: pairing still goes, bytes stay.
    const good = f.bytes(); control.during = () => f.write(f.file, '{ later damage')
    assert.equal((await forget.forget(HOST_B)).notices[0].reason, 'state-invalid'); assert.equal(f.bytes(), '{ later damage')
    f.write(f.file, good); assert.equal(Object.keys(f.store.read().state.remote).length, 1)
    assert.deepEqual(forget.cleanupLayout(HOST_B), { status: 'forgotten', notices: [] }); assert.deepEqual(f.store.read().state.remote, {})
    assert.deepEqual(createLegacyAgentImport(f.directory).checkForChanges(), { status: 'ready', notices: [] }, 'pairing edits are not legacy layout changes')
  })

  await check('every code that main can send has Chinese source and English text', () => {
    const codes = ['state-invalid', 'state-unreadable', 'state-unsupported-version', 'state-initialization-required', 'initialization-failed', 'host-not-paired',
      'legacy-source-changed', 'legacy-source-missing', 'legacy-source-skipped-missing', 'legacy-source-invalid', 'legacy-source-unreadable', 'legacy-source-not-imported', 'legacy-sources-skipped', 'legacy-skip-not-applicable', 'layout-cleanup-skipped']
    for (const code of codes) { assert.match(shared.agentBootstrapText(code, 'zh'), /[\u4e00-\u9fff]/); assert.match(shared.agentBootstrapText(code, 'en'), /^[A-Z]/) }
  })
  completed = true
  console.log('RESULT PASS', checks, 'agent bootstrap checks')
} finally { fs.rmSync(tmp, { recursive: true, force: true }) } }
main().catch(error => { completed = true; console.error(error); process.exitCode = 1 })
