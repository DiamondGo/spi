// Formal M3 joint gate: the production out/ applicationCore + services chunk + preload + renderer,
// an in-memory fixture backend injected ONLY through the createServices boundary, real Electron and
// a loopback v3 remote window. No recompiled core, no production fixture switch, no real Pi/model.
//
// It drives the formal AgentApp/AgentStore through the DOM (Settings -> piPath, directory tree ->
// .btn-new), proves the launcher selection really flows through resolveLauncher into detect/create
// (the fixture records the selection each session used), and adds the dual-v3 joint scenarios: a
// controlling remote window, a read-only viewer, remote fs:list-dirs, and remote Settings hiding the
// host-machine Pi/Node editors.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')

const root = path.resolve(__dirname, '..')
const out = path.join(root, 'out')
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

if (process.argv[2] !== '--isolated') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-remote-smoke-')))
  try {
    const env = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, 'agent'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'), TMPDIR: home, TMP: home, TEMP: home, CI: '1' }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE', 'SPI_TEST_VIRTUAL_DISPLAY']) if (process.env[key] !== undefined) env[key] = process.env[key]
    const run = spawnSync(process.execPath, [__filename, '--isolated'], { cwd: root, env, stdio: 'inherit', timeout: 300000 })
    if (run.error) throw run.error
    process.exitCode = run.status === 0 ? 0 : 1
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
} else {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-remote-smoke-run-')))
  const reportDir = path.join(root, '.pi/verification/agent-remote-smoke', new Date().toISOString().replace(/[:.]/g, '-'))
  const results = []
  let completed = false
  process.once('beforeExit', () => { if (!completed) { console.error('FAIL agent-remote-smoke completion marker missing'); process.exitCode = 1 } })
  const check = async (name, fn) => { await fn(); results.push(name); console.log('PASS', name) }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const waitFor = async (fn, label, timeout = 20000) => { const end = Date.now() + timeout; while (Date.now() < end) { const value = await fn(); if (value) return value; await delay(80) } throw new Error('Timed out: ' + label) }

  // Minimal CDP client over one renderer page (mirrors scripts/smoke.cjs connectPage).
  async function connectPage(target) {
    const page = { errors: [], pending: new Map(), targetId: target.id }
    const ws = page.ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('CDP connect failed')) })
    let seq = 0
    ws.onmessage = event => {
      const msg = JSON.parse(event.data)
      if (msg.id) { const request = page.pending.get(msg.id); if (!request) return; page.pending.delete(msg.id); msg.error ? request.reject(new Error(JSON.stringify(msg.error))) : request.resolve(msg.result) }
      else if (msg.method === 'Runtime.exceptionThrown') page.errors.push(msg)
    }
    page.send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; const timer = setTimeout(() => { page.pending.delete(id); reject(new Error('CDP timeout: ' + method)) }, 20000); page.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v) }, reject: e => { clearTimeout(timer); reject(e) } }); ws.send(JSON.stringify({ id, method, params })) })
    page.eval = async expression => { const response = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails)); return response.result.value }
    page.close = () => { try { ws.close() } catch {} }
    await page.send('Runtime.enable')
    return page
  }

  ;(async () => {
    let log = ''
    const instances = []
    try {
      // 1. The formal core must be the current build; fixtures never leak into the production graph.
      const manifest = JSON.parse(fs.readFileSync(path.join(out, 'main/applicationCore.dependencies.json')))
      for (const file of manifest.chunks) {
        assert.equal(hash(path.join(out, 'main', file.file)), file.sha256, 'core chunk hash: ' + file.file)
        assert.ok(file.modules.every(name => !name.includes('scripts/fixtures')), 'no fixture in core graph: ' + file.file)
      }
      const indexSrc = fs.readFileSync(path.join(out, 'main/index.js'), 'utf8')
      const servicesChunk = /import\(["'](\.\/chunks\/applicationServices-[^"']+\.js)["']\)/.exec(indexSrc)?.[1]
      assert.ok(servicesChunk, 'production entry imports a services chunk')
      // P2-1: record and verify the preload/renderer artifacts too, and prove no fixture id ships.
      const preloadHash = hash(path.join(out, 'preload/index.cjs'))
      const rendererAssets = fs.readdirSync(path.join(out, 'renderer/assets')).sort()
      const rendererHashes = Object.fromEntries(rendererAssets.map(name => [name, hash(path.join(out, 'renderer/assets', name))]))
      const productionText = [
        ...fs.readdirSync(path.join(out, 'main')).filter(name => name.endsWith('.js')).map(name => path.join(out, 'main', name)),
        ...fs.readdirSync(path.join(out, 'main/chunks')).filter(name => name.endsWith('.js')).map(name => path.join(out, 'main/chunks', name)),
        ...rendererAssets.filter(name => name.endsWith('.js')).map(name => path.join(out, 'renderer/assets', name)),
      ].map(file => fs.readFileSync(file, 'utf8')).join('\n')
      assert.equal(productionText.includes('fixture-memory'), false, 'no fixture id in the production main/renderer bundles')

      // 2. Bundle ONLY the fixture wiring; the core/services/preload/renderer stay loaded from out/.
      const esbuild = require('esbuild')
      const fixtureBundle = path.join(work, 'fixture.cjs')
      esbuild.buildSync({ entryPoints: [path.join(root, 'scripts/fixtures/remoteSmokePiBackend.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: fixtureBundle, logLevel: 'error' })

      const workspace = path.join(work, 'workspace')
      fs.mkdirSync(workspace, { recursive: true })
      fs.mkdirSync(path.join(workspace, 'sample-dir'), { recursive: true })
      fs.writeFileSync(path.join(workspace, 'remote-smoke.txt'), 'sPi remote smoke fixture\n')

      // 3. Main entry: load the formal core + services from out/, inject the fixture, start.
      // findPi follows the manual selection (null until pi:set-path), so "no Pi" is a real state.
      const mainEntry = path.join(work, 'main.cjs')
      fs.writeFileSync(mainEntry, [
        "const electron = require('electron')",
        "const { app } = electron",
        "const fs = require('node:fs'), path = require('node:path'), { pathToFileURL } = require('node:url')",
        "const OUT = process.env.SPI_REMOTE_SMOKE_OUT, FIXTURE = process.env.SPI_REMOTE_SMOKE_FIXTURE",
        "const USERDATA = process.env.SPI_REMOTE_SMOKE_USERDATA, WORKSPACE = process.env.SPI_REMOTE_SMOKE_WORKSPACE",
        "app.setName('spi-remote-smoke')",
        ";(async () => {",
        "  const { createApplicationCore } = await import(pathToFileURL(path.join(OUT, 'main/applicationCore.js')).href)",
        "  const indexSrc = fs.readFileSync(path.join(OUT, 'main/index.js'), 'utf8')",
        "  const chunk = /import\\([\"'](\\.\\/chunks\\/(applicationServices-[^\"']+\\.js))[\"']\\)/.exec(indexSrc)[1]",
        "  const { createApplicationServices } = await import(pathToFileURL(path.join(OUT, 'main', chunk)).href)",
        "  const { createRemoteSmokePiBackend } = require(FIXTURE)",
        "  const createServices = selected => {",
        "    const services = createApplicationServices(selected)",
        "    return { ...services, PiAgentBackend: createRemoteSmokePiBackend(USERDATA), findPi: async () => services.loadManualPiPath() }",
        "  }",
        "  const paths = { userData: USERDATA, home: WORKSPACE, dataHome: process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local/share'), mainDirectory: path.join(OUT, 'main'), resourcesDirectory: path.join(OUT, 'main') }",
        "  const core = createApplicationCore({ electron, paths, environment: { platform: process.platform, arch: process.arch, execPath: process.execPath, argv: process.argv, cwd: WORKSPACE, hostName: process.env.SPI_REMOTE_SMOKE_NAME, remoteTestMode: 'loopback' }, createServices, onProcessExit: () => () => {} })",
        "  await app.whenReady()",
        "  core.start()",
        "  globalThis.__spiCore = core",
        "  process.on('SIGTERM', () => { core.dispose().then(() => app.exit(0), error => { console.error('[remote-smoke dispose]', error); app.exit(1) }) })",
        "})().catch(error => { console.error('[remote-smoke main]', error); app.exit(1) })",
      ].join('\n'))

      // 4. Real Electron instances (host + client, later an observer) over a loopback v3 relay.
      const headless = process.platform === 'linux' ? ['--ozone-platform=x11', '--disable-gpu'] : []
      async function launchInstance(instanceProfile, name) {
        const instanceEnv = { ...process.env, SPI_TEST_REMOTE: 'loopback', SPI_REMOTE_SMOKE_OUT: out, SPI_REMOTE_SMOKE_FIXTURE: fixtureBundle, SPI_REMOTE_SMOKE_USERDATA: instanceProfile, SPI_REMOTE_SMOKE_WORKSPACE: workspace, SPI_REMOTE_SMOKE_NAME: name }
        delete instanceEnv.ELECTRON_RUN_AS_NODE
        let instanceLog = ''
        const instance = { name, profile: instanceProfile }
        instances.push(instance)
        instance.child = spawn(require('electron'), [mainEntry, ...headless, '--user-data-dir=' + instanceProfile, '--remote-debugging-port=0'], { cwd: root, env: instanceEnv, stdio: ['ignore', 'pipe', 'pipe'] })
        instance.child.stdout.on('data', d => { instanceLog += d; log += d })
        instance.child.stderr.on('data', d => { instanceLog += d; log += d })
        instance.exited = false
        instance.child.once('exit', () => { instance.exited = true })
        // Teardown goes through core.dispose() (the SIGTERM handler in the fixture main entry), then
        // waits for the child's exit so the work directory is only removed after Chromium is gone.
        // SIGKILL is a timeout fallback, not the normal path.
        instance.stop = async () => {
          if (instance.exited) return instance.exitCode
          const gone = new Promise(resolve => instance.child.once('exit', (code, signal) => { instance.exitCode = code; instance.exitSignal = signal; resolve() }))
          try { instance.child.kill('SIGTERM') } catch {}
          if (await Promise.race([gone, delay(10000).then(() => 'timeout')]) === 'timeout') { try { instance.child.kill('SIGKILL') } catch {}; await gone }
          return instance.exitCode
        }
        const instanceEndpoint = await waitFor(() => instanceLog.match(/DevTools listening on (ws:\/\/\S+)/)?.[1], name + ' debugger endpoint', 40000)
        instance.origin = 'http://' + new URL(instanceEndpoint).host
        instance.listPages = async () => { try { return await (await fetch(instance.origin + '/json/list', { signal: AbortSignal.timeout(3000) })).json() } catch { return [] } }
        instance.localTarget = await waitFor(async () => (await instance.listPages()).find(p => p.type === 'page' && p.webSocketDebuggerUrl), name + ' local renderer target', 40000)
        instance.local = await connectPage(instance.localTarget)
        await waitFor(() => instance.local.eval(`!!document.querySelector('.titlebar')`), name + ' local renderer mounted', 40000)
        return instance
      }
      // Open the next remote window of an instance and attach CDP to it.
      async function attachRemoteWindow(instance, knownTargetId) {
        const target = await waitFor(async () => (await instance.listPages()).find(p => p.type === 'page' && p.webSocketDebuggerUrl && p.id !== knownTargetId), 'remote renderer target', 40000)
        const page = await connectPage(target)
        await waitFor(() => page.eval(`!!document.querySelector('.titlebar')`), 'remote renderer mounted', 40000)
        return page
      }
      const agentValue = (page, expression) => page.eval(`(async () => { const spi = window.spi.agent; const r = await (${expression}); if (!r.ok) throw new Error('agent call failed: ' + JSON.stringify(r.error)); return r.value })()`)
      const agentRun = (page, expression) => page.eval(`(async () => { const spi = window.spi.agent; const r = await (${expression}); if (!r.ok) throw new Error('agent call failed: ' + JSON.stringify(r.error)); return true })()`)
      const openExpr = (cwd, profileId = 'test-profile') => `spi.open({ agentBackendId: 'fixture-memory', profileId: ${JSON.stringify(profileId)}, cwd: ${JSON.stringify(cwd)} })`
      const selectionLog = profile => fs.existsSync(path.join(profile, 'launcher-selections.jsonl'))
        ? fs.readFileSync(path.join(profile, 'launcher-selections.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        : []
      // Drive the formal Settings dialog to save a Pi path, which refreshes backend availability.
      const configurePiPath = async (page, value) => {
        await page.eval(`document.querySelector('.app-settings-button').click()`)
        await waitFor(() => page.eval(`!!document.querySelector('.app-settings-dialog [data-setting="piPath"]')`), 'settings piPath input')
        await page.eval(`(() => { const e = document.querySelector('.app-settings-dialog [data-setting="piPath"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, ${JSON.stringify(value)}); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
        await page.eval(`document.querySelector('.app-settings-dialog [data-action="save-pi"]').click()`)
        await waitFor(() => page.eval(`!!document.querySelector('.app-settings-dialog [role="status"].settings-help')`), 'pi path saved notice')
        await page.eval(`document.querySelector('.app-settings-dialog .settings-close').click()`)
        await waitFor(() => page.eval(`!document.querySelector('.app-settings-dialog')`), 'settings closed')
      }

      const hostProfile = path.join(work, 'profile-host')
      const clientProfile = path.join(work, 'profile-client')
      fs.mkdirSync(hostProfile, { recursive: true })
      fs.mkdirSync(clientProfile, { recursive: true })
      const host = await launchInstance(hostProfile, 'remote-smoke-host')
      const client = await launchInstance(clientProfile, 'remote-smoke-client')
      const local = host.local

      // 5. The formal core boots with the fixture injected; with no Pi configured the backend is
      // genuinely unavailable and the local window is a real host.
      await check('the formal out/ core serves the injected fixture and starts with no Pi configured', async () => {
        assert.equal(await local.eval(`window.spi.getRemoteWindow()`), null, 'the local window stays local')
        const backends = await agentValue(local, `spi.backends()`)
        assert.equal(backends.length, 1)
        assert.equal(backends[0].agentBackendId, 'fixture-memory')
        assert.equal(backends[0].availability.status, 'unavailable', 'no Pi path configured yet')
        const profileIds = backends[0].profiles.map(p => p.id)
        assert.ok(profileIds.includes('test-profile') && profileIds.includes('other-profile'), 'multiple profiles are exposed')
      })

      // 6. Configure piPath through the formal Settings dialog, then open a session through
      // AgentApp/AgentStore (.btn-new) — the session must render as a real tab without a restart.
      let uiTarget
      await check('Settings configures the Pi path and AgentStore opens a session through the UI', async () => {
        await configurePiPath(local, path.join(workspace, 'pi-one'))
        const backends = await agentValue(local, `spi.backends()`)
        assert.equal(backends[0].availability.status, 'available', 'the backend becomes available once a Pi path is set')
        await local.eval(`(() => { const node = document.querySelector('.dir-tree .tree-node'); if (!node) throw new Error('missing directory tree node'); node.click() })()`)
        await waitFor(() => local.eval(`!!document.querySelector('.btn-new:not(:disabled)')`), 'new-session button enabled')
        await local.eval(`document.querySelector('.btn-new').click()`)
        await waitFor(() => local.eval(`!!document.querySelector('.session-tab[data-generation="1"]')`), 'session tab rendered by AgentStore')
        uiTarget = await agentValue(local, `spi.list()`)
        assert.equal(uiTarget.length >= 1, true)
      })

      // 7. The launcher selection really flows through resolveLauncher: a new session records the
      // new selection while an existing writer keeps its generation and its original selection.
      await check('a Pi/Node selection change reaches new detect/create and leaves the existing writer untouched', async () => {
        const first = await agentValue(local, openExpr(workspace))
        assert.ok(first.generation >= 1, 'a fresh session has a generation')
        await local.eval(`window.spi.setPiPath(${JSON.stringify(path.join(workspace, 'pi-two'))})`)
        await local.eval(`window.spi.setNodePath(${JSON.stringify(process.execPath)})`)
        const second = await agentValue(local, openExpr(workspace))
        assert.notEqual(second.sessionId, first.sessionId)
        const recorded = Object.fromEntries(selectionLog(hostProfile).map(entry => [entry.sessionId, entry]))
        assert.equal(recorded[first.sessionId].piPath, path.join(workspace, 'pi-one'), 'the first session used the first selection')
        assert.equal(recorded[first.sessionId].nodePath, null, 'the first session had no Node override')
        assert.equal(recorded[second.sessionId].piPath, path.join(workspace, 'pi-two'), 'the new session used the new Pi path')
        assert.equal(recorded[second.sessionId].nodePath, process.execPath, 'the new session used the new Node path')
        const stillFirst = (await agentValue(local, `spi.list()`)).find(b => b.sessionId === first.sessionId)
        assert.ok(stillFirst, 'the existing writer survives the selection change')
        assert.equal(stillFirst.generation, first.generation, 'its generation is not restarted')
        const otherProfile = await agentValue(local, openExpr(workspace, 'other-profile'))
        assert.ok(otherProfile.sessionId, 'a second profile opens through the same formal stack')
      })

      // 8. A loopback v3 remote window attaches as a genuine v3 client and renders remote DOM state.
      let remote
      await check('a loopback v3 remote window pairs, connects and renders as a controlling remote client', async () => {
        await local.eval(`window.spi.setRemoteHostEnabled(true)`)
        const code = await waitFor(() => local.eval(`window.spi.createPairingCode().then(r => r.code)`), 'pairing code')
        assert.match(code, /^spi1\./)
        await client.local.eval(`window.spi.pairRemoteHost(${JSON.stringify(code)}).then(r => window.spi.connectRemoteHost(r.id))`)
        remote = await attachRemoteWindow(client, client.localTarget.id)
        const info = await remote.eval(`window.spi.getRemoteWindow()`)
        assert.equal(info.state, 'connected')
        assert.equal(info.access, 'control', 'the first paired device controls the host')
        assert.equal(info.hostName, 'remote-smoke-host')
        assert.equal(await remote.eval(`document.querySelector('.app-root').dataset.hostKind`), 'remote')
        assert.equal(await remote.eval(`document.querySelector('[data-remote-access]').dataset.remoteAccess`), 'control')
        assert.equal(await local.eval(`window.spi.getRemoteWindow()`), null, 'the host window stays local')
        assert.equal(await client.local.eval(`window.spi.getRemoteWindow()`), null, 'the client window stays local')
      })

      // 9. The remote v3 client reads backends, opens/snapshots a session through the host, lists
      // host directories and rejects a missing one, and non-v3 host reads stay controlled failures.
      await check('the remote v3 client forwards Agent and host-directory calls and keeps machine reads controlled', async () => {
        const backends = await agentValue(remote, `spi.backends()`)
        assert.equal(backends[0].agentBackendId, 'fixture-memory')
        const binding = await agentValue(remote, openExpr(workspace))
        const target = { sessionId: binding.sessionId, generation: binding.generation }
        await agentRun(remote, `spi.subscribe(${JSON.stringify(target)})`)
        const snapshot = await agentValue(remote, `spi.snapshot(${JSON.stringify(target)})`)
        assert.equal(snapshot.synchronization.status, 'ready')
        const hostSees = await agentValue(local, `spi.list()`)
        assert.equal(hostSees.some(b => b.sessionId === target.sessionId), true, 'the session lives in the host process')
        const dirs = await remote.eval(`window.spi.listDirs(${JSON.stringify(workspace)})`)
        assert.ok(dirs.includes('sample-dir'), 'remote fs:list-dirs returns the host directory names: ' + JSON.stringify(dirs))
        await remote.eval(`window.spi.listDirs(${JSON.stringify(path.join(workspace, 'absent'))})`).then(
          value => assert.fail('a missing directory must reject, not list empty: ' + JSON.stringify(value)),
          error => assert.match(String(error.message), /no such|unavailable|ENOENT/i)
        )
        assert.deepEqual(await remote.eval(`window.spi.getPairingCode()`), { ok: false, error: { code: 'unavailable' } }, 'a remote window cannot read the host pairing secret')
      })

      // 10. A second remote connection is a read-only viewer: it renders read-only and cannot mutate.
      let observer, observerRemote
      await check('a second remote connection is a read-only viewer that cannot mutate the host', async () => {
        observer = await launchInstance(path.join(work, 'profile-observer'), 'remote-smoke-observer')
        const code = await waitFor(() => local.eval(`window.spi.createPairingCode().then(r => r.code)`), 'observer pairing code')
        await observer.local.eval(`window.spi.pairRemoteHost(${JSON.stringify(code)}).then(r => window.spi.connectRemoteHost(r.id))`)
        observerRemote = await attachRemoteWindow(observer, observer.localTarget.id)
        await waitFor(() => observerRemote.eval(`!!document.querySelector('.app-root[data-read-only="true"]')`), 'read-only viewer UI')
        assert.equal((await observerRemote.eval(`window.spi.getRemoteWindow()`)).access, 'read-only')
        assert.equal((await agentValue(observerRemote, `spi.list()`)).length >= 0, true, 'a viewer can list')
        await agentValue(observerRemote, openExpr(workspace)).then(
          () => assert.fail('a read-only viewer cannot open a session'),
          error => assert.match(String(error.message), /read-only|unavailable/i)
        )
      })

      // 11. Remote Settings hide the host-machine Pi/Node editors that a local window shows.
      await check('remote Settings hide the host-machine Pi/Node path editors that a local window shows', async () => {
        const openAndCount = async page => {
          await page.eval(`document.querySelector('.app-settings-button').click()`)
          await waitFor(() => page.eval(`!!document.querySelector('.app-settings-dialog')`), 'settings dialog open')
          const count = await page.eval(`document.querySelectorAll('.app-settings-dialog [data-setting="piPath"], .app-settings-dialog [data-setting="nodePath"]').length`)
          await page.eval(`document.querySelector('.app-settings-dialog .settings-close').click()`)
          await waitFor(() => page.eval(`!document.querySelector('.app-settings-dialog')`), 'settings closed')
          return count
        }
        assert.ok(await openAndCount(local) >= 2, 'the local window edits Pi and Node paths')
        assert.equal(await openAndCount(remote), 0, 'the remote window hides them')
      })

      assert.equal(local.errors.length, 0, 'host renderer errors: ' + JSON.stringify(local.errors))
      assert.equal(client.local.errors.length, 0, 'client renderer errors: ' + JSON.stringify(client.local.errors))
      assert.equal(remote.errors.length, 0, 'remote renderer errors: ' + JSON.stringify(remote.errors))
      assert.equal(observer.local.errors.length, 0, 'observer local renderer errors: ' + JSON.stringify(observer.local.errors))
      assert.equal(observerRemote.errors.length, 0, 'observer renderer errors: ' + JSON.stringify(observerRemote.errors))

      for (const page of [local, client.local, remote, observer.local, observerRemote]) page?.close()
      for (const instance of instances) { await instance.stop(); assert.equal(instance.exitCode, 0, instance.name + ' disposed cleanly via core.dispose(): exit=' + instance.exitCode + ' signal=' + instance.exitSignal) }

      // The report claims success only after every page is closed and every instance has been
      // disposed cleanly, so a failed core.dispose() never leaves a passed:true summary behind.
      completed = true
      fs.mkdirSync(reportDir, { recursive: true })
      fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify({
        schemaVersion: 1, phase: 'M3-C-joint', passed: completed, results,
        coreChunks: manifest.chunks.map(f => ({ file: f.file, sha256: f.sha256 })), servicesChunk,
        preload: { file: 'preload/index.cjs', sha256: preloadHash }, renderer: rendererHashes,
      }, null, 2) + '\n')
      console.log(`RESULT PASS ${results.length} agent-remote-smoke joint checks; modelCalls=0`)
      console.log('Agent remote-smoke report:', path.relative(root, reportDir))
    } catch (error) {
      console.error(error)
      if (log) console.error('--- electron child log ---\n' + log)
      process.exitCode = 1
      for (const instance of instances) { try { instance.child?.kill('SIGKILL') } catch {} }
    } finally {
      await delay(300)
      fs.rmSync(work, { recursive: true, force: true })
    }
  })()
}