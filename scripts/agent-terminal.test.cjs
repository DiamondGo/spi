// Prepared Agent terminal: production service, AgentManager, TerminalManager, preload factory and renderer
// controller on real temporary files. ONLY the PTY spawn, the backend and the IPC pipe are fakes. This is NOT
// real-PTY, Electron, xterm or GUI acceptance. No installed Pi, user HOME/config, model or network.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events'), { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')

if (process.argv[2] !== '--isolated') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-terminal-')))
  try {
    const env = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, 'agent'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'), TMPDIR: home, TMP: home, TEMP: home, CI: '1' }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL']) if (process.env[key] !== undefined) env[key] = process.env[key]
    const run = spawnSync(process.execPath, [__filename, '--isolated'], { cwd: root, env, stdio: 'inherit', timeout: 120000 })
    if (run.error) throw run.error
    process.exitCode = run.status === 0 ? 0 : 1
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
} else {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modules-')))
  const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, sandbox, module)
  const { registerAgentTerminalApi } = load('src/main/agents/agentTerminalApi.ts')
  const { AgentManager } = load('src/main/agents/agentManager.ts')
  const { TerminalManager } = load('src/main/terminalManager.ts')
  const { ApiRegistry } = load('src/main/api/registry.ts')
  const { FixtureAgentBackend } = load('scripts/fixtures/fixtureAgentBackend.ts')
  const shared = load('src/shared/agent/terminal.ts')
  const { createAgentTerminalClient, createAgentTerminalController, agentTerminalKey } = load('src/renderer/src/agentTerminals.ts')

  let checks = 0, completed = false, sessions = 0
  process.once('beforeExit', () => { if (!completed) { console.error('FAIL agent terminal suite did not reach its completion marker'); process.exitCode = 1 } })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const flush = () => wait(40) // TerminalManager batches output for 12 ms.
  const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
  const check = async (name, action) => { await action(); checks++; console.log('PASS', name) }

  /** Fake PTY boundary. Its pid never names a real process, so no signal can leave this test. */
  function fakePty() {
    let data, exit
    const pty = {
      pid: 2147483000, writes: [], sizes: [], paused: 0, resumed: 0, detached: 0, failWrite: false, exitOnSubscribe: false,
      pause() { pty.paused++ }, resume() { pty.resumed++ }, kill() {},
      write(value) { if (pty.failWrite) throw Error('SECRET_NATIVE_PATH'); pty.writes.push(value) }, resize(cols, rows) { pty.sizes.push([cols, rows]) },
      onData(fn) { data = fn; pty.late = fn; return { dispose() { data = undefined; pty.detached++ } } },
      onExit(fn) { exit = fn; pty.lateExit = fn; if (pty.exitOnSubscribe) fn({ exitCode: 3 }); return { dispose() { exit = undefined; pty.detached++ } } },
      data(value) { data?.(value) }, exit(code = 0) { exit?.({ exitCode: code }) },
      get live() { return pty.detached === 0 }
    }
    return pty
  }

  async function host() {
    const cwd = fs.mkdtempSync(path.join(sandbox, 'work-'))
    const manager = new AgentManager(), backend = new FixtureAgentBackend()
    const control = { recover: undefined, close: undefined, onSpawn: undefined, spawnError: false, nextPty: undefined, managerGate: undefined }
    backend.createBinding = async context => {
      const bind = session => ({
        session, management: {
          checkHealth: async () => ({ status: 'healthy' }), rename: async () => {},
          recover: async (next, committed) => { committed(); if (control.recover) await control.recover.promise; return bind(await backend.createSession(next)) },
          close: async () => { if (control.close) await control.close.promise; await session.dispose() }
        }
      })
      return bind(await backend.createSession(context))
    }
    const names = ['open', 'close', 'closeAndWait', 'shutdown', 'checkHealth', 'recover', 'legacyPrompt', 'deliver', 'stop', 'cancel', 'submitMessage', 'editPendingMessage', 'updatePendingMessage', 'finishEditingMessage', 'cancelPendingMessage', 'resumePendingMessages', 'renameSession', 'deleteHistory', 'suggestName', 'compact', 'answerInteraction', 'selectModel', 'setOption', 'setAutomationEnabled']
    manager.registerBackend(backend, Object.fromEntries(names.map(name => [name, () => {}])))
    async function session() {
      const sessionId = 'session-' + ++sessions
      await manager.openSession({ identity: { sessionId, agentBackendId: backend.agentBackendId, profileId: 'test-profile' }, cwd })
      return { sessionId, generation: manager.listSessionBindings().find(item => item.sessionId === sessionId).generation }
    }
    const api = new ApiRegistry(), registrations = []
    for (const kind of ['handle', 'on']) { const original = api[kind].bind(api); api[kind] = (channel, fn, options) => { registrations.push({ channel, remote: options?.remote }); original(channel, fn, options) } }
    const ptys = [], spawns = [], events = [], windows = new Map(), revoked = new Set(), invoked = []
    let ids = 0, managerCalls = 0, factories = 0
    const service = registerAgentTerminalApi({
      api, id: () => 'token-' + ++ids,
      manager: async () => { managerCalls++; if (control.managerGate) await control.managerGate.promise; return manager },
      requireLocal: caller => { if (revoked.has(caller.owner)) throw Error('SECRET_NATIVE_PATH revoked') },
      emitLocal: (caller, channel, payload) => { const value = structuredClone(payload); events.push({ owner: caller.owner, channel, ...value }); windows.get(caller.owner)?.emit(channel, {}, value) },
      createTerminals: emit => {
        factories++
        return new TerminalManager(emit, (shell, args, options) => {
          if (control.spawnError) throw Error('SECRET_NATIVE_PATH spawn failed')
          const pty = control.nextPty ?? fakePty(); control.nextPty = undefined
          spawns.push({ shell, args, cwd: options.cwd, cols: options.cols, rows: options.rows }); ptys.push(pty); control.onSpawn?.()
          return pty
        })
      }
    })
    /** One window: the production preload factory over an in-process pipe with structured cloning. */
    function window(name) {
      const owner = 'local:' + name, caller = { kind: 'local', owner, mainFrame: true, sender: {} }, renderer = new EventEmitter()
      windows.set(owner, renderer)
      const preload = shared.createAgentTerminalPreload({
        invoke: (channel, ...args) => { invoked.push(channel); const sent = structuredClone(args); return Promise.resolve().then(() => api.invoke(channel, caller, sent)).then(value => structuredClone(value)) },
        send: (channel, ...args) => { api.send(channel, caller, structuredClone(args)) },
        on: (channel, fn) => renderer.on(channel, fn), removeListener: (channel, fn) => renderer.removeListener(channel, fn)
      })
      return { owner, caller, renderer, preload, client: createAgentTerminalClient(preload), events: () => events.filter(event => event.owner === owner) }
    }
    return { cwd, manager, backend, control, api, registrations, ptys, spawns, events, revoked, invoked, service, session, window,
      get managerCalls() { return managerCalls }, get factories() { return factories } }
  }
  const value = async result => { const reply = await result; assert.equal(reply.ok, true, JSON.stringify(reply)); return reply.value }
  const refused = async (result, code) => assert.deepEqual(await result, { ok: false, error: { code } })
  const opened = (w, target) => value(w.preload.open({ target, cols: 80, rows: 12 }))
  const attach = (w, target, terminalId) => value(w.preload.attach({ target, terminalId }))
  const keys = (target, info) => ({ target, terminalId: info.terminalId, attachmentToken: info.attachmentToken })

  ;(async () => {
    await check('registration is local-only and performs no manager, PTY or event work', async () => {
      const h = await host(), channels = [...Object.values(shared.AGENT_TERMINAL_CHANNELS), ...Object.values(shared.AGENT_TERMINAL_SENDS)]
      assert.deepEqual(h.registrations.map(item => item.channel).sort(), channels.sort())
      assert.ok(h.registrations.every(item => item.remote === false))
      const remote = { kind: 'remote', owner: 'remote:device', deviceId: 'device' }
      for (const channel of Object.values(shared.AGENT_TERMINAL_CHANNELS)) assert.throws(() => h.api.invoke(channel, remote, [{}]), /Unavailable operation/)
      for (const channel of Object.values(shared.AGENT_TERMINAL_SENDS)) assert.throws(() => h.api.send(channel, remote, [{}]), /Unavailable operation/)
      assert.equal(h.managerCalls, 0); assert.equal(h.factories, 0); assert.equal(h.events.length, 0)
      h.service.close(); assert.equal(h.factories, 0)
    })

    await check('strict DTOs reject extra, missing and malformed fields before the manager or a PTY is touched', async () => {
      const h = await host(), w = h.window('a'), target = await h.session()
      const good = { target, cols: 80, rows: 12 }
      for (const bad of [undefined, null, [], 'x', {}, { ...good, cwd: '/' }, { ...good, owner: w.owner }, { ...good, target: { ...target, cwd: '/' } },
        { ...good, target: { sessionId: target.sessionId } }, { ...good, target: { ...target, generation: 0 } }, { ...good, target: { ...target, generation: '1' } },
        { ...good, target: { ...target, sessionId: '' } }, { ...good, target: { ...target, sessionId: 'x'.repeat(257) } }, { ...good, cols: 0 }, { ...good, rows: 1.5 }, { ...good, cols: 1001 }, { ...good, rows: NaN }])
        await refused(w.preload.open(bad), 'invalid-request')
      await refused(h.api.invoke('agent-terminal:open', w.caller, [good, good]), 'invalid-request')
      await refused(h.api.invoke('agent-terminal:open', w.caller, []), 'invalid-request')
      await refused(w.preload.attach({ target, terminalId: '' }), 'invalid-request')
      await refused(w.preload.get({ target, terminalId: 'x' }), 'invalid-request')
      await refused(w.preload.close({ target, terminalId: 'x', force: true }), 'invalid-request')
      assert.equal(h.managerCalls, 0); assert.equal(h.factories, 0)
      const info = await opened(w, target); await attach(w, target, info.terminalId)
      const current = await value(w.preload.get({ target }))
      for (const bad of [{ ...keys(target, current), data: '' }, { ...keys(target, current), data: 'x'.repeat(65537) }, { ...keys(target, current), data: 1 }, { ...keys(target, current), data: 'x', extra: 1 }, { target, terminalId: current.terminalId, data: 'x' }]) w.preload.write(bad)
      for (const bad of [{ ...keys(target, current), cols: 90 }, { ...keys(target, current), cols: -1, rows: 3 }]) w.preload.resize(bad)
      for (const seq of [0, -1, 1.5, '1']) w.preload.acknowledge({ ...keys(target, current), seq })
      h.api.send('agent-terminal:write', w.caller, [{ ...keys(target, current), data: 'x' }, 'extra'])
      assert.deepEqual(h.ptys[0].writes, []); assert.deepEqual(h.ptys[0].sizes, []); assert.equal(w.events().length, 0)
      h.service.close()
    })

    await check('cwd comes from the host binding; one PTY per session; hidden reopen keeps it and its token', async () => {
      const h = await host(), w = h.window('a'), target = await h.session()
      assert.equal(await value(w.preload.get({ target })), null); assert.equal(h.factories, 0)
      const info = await opened(w, target)
      assert.deepEqual(Object.keys(info).sort(), ['attachmentToken', 'cols', 'cwd', 'generation', 'pid', 'rows', 'sessionId', 'shell', 'terminalId'])
      assert.equal(info.sessionId, target.sessionId); assert.equal(info.generation, target.generation); assert.equal(info.cwd, h.cwd); assert.equal(h.spawns[0].cwd, h.cwd)
      const [again, third] = await Promise.all([opened(w, target), opened(w, target)])
      assert.equal(again.terminalId, info.terminalId); assert.equal(third.attachmentToken, info.attachmentToken); assert.equal(h.spawns.length, 1); assert.equal(h.factories, 1)
      const other = await h.session(), second = await opened(w, other)
      assert.notEqual(second.terminalId, info.terminalId); assert.equal(h.spawns.length, 2)
      h.service.close(); assert.ok(h.ptys.every(pty => !pty.live))
    })

    await check('only the owning window may read, attach, type, acknowledge, close or receive', async () => {
      const h = await host(), a = h.window('a'), b = h.window('b'), target = await h.session()
      const info = await opened(a, target), snap = await attach(a, target, info.terminalId)
      for (const result of [b.preload.open({ target, cols: 80, rows: 12 }), b.preload.attach({ target, terminalId: info.terminalId }), b.preload.get({ target }), b.preload.close({ target, terminalId: info.terminalId })]) await refused(result, 'conflict')
      b.preload.write({ ...keys(target, snap), data: 'stolen' }); b.preload.resize({ ...keys(target, snap), cols: 90, rows: 20 })
      h.ptys[0].data('secret'); await flush()
      assert.deepEqual(h.ptys[0].writes, []); assert.deepEqual(h.ptys[0].sizes, []); assert.equal(b.events().length, 0)
      assert.equal(a.events().length, 1); assert.equal(a.events()[0].channel, 'terminal:event')
      b.preload.acknowledge({ ...keys(target, snap), seq: a.events()[0].seq }); h.ptys[0].data('next'); await flush()
      assert.equal(a.events().length, 1, 'a foreign ACK must not release backpressure')
      h.service.close()
    })

    await check('attach replaces the token and keeps seq, history, ACK and backpressure', async () => {
      const h = await host(), w = h.window('a'), target = await h.session()
      const info = await opened(w, target)
      h.ptys[0].data('before-attach'); await flush(); assert.equal(w.events().length, 0)
      const first = await attach(w, target, info.terminalId)
      assert.notEqual(first.attachmentToken, info.attachmentToken); assert.equal(first.history, 'before-attach'); assert.equal(first.seq, 0)
      w.preload.write({ ...keys(target, info), data: 'old-token' }); w.preload.write({ ...keys(target, first), data: 'typed' })
      assert.deepEqual(h.ptys[0].writes, ['typed'])
      h.ptys[0].data('one'); await flush(); h.ptys[0].data('two'); await flush()
      assert.deepEqual(w.events().map(event => [event.data, event.seq, event.attachmentToken, event.generation, event.sessionId]), [['one', 1, first.attachmentToken, target.generation, target.sessionId]])
      w.preload.acknowledge({ ...keys(target, info), seq: 1 }); w.preload.acknowledge({ ...keys(target, first), seq: 99 }); await flush(); assert.equal(w.events().length, 1)
      w.preload.acknowledge({ ...keys(target, first), seq: 1 }); await flush(); assert.equal(w.events()[1].data, 'two'); assert.equal(w.events()[1].seq, 2)
      h.ptys[0].data('three')
      const second = await attach(w, target, info.terminalId)
      assert.equal(second.history, 'before-attachonetwothree'); assert.equal(second.seq, 2); assert.notEqual(second.attachmentToken, first.attachmentToken)
      h.ptys[0].data('four'); await flush(); assert.equal(w.events()[2].data, 'four'); assert.equal(w.events()[2].attachmentToken, second.attachmentToken)
      w.preload.resize({ ...keys(target, first), cols: 100, rows: 30 }); w.preload.resize({ ...keys(target, second), cols: 101, rows: 31 })
      assert.deepEqual(h.ptys[0].sizes, [[101, 31]]); assert.equal((await value(w.preload.get({ target }))).attachmentToken, second.attachmentToken)
      h.service.close()
    })

    await check('natural exit reports once and a late close cannot kill the replacement shell', async () => {
      const h = await host(), w = h.window('a'), target = await h.session()
      const info = await opened(w, target); await attach(w, target, info.terminalId)
      h.ptys[0].exit(7); h.ptys[0].lateExit({ exitCode: 7 }); h.ptys[0].late('ghost'); await flush()
      assert.deepEqual(w.events().map(event => [event.type, event.reason, event.exitCode]), [['exit', 'exit', 7]])
      const next = await opened(w, target); assert.notEqual(next.terminalId, info.terminalId)
      await value(w.preload.close({ target, terminalId: info.terminalId })); assert.ok(h.ptys[1].live)
      await value(w.preload.close({ target, terminalId: next.terminalId })); assert.ok(!h.ptys[1].live)
      await value(w.preload.close({ target, terminalId: next.terminalId }))
      assert.deepEqual(w.events().slice(1).map(event => [event.type, event.reason]), [['exit', 'closed']])
      h.service.close()
    })

    await check('native failures surface only as controlled codes', async () => {
      const h = await host(), w = h.window('a'), target = await h.session()
      h.control.spawnError = true; await refused(w.preload.open({ target, cols: 80, rows: 12 }), 'unavailable'); h.control.spawnError = false
      const dying = fakePty(); dying.exitOnSubscribe = true; h.control.nextPty = dying
      assert.equal((await w.preload.open({ target, cols: 80, rows: 12 })).ok, false)
      const info = await opened(w, target); h.ptys.at(-1).failWrite = true
      w.preload.write({ ...keys(target, info), data: 'x' })
      assert.deepEqual(w.events().map(event => [event.type, event.message]), [['error', 'unavailable']])
      assert.ok(!JSON.stringify(h.events).includes('SECRET'))
      h.service.close()
    })

    for (const outcome of ['success', 'failure']) await check('recovery ' + outcome + ' closes the old generation synchronously and never rebinds or reopens it', async () => {
      const h = await host(), w = h.window('a'), target = await h.session()
      const info = await opened(w, target), snap = await attach(w, target, info.terminalId)
      h.ptys[0].data('unacknowledged'); await flush()
      h.control.recover = deferred()
      const recovery = h.manager.recover(target); recovery.catch(() => {})
      // Everything below happens before the backend has recovered anything.
      assert.ok(!h.ptys[0].live)
      assert.deepEqual(w.events().filter(event => event.type === 'exit').map(event => [event.reason, event.generation, event.terminalId]), [['session-recovering', target.generation, info.terminalId]])
      const count = w.events().length
      w.preload.write({ ...keys(target, snap), data: 'late' }); w.preload.resize({ ...keys(target, snap), cols: 99, rows: 9 }); w.preload.acknowledge({ ...keys(target, snap), seq: 1 })
      await refused(w.preload.open({ target, cols: 80, rows: 12 }), 'conflict')
      await refused(w.preload.attach({ target, terminalId: info.terminalId }), 'conflict')
      assert.equal(await value(w.preload.get({ target })), null)
      if (outcome === 'success') h.control.recover.resolve(); else h.control.recover.reject(Error('SECRET_NATIVE_PATH'))
      if (outcome === 'success') {
        const binding = await recovery, next = { sessionId: binding.sessionId, generation: binding.generation }
        assert.ok(next.generation > target.generation); assert.equal(h.spawns.length, 1, 'no automatic reopen')
        await refused(w.preload.open({ target, cols: 80, rows: 12 }), 'conflict')
        await refused(w.preload.get({ target }), 'conflict')
        assert.equal(await value(w.preload.get({ target: next })), null)
        const fresh = await opened(w, next), attached = await attach(w, next, fresh.terminalId)
        assert.notEqual(fresh.terminalId, info.terminalId); assert.equal(attached.history, '')
        h.ptys[0].late('ghost'); h.ptys[0].lateExit({ exitCode: 1 })
        w.preload.write({ ...keys(target, snap), data: 'old' }); w.preload.write({ ...keys(next, snap), data: 'old-token' })
        await value(w.preload.close({ target, terminalId: info.terminalId })); await value(w.preload.close({ target, terminalId: fresh.terminalId }))
        await flush(); assert.equal(w.events().length, count); assert.ok(h.ptys[1].live); assert.deepEqual(h.ptys[1].writes, [])
        h.ptys[1].data('new'); await flush()
        w.preload.acknowledge({ ...keys(target, snap), seq: 1 }); h.ptys[1].data('held'); await flush()
        assert.equal(w.events().length, count + 1, 'an old ACK must not release the replacement')
      } else {
        await assert.rejects(recovery)
        assert.equal(h.manager.sessionMode(target), 'recovery-failed')
        await refused(w.preload.open({ target, cols: 80, rows: 12 }), 'conflict')
        await refused(w.preload.attach({ target, terminalId: info.terminalId }), 'conflict')
        w.preload.write({ ...keys(target, snap), data: 'late' })
        assert.equal(await value(w.preload.get({ target })), null)
        h.ptys[0].late('ghost'); await flush(); assert.equal(w.events().length, count); assert.equal(h.spawns.length, 1)
        h.control.recover = undefined
        const binding = await h.manager.recover(target); assert.equal(h.spawns.length, 1)
        await opened(w, { sessionId: binding.sessionId, generation: binding.generation }); assert.equal(h.spawns.length, 2)
      }
      assert.deepEqual(h.ptys[0].writes, []); assert.deepEqual(h.ptys[0].sizes, [])
      h.service.close()
    })

    await check('recovery or release re-entering the spawn leaves no PTY behind', async () => {
      const h = await host(), w = h.window('a'), target = await h.session()
      h.control.recover = deferred(); let recovery
      h.control.onSpawn = () => { h.control.onSpawn = undefined; recovery = h.manager.recover(target); recovery.catch(() => {}) }
      await refused(w.preload.open({ target, cols: 80, rows: 12 }), 'conflict')
      assert.ok(!h.ptys[0].live); h.control.recover.resolve(); await recovery
      const other = await h.session()
      h.control.onSpawn = () => { h.control.onSpawn = undefined; h.service.release(w.owner) }
      assert.equal((await w.preload.open({ target: other, cols: 80, rows: 12 })).ok, false)
      assert.ok(!h.ptys[1].live); assert.equal(w.events().length, 0)
      h.service.close()
    })

    await check('session close invalidates at once; failed cleanup remains management-only until explicit close succeeds', async () => {
      const h = await host(), w = h.window('a'), target = await h.session()
      const info = await opened(w, target), snap = await attach(w, target, info.terminalId)
      h.control.close = deferred()
      const closing = h.manager.closeSession(target.sessionId); closing.catch(() => {})
      assert.ok(!h.ptys[0].live); assert.deepEqual(w.events().map(event => event.reason), ['closed'])
      w.preload.write({ ...keys(target, snap), data: 'late' })
      await refused(w.preload.open({ target, cols: 80, rows: 12 }), 'conflict')
      await refused(w.preload.attach({ target, terminalId: info.terminalId }), 'conflict')
      h.control.close.reject(Error('SECRET_NATIVE_PATH')); await assert.rejects(closing)
      assert.equal(h.manager.sessionMode(target), 'recovery-failed')
      await refused(w.preload.open({ target, cols: 80, rows: 12 }), 'conflict'); assert.equal(h.ptys.length, 1)
      h.control.close = undefined; await h.manager.closeSession(target.sessionId)
      assert.ok(!h.ptys[0].live); await refused(w.preload.open({ target, cols: 80, rows: 12 }), 'unavailable')
      await value(w.preload.close({ target, terminalId: info.terminalId }))
      assert.deepEqual(h.ptys[0].writes, [])
      h.service.close()
    })

    await check('late calls after window release, lost qualification or disposal do nothing', async () => {
      const h = await host(), a = h.window('a'), b = h.window('b'), target = await h.session(), other = await h.session()
      h.control.managerGate = deferred()
      const pending = a.preload.open({ target, cols: 80, rows: 12 }); await wait(0)
      h.service.release(a.owner); h.control.managerGate.resolve(); await refused(pending, 'unavailable'); assert.equal(h.spawns.length, 0)
      h.control.managerGate = deferred()
      const revoked = a.preload.open({ target, cols: 80, rows: 12 }); await wait(0)
      h.revoked.add(a.owner); h.control.managerGate.resolve(); await refused(revoked, 'unavailable'); assert.equal(h.spawns.length, 0)
      h.revoked.delete(a.owner); h.control.managerGate = undefined
      const mine = await opened(a, target), theirs = await opened(b, other), snap = await attach(a, target, mine.terminalId)
      h.revoked.add(a.owner)
      a.preload.write({ ...keys(target, snap), data: 'revoked' }); h.ptys[0].data('hidden'); await flush()
      assert.equal(a.events().length, 0); assert.deepEqual(h.ptys[0].writes, [])
      h.service.release(a.owner); h.revoked.delete(a.owner)
      assert.ok(!h.ptys[0].live); assert.ok(h.ptys[1].live); assert.equal(a.events().length, 0)
      h.service.close()
      assert.ok(!h.ptys[1].live)
      await refused(b.preload.open({ target: other, cols: 80, rows: 12 }), 'unavailable')
      b.preload.write({ ...keys(other, theirs), data: 'x' }); assert.deepEqual(h.ptys[1].writes, []); assert.equal(b.events().length, 0)
      await h.manager.recover(target); assert.equal(h.events.length, 0)
    })

    await check('preload ignores legacy payloads and unsubscribes cleanly', async () => {
      const h = await host(), w = h.window('a'), seen = []
      const off = w.preload.onEvent(event => seen.push(event))
      w.renderer.emit('terminal:event', {}, { type: 'data', sessionId: 's', terminalId: 't', seq: 1, data: 'legacy' })
      w.renderer.emit('terminal:event', {}, { type: 'exit', sessionId: 's', generation: 1, terminalId: 't', attachmentToken: 'a', reason: 'closed' })
      off(); assert.equal(seen.length, 1); assert.equal(w.renderer.listenerCount('terminal:event'), 0)
      h.service.close()
    })

    const sink = () => { const log = { text: [], done: [], ready: 0, hold: false }; log.sink = { write(data, done) { log.text.push(data); if (log.hold) log.done.push(done); else done() }, ready() { log.ready++ } }; return log }

    await check('controller keeps a hidden PTY, ACKs consumed output and disables replaced connections', async () => {
      const h = await host(), w = h.window('a'), target = await h.session(), key = agentTerminalKey(target)
      const c = createAgentTerminalController(w.client)
      await Promise.all([c.open(target), c.open(target)]); assert.equal(h.spawns.length, 1)
      h.ptys[0].data('history')
      const first = sink(), connection = c.connect(target, first.sink)
      connection.input('too-early'); connection.resize(70, 20); await wait(5)
      assert.deepEqual(first.text, ['history']); assert.equal(first.ready, 1); assert.deepEqual(h.ptys[0].writes, []); assert.deepEqual(h.ptys[0].sizes, [[70, 20]])
      connection.input('a'.repeat(16383) + '\u{1F600}' + 'b')
      assert.equal(h.ptys[0].writes.join(''), 'a'.repeat(16383) + '\u{1F600}' + 'b'); assert.equal(h.ptys[0].writes[0].length, 16383)
      const calls = h.invoked.length
      c.hide(target); assert.equal(c.getState().terminals[key].hidden, true); assert.ok(h.ptys[0].live)
      first.hold = true; h.ptys[0].data('hidden-1'); await flush(); h.ptys[0].data('hidden-2'); await flush()
      assert.deepEqual(first.text.slice(1), ['hidden-1'], 'backpressure holds until the sink consumed it')
      first.done.shift()(); await flush(); assert.deepEqual(first.text.slice(1), ['hidden-1', 'hidden-2'])
      await c.toggle(target); assert.equal(c.getState().terminals[key].hidden, false); assert.equal(c.getState().terminals[key].focusRequest, 2); assert.equal(h.invoked.length, calls)
      const second = sink(), replacement = c.connect(target, second.sink); await wait(5)
      const written = h.ptys[0].writes.length
      connection.input('stale'); connection.resize(11, 11); first.done.shift()()
      assert.equal(h.ptys[0].writes.length, written); assert.equal(h.ptys[0].sizes.length, 1)
      replacement.input('fresh'); assert.equal(h.ptys[0].writes.at(-1), 'fresh')
      h.ptys[0].data('after'); await flush(); assert.equal(second.text.at(-1), 'after'); assert.equal(first.text.length, 3)
      await c.reattach()
      assert.equal(c.getState().terminals[key].attachment, 2); replacement.input('disabled'); assert.equal(h.ptys[0].writes.at(-1), 'fresh')
      const third = sink(), again = c.connect(target, third.sink); await wait(5)
      assert.ok(third.text[0].endsWith('after')); again.input('back'); assert.equal(h.ptys[0].writes.at(-1), 'back')
      c.dispose(); again.input('gone'); assert.equal(h.ptys[0].writes.at(-1), 'back'); assert.ok(h.ptys[0].live); assert.equal(w.renderer.listenerCount('terminal:event'), 0)
      h.service.close()
    })

    for (const outcome of ['success', 'failure']) await check('controller drops the view on recovery ' + outcome + ' and opens again only on request', async () => {
      const h = await host(), w = h.window('a'), target = await h.session(), key = agentTerminalKey(target)
      const c = createAgentTerminalController(w.client)
      await c.open(target); const log = sink(), connection = c.connect(target, log.sink); await wait(5)
      const opens = () => h.invoked.filter(channel => channel === 'agent-terminal:open').length
      h.control.recover = deferred(); const recovery = h.manager.recover(target); recovery.catch(() => {})
      assert.deepEqual(c.getState().terminals, {}); connection.input('stale')
      await c.reattach(); assert.equal(opens(), 1)
      await c.open(target); assert.equal(c.getState().errors[key], 'conflict'); assert.deepEqual(c.getState().terminals, {})
      if (outcome === 'success') { h.control.recover.resolve(); await recovery } else { h.control.recover.reject(Error('x')); await assert.rejects(recovery) }
      await c.reattach(); await flush()
      assert.deepEqual(c.getState().terminals, {}); assert.equal(opens(), 2, 'only the explicit requests'); assert.equal(h.spawns.length, 1); assert.deepEqual(h.ptys[0].writes, [])
      c.dispose(); h.service.close()
    })

    await check('controller discards a late open after invalidation and forgets vanished terminals on reattach', async () => {
      const h = await host(), w = h.window('a'), target = await h.session(), key = agentTerminalKey(target)
      const c = createAgentTerminalController(w.client)
      const pending = c.open(target); assert.equal(c.getState().opening[key], true)
      c.invalidate(target); assert.deepEqual(c.getState().opening, {}); await pending; await wait(5)
      assert.deepEqual(c.getState().terminals, {}); assert.deepEqual(c.getState().errors, {}); assert.equal(h.spawns.length, 1); assert.ok(!h.ptys[0].live)
      await c.open(target); assert.equal(h.spawns.length, 2)
      h.service.release(w.owner) // Silent host-side removal, as after a lost window.
      assert.ok(c.getState().terminals[key]); await c.reattach(); assert.deepEqual(c.getState().terminals, {}); assert.equal(h.spawns.length, 2)
      await c.open(target); await c.close(target); assert.deepEqual(c.getState().terminals, {}); assert.ok(!h.ptys[2].live)
      c.dispose(); h.service.close()
    })

    await check('renderer sources use the injected client, never legacy window terminal calls', async () => {
      for (const file of ['src/renderer/src/agentTerminals.ts', 'src/renderer/src/components/AgentTerminalPanel.tsx']) {
        const source = fs.readFileSync(path.join(root, file), 'utf8')
        assert.ok(!/window\.spi|from '\.\.?\/(\.\.\/)?(terminals|store|preferences)'|TerminalPanel'/.test(source), file)
      }
    })

    completed = true
    console.log(`RESULT PASS ${checks} agent terminal checks (fake PTY/IPC/backend; not real PTY or GUI acceptance)`)
  })().catch(error => { completed = true; console.error(error); process.exitCode = 1 })
}
