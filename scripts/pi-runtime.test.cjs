const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), Module = require('node:module')
const { EventEmitter } = require('node:events'), ts = require('typescript')
const F = require('./fixtures/pi-agent-events.cjs')
const root = path.resolve(__dirname, '..'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-runtime-test-'))
const children = [], cache = new Map()
let invocation, checks = 0
function load(relative) {
  if (cache.has(relative)) return cache.get(relative)
  const original = path.join(root, relative), mod = new Module(path.join(tmp, path.basename(relative) + '.cjs'), module)
  mod.paths = module.paths
  mod.require = name => {
    if (name === 'child_process') return { spawn(command, args, options) {
      const child = new EventEmitter()
      child.command = command; child.args = args; child.options = options; child.writes = []; child.kills = []
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter()
      child.stdout.destroy = () => { child.stdout.destroyed = true; queueMicrotask(() => child.stdout.emit('close')); return child.stdout }
      child.stdin.write = line => { child.writes.push(JSON.parse(line)); return true }
      child.stdin.end = () => { child.stdin.writableEnded = true }
      child.kill = signal => { child.kills.push(signal); return true }
      children.push(child); return child
    } }
    if (name === './invocation') return { piInvocation(command, args, env, node) { invocation = { command, args, env, node }; return { command, args, env } } }
    if (name.startsWith('.')) return load(path.relative(root, path.resolve(path.dirname(original), name) + '.ts'))
    return require(name)
  }
  mod._compile(ts.transpileModule(fs.readFileSync(original, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, original)
  cache.set(relative, mod.exports); return mod.exports
}
const { PiRuntime, piContextProtocolPath } = load('src/main/agents/backends/pi/runtime.ts')
function fixture(environment) {
  const runtime = new PiRuntime('runtime', '/synthetic/cwd', '/synthetic/session', '/synthetic/pi', '/synthetic/bridge', 'synthetic-token', '/synthetic/node', environment)
  const child = children.at(-1), events = []; runtime.onEvent = event => events.push(event)
  return { runtime, child, events, response(command, data, patch = {}) { child.stdout.emit('data', F.frames([{ type: 'response', id: command.id, command: command.type, success: true, data, ...patch }])) } }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
function clock() {
  const set = global.setTimeout, clear = global.clearTimeout, timers = new Map(); let now = 0
  global.setTimeout = (fn, delay, ...args) => { const timer = { unref() {} }; timers.set(timer, { at: now + delay, delay, run: () => fn(...args) }); return timer }
  global.clearTimeout = timer => { if (!timers.delete(timer)) clear(timer) }
  return { timers, advance(ms) { const end = now + ms; for (;;) { const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; now = due[1].at; timers.delete(due[0]); due[1].run() } now = end }, restore() { global.setTimeout = set; global.clearTimeout = clear } }
}
async function check(name, fn) { await fn(); checks++; console.log('PASS', name) }
;(async () => { try {
  await check('legacy PiSession aliases the single PiRuntime implementation', () => assert.strictEqual(load('src/main/pi/piSession.ts').PiSession, PiRuntime))
  await check('invocation preserves cwd, session/extension argv, token and manual Node without a shell', () => {
    const { child } = fixture()
    for (const key of ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR']) {
      assert.ok(invocation.env[key] === process.env[key], 'default runtime preserves inherited ' + key)
      assert.equal(Object.hasOwn(invocation.env, key), Object.hasOwn(process.env, key), 'default runtime does not synthesize ' + key)
    }
    assert.deepEqual(invocation.args, ['--mode', 'rpc', '--extension', '/synthetic/bridge', '--session', '/synthetic/session'])
    assert.equal(invocation.node, '/synthetic/node'); assert.equal(invocation.env.SPI_PERMISSION_TOKEN, 'synthetic-token')
    assert.equal(child.options.env.NODE_OPTIONS, '--import='+require('node:url').pathToFileURL(path.join(path.dirname('/synthetic/bridge'),'piContextProtocol.js')).href); assert.notEqual(child.options.env.NODE_OPTIONS, process.env.NODE_OPTIONS)
    assert.equal(child.options.env.SPI_CONTEXT_PROTOCOL_PRELOAD, child.options.env.NODE_OPTIONS)
    assert.equal(child.options.cwd, '/synthetic/cwd'); assert.equal(child.options.windowsHide, true); assert.equal(child.options.shell, undefined)
    const before = { ...process.env }, context = { home: '/synthetic/home', agentDirectory: '/synthetic/agent' }
    fixture(context)
    assert.equal(invocation.env.HOME, context.home); assert.equal(invocation.env.USERPROFILE, context.home); assert.equal(invocation.env.PI_CODING_AGENT_DIR, context.agentDirectory)
    assert.ok(invocation.env.PATH === before.PATH, 'child PATH remains inherited')
    assert.deepEqual(Object.keys(process.env).sort(), Object.keys(before).sort(), 'instance paths never add/remove parent environment keys')
    for (const key of Object.keys(before)) assert.ok(process.env[key] === before[key], 'instance paths never mutate parent environment key: ' + key)
  })
  await check('packaged resource name and aliased preload resolve to the actual external module',()=>{
    const resources=path.join(tmp,'resources'),alias=path.join(tmp,'resources-link');fs.mkdirSync(resources);fs.symlinkSync(resources,alias,process.platform==='win32'?'junction':'dir')
    const ext=path.join(alias,'spi-permission-extension.mjs'),protocol=path.join(resources,'spi-pi-context-protocol.mjs');fs.writeFileSync(protocol,'// fixture')
    assert.equal(piContextProtocolPath(ext),path.join(alias,'spi-pi-context-protocol.mjs'))
    new PiRuntime('packaged',tmp,undefined,'/synthetic/pi',ext,'fixture-token',null)
    const env=children.at(-1).options.env;assert.equal(env.NODE_OPTIONS,'--import='+require('node:url').pathToFileURL(fs.realpathSync.native(protocol)).href);assert.equal(env.SPI_CONTEXT_PROTOCOL_PRELOAD,env.NODE_OPTIONS)
  })
  await check('every byte boundary preserves UTF-8, LF/CRLF and literal Unicode separators', () => {
    const { child, events } = fixture(), record = { type: 'unicode', text: F.unicode }
    let expected = 0
    for (const eol of ['\n', '\r\n']) {
      const bytes = F.frames([record], eol)
      for (let split = 0; split <= bytes.length; split++) {
        child.stdout.emit('data', bytes.subarray(0, split)); child.stdout.emit('data', bytes.subarray(split))
        assert.equal(events.length, ++expected); assert.deepEqual(events.at(-1), record, 'split ' + split)
      }
      for (const width of [1, 2, 3, 7, 64]) for (const chunk of F.byteChunks(F.frames(F.stream, eol), width)) child.stdout.emit('data', chunk)
      assert.deepEqual(events.slice(expected), Array.from({ length: 5 }, () => F.stream).flat()); expected = events.length
    }
  })
  await check('bad JSON, primitives and malformed records recover only at LF; valid following frames survive', () => {
    const { child, events } = fixture()
    child.stdout.emit('data', Buffer.from('bad\nnull\ntrue\n[]\n{}\n{"type":4}\n\r\n{"type":"agent_start"}\r\n'))
    assert.deepEqual(events, [{ type: 'agent_start' }])
  })
  await check('a throwing event handler does not stop the frames that follow it in the same chunk', () => {
    const { runtime, child } = fixture(), seen = [], stderr = []
    runtime.onStderr = text => stderr.push(text)
    runtime.onEvent = event => { if (event.type === 'agent_start') throw Error('handler bug'); seen.push(event.type) }
    child.stdout.emit('data', Buffer.from('{"type":"agent_start"}\n{"type":"agent_settled"}\n'))
    assert.deepEqual(seen, ['agent_settled']); assert.equal(stderr.length, 1)
  })
  await check('an unterminated frame over 64 MiB is dropped up to its LF, fails pending commands and later frames still parse', async () => {
    const { runtime, child, events } = fixture(), stderr = []
    runtime.onStderr = text => stderr.push(text)
    const pending = runtime.sendCommand('get_state'), piece = Buffer.alloc(16 * 1024 * 1024, 'x')
    for (let i = 0; i < 5; i++) child.stdout.emit('data', piece)
    await assert.rejects(pending, /64 MiB/); assert.equal(stderr.length, 1)
    child.stdout.emit('data', Buffer.concat([piece, Buffer.from('tail of the dropped frame\n{"type":"agent_start"}\n')]))
    assert.deepEqual(events, [{ type: 'agent_start' }])
  })
  await check('a large frame split over many chunks is scanned incrementally instead of being rescanned per chunk', async () => {
    const { child, events } = fixture(), bytes = Buffer.from(JSON.stringify({ type: 'big_frame', pad: 'x'.repeat(2 * 1024 * 1024) }) + '\n')
    const indexOf = String.prototype.indexOf; let scanned = 0, largestSearch = 0
    String.prototype.indexOf = function (search, from) { if (search === '\n') { scanned += this.length - (from || 0); largestSearch = Math.max(largestSearch, this.length) }; return indexOf.call(this, search, from) }
    try { for (let offset = 0; offset < bytes.length; offset += 1024) child.stdout.emit('data', bytes.subarray(offset, offset + 1024)) }
    finally { String.prototype.indexOf = indexOf }
    assert.deepEqual(events.map(event => event.type), ['big_frame'])
    // The old per-chunk rescan examined ~n²/2 characters (gigabytes here); linear scanning stays near n.
    assert.ok(scanned < bytes.length * 3, 'scanned ' + scanned + ' chars for a ' + bytes.length + ' byte frame')
    assert.ok(largestSearch <= 1024, 'search only the current chunk: searching a concatenated rope still flattens it quadratically')
    const large = fixture(), frame = Buffer.from(JSON.stringify({ type: 'large_metric', text: 'x'.repeat(32 * 1024 * 1024) }) + '\n'), start = performance.now()
    for (let i = 0; i < frame.length; i += 65536) large.child.stdout.emit('data', frame.subarray(i, i + 65536))
    assert.equal(large.events[0].text.length, 32 * 1024 * 1024)
    console.log('METRIC pi-rpc-32MiB-ms', Math.round(performance.now() - start))
  })
  await check('a runtime without a PID (spawn failure/test double) is still SIGKILLed synchronously by terminate()', async () => {
    const { runtime, child } = fixture(); assert.equal(child.pid, undefined)
    const termination = runtime.terminate(); assert.deepEqual(child.kills, ['SIGKILL'])
    child.emit('exit', null, 'SIGKILL'); child.stdout.emit('end'); await termination
  })
  await check('out-of-order responses correlate by ID and command; late/parse responses never become events', async () => {
    const f = fixture(), a = f.runtime.sendCommand('get_state'), b = f.runtime.sendCommand('get_messages')
    const [first, second] = f.child.writes
    let resolved = false; a.then(() => { resolved = true })
    f.response(first, { invalid: true }, { command: 'prompt' }); await tick(); assert.equal(resolved, false)
    f.response(second, { messages: [] }); assert.deepEqual(await b, { messages: [] })
    f.response(first, { isStreaming: false }); assert.deepEqual(await a, { isStreaming: false })
    f.response(first, { late: true }); f.child.stdout.emit('data', F.frames([{ type: 'response', command: 'parse', success: false, error: 'PRIVATE_PARSE_BODY' }]))
    assert.equal(f.events.length, 0)
    const expired = f.runtime.sendCommand('get_commands', {}, 5), last = f.child.writes.at(-1)
    await assert.rejects(expired, /timeout/); f.response(last, { commands: [] }); assert.equal(f.events.length, 0)
  })
  await check('read capture is synchronous at the response frame before later events in the same stdout chunk', async () => {
    const f = fixture(), order = []; f.runtime.onEvent = event => order.push(event.type)
    const reading = f.runtime.readAtBoundary('get_messages', data => { order.push('capture'); return { data, order: [...order] } })
    const request = f.child.writes.at(-1)
    f.child.stdout.emit('data', F.frames([{ type: 'before' }, { type: 'response', id: request.id, command: 'get_messages', success: true, data: { messages: [] } }, { type: 'after' }]))
    assert.deepEqual((await reading).order, ['before', 'capture']); assert.deepEqual(order, ['before', 'capture', 'after'])
    const failing = f.runtime.readAtBoundary('get_state', () => { throw Error('capture failed') }), second = f.child.writes.at(-1)
    f.child.stdout.emit('data', F.frames([{ type: 'response', id: second.id, command: 'get_state', success: true, data: {} }, { type: 'survived' }]))
    await assert.rejects(failing, /capture failed/); assert.equal(order.at(-1), 'survived')
  })
  await check('EOF discards the unterminated tail, fails RPC immediately, but does not pretend the writer exited', async () => {
    const { runtime, child, events } = fixture(), pending = runtime.sendCommand('get_state')
    child.stdout.emit('data', Buffer.from('{"type":"unterminated"}')); child.stdout.emit('end')
    await assert.rejects(pending, /output stream closed/); await assert.rejects(runtime.sendCommand('get_state'), /output stream closed/)
    assert.equal(events.length, 0); assert.equal(runtime.hasExited, false)
    let done = false; const termination = runtime.terminate().then(() => { done = true })
    await tick(); assert.equal(done, false); assert.deepEqual(child.kills, ['SIGKILL'])
    child.emit('exit', 0, null); await termination; assert.equal(runtime.hasExited, true)
    child.stdout.emit('data', F.frames([{ type: 'late' }])); assert.equal(events.length, 0)
  })
  await check('stdin close/error rejects pending/future requests without waiting for timeouts', async () => {
    for (const event of ['close', 'error']) {
      const { runtime, child } = fixture(), pending = runtime.sendCommand('get_state')
      child.stdin.emit(event, new Error('EPIPE synthetic'))
      await assert.rejects(pending, /input stream unavailable|EPIPE/)
      await assert.rejects(runtime.sendCommand('get_state'), /input stream unavailable|EPIPE/)
      assert.equal(runtime.hasExited, false)
    }
  })
  await check('write backpressure is not failure; write callback/throw failures retire all pending RPCs', async () => {
    const f = fixture(); f.child.stdin.write = line => { f.child.writes.push(JSON.parse(line)); return false }
    const pending = f.runtime.sendCommand('get_state'); f.response(f.child.writes.at(-1), {}); await pending
    for (const mode of ['callback', 'throw']) {
      const { runtime, child } = fixture()
      child.stdin.write = (_line, callback) => { if (mode === 'throw') throw Error('EPIPE synthetic'); queueMicrotask(() => callback(Error('EPIPE synthetic'))); return false }
      await assert.rejects(runtime.sendCommand('get_state'), /EPIPE/)
      await assert.rejects(runtime.sendCommand('get_messages'), /EPIPE/)
      assert.equal(runtime.pending.size, 0)
    }
  })
  await check('caller fields cannot overwrite request correlation or command; stdout close is idempotent', async () => {
    const f = fixture(), pending = f.runtime.sendCommand('get_state', { type: 'prompt', id: 'wrong-id' }), command = f.child.writes.at(-1)
    assert.equal(command.type, 'get_state'); assert.notEqual(command.id, 'wrong-id')
    f.response(command, {}); await pending
    f.child.stdout.emit('end'); f.child.stdout.emit('close'); assert.equal(f.runtime.hasExited, false)
  })
  await check('startup error plus exit notifies once; concurrent termination waits for one actual exit', async () => {
    const f = fixture(); let exits = 0; f.runtime.onExit = () => exits++
    const pending = f.runtime.sendCommand('get_state'); f.child.emit('error', Error('ENOENT synthetic')); f.child.emit('exit', 127, null)
    await assert.rejects(pending, /ENOENT/); assert.equal(exits, 1)
    const g = fixture(), a = g.runtime.terminate(), b = g.runtime.terminate(); assert.strictEqual(a, b)
    assert.equal(g.child.kills.length, 1); g.child.emit('exit', null, 'SIGKILL'); g.child.stdout.emit('end'); await Promise.all([a, b])
    g.runtime.close(); await g.runtime.terminate()
    const h = fixture(); h.child.pid = 2147483000
    const request = h.runtime.sendCommand('get_state'); h.child.emit('error', Error('EPERM synthetic control failure'))
    await assert.rejects(request, /process control failed/); assert.equal(h.runtime.hasExited, false)
    let released = false; const wait = h.runtime.terminate().then(() => { released = true })
    await tick(); assert.equal(released, false)
    h.child.emit('exit', 1, null); h.child.emit('close', 1, null); await wait
  })
  await check('exit freezes RPC immediately but every UTF-8 tail boundary survives until EOF, with one drained notification', async () => {
    const record = { type: 'message_end', text: F.unicode }, bytes = F.frames([record])
    for (let split = 0; split <= bytes.length; split++) {
      const f = fixture(); let exited = 0, drained = 0
      f.runtime.onExit = () => exited++; f.runtime.onDrained = () => drained++
      const pending = f.runtime.sendCommand('get_state'), command = f.child.writes.at(-1)
      f.child.stdout.emit('data', bytes.subarray(0, split)); f.child.emit('exit', 1, null)
      await assert.rejects(pending, /exited/); await assert.rejects(f.runtime.sendCommand('prompt'), /exited/)
      assert.equal(f.runtime.hasExited, true); assert.equal(exited, 1); assert.equal(drained, 0)
      let done = false; const wait = f.runtime.terminate().then(() => { done = true })
      await tick(); assert.equal(done, false); assert.equal(f.child.kills.length, 0, 'do not signal an exited PID')
      f.child.stdout.emit('data', bytes.subarray(split))
      f.response(command, { tooLate: true }) // Late ACK cannot resolve the already-rejected RPC.
      f.child.stdout.emit('data', Buffer.from('{"type":"incomplete"}'))
      f.child.stdout.emit('end'); f.child.emit('close', 1, null)
      await wait; assert.equal(drained, 1)
      assert.deepEqual(f.events, [record], 'exit at byte ' + split)
      f.child.stdout.emit('data', F.frames([{ type: 'after-eof' }]))
      assert.deepEqual(f.events, [record])
    }
  })
  await check('exit alone bounds inherited stdout: keep the grace-period tail, then destroy the pipe and notify drain once', async () => {
    const time = clock(), f = fixture(), diagnostics = []; let drains = 0
    f.runtime.onDrained = () => drains++; f.runtime.onStderr = message => { diagnostics.push(message); throw Error('PRIVATE_DIAGNOSTIC_CONSUMER') }
    try {
      f.child.emit('exit', 0, null)
      assert.equal(time.timers.size, 1, 'exit must arm its own stdout grace period without a termination waiter')
      assert.equal([...time.timers.values()][0].delay, 2000)
      time.advance(1999); assert.equal(f.child.stdout.destroyed, undefined); assert.equal(drains, 0)
      f.child.stdout.emit('data', F.frames([{ type: 'message_end', text: F.unicode }]))
      f.child.stdout.emit('data', Buffer.from('{"type":"partial","private":"PRIVATE_TAIL'))
      time.advance(1); assert.equal(f.child.stdout.destroyed, true); await tick()
      assert.equal(drains, 1); assert.equal(time.timers.size, 0); assert.deepEqual(f.events, [{ type: 'message_end', text: F.unicode }])
      assert.equal(diagnostics.length, 1); assert.match(diagnostics[0], /tail output may be truncated/)
      assert.ok(!diagnostics[0].includes('PRIVATE_TAIL')); await f.runtime.terminate(); assert.equal(f.child.kills.length, 0)
      f.child.stdout.emit('end'); f.child.emit('close', 0, null); f.child.emit('exit', 0, null); time.advance(5000)
      f.child.stdout.emit('data', F.frames([{ type: 'too-late' }]))
      assert.equal(drains, 1); assert.equal(diagnostics.length, 1); assert.equal(f.events.length, 1)
    } finally { f.child.stdout.emit('end'); time.restore() }
  })
  await check('natural EOF cancels the exit grace period; stale timer callbacks cannot destroy or diagnose an already-drained pipe', async () => {
    for (const eofFirst of [false, true]) {
      const time = clock(), f = fixture(), diagnostics = []; let drains = 0
      f.runtime.onDrained = () => drains++; f.runtime.onStderr = message => diagnostics.push(message)
      try {
        if (eofFirst) f.child.stdout.emit('end')
        f.child.emit('exit', 0, null)
        const timer = [...time.timers.values()][0]
        f.child.stdout.emit('end'); assert.equal(time.timers.size, 0); assert.equal(drains, 1)
        timer?.run(); time.advance(10000)
        assert.equal(f.child.stdout.destroyed, undefined); assert.deepEqual(diagnostics, []); assert.equal(drains, 1)
      } finally { f.child.stdout.emit('end'); time.restore() }
    }
  })
  await check('closing/terminating a live process cannot arm a drain grace period or replace proof of actual exit', async () => {
    const time = clock(), f = fixture(); let drains = 0
    f.runtime.onDrained = () => drains++
    try {
      f.runtime.close(); const wait = f.runtime.terminate(), failed = assert.rejects(wait, /did not exit/)
      assert.equal([...time.timers.values()].some(timer => timer.delay === 2000), false)
      time.advance(5000); await failed; assert.equal(drains, 0); assert.equal(f.runtime.hasExited, false); assert.equal(f.child.stdout.destroyed, undefined)
      f.child.emit('exit', 0, null); time.advance(2000); await tick()
      assert.equal(f.child.stdout.destroyed, true); assert.equal(drains, 1); await f.runtime.waitForExit()
    } finally { f.child.stdout.emit('end'); time.restore() }
  })
  console.log('RESULT PASS', checks, 'Pi runtime checks')
} finally {
  for (const child of children) { child.emit('exit', 0, null); child.stdout.emit('end') }
  fs.rmSync(tmp, { recursive: true, force: true })
} })().catch(error => { console.error(error); process.exitCode = 1 })
