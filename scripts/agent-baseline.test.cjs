const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), Module = require('node:module')
const { EventEmitter } = require('node:events')
const { StringDecoder } = require('node:string_decoder')
const ts = require('typescript')
const F = require('./fixtures/pi-agent-events.cjs')
const root = path.resolve(__dirname, '..')
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-baseline-')))
let modules = 0, checks = 0
function load(relative, mocks = {}) {
  const original = path.join(root, relative), file = path.join(tmp, 'module-' + modules++ + '.cjs')
  const mod = new Module(file, module)
  mod.filename = file; mod.paths = module.paths
  mod.require = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    if (name.startsWith('.')) {
      const source = path.resolve(path.dirname(original), name) + '.ts'
      if (fs.existsSync(source)) return load(path.relative(root, source), mocks)
    }
    return require(name)
  }
  mod._compile(ts.transpileModule(fs.readFileSync(original, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, file)
  return mod.exports
}
// Queue corpus uses the production kernel/converters; each simulated write owns its commit.
const { MessageQueue } = load('src/main/agents/messageQueue.ts')
const { piOutboxState, piOutboxAccepted } = load('src/main/agents/backends/pi/outbox.ts')
const idle = async () => piOutboxState({ isStreaming: false })
const tick = () => new Promise(resolve => setImmediate(resolve))
async function check(name, fn) { await fn(); checks++; console.log('PASS', name) }
const managers = []
;(async () => { try {
  await check('synthetic wire corpus preserves Unicode and LF/CRLF under arbitrary byte partitioning', () => {
    // Reference decoder checks the corpus; the exhaustive native-runtime splits have a separate suite.
    for (const eol of ['\n', '\r\n']) for (const width of [1, 2, 3, 7, 64]) {
      const bytes = F.frames(F.stream, eol), chunks = F.byteChunks(bytes, width), decoder = new StringDecoder('utf8')
      assert.deepEqual(Buffer.concat(chunks), bytes)
      const text = chunks.map(chunk => decoder.write(chunk)).join('') + decoder.end()
      assert.deepEqual(text.trim().split('\n').map(line => JSON.parse(line)), F.stream)
      assert.ok(text.includes('\u2028') && text.includes('\u2029'))
    }
    assert.throws(() => F.byteChunks(Buffer.from('fixture'), 0), /width/)
  })

  await check('current RPC parser accepts LF/CRLF, fragmented ASCII, bad-frame recovery and Unicode separators', async () => {
    let child
    const { PiSession } = load('src/main/pi/piSession.ts', {
      child_process: { spawn() {
        child = new EventEmitter()
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter()
        child.stdin.write = line => { child.lastCommand = JSON.parse(line); return true }
        child.kill = () => true
        return child
      } },
      './invocation': { piInvocation: (command, args, env) => ({ command, args, env }) }
    })
    const session = new PiSession('fixture', tmp, undefined, 'fixture-pi', 'fixture-extension', 'synthetic-token')
    const events = []; session.onEvent = event => events.push(event)
    try {
      child.stdout.emit('data', Buffer.from('{"type":"agent_'))
      child.stdout.emit('data', Buffer.from('start"}\r\n\nnot-json\n'))
      // Basic compatibility corpus; exhaustive byte-split runtime regressions run separately.
      child.stdout.emit('data', F.frames([{ type: 'fixture_unicode', text: F.unicode }], '\r\n'))
      assert.deepEqual(events, [{ type: 'agent_start' }, { type: 'fixture_unicode', text: F.unicode }])
      const reply = session.sendCommand('get_state')
      child.stdout.emit('data', F.frames([{ type: 'response', id: child.lastCommand.id, command: 'get_state', success: true, data: { isStreaming: false } }]))
      assert.deepEqual(await reply, { isStreaming: false })
      assert.equal(events.length, 2)
    } finally { child.emit('exit', 0, null) }
  })

  // Pi corpus projection is exercised by the standard backend and renderer projection tests.
  await check('queue host source wiring targets the production kernel/converters and rejects obsolete relative mocks', () => {
    const queueHosts = ['workspace-ui.test.cjs', 'agent-baseline.test.cjs']
    for (const host of queueHosts) {
      const source = fs.readFileSync(path.join(__dirname, host), 'utf8')
      for (const dependency of ['src/main/agents/messageQueue.ts', 'src/main/agents/backends/pi/outbox.ts']) assert.ok(source.includes(dependency), host + ': ' + dependency)
    }
    for (const host of [...queueHosts, 'extension-ui.test.cjs', 'workspace-actions.test.cjs', 'sessions.test.cjs', 'session-health.test.cjs']) {
      const source = fs.readFileSync(path.join(__dirname, host), 'utf8')
      assert.ok(!source.includes(path.posix.join('src', 'main', 'pi', 'messageQueue.ts')), host + ': obsolete wrapper')
      assert.doesNotMatch(source, /['"]\.\/messageQueue['"]\s*:/, host + ': obsolete mock')
    }
  })
  await check('started/queued ACKs wait for settlement; handled ACKs drain without a model turn', async () => {
    for (const disposition of ['started', 'queued', 'handled']) {
      const delivered = []
      const queue = new MessageQueue({ state: idle, deliver: async (_id, item, handoff) => { assert.equal(handoff.commit(), true); delivered.push(item.text); return piOutboxAccepted({ disposition }) }, changed() {} })
      queue.open('q')
      queue.submit('q', { clientId: 'first', text: 'first' }); queue.submit('q', { clientId: 'second', text: 'second' })
      await tick()
      assert.equal(delivered.length, disposition === 'handled' ? 2 : 1)
      if (disposition !== 'handled') { queue.activity('q', false); await tick(); assert.equal(delivered.length, 2) }
      queue.close('q')
    }
  })

  await check('queue rechecks paused/closed/frozen and edited/cancelled/current head after its state await', async () => {
    for (const action of ['pause', 'close', 'freeze', 'edit', 'cancel', 'update', 'next']) {
      let resolve; const gate = new Promise(r => { resolve = r }), delivered = []
      const queue = new MessageQueue({ state: () => gate, deliver: async (_id, item, handoff) => { assert.equal(handoff.commit(), true); delivered.push(item.text); return piOutboxAccepted({ disposition: 'handled' }) }, changed() {} })
      queue.open('q'); const first = queue.submit('q', { clientId: 'a', text: 'original' })
      if (action === 'next') queue.submit('q', { clientId: 'b', text: 'next head' })
      if (['pause', 'close', 'freeze'].includes(action)) queue[action]('q')
      else if (action === 'cancel' || action === 'next') queue.cancel('q', first.id, 1)
      else { queue.edit('q', first.id, 1); if (action === 'update') queue.update('q', first.id, 2, 'edited', []) }
      resolve(await idle()); await tick()
      assert.deepEqual(delivered, action === 'update' ? ['edited'] : action === 'next' ? ['next head'] : [], action)
      queue.close('q')
    }
  })
  await check('queue re-reads state after a settled epoch change instead of trusting a stale idle snapshot', async () => {
    let resolve, probes = 0; const gate = new Promise(r => { resolve = r }), delivered = []
    const queue = new MessageQueue({ state: () => ++probes === 1 ? gate : idle(), deliver: async (_id, item, handoff) => { assert.equal(handoff.commit(), true); delivered.push(item.text); return piOutboxAccepted({ disposition: 'handled' }) }, changed() {} })
    queue.open('q'); queue.submit('q', { clientId: 'a', text: 'once' }); queue.activity('q', true); queue.activity('q', false)
    resolve(await idle()); await tick(); assert.equal(probes, 2); assert.deepEqual(delivered, ['once']); queue.close('q')
  })
  await check('dispatch notification cannot bypass a synchronous pause/freeze/close before actual handoff', async () => {
    for (const action of ['pause', 'freeze', 'close']) {
      let changed = false, deliveries = 0
      const queue = new MessageQueue({ state: idle, deliver: async (_id, _item, handoff) => { assert.equal(handoff.commit(), true); deliveries++; return piOutboxAccepted({ disposition: 'handled' }) },
        changed(snapshot) { if (!changed && snapshot.items[0]?.status === 'dispatching') { changed = true; queue[action]('q') } } })
      queue.open('q'); queue.submit('q', { clientId: 'a', text: 'hold' }); await tick(); assert.equal(changed, true); assert.equal(deliveries, 0, action)
      if (action === 'pause') assert.equal(queue.snapshot('q').items[0].status, 'pending')
      queue.close('q')
    }
  })

  await check('private ready/title notifications stay internal while public notify retains its original record', async () => {
    let pi
    class FakePi {
      constructor(id, cwd, _file, _command, extension, token) {
        this.cwd = cwd; this.extension = extension; this.token = token; this.hasExited = false; this.commands = []
        this.child = { stdin: { writable: true, write() { return true } } }; pi = this
        queueMicrotask(() => this.onEvent(F.privateNotifications(token)[0]))
      }
      async sendCommand(type, fields = {}) {
        this.commands.push({ type, fields })
        if (type === 'get_state') return { isStreaming: false }
        if (type === 'get_commands') return { commands: [{ name: 'spi-session-title-bridge', sourceInfo: { path: this.extension } }] }
        if (type === 'prompt') {
          const args = JSON.parse(fields.message.slice(fields.message.indexOf(' ') + 1))
          this.onEvent(F.privateNotifications(this.token, args.requestId)[1])
          return { disposition: 'handled' }
        }
        return {}
      }
      close() { if (!this.hasExited) { this.hasExited = true; this.onExit?.(0); this.onDrained?.() } }
      async waitForExit() {}
    }
    const { PiManager } = load('src/main/pi/piManager.ts', { './piSession': { PiSession: FakePi } })
    const { YoloPolicy } = load('src/main/pi/yolo.ts')
    const extension = path.join(tmp, 'bridge.mjs'); fs.writeFileSync(extension, '// synthetic extension'); fs.writeFileSync(path.join(tmp, 'piContextProtocol.js'), '// synthetic protocol')
    const events = [], yolo = new YoloPolicy(() => {})
    const manager = new PiManager('fixture', yolo, extension, event => events.push(event), () => {}, () => true)
    managers.push(manager)
    const { sessionId } = await manager.open(tmp)
    assert.equal(yolo.isReady(sessionId), true); assert.equal(events.length, 0)
    assert.equal(await manager.generateSessionName(sessionId, 'en'), 'Synthetic title')
    assert.ok(!events.some(({ event }) => event.type === 'extension_ui_request'))
    pi.onEvent(F.nonBlockingUi[0])
    assert.deepEqual(events.at(-1).event, F.nonBlockingUi[0])
    const before = events.length
    pi.onEvent({ type: 'spi_extension_ui_result', id: 'spoof', resolution: 'auto-allow' })
    assert.equal(events.length, before, 'native records cannot forge GUI-owned result events')
  })
  console.log('RESULT PASS', checks, 'Pi baseline corpus checks')
} finally {
  for (const manager of managers) await manager.closeAll()
  fs.rmSync(tmp, { recursive: true, force: true })
} })().catch(error => { console.error(error); process.exitCode = 1 })
