// Pi-layer review regressions: thinking option shape across health state, LF-only JSONL scanning,
// tolerant offline rename, Node probe memoisation and process-tree termination.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawn } = require('node:child_process')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-pi-layer-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
let checks = 0
async function check(name, fn) { await fn(); checks++; console.log('PASS', name) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const thinking = (state, value = 'low', editable = true) => ({ id: 'thinking-level', label: '思考级别', kind: 'choice', editable, choices: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }], value })
const baseState = options => ({ ready: true, execution: 'idle', compaction: { status: 'idle' }, transport: { status: 'healthy' }, selectedModelKey: undefined, options })

async function main() {
  const { piState, piModel } = load('src/main/agents/backends/pi/conversion.ts')
  const { PiProjection } = load('src/main/agents/backends/pi/projection.ts')
  const model = { provider: 'p', id: 'm' }

  await check('piState keeps the discovered thinking choice shape and editability for the same model', () => {
    const previous = { ...baseState([thinking()]), selectedModelKey: piModel(model).descriptor.key }
    const next = piState({ model, thinkingLevel: 'high', isStreaming: false, isCompacting: false }, previous, true)
    assert.equal(next.options.length, 1)
    assert.deepEqual(next.options[0], { ...thinking(), value: 'high' })
  })
  await check('piState falls back to read-only unknown only when levels are undiscovered or the model changed', () => {
    const key = piModel(model).descriptor.key
    const fresh = piState({ model, thinkingLevel: 'low' }, baseState([]), true)
    assert.deepEqual(fresh.options, [{ id: 'thinking-level', label: '思考级别', kind: 'unknown', editable: false, displayValue: 'low' }])
    const changed = piState({ model: { provider: 'p', id: 'other' }, thinkingLevel: 'low' }, { ...baseState([thinking()]), selectedModelKey: key }, true)
    assert.equal(changed.options[0].kind, 'unknown'); assert.equal(changed.options[0].editable, false)
  })
  await check('a spi_session_health / compacted event carrying state does not turn the option read-only', () => {
    for (const type of ['spi_session_health', 'spi_session_compacted']) {
      const published = [], projection = new PiProjection('health', change => published.push(change))
      projection.updateState({ model, thinkingLevel: 'low' }, true)
      projection.state.options = [thinking()]
      projection.receive({ type, health: { status: 'healthy' }, state: { model, thinkingLevel: 'high', isStreaming: false, isCompacting: false } })
      const option = projection.state.options[0]
      assert.equal(option.kind, 'choice', type); assert.equal(option.value, 'high'); assert.equal(option.editable, true); assert.equal(option.choices.length, 2)
    }
  })

  const { scanSessions, lfLines, cwdSlug } = load('src/main/pi/sessionScanner.ts')
  const { renameSessionFile } = load('src/main/pi/sessionFiles.ts')
  const sessions = path.join(tmp, 'sessions'), cwd = path.join(tmp, 'project')
  fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(path.join(sessions, cwdSlug(cwd)), { recursive: true })
  const header = JSON.stringify({ type: 'session', id: 'header-id', cwd, timestamp: '2026-01-01T00:00:00.000Z' })
  const session = name => path.join(sessions, cwdSlug(cwd), name)

  await check('lfLines splits on LF only (CRLF trimmed) and survives multi-byte characters split across chunks', async () => {
    const bytes = Buffer.from('a b c\rd\r\n你好\nlast')
    async function* chunks() { for (let i = 0; i < bytes.length; i += 3) yield bytes.subarray(i, i + 3) }
    const lines = []; for await (const line of lfLines(chunks())) lines.push(line)
    assert.deepEqual(lines, ['a b c\rd', '你好', 'last'])
  })
  await check('the session scanner reads valid JSONL records that contain raw U+2028/U+2029', async () => {
    const file = session('unicode-separators.jsonl')
    fs.writeFileSync(file, [header,
      JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'before after end' } }),
      JSON.stringify({ type: 'session_info', id: 'n1', name: 'line name' })].join('\n') + '\n')
    assert.ok(fs.readFileSync(file, 'utf8').includes(' '), 'fixture really contains a raw separator')
    const row = (await scanSessions(cwd, sessions)).find(item => item.path === file)
    assert.ok(row, 'session listed'); assert.equal(row.title, 'before after end'); assert.equal(row.name, 'line name')
  })

  await check('offline rename skips malformed lines like Pi, keeps every original line, and parents on the last valid entry', async () => {
    const file = session('bad-lines.jsonl')
    const original = [header, JSON.stringify({ type: 'message', id: 'e1', message: { role: 'user', content: 'hi' } }), '{"type":"message","id":"broken', 'not json at all',
      JSON.stringify({ type: 'message', id: 'e2', parentId: 'e1', message: { role: 'user', content: 'again' } }), '{"type":"message","id":"truncated-tail'].join('\n')
    fs.writeFileSync(file, original)
    assert.equal(await renameSessionFile(file, '  Renamed  ', sessions), 'Renamed')
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(text.startsWith(original + '\n'), 'original bytes, including malformed lines, are untouched')
    const appended = JSON.parse(text.slice(original.length + 1).trim())
    assert.equal(appended.type, 'session_info'); assert.equal(appended.name, 'Renamed'); assert.equal(appended.parentId, 'e2')
    assert.equal((await scanSessions(cwd, sessions)).find(item => item.path === file).name, 'Renamed')
  })
  await check('an invalid session header is still rejected by rename', async () => {
    const file = session('bad-header.jsonl'); fs.writeFileSync(file, 'garbage\n' + JSON.stringify({ type: 'message', id: 'x' }) + '\n')
    await assert.rejects(renameSessionFile(file, 'Name', sessions)); assert.equal(fs.readFileSync(file, 'utf8').includes('session_info'), false)
  })

  if (process.platform !== 'win32') {
    const probes = []
    const nodeBinary = process.execPath, nodeVersion = 'v24.0.0\n'
    let shellOutput = ''
    const mocks = { child_process: { execFileSync(file, args) { probes.push([file, ...args]); return Buffer.from(args[0] === '--version' ? nodeVersion : shellOutput) } } }
    const { nodeForPi } = load('src/main/agents/backends/pi/invocation.ts', mocks)
    const empty = path.join(tmp, 'empty-path'); fs.mkdirSync(empty)
    const env = tag => ({ PATH: empty, HOME: path.join(tmp, 'home-' + tag), XDG_DATA_HOME: path.join(tmp, 'xdg-' + tag), SHELL: '/bin/sh' })
    await check('a failed Node lookup is cached so repeated launches do not re-run the synchronous login-shell probe', () => {
      const e = env('missing'), realNow = Date.now; let now = realNow()
      Date.now = () => now
      try {
        assert.equal(nodeForPi('/fixture/pi', e), null)
        const first = probes.length; assert.ok(first > 0, 'the first miss really probes')
        for (let i = 0; i < 5; i++) assert.equal(nodeForPi('/fixture/pi', e), null)
        assert.equal(probes.length, first, 'no further probes inside the failure window')
        assert.equal(nodeForPi('/fixture/pi', { ...e, PATH: empty + path.delimiter + empty + path.sep }), null)
        assert.ok(probes.length > first, 'a different environment is probed independently')
        const second = probes.length; now += 31_000
        nodeForPi('/fixture/pi', e); assert.ok(probes.length > second, 'the failure expires so a newly installed Node is noticed')
      } finally { Date.now = realNow }
    })
    await check('a login-shell Node discovery is memoised and revalidated cheaply', () => {
      const e = env('found'); shellOutput = 'banner\n__SPI_NODE_PATH__' + nodeBinary + '\n'
      assert.equal(nodeForPi('/fixture/pi', e), nodeBinary)
      const first = probes.length
      for (let i = 0; i < 5; i++) assert.equal(nodeForPi('/fixture/pi', e), nodeBinary)
      assert.equal(probes.length, first, 'no repeated shell or --version probes')
    })
    await check('an incompatible Node binary is remembered per file stamp instead of being re-executed', () => {
      const old = path.join(tmp, 'old-node'), count = () => probes.filter(probe => probe[0] === old).length
      fs.writeFileSync(old, '#!/bin/sh\n'); fs.chmodSync(old, 0o755)
      const oldMocks = { child_process: { execFileSync(file, args) { probes.push([file, ...args]); return Buffer.from('v18.0.0\n') } } }
      const { validateNodePath } = load('src/main/agents/backends/pi/invocation.ts', oldMocks)
      assert.throws(() => validateNodePath(old, {}), /Configured Node/); assert.throws(() => validateNodePath(old, {}), /Configured Node/)
      assert.equal(count(), 1)
    })

    const { killProcessTree, descendantsOf } = load('src/main/agents/backends/pi/processTree.ts')
    await check('descendantsOf follows only the transitive children of the root', () => {
      const rows = [{ pid: 2, ppid: 1, pgid: 1 }, { pid: 3, ppid: 2, pgid: 3 }, { pid: 4, ppid: 3, pgid: 3 }, { pid: 5, ppid: 9, pgid: 9 }, { pid: 2, ppid: 4, pgid: 1 }]
      assert.deepEqual(descendantsOf(2, rows).map(row => row.pid).sort(), [3, 4])
    })
    if (process.platform === 'linux') await check('process-tree cleanup refuses recycled child PIDs and still kills its writer on table failure', async () => {
      const rootPid = 2147482001, childPid = 2147482002, signals = [], kill = process.kill
      let snapshots = 0
      const stat = (ppid, start) => { const fields = ['S', String(ppid), String(rootPid), ...Array(16).fill('0'), start]; return `1 (fixture) ${fields.join(' ')}` }
      const mocked = load('src/main/agents/backends/pi/processTree.ts', { fs: {
        readdirSync() { snapshots++; return [String(rootPid), String(childPid)] },
        readFileSync(file) { return file.includes('/' + rootPid + '/') ? stat(1, 'root') : stat(rootPid, snapshots > 1 ? 'recycled' : 'original') }
      } })
      const ownedSignals = [], child = { pid: rootPid, exitCode: null, signalCode: null, kill(signal) { ownedSignals.push(signal); return true } }
      process.kill = (pid, signal) => { signals.push([pid, signal]); return true }
      try {
        await mocked.killProcessTree(child)
        assert.deepEqual(ownedSignals, ['SIGSTOP', 'SIGKILL'])
        assert.deepEqual(signals, [[childPid, 'SIGSTOP']], 'a reused PID must never receive the old child\'s SIGKILL')
        const failed = load('src/main/agents/backends/pi/processTree.ts', { fs: { readdirSync() { throw Error('process table unavailable') } } })
        ownedSignals.length = 0; await failed.killProcessTree(child)
        assert.deepEqual(ownedSignals, ['SIGSTOP', 'SIGKILL'], 'failure must not leave the owned writer frozen')
      } finally { process.kill = kill }
    })
    const alive = pid => {
      try { process.kill(pid, 0) } catch { return false }
      try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8')) } catch { return true }
    }
    await check('killProcessTree kills a detached bash-tool style descendant, not just the Pi child', async () => {
      const script = "const { spawn } = require('child_process');" +
        "const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });" +
        "console.log(tool.pid); setInterval(() => {}, 1000)"
      const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
      let tool = 0
      try {
        tool = await new Promise((resolve, reject) => { parent.stdout.once('data', data => resolve(Number(String(data).trim()))); parent.once('error', reject); setTimeout(() => reject(new Error('fixture did not start')), 5000) })
        assert.ok(tool > 0 && alive(tool), 'descendant is running')
        const exited = new Promise(resolve => parent.once('exit', resolve))
        await killProcessTree(parent); await exited
        for (let i = 0; i < 60 && alive(tool); i++) await sleep(50)
        assert.equal(alive(tool), false, 'detached descendant must not survive the SIGKILL of its Pi parent')
      } finally { if (tool && alive(tool)) try { process.kill(tool, 'SIGKILL') } catch {} ; try { parent.kill('SIGKILL') } catch {} }
    })
  }
  console.log('RESULT PASS', checks, 'checks', tmp)
}
main().catch(error => { console.error(error); process.exitCode = 1 })
