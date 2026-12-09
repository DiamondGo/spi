// Real RemoteClientService against a real loopback RemoteHostService and temporary files.
// No installed Pi, models, account, relay, external network or HOME configuration.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), esbuild = require('esbuild')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-client-state-')))
// Inside the repo so the externalized SDK and @noble packages resolve from node_modules.
const cache = path.join(root, 'node_modules/.cache', 'spi-agent-client-state-' + process.pid), bundle = path.join(cache, 'remote.cjs')
esbuild.buildSync({
  stdin: {
    contents: ['./noise', './pairing', './backend', './devTunnels', './hostService', './clientService', './agentClientProtocol','./agentHostProtocol','../api/registry','../agents/agentManager', '../config/agentRemoteMetadata', '../config/agentStateStore', '../config/legacyAgentImport', '../config/agentBootstrap']
      .map(name => `export * from '${name}'`).join('\n'),
    resolveDir: path.join(root, 'src/main/remote'), loader: 'ts'
  },
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', packages: 'external', outfile: bundle, logLevel: 'error'
})
const R = require(bundle)

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
async function waitFor(what, test, ms = 5000) {
  const end = Date.now() + ms
  while (!test()) { if (Date.now() > end) throw new Error('timed out waiting for ' + what); await delay(10) }
}
let checks = 0, directories = 0
const hosts = [], clients = []
const directory = () => path.join(tmp, 'dir-' + ++directories)
const watchdog = setTimeout(() => { console.error('FAIL agent client state suite timed out'); process.exit(1) }, 90_000)
async function check(name, run) { await run(); checks++; console.log('PASS', name) }

async function startHost(name = 'Host A') {
  const identity = R.generateKeyPair(), control = { name }, dir = directory()
  const remote=R.createAgentHostProtocol({api:new R.ApiRegistry(),manager:new R.AgentManager(),hostEpoch:1,release(){},detachTerminal(){}})
  const host = new R.RemoteHostService({ dataDir: dir, backend: new R.LoopbackBackend(), identity: () => identity, hostName: () => control.name, ownerGone() {}, changed() {} },remote.protocol)
  hosts.push(host)
  await host.setEnabled(true)
  return { host, control, id: R.keyFingerprint(identity.publicKey), code: () => host.createPairingCode().code }
}
/** Loopback only. `moved` addresses report a missing tunnel; `late` addresses mark a continuation that already patched. */
function movingBackend() {
  const real = new R.LoopbackBackend(), transport = real.clientTransport()
  const control = { rediscover: async () => null, sawLate: deferred() }
  control.backend = {
    kind: 'loopback', account: () => real.account(), prepareHost: (key, saved) => real.prepareHost(key, saved), explain: error => real.explain(error),
    rediscover: address => control.rediscover(address),
    clientTransport: () => ({
      kind: 'loopback',
      listen: accept => transport.listen(accept),
      connect(address, signal) {
        if (address.moved) return Promise.reject(new R.TunnelMissingError())
        if (address.late) { control.sawLate.resolve(); return Promise.reject(new Error('synthetic late address')) }
        return transport.connect(address, signal)
      }
    })
  }
  return control
}
function fixture({ initialized = false } = {}) {
  const dir = directory(), file = path.join(dir, 'spi-remote-hosts.json'), stateFile = path.join(dir, 'spi-agent-state.json')
  const metadata = R.createAgentRemoteMetadata(dir), state = R.createAgentStateStore(dir)
  if (initialized) assert.equal(R.createLegacyAgentImport(dir).importOnce().status, 'no-source')
  const network = movingBackend(), hooks = {}, forgotten = [], log = []
  const identity = R.generateKeyPair()
  const deps = { dataDir: dir, backend: network.backend, identity: () => identity, deviceName: () => 'Laptop', changed() {}, log: message => log.push(message) }
  const port = { metadata, state, closeHost: id => hooks.close?.(id), forgotten: id => { forgotten.push(id); hooks.forgotten?.(id) } }
  const client=R.createAgentRemoteClient(deps,port);clients.push(client)
  const write = (name, value) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(name, typeof value === 'string' ? value : JSON.stringify(value)) }
  return { dir, file, stateFile, metadata, state, network, hooks, forgotten, log, client, write,
    disk: () => JSON.parse(fs.readFileSync(file, 'utf8')), bytes: (name = file) => fs.readFileSync(name, 'utf8'),
    files: () => fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [] }
}
/** Pair, then make the saved address report a missing tunnel so connect() must rediscover. */
async function pairedAndMoved(f, host) {
  const entry = await f.client.pair(host.code())
  const real = f.metadata.hosts()[0].address
  assert.equal(f.metadata.patch(entry.id, { address: { ...real, moved: true } }), true)
  return { id: entry.id, real }
}

async function main() { try {
  const a = await startHost('Host A'), b = await startHost('Host B')

  await check('production links the standard workspace and the v3 client cannot write old layouts', async () => {
    const production = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/index.ts'], bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false, metafile: true })
    for(const name of ['agentStateStore','agentBootstrap','agentStateApi','legacyAgentImport'])assert.ok(Object.keys(production.metafile.inputs).some(input=>input.includes(name)))
    const f = fixture(), entry = await f.client.pair(a.code())
    assert.equal(Object.hasOwn(f.disk(),'layouts'),false)
    assert.throws(()=>f.client.saveLayout(entry.id,{sessions:[]}),/Agent state bridge/)
    assert.throws(()=>f.client.loadLayout(entry.id),/Agent state bridge/)
    assert.equal((await f.client.connect(entry.id)).state, 'connected')
    assert.equal((await f.client.forget(entry.id)).status,'forgotten')
    assert.deepEqual(f.disk().hosts,[]);assert.equal(Object.hasOwn(f.disk(),'layouts'),false)
    assert.equal(f.client.pairingProblem(), undefined)
    assert.equal(f.client.cleanupForgottenLayout(entry.id).notices[0].code,'layout-cleanup-skipped')
    assert.equal(fs.existsSync(f.stateFile), false)
  })

  await check('prepared construction is passive; listing and lookup follow the current disk document', () => {
    const f = fixture()
    assert.equal(fs.existsSync(f.dir), false)
    assert.deepEqual(f.client.hosts(), []); assert.equal(fs.existsSync(f.dir), false)
    f.metadata.pair({ id: a.id, name: 'Written elsewhere', hostKey: 'SYNTHETIC', address: { kind: 'loopback', port: 1 }, pairedAt: 5 })
    assert.deepEqual(f.client.hosts().map(host => [host.id, host.name, host.pairedAt]), [[a.id, 'Written elsewhere', 5]])
    assert.equal(f.client.host(a.id).name, 'Written elsewhere')
    f.metadata.remove(a.id)
    assert.deepEqual(f.client.hosts(), []); assert.throws(() => f.client.host(a.id), /Unknown remote host/)
  })

  await check('pair and rename patch current data and keep legacy layouts absent, present or unknown', async () => {
    for (const layouts of [undefined, {}, { 'other-host': { sessions: [{ cwd: '/old', sessionPath: '/h' }], future: 1 } }]) {
      const f = fixture()
      // Written after construction: a startup cache would lose these.
      f.write(f.file, { version: 1, hosts: [], futureTop: { keep: true }, ...(layouts !== undefined ? { layouts } : {}) })
      a.control.name = 'Host A'
      const entry = await f.client.pair(a.code())
      const edited = f.disk(); edited.hosts[0].futureHost = 7; edited.futureLater = 2; f.write(f.file, edited)
      await f.client.pair(a.code())
      assert.equal(f.disk().hosts.length, 1); assert.equal(f.disk().hosts[0].futureHost, 7)
      a.control.name = 'Renamed host'
      const connection = await f.client.connect(entry.id)
      assert.equal(connection.state, 'connected')
      const disk = f.disk()
      assert.equal(disk.hosts[0].name, 'Renamed host'); assert.equal(disk.hosts[0].futureHost, 7)
      assert.deepEqual([disk.futureTop, disk.futureLater], [{ keep: true }, 2])
      assert.equal(Object.hasOwn(disk, 'layouts'), layouts !== undefined); assert.deepEqual(disk.layouts, layouts)
      const before = f.bytes()
      assert.throws(() => f.client.loadLayout(entry.id), /Agent state bridge/)
      assert.throws(() => f.client.saveLayout(entry.id, { sessions: [] }), /Agent state bridge/)
      assert.equal(f.bytes(), before); assert.equal(fs.existsSync(f.stateFile), false)
      await f.client.disconnect(entry.id)
    }
    a.control.name = 'Host A'
  })

  await check('a rediscovered address is patched on disk without adding layouts', async () => {
    const f = fixture(), { id, real } = await pairedAndMoved(f, a)
    f.network.rediscover = async () => real
    assert.equal((await f.client.connect(id)).state, 'connected')
    assert.deepEqual(f.disk().hosts[0].address, real); assert.equal(Object.hasOwn(f.disk(), 'layouts'), false)
    await f.client.disconnect(id)
  })

  for (const repair of [false, true]) {
    await check(`a rediscovery finishing after forget${repair ? ' and re-pair cannot overwrite the new pairing' : ' cannot resurrect the host'}`, async () => {
      const f = fixture({ initialized: true }), { id, real } = await pairedAndMoved(f, a)
      const entered = deferred(), release = deferred()
      f.network.rediscover = () => { entered.resolve(); return release.promise }
      const rejected = assert.rejects(f.client.connect(id), /Connection closed/)
      await entered.promise
      assert.deepEqual(await f.client.forget(id), { status: 'forgotten', notices: [] })
      await rejected
      if (repair) await f.client.pair(a.code())
      const bytes = f.bytes()
      release.resolve({ ...real, late: true })
      // The transport sees the late address only after the connection's update callback has run.
      await f.network.sawLate.promise
      assert.equal(f.bytes(), bytes)
      assert.deepEqual(f.client.hosts().map(host => [host.id, host.connection]), repair ? [[id, undefined]] : [])
      if (repair) assert.deepEqual(f.metadata.hosts()[0].address, real)
    })
  }

  await check('forget closes windows and the connection before removing pairing, then drops the bootstrap scope', async () => {
    const f = fixture({ initialized: true })
    await f.client.pair(a.code()); await f.client.pair(b.code())
    const remote = hostId => ({ kind: 'remote', hostId })
    f.state.saveLayout(remote(a.id), { viewMode: 'dir' }); f.state.saveLayout(remote(b.id), { viewMode: 'recent' })
    const bootstrap = R.createAgentBootstrap(f.dir, { isPairedHost: f.metadata.has })
    f.hooks.forgotten = hostId => bootstrap.dropHost(hostId)
    await bootstrap.prepare()
    assert.equal(bootstrap.beginRestore('window', remote(a.id)).status, 'granted')
    const connection = await f.client.connect(a.id)
    let observed
    f.hooks.close = hostId => { observed = { hostId, paired: f.metadata.has(hostId), connection: connection.state } }
    assert.deepEqual(await f.client.forget(a.id), { status: 'forgotten', notices: [] })
    assert.deepEqual(observed, { hostId: a.id, paired: true, connection: 'connected' })
    assert.equal(connection.state, 'closed'); assert.deepEqual(f.forgotten, [a.id])
    assert.deepEqual(f.client.hosts().map(host => host.id), [b.id])
    assert.deepEqual(Object.keys(f.state.read().state.remote), [b.id])
    assert.equal(Object.hasOwn(f.disk(), 'layouts'), false)
    assert.equal(bootstrap.view('window', remote(a.id)).reason, 'host-not-paired')
    await assert.rejects(f.client.connect(a.id), /Unknown remote host/)
    await f.client.pair(a.code())
    assert.equal(bootstrap.view('window-2', remote(a.id)).phase, 'initialized')
    assert.deepEqual(bootstrap.beginRestore('window-2', remote(a.id)).items, [])
  })

  await check('a failing window hook forgets nothing; one forget runs, blocks reconnects, and a new pairing waits for it', async () => {
    const f = fixture({ initialized: true }), entry = await f.client.pair(a.code())
    f.state.saveLayout({ kind: 'remote', hostId: entry.id }, { viewMode: 'dir' })
    const connection = await f.client.connect(entry.id), before = [f.bytes(), f.bytes(f.stateFile)]
    f.hooks.close = () => { throw new Error('window refused to close') }
    await assert.rejects(f.client.forget(entry.id), /window refused/)
    assert.equal(connection.state, 'connected'); assert.deepEqual(f.forgotten, [])
    assert.deepEqual([f.bytes(), f.bytes(f.stateFile)], before)
    const entered = deferred(), gate = deferred()
    let calls = 0
    f.hooks.close = () => { calls++; entered.resolve(); return gate.promise }
    const one = f.client.forget(entry.id), two = f.client.forget(entry.id)
    await entered.promise
    await assert.rejects(f.client.connect(entry.id), /being forgotten/)
    assert.throws(() => f.client.cleanupForgottenLayout(entry.id), /being forgotten/)
    // Test-only observation of the point where pair() waits for the forget in progress.
    const waiting = deferred(), has = f.client.forgetting.has.bind(f.client.forgetting)
    f.client.forgetting.has = key => { waiting.resolve(); return has(key) }
    const repaired = f.client.pair(a.code())
    await waiting.promise
    gate.resolve()
    const results = await Promise.all([one, two])
    assert.deepEqual(results, [{ status: 'forgotten', notices: [] }, { status: 'forgotten', notices: [] }])
    await repaired
    assert.equal(calls, 1); assert.deepEqual(f.forgotten, [entry.id]); assert.equal(f.metadata.has(entry.id), true)
    assert.deepEqual(f.state.read().state.remote, {})
  })

  await check('unusable new state never keeps a pairing: forget reports skipped cleanup and leaves state untouched', async () => {
    for (const [bytes, reason] of [[null, 'state-initialization-required'], ['{}', 'state-initialization-required'], ['{ broken', 'state-invalid'], ['{"schemaVersion":9}', 'state-unsupported-version']]) {
      const f = fixture(), entry = await f.client.pair(a.code())
      if (bytes !== null) f.write(f.stateFile, bytes)
      const expected = { status: 'forgotten', notices: [{ code: 'layout-cleanup-skipped', reason }] }
      assert.deepEqual(await f.client.forget(entry.id), expected)
      assert.deepEqual(f.client.hosts(), []); assert.deepEqual(f.forgotten, [entry.id])
      assert.deepEqual(f.client.cleanupForgottenLayout(entry.id), expected)
      assert.deepEqual(f.files(), bytes === null ? ['spi-remote-hosts.json'] : ['spi-agent-state.json', 'spi-remote-hosts.json'])
      if (bytes !== null) assert.equal(f.bytes(f.stateFile), bytes)
    }
  })

  await check('a skipped layout is cleaned only by a later explicit request', async () => {
    const f = fixture({ initialized: true }), entry = await f.client.pair(a.code())
    f.state.saveLayout({ kind: 'remote', hostId: entry.id }, { viewMode: 'dir' })
    const good = f.bytes(f.stateFile)
    f.write(f.stateFile, '{ broken')
    assert.equal((await f.client.forget(entry.id)).notices[0].reason, 'state-invalid')
    f.write(f.stateFile, good); assert.deepEqual(Object.keys(f.state.read().state.remote), [entry.id])
    assert.deepEqual(f.client.cleanupForgottenLayout(entry.id), { status: 'forgotten', notices: [] })
    assert.deepEqual(f.state.read().state.remote, {})
  })

  await check('unusable pairing metadata lists nothing, refuses before consuming a code and is never rebuilt', async () => {
    for (const [bytes, problem] of [['{ broken', 'invalid'], ['{"version":2,"hosts":[]}', 'unsupported-version']]) {
      const f = fixture(); f.write(f.file, bytes)
      const code = a.code()
      assert.deepEqual(f.client.hosts(), []); assert.equal(f.client.pairingProblem(), problem)
      await assert.rejects(f.client.pair(code), /Remote host metadata is/)
      await assert.rejects(f.client.connect(a.id), /Remote host metadata is/)
      await assert.rejects(f.client.forget(a.id), /Remote host metadata is/)
      assert.equal(f.bytes(), bytes); assert.deepEqual(f.forgotten, [])
      fs.rmSync(f.file)
      // The same one-time code still works, so the refused attempt never reached the host.
      assert.equal((await f.client.pair(code)).id, a.id)
      assert.equal(f.client.pairingProblem(), undefined)
    }
  })

  await check('metadata damaged during a connect is not rewritten and the connection is not handed out', async () => {
    const f = fixture(), { id, real } = await pairedAndMoved(f, a)
    f.network.rediscover = async () => { f.write(f.file, '{ damaged'); return real }
    await assert.rejects(f.client.connect(id), /Remote host metadata is invalid/)
    assert.equal(f.bytes(), '{ damaged')
    assert.ok(f.log.some(message => message.includes('could not be saved')))
    await waitFor('closed connection released by the hosts', () => a.host.connectedDevices === 0)
  })

  console.log('RESULT PASS', checks, 'agent client state checks')
} finally {
  clearTimeout(watchdog)
  await Promise.all(clients.map(client => client.closeAll().catch(() => {})))
  await Promise.all(hosts.map(host => host.stop().catch(() => {})))
  fs.rmSync(cache, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true })
} }
main().then(() => process.exit(0), error => { console.error(error); process.exit(1) })
