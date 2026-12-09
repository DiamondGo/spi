// Evidence only: selected CLI's reachable SessionManager/SettingsManager, in an isolated Node host.
// No CLI main, model task, real user configuration, provider credentials, or settings writes.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict'), vm = require('node:vm'), ts = require('typescript')
const { spawnSync, execFileSync } = require('node:child_process'), { pathToFileURL } = require('node:url'), { createHash } = require('node:crypto')
const root = path.resolve(__dirname, '..'), resolver = require('./fixtures/pi-probe-resolver.cjs')
if (process.argv[2] !== '--isolated') {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-pi-path-probe-')))
  try {
    const launcher = process.env.SPI_TEST_PI_PATH || execFileSync(process.platform === 'win32' ? 'where' : 'which', ['pi'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
    const info = resolver.resolvePiPackage(launcher), graph = resolver.findCliSessionModule(info)
    const reportDir = path.join(root, '.pi/verification/pi-session-paths', new Date().toISOString().replace(/[:.]/g, '-'))
    fs.mkdirSync(reportDir, { recursive: true })
    const env = { HOME: sandbox, USERPROFILE: sandbox, PI_CODING_AGENT_DIR: path.join(sandbox, 'agent'), PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', TMPDIR: sandbox, TMP: sandbox, TEMP: sandbox, XDG_CONFIG_HOME: path.join(sandbox, 'config'), XDG_DATA_HOME: path.join(sandbox, 'data'), XDG_CACHE_HOME: path.join(sandbox, 'cache'), APPDATA: path.join(sandbox, 'appdata'), LOCALAPPDATA: path.join(sandbox, 'localappdata') }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'SHELL']) if (process.env[key] !== undefined) env[key] = process.env[key]
    const run = spawnSync(process.execPath, [__filename, '--isolated', sandbox, reportDir, JSON.stringify({ info, graph })], { cwd: sandbox, env, stdio: 'inherit', timeout: 60000 })
    if (run.error) throw run.error
    process.exitCode = run.status === 0 ? 0 : 1
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }) }
} else {
  const [sandbox, reportDir, serialized] = process.argv.slice(3), { info, graph } = JSON.parse(serialized), results = []
  ;(async () => { try {
    const native = await import(pathToFileURL(graph.entry).href)
    assert.equal(typeof native.SessionManager?.create, 'function'); assert.equal(typeof native.SettingsManager?.fromStorage, 'function')
    const source = fs.readFileSync(graph.entry, 'utf8'), ast = ts.createSourceFile(graph.entry, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const expressions = []
    const visit = node => { if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'sessionDir' && node.initializer?.getText(ast).includes('startupSettingsManager.getSessionDir()')) expressions.push(node.initializer.getText(ast)); ts.forEachChild(node, visit) }
    visit(ast); assert.equal(expressions.length, 1, 'one proven actual CLI sessionDir precedence expression, no guessed fallback')
    const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, sandbox, module), P = load('src/main/agents/backends/pi/sessionPaths.ts')
    const workspace = path.join(sandbox, '工作'), alias = path.join(sandbox, 'workspace-alias'); fs.mkdirSync(workspace); fs.symlinkSync(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
    process.chdir(alias); const nativeCwd = process.cwd()
    if (process.platform !== 'win32') assert.equal(nativeCwd, workspace)
    const cases = [
      { name: 'default' }, { name: 'relative-agent', agent: './relative-agent' }, { name: 'tilde-agent', agent: '~/agent-中文' },
      { name: 'global-relative', global: 'global-history' }, { name: 'project-over-global', global: 'global-history', project: 'project-history' },
      { name: 'project-null-clears-global', global: 'global-history', project: null },
      { name: 'environment-over-settings', global: 'global-history', project: 'project-history', env: '~/env-history' },
      { name: 'relative-environment', env: '../env-relative' },
      { name: 'CLI-over-environment-and-settings', cli: '../cli-history', env: '~/env-history', global: 'global-history', project: 'project-history' },
      { name: 'file-URL-CLI', cli: pathToFileURL(path.join(sandbox, 'url-history')).href },
      { name: 'empty-environment-falls-through', env: '', global: 'global-history' },
      { name: 'invalid-sessionDir-fails', global: {}, error: true }
    ]
    for (const [index, sample] of cases.entries()) {
      process.env.PI_CODING_AGENT_DIR = sample.agent || path.join(sandbox, 'agent')
      if (sample.env === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = sample.env
      const context = { platform: process.platform, home: os.homedir(), cwd: process.cwd(), agentDirectory: process.env.PI_CODING_AGENT_DIR, sessionDirectory: sample.env, cliSessionDirectory: sample.cli }
      const settings = native.SettingsManager.fromStorage({ withLock(scope, fn) { fn(JSON.stringify({ sessionDir: scope === 'global' ? sample.global : sample.project })) } })
      const normalize = value => native.SettingsManager.inMemory({ sessionDir: value }).getSessionDir()
      let actual, expected, actualError, expectedError
      try {
        const selected = vm.runInNewContext('(' + expressions[0] + ')', { parsed: { sessionDir: sample.cli }, envSessionDir: sample.env, normalizePath: normalize, expandTildePath: normalize, startupSettingsManager: settings })
        actual = path.resolve(nativeCwd, native.SessionManager.create(nativeCwd, selected, { id: 'path-probe-' + index }).getSessionDir())
      } catch (error) { actualError = error }
      try { const scope = P.selectPiSessionScope(context, sample.global, sample.project); expected = scope.layout === 'flat' ? scope.root : path.join(scope.root, P.piCwdSlug(nativeCwd)) } catch (error) { expectedError = error }
      if (sample.error) { assert.ok(actualError); assert.ok(expectedError) }
      else { if (actualError) throw actualError; if (expectedError) throw expectedError; assert.equal(actual, expected, sample.name) }
      results.push(sample.name); console.log('PASS real selected Pi path rule:', sample.name)
    }
    // Compare actual discovery semantics too: default buckets can contain legacy/foreign-cwd headers.
    process.env.PI_CODING_AGENT_DIR = path.join(sandbox, 'agent'); delete process.env.PI_CODING_AGENT_SESSION_DIR
    const context = { platform: process.platform, home: os.homedir(), cwd: nativeCwd, agentDirectory: process.env.PI_CODING_AGENT_DIR }
    const scanner = load('src/main/pi/sessionScanner.ts'), peer = path.join(sandbox, 'peer'); fs.mkdirSync(peer)
    const persist = (cwd, directory) => { const session = native.SessionManager.create(cwd, directory); session.appendMessage({ role: 'user', content: 'history probe', timestamp: Date.now() }); return session }
    const mixed = path.join(sandbox, 'mixed'); persist(nativeCwd, mixed); persist(peer, mixed)
    const compare = async (name, nativeRows, scope, cwd) => {
      const rows = await scanner.scanSessionScope(scope, cwd)
      assert.deepEqual(rows.map(row => row.path).sort(), nativeRows.map(row => row.path).sort(), name)
      results.push(name); console.log('PASS real selected Pi list rule:', name)
    }
    await compare('flat-custom-filters-cwd', await native.SessionManager.list(nativeCwd, mixed), { root: mixed, layout: 'flat', context }, nativeCwd)
    const normal = native.SessionManager.create(nativeCwd), directory = normal.getSessionDir(); persist(peer, directory)
    const grouped = await P.resolvePiSessionScope(context)
    assert.equal(path.join(grouped.root, P.piCwdSlug(grouped.context.cwd)), path.resolve(nativeCwd, directory))
    results.push('async-cwd-bucket-matches-native-process-cwd'); console.log('PASS real selected Pi path rule: async-cwd-bucket-matches-native-process-cwd')
    await compare('default-bucket-keeps-foreign-cwd', await native.SessionManager.list(nativeCwd), grouped, nativeCwd)
    await compare('explicit-default-bucket-keeps-foreign-cwd', await native.SessionManager.list(nativeCwd, directory), { root: directory, layout: 'flat', context }, nativeCwd)
    const foreign = path.join(grouped.root, '--C--工作--', 'legacy.jsonl'); fs.mkdirSync(path.dirname(foreign), { recursive: true })
    fs.writeFileSync(foreign, JSON.stringify({ type: 'session', version: 3, id: 'legacy-win', cwd: 'C:\\工作', timestamp: new Date().toISOString() }) + '\n' + JSON.stringify({ type: 'message', id: 'user', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'foreign history', timestamp: Date.now() } }) + '\n')
    await compare('global-keeps-legacy-Windows-headers', await native.SessionManager.listAll(), grouped)
    const files = [...new Set([info.manifest, ...graph.files])].map(file => ({ file: path.relative(info.root, file), sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }))
    const adapterFiles = ['src/main/agents/backends/pi/sessionPaths.ts', 'src/main/pi/sessionScanner.ts', 'src/main/pi/sessionFiles.ts', 'scripts/pi-session-paths-probe.cjs'].map(file => ({ file, sha256: createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex') }))
    if (info.currentFile) assert.equal(fs.readFileSync(info.currentFile, 'utf8').trim(), info.version, 'managed Pi selection changed during the probe')
    fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify({ passed: true, version: info.version, platform: process.platform, results, files, adapterFiles, scope: 'actual selected CLI graph precedence + exported native path/session/list functions; isolated synthetic settings, no models; not Windows/cross-platform or arbitrary wrapper introspection' }, null, 2))
    console.log('Path report:', path.relative(root, reportDir)); console.log('RESULT PASS', results.length, 'actual Pi path rules (0 model calls)')
  } catch (error) { console.error(error); fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify({ passed: false, version: info.version, results })); process.exitCode = 1 } })()
}
