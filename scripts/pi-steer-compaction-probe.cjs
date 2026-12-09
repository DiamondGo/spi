// Reproducible installed-Pi evidence only. No production module or backend is modified.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cp = require('node:child_process'), { createHash } = require('node:crypto')
const { createSourceLoader } = require('./fixtures/source-module-loader.cjs')
const R = require('./fixtures/pi-probe-resolver.cjs')
const root = path.resolve(__dirname, '..')
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
function options(args) {
  const result = { comparisons: [] }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--help') { result.help = true; continue }
    if (!['--launcher', '--node', '--user-data-dir', '--compare-version'].includes(flag) || !args[i + 1] || args[i + 1].startsWith('--')) throw Error('Usage: --launcher PATH --node PATH --user-data-dir DIR --compare-version VERSION (all optional)')
    const value = args[++i]
    if (flag === '--compare-version') result.comparisons.push(value)
    else result[flag.slice(2)] = value
  }
  return result
}
function minimalEnvironment() {
  const result = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'LOCALAPPDATA']) if (process.env[key] !== undefined) result[key] = process.env[key]
  return result
}
async function main() {
  const opts = options(process.argv.slice(2))
  if (opts.help) { console.log('npm run probe:pi-steer-compaction -- [--user-data-dir DIR] [--launcher PATH] [--node PATH] [--compare-version VERSION]'); return }
  if (process.platform === 'win32') throw Error('Read-only launcher maintenance isolation is not validated on Windows; refusing installed method probing there')
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-steer-evidence-')))
  const reportDir = path.join(root, '.pi/verification/pi-steer-compaction', new Date().toISOString().replace(/[:.]/g, '-'))
  const report = { schemaVersion: 2, passed: false, scope: 'installed-Pi method probe; synthetic run/controller/input hook + actual Agent queue; zero model calls; NOT full CLI overflow-compaction E2E', targets: [] }
  fs.mkdirSync(reportDir, { recursive: true })
  try {
    const selectedEnv = minimalEnvironment(), runEnv = { ...selectedEnv, HOME: sandbox, USERPROFILE: sandbox, PI_CODING_AGENT_DIR: path.join(sandbox, 'agent'), XDG_CONFIG_HOME: path.join(sandbox, 'config'), XDG_DATA_HOME: path.join(sandbox, 'data'), XDG_CACHE_HOME: path.join(sandbox, 'cache'), APPDATA: path.join(sandbox, 'appdata'), LOCALAPPDATA: path.join(sandbox, 'localappdata'), TMPDIR: sandbox, TMP: sandbox, TEMP: sandbox, NODE_COMPILE_CACHE: path.join(sandbox, 'node-compile-cache'), PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', CI: '1' }
    const config = R.readSelection(path.resolve(opts['user-data-dir'] || R.defaultUserData()))
    const safeProcess = { ...cp,
      execFile(command, args, settings, callback) {
        // Match production's PATH discovery but never source real login profiles in evidence tooling.
        if (!['which', 'where'].includes(command)) { callback(Error('No noninteractive PATH match; use --launcher')); return }
        return cp.execFile(command, args, { ...settings, env: runEnv, cwd: sandbox }, callback)
      },
      execFileSync(command, args, settings) {
        if (args.length !== 1 || args[0] !== '--version') throw Error('Probe refuses login-shell startup; use --node')
        return cp.execFileSync(command, args, { ...settings, env: selectedEnv, cwd: sandbox })
      }
    }
    const load = createSourceLoader(root, sandbox, module), mocks = { child_process: safeProcess }
    const { discoverPi } = load('src/main/agents/backends/pi/discovery.ts', mocks)
    const { piInvocation, nodeForPi, validateNodePath } = load('src/main/agents/backends/pi/invocation.ts', mocks)
    const found = opts.launcher || await discoverPi(config.piPath)
    if (!found) throw Error('No Pi launcher discovered noninteractively; use --launcher with the actual sPi selection')
    const launcher = path.resolve(found), manualNode = opts.node || config.nodePath
    const node = manualNode ? validateNodePath(manualNode, selectedEnv) : nodeForPi(launcher, selectedEnv)
    if (!node) throw Error('No compatible Node found without login startup; use --node')
    const invocation = piInvocation(launcher, ['--version'], selectedEnv, node)
    const selected = R.resolvePiPackage(launcher, /\.[cm]?js$/i.test(invocation.args[0] || '') ? invocation.args[0] : launcher)
    report.toolchain = { hostNode: process.version, selectedNode: cp.execFileSync(node, ['--version'], { cwd: sandbox, env: selectedEnv, encoding: 'utf8', timeout: 5000 }).trim(), typescript: require('typescript').version, platform: process.platform, arch: process.arch }
    report.selection = { source: opts.launcher ? 'explicit-launcher' : config.piPath && fs.existsSync(config.piPath) ? 'gui-piPath' : 'PATH', config, launcher, realLauncher: selected.realLauncher, node, packageRoot: selected.root, packageVersion: selected.version, managedRoot: selected.managedRoot, currentVersion: selected.currentVersion }
    report.isolation = { temporaryHome: true, providerEnvironmentInherited: false, loginProfilesSourced: false, managedMaintenanceSuppressed: true }
    // Official launchers set PI_MANAGED_INSTALL_ROOT, and Pi cleans staging before --version.
    // Suppress that maintenance inside the owned Node child, not by changing the launcher/install.
    const preload = path.join(sandbox, 'no-managed-maintenance.cjs'), executed = path.join(sandbox, 'executed-cli.jsonl')
    fs.writeFileSync(preload, 'delete process.env.PI_MANAGED_INSTALL_ROOT; require("node:fs").appendFileSync(' + JSON.stringify(executed) + ', JSON.stringify({entry:process.argv[1],node:process.execPath})+"\\n");\n')
    report.launcherChecks = []
    const versionEnv = { ...runEnv, PATH: invocation.env.PATH || runEnv.PATH, NODE_OPTIONS: '--require ' + JSON.stringify(preload) }
    const readVersion = info => {
      const call = piInvocation(info.launcher, ['--version'], selectedEnv, node)
      fs.writeFileSync(executed, '')
      const run = cp.spawnSync(call.command, call.args, { cwd: sandbox, env: { ...versionEnv, PATH: call.env.PATH || versionEnv.PATH }, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true })
      if (run.error || run.status !== 0) throw Error('Selected launcher --version failed: ' + (run.error?.code || run.status))
      const observed = R.verifyExecutedEntry(fs.readFileSync(executed, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), info)
      const version = R.verifyVersion(run.stdout, info)
      report.launcherChecks.push({ launcher: info.launcher, version, ...observed })
      return version
    }
    report.selection.launcherVersion = readVersion(selected)
    const selections = [{ role: 'selected-current', info: selected }, ...opts.comparisons.map(version => ({ role: 'comparison', info: R.comparisonPackage(selected, version) }))]
    for (const [index, { role, info }] of selections.entries()) {
      const version = role === 'selected-current' ? report.selection.launcherVersion : readVersion(info)
      const graph = R.findCliSessionModule(info), core = R.dependencyPackage(info.root, '@earendil-works/pi-agent-core')
      const modularEntry = R.packageFile(info.root, 'dist/core/agent-session.js')
      const inputs = [...new Set([info.manifest, info.cli, ...graph.files, modularEntry, core.manifest, core.entry, R.packageFile(core.root, 'dist/agent.js'), info.realLauncher, ...(info.currentFile ? [info.currentFile, info.marker] : [])])]
      const files = inputs.map(file => ({ file, sha256: hash(file) }))
      const spec = { version, agentCoreEntry: core.entry, modularEntry, cliSessionEntry: graph.entry }
      const specFile = path.join(sandbox, 'worker-' + index + '.json'); fs.writeFileSync(specFile, JSON.stringify(spec))
      const run = cp.spawnSync(node, [path.join(__dirname, 'fixtures/pi-steer-compaction-worker.mjs'), specFile], { cwd: sandbox, env: runEnv, encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024, windowsHide: true })
      fs.writeFileSync(path.join(reportDir, role + '-' + version + '.log'), (run.stdout || '') + (run.stderr || ''))
      if (run.error || run.status !== 0) throw Error('Installed method probe failed; inspect ' + role + ' log (no old-release fallback)')
      const output = JSON.parse(run.stdout.trim())
      assert.equal(output.results.length, 2)
      for (const result of output.results) { assert.equal(result.version, version); assert.equal(result.autoCompactionPromptSteer, 'queued'); assert.equal(result.manualPromptRejected, true); assert.equal(result.modelCalls, 0) }
      for (const item of files) assert.equal(hash(item.file), item.sha256, 'Probe inputs changed while running')
      report.targets.push({ role, version, launcher: info.launcher, packageRoot: info.root, cliEntry: info.cli, cliSessionEntry: graph.entry, modularEntry, agentCoreVersion: core.version, results: output.results, files })
      console.log('PASS', role, 'Pi', version, ': modular + selected CLI graph; auto=queued, manual=rejected, modelCalls=0')
    }
    const final = R.resolvePiPackage(launcher, /\.[cm]?js$/i.test(invocation.args[0] || '') ? invocation.args[0] : launcher)
    assert.equal(final.root, selected.root, 'Launcher switched releases during probe'); assert.equal(final.cli, selected.cli, 'Selected CLI entry changed'); assert.equal(readVersion(final), report.selection.launcherVersion)
    for (const target of report.targets) for (const item of target.files) assert.equal(hash(item.file), item.sha256, 'Probe inputs changed before completion')
    assert.deepEqual(R.readSelection(path.dirname(config.file)), config, 'GUI launcher selection changed during probe')
    report.toolFiles = ['scripts/pi-steer-compaction-probe.cjs', 'scripts/fixtures/pi-probe-resolver.cjs', 'scripts/fixtures/pi-steer-compaction-worker.mjs', 'scripts/fixtures/source-module-loader.cjs', 'package.json', 'src/main/agents/backends/pi/discovery.ts', 'src/main/agents/backends/pi/invocation.ts'].map(file => ({ file, sha256: hash(path.join(root, file)) }))
    report.passed = true
    console.log('RESULT PASS installed method probe; actual selected Pi', report.selection.launcherVersion)
  } catch (error) { report.error = error.message; throw error }
  finally {
    fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify(report, null, 2) + '\n')
    fs.rmSync(sandbox, { recursive: true, force: true })
    console.log('Probe report:', path.relative(root, reportDir))
  }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1 })
module.exports = { options }
