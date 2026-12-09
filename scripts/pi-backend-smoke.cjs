// Real production source entry + installed Pi + existing deterministic loopback suites.
// No fake Agent backend, module replacement, real provider, Dev Tunnels, or shared display.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { spawnSync, execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { sourceManifest } = require('./m3-baseline.cjs')
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const root = path.resolve(__dirname, '..')
const suites = ['runtime-env', 'workspace-ui', 'extension-ui', 'yolo', 'session-actions', 'session-health', 'session-recovery', 'context-usage', 'question-navigation', 'terminal', 'remote', 'settings', 'app-updates']
function main() {
  const pi = process.env.SPI_TEST_PI_PATH || execFileSync(process.platform === 'win32' ? 'where' : 'which', ['pi'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
  const xvfb = process.env.SPI_XVFB_BINARY || '/usr/bin/Xvfb'
  if (!fs.existsSync(pi)) throw Error('An installed Pi path is required')
  if (process.platform === 'linux' && !fs.existsSync(xvfb)) throw Error('A private Xvfb is required; no shared desktop fallback')
  const startedAt = new Date().toISOString(), reportDir = path.join(root, '.pi', 'verification', 'pi-backend-smoke', startedAt.replace(/[:.]/g, '-'))
  fs.mkdirSync(reportDir, { recursive: true })
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-pi-smoke-run-')))
  const source = sourceManifest(), selected = require('./fixtures/pi-probe-resolver.cjs').resolvePiPackage(pi)
  const artifactFiles = ['out/main/index.js', 'out/main/applicationCore.js', 'out/main/applicationCore.dependencies.json', 'out/main/piAgentBackend.js', 'out/main/permissionExtension.js', 'out/main/piContextProtocol.js', 'out/preload/index.cjs', 'out/renderer/index.html', ...fs.readdirSync(path.join(root, 'out/renderer/assets')).map(name => 'out/renderer/assets/' + name)]
  const artifacts = () => Object.fromEntries(artifactFiles.map(file => [file, digest(path.join(root, file))]))
  const report = { schemaVersion: 2, phase: 'M3-Step8-real-Pi-GUI-v3', startedAt, platform: process.platform, arch: process.arch, node: process.version,
    pi: { launcher: pi, realLauncher: selected.realLauncher, packageVersion: selected.version }, artifacts: artifacts(),
    scope: 'built production core/preload/AgentApp, real Pi, loopback models and v3, private display; not installed-package/cross-platform/real-provider acceptance', results: [] }
  fs.writeFileSync(path.join(reportDir, 'source-manifest.json'), JSON.stringify(source, null, 2) + '\n')
  console.log('Pi smoke reports:', path.relative(root, reportDir))
  try {
    for (const suite of suites) {
      const home = path.join(sandbox, suite)
      const env = { CI: '1', NO_COLOR: '1', SPI_TEST_PI_PATH: pi, SPI_XVFB_BINARY: xvfb }
      for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'SHELL']) if (process.env[name] !== undefined) env[name] = process.env[name]
      Object.assign(env, { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, 'agent'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'), TMPDIR: path.join(home, 'tmp'), TMP: path.join(home, 'tmp'), TEMP: path.join(home, 'tmp'), HISTFILE: path.join(home, 'shell-history') })
      for (const name of ['HOME', 'PI_CODING_AGENT_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR']) fs.mkdirSync(env[name], { recursive: true })
      const start = Date.now()
      const result = spawnSync(process.execPath, ['scripts/with-display.cjs', 'scripts/smoke.cjs', '--' + suite], { cwd: root, env, encoding: 'utf8', timeout: 360_000, maxBuffer: 16 * 1024 * 1024 })
      const output = (result.stdout || '') + (result.stderr || ''), log = suite + '.log'
      fs.writeFileSync(path.join(reportDir, log), output + (result.error ? '\n' + result.error.message : ''))
      const passed = result.status === 0 && !result.error
      const artifacts = /^ARTIFACTS (.+)$/m.exec(output)?.[1]
      // Existing smoke scripts retain their own profile/process/result evidence under this sandbox.
      report.results.push({ suite, passed, exitCode: result.status, durationMs: Date.now() - start, log, artifacts: artifacts ? path.relative(sandbox, artifacts) : null })
      console.log(`${passed ? 'PASS' : 'FAIL'} ${suite} (${Date.now() - start}ms)`)
      if (!passed) { console.error(output.slice(-8000)); process.exitCode = 1; break }
    }
  } finally {
    report.finishedAt = new Date().toISOString()
    report.sourceUnchanged = JSON.stringify(source) === JSON.stringify(sourceManifest())
    report.artifactsUnchanged = JSON.stringify(report.artifacts) === JSON.stringify(artifacts())
    report.passed = report.results.length === suites.length && report.results.every(result => result.passed) && report.sourceUnchanged && report.artifactsUnchanged
    if (!report.passed) process.exitCode = 1
    fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify(report, null, 2) + '\n')
    // Retain only this run's evidence on failure/success for review, never user state.
    fs.writeFileSync(path.join(reportDir, 'sandbox.txt'), sandbox + '\n')
  }
  console.log(`RESULT ${report.passed ? 'PASS' : 'FAIL'} ${report.results.filter(result => result.passed).length}/${suites.length} real Pi Agent GUI/v3 smoke suites`)
}
try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
