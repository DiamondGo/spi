// Stages 1-6: includes standard owner projection/read-only resynchronization; no GUI/API cutover.
// Never launches an installed Pi, a browser, or Dev Tunnels.
// Run through npm so the same npm CLI/Node pair is used on every platform.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const suites = [
  'typecheck', 'test:launch', 'test:sessions', 'test:session-health',
  'test:workspace-actions', 'test:ai-naming', 'test:yolo', 'test:extension-ui',
  'test:workspace-ui', 'test:context-usage', 'test:question-navigation',
  'test:terminal', 'test:remote', 'test:settings', 'test:app-updates',
  'test:installer', 'test:native-build', 'test:icons', 'test:security',
  'test:agent-fixtures', 'test:legacy-config', 'test:agent-state', 'test:legacy-agent-import', 'test:agent-catalog', 'test:agent-contract', 'test:agent-projection', 'test:pi-file-ownership', 'test:pi-context-protocol', 'test:pi-runtime', 'test:pi-steer-compaction-probe', 'test:pi-backend', 'test:agent-manager', 'test:application-core', 'test:agent-local-api', 'check:privacy', 'build'
]
function main() {
  const npm = process.env.npm_execpath
  if (!npm || !fs.existsSync(npm)) throw new Error('Run this baseline with npm run test:agent-baseline')
  const startedAt = new Date().toISOString()
  const reportDir = path.join(root, '.pi', 'verification', 'multi-agent-baseline', startedAt.replace(/[:.]/g, '-'))
  fs.mkdirSync(reportDir, { recursive: true })
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-baseline-run-')))
  const report = {
    schemaVersion: 1, stages: [1, 2, 3, 4, 5], inProgressStage: 6, startedAt, node: process.version, platform: process.platform, arch: process.arch,
    scope: 'deterministic tests, repository privacy scan and source build; not GUI/native-package/real-model acceptance',
    isolation: 'per-suite temporary HOME, Pi directory, XDG/AppData and temp; privacy scan retains original home for path detection',
    results: []
  }
  console.log('Baseline reports:', path.relative(root, reportDir))
  try {
    // Do not pass provider credentials, Pi settings overrides, NODE_OPTIONS, or npm user config.
    const base = {}
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'SHELL']) {
      if (process.env[key] !== undefined) base[key] = process.env[key]
    }
    for (const name of suites) {
      const home = path.join(sandbox, name.replace(':', '-'))
      const paths = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, 'agent'),
        XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'),
        APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'),
        TMPDIR: path.join(home, 'tmp'), TMP: path.join(home, 'tmp'), TEMP: path.join(home, 'tmp') }
      for (const dir of Object.values(paths)) fs.mkdirSync(dir, { recursive: true })
      const env = { ...base, ...paths, CI: '1', NO_COLOR: '1',
        NPM_CONFIG_USERCONFIG: path.join(home, 'empty.npmrc'), NPM_CONFIG_GLOBALCONFIG: path.join(home, 'global.npmrc'),
        NPM_CONFIG_CACHE: path.join(home, 'npm-cache'), NPM_CONFIG_OFFLINE: 'true', NPM_CONFIG_AUDIT: 'false', NPM_CONFIG_FUND: 'false' }
      if (name === 'check:privacy') { env.HOME = os.homedir(); env.USERPROFILE = os.homedir() }
      const start = Date.now()
      const result = spawnSync(process.execPath, [npm, 'run', name], { cwd: root, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 })
      const output = (result.stdout || '') + (result.stderr || '')
      const log = name.replace(':', '-') + '.log'
      fs.writeFileSync(path.join(reportDir, log), output + (result.error ? '\n' + result.error.message : ''))
      const passed = result.status === 0 && !result.error
      const passLines = output.split(/\r?\n/).filter(line => line.startsWith('PASS ')).length
      const warnings = [...new Set(output.split(/\r?\n/).filter(line => /warning|deprecated|\(!\)/i.test(line)))].slice(0, 30)
      report.results.push({ name, passed, exitCode: result.status, signal: result.signal, durationMs: Date.now() - start,
        passLines, warnings, log, ...(result.error ? { error: result.error.code || 'execution_failed' } : {}) })
      console.log(`${passed ? 'PASS' : 'FAIL'} ${name} (${passLines} PASS lines, ${Date.now() - start}ms)`)
      if (!passed) { console.error(output.slice(-6000)); process.exitCode = 1 }
    }
  } finally {
    report.finishedAt = new Date().toISOString()
    report.passed = report.results.length === suites.length && report.results.every(result => result.passed)
    fs.writeFileSync(path.join(reportDir, 'summary.json'), JSON.stringify(report, null, 2) + '\n')
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
  console.log(`RESULT ${report.passed ? 'PASS' : 'FAIL'} ${report.results.filter(result => result.passed).length}/${suites.length} baseline commands`)
}
try { main() } catch (error) { console.error(error); process.exitCode = 1 }
