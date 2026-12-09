// Formal core + unmodified production services + an owned recording RPC executable.
// This checks process environment inheritance, not Pi path normalization or real-model acceptance.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { EventEmitter } = require('node:events'), { spawnSync } = require('node:child_process'), { pathToFileURL } = require('node:url'), { createHash } = require('node:crypto')
const root = path.resolve(__dirname, '..'), out = path.join(root, 'out/main')
const keys = ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR']
const selected = env => Object.fromEntries(keys.filter(key => Object.hasOwn(env, key)).map(key => [key, env[key]]))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
if (process.argv[2] !== '--case') {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-env-test-')))
  const reportDir = path.join(root, '.pi', 'verification', 'pi-environment', new Date().toISOString().replace(/[:.]/g, '-'))
  const scenarios = [{ name: 'tilde', agent: '~/native-agent', sessions: '~/native-sessions' },
    { name: 'msys', agent: '/c/Users/Synthetic/.pi-agent', sessions: '/d/Synthetic Sessions' },
    { name: 'unset', agent: undefined, sessions: undefined }, { name: 'empty', agent: '', sessions: '' }]
  const results = []
  fs.mkdirSync(reportDir, { recursive: true })
  try {
    for (const scenario of scenarios) {
      const home = path.join(sandbox, scenario.name); fs.mkdirSync(home)
      const env = { HOME: path.join(home, 'git-home'), USERPROFILE: path.join(home, 'user-profile'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'), TMPDIR: home, TMP: home, TEMP: home, CI: '1' }
      if (scenario.agent !== undefined) env.PI_CODING_AGENT_DIR = scenario.agent
      if (scenario.sessions !== undefined) env.PI_CODING_AGENT_SESSION_DIR = scenario.sessions
      for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL']) if (process.env[key] !== undefined) env[key] = process.env[key]
      fs.mkdirSync(env.HOME); fs.mkdirSync(env.USERPROFILE)
      const run = spawnSync(process.execPath, [__filename, '--case', home], { cwd: home, env, encoding: 'utf8', timeout: 30_000 })
      const output = (run.stdout || '') + (run.stderr || '')
      fs.writeFileSync(path.join(reportDir, scenario.name + '.log'), output)
      const passed = run.status === 0 && !run.error
      results.push({ scenario: scenario.name, passed })
      assert.ok(passed, scenario.name + ': ' + output.slice(-4000))
      console.log('PASS production composition preserves raw inherited HOME/USERPROFILE/Agent variables:', scenario.name)
    }
    const artifacts = fs.readdirSync(out, { recursive: true }).filter(file => file.endsWith('.js') || file === 'applicationCore.dependencies.json').sort()
    const serviceImport = /import\(["'](\.\/chunks\/applicationServices-[^"']+\.js)["']\)/.exec(fs.readFileSync(path.join(out, 'index.js'), 'utf8'))?.[1]
    assert.ok(serviceImport); assert.ok(artifacts.includes(path.normalize(serviceImport)))
    const productionFiles = artifacts.map(file => ({ file, sha256: createHash('sha256').update(fs.readFileSync(path.join(out, file))).digest('hex') }))
    fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify({ passed: true, results, keys, productionFiles, scope: 'formal core and production service composition; recording child; raw path strings, not Windows/Pi path normalization acceptance' }, null, 2) + '\n')
    console.log('Environment report:', path.relative(root, reportDir)); console.log('RESULT PASS', results.length, 'production environment inheritance checks (recording child)')
  } catch (error) { fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify({ passed: false, results }, null, 2)); console.error(error); process.exitCode = 1 }
  finally { fs.rmSync(sandbox, { recursive: true, force: true }) }
} else {
  const home = process.argv[3], captured = path.join(home, 'captured.json'), closed = path.join(home, 'closed'), executable = path.join(home, 'recording-pi.cjs')
  let core
  ;(async () => { try {
    const expected = selected(process.env)
    fs.writeFileSync(executable, `const fs=require('node:fs'),{StringDecoder}=require('node:string_decoder');
const keys=${JSON.stringify(keys)};fs.writeFileSync(${JSON.stringify(captured)},JSON.stringify(Object.fromEntries(keys.filter(k=>Object.hasOwn(process.env,k)).map(k=>[k,process.env[k]]))));
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');let pending='';const decoder=new StringDecoder('utf8');
send({type:'extension_ui_request',method:'notify',message:'spi-permission-ready:'+process.env.SPI_PERMISSION_TOKEN});
process.stdin.on('data',data=>{pending+=decoder.write(data);let at;while((at=pending.indexOf('\\n'))>=0){const line=pending.slice(0,at);pending=pending.slice(at+1);if(!line.trim())continue;const command=JSON.parse(line);send({type:'response',id:command.id,command:command.type,success:true,data:command.type==='get_state'?{isStreaming:false,isCompacting:false}:command.type==='get_messages'?{messages:[]}:command.type==='clear_queue'?{steering:[],followUp:[]}:{}})}});
process.stdin.on('end',()=>process.exit(0));process.once('exit',()=>fs.writeFileSync(${JSON.stringify(closed)},'closed'));
`)
    const profile = path.join(home, 'gui-profile'); fs.mkdirSync(profile)
    fs.writeFileSync(path.join(profile, 'spi-config.json'), JSON.stringify({ piPath: executable, nodePath: process.execPath }))
    const handlers = new Map(), windows = []
    class Window extends EventEmitter {
      constructor(options) { super(); this.options = options; this.dead = false; this.webContents = new EventEmitter(); Object.assign(this.webContents, { id: 1, mainFrame: {}, isDestroyed: () => this.dead, isCrashed: () => false, getOSProcessId: () => 1000, send() {} }); windows.push(this) }
      static getAllWindows() { return windows.filter(win => !win.dead) } static getFocusedWindow() { return windows.at(-1) }
      isDestroyed() { return this.dead } isMaximized() { return false } isFullScreen() { return false } isMinimized() { return false }
      getNormalBounds() { return { x: 0, y: 0, width: this.options.width, height: this.options.height } }
      setBackgroundColor() {} setTitleBarOverlay() {} loadFile() {} loadURL() {} show() {}
      close() { const event = { preventDefault() { this.prevented = true } }; this.emit('close', event); if (!event.prevented) this.destroy() }
      destroy() { if (this.dead) return; this.dead = true; this.emit('closed') }
    }
    const app = new EventEmitter(); Object.assign(app, { isPackaged: false, getVersion: () => 'environment-fixture', quit() {} })
    const electron = { app, BrowserWindow: Window, dialog: {}, nativeTheme: {}, safeStorage: {}, shell: {}, screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1280, height: 800 } }] },
      ipcMain: { handle: (channel, callback) => handlers.set(channel, callback), removeHandler: channel => handlers.delete(channel), on() {}, removeListener() {} } }
    const { createApplicationCore } = await import(pathToFileURL(path.join(out, 'applicationCore.js')).href)
    const serviceImport = /import\(["'](\.\/chunks\/applicationServices-[^"']+\.js)["']\)/.exec(fs.readFileSync(path.join(out, 'index.js'), 'utf8'))?.[1]
    assert.ok(serviceImport)
    const { createApplicationServices } = await import(pathToFileURL(path.resolve(out, serviceImport)).href)
    // Deliberately different GUI metadata paths: these are NOT authoritative native configuration.
    core = createApplicationCore({ electron, createServices: createApplicationServices,
      paths: { userData: profile, home: process.env.USERPROFILE, dataHome: path.join(home, 'gui-data'), piSessions: path.join(home, 'gui-inferred-agent/sessions'), mainDirectory: out, resourcesDirectory: path.join(home, 'resources') },
      environment: { platform: process.platform, arch: process.arch, execPath: process.execPath, argv: ['application'], cwd: home, hostName: 'synthetic-host', remoteTestMode: 'loopback' },
      onProcessExit: () => () => {} })
    core.start(); const sender=windows[0].webContents
    const opened=await handlers.get('agent:open')({sender,senderFrame:sender.mainFrame},{agentBackendId:'pi',profileId:'default',cwd:home})
    assert.equal(opened.ok,true,JSON.stringify(opened))
    assert.deepEqual(JSON.parse(fs.readFileSync(captured, 'utf8')), expected, 'native process must receive inherited values, not GUI-inferred paths')
    assert.deepEqual(selected(process.env), expected, 'production composition cannot mutate its parent environment')
    await core.dispose()
    const deadline = Date.now() + 5000
    while (!fs.existsSync(closed) && Date.now() < deadline) await delay(20)
    assert.ok(fs.existsSync(closed), 'owned recording process must exit after its input closes')
  } catch (error) { console.error(error); process.exitCode = 1 }
  finally { await core?.dispose().catch(() => {}) }
  })()
}
