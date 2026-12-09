// Shared helpers for the migration-matrix test and isolated test runners.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const { spawnSync, execFileSync } = require('node:child_process'), { createHash } = require('node:crypto')
const root = path.resolve(__dirname, '..'), matrix = require('./fixtures/m3-migration-matrix.json')
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
function validateMatrix(value = matrix) {
  assert.equal(value.schemaVersion, 1)
  const all = [...value.features, ...value.probes, ...value.futureGates], ids = all.map(row => row.id)
  assert.equal(new Set(ids).size, ids.length, 'unique mapping IDs')
  const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).scripts
  for (const row of all) {
    assert.ok(row.id && row.name)
    for (const file of row.sources ?? []) {
      const current=fs.statSync(path.join(root,file),{throwIfNoEntry:false})?.isFile()
      // Retired sources are checked against the last public main before the 0.4.0 cutover: it must be
      // reachable from the pushed history (CI checks out main only), unlike pre-squash local commits.
      const historical=!current&&file.startsWith('src/')&&spawnSync('git',['cat-file','-e','442cfb4:'+file],{cwd:root,stdio:'ignore'}).status===0
      assert.ok(current||historical,file)
    }
  }
  for (const row of value.features) {
    assert.ok(row.standard && row.permission && row.sources.length && row.suites.length && row.gates.length, row.id)
    for (const suite of row.suites) assert.ok(scripts[suite], suite)
    for (const gate of row.gates) assert.ok([...value.probes, ...value.futureGates].some(item => item.id === gate), gate)
  }
  for (const row of value.probes) { assert.ok(['protection', 'migration'].includes(row.kind)); assert.ok(row.layer && row.step >= 1 && row.step <= 9) }
  for (const row of value.futureGates) assert.ok(row.suites.length && row.step >= 1 && row.step <= 9)
  return { features: value.features.length, probes: value.probes.length, futureGates: value.futureGates.length }
}
function evaluateProbes(rows, specs = matrix.probes) {
  const complete = rows.length === specs.length && new Set(rows.map(row => row.id)).size === specs.length && specs.every(spec => rows.some(row => row.id === spec.id && row.kind === spec.kind))
  const valid = rows.every(row => ['satisfied', 'gap-reproduced', 'regression', 'probe-error'].includes(row.status) && !(row.kind === 'protection' && row.status === 'gap-reproduced'))
  return {
    complete: complete && valid,
    protected: rows.filter(row => row.kind === 'protection' && row.status === 'satisfied').length,
    gaps: rows.filter(row => row.status === 'gap-reproduced').length,
    errors: rows.filter(row => ['regression', 'probe-error'].includes(row.status)).length,
    safeCharacterization: complete && valid && !rows.some(row => ['regression', 'probe-error'].includes(row.status))
  }
}
function isolatedEnvironment(home, originalHome) {
  const env = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'SHELL']) if (process.env[key] !== undefined) env[key] = process.env[key]
  const locations = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, 'agent'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'), TMPDIR: path.join(home, 'tmp'), TMP: path.join(home, 'tmp'), TEMP: path.join(home, 'tmp') }
  for (const location of Object.values(locations)) fs.mkdirSync(location, { recursive: true })
  Object.assign(env, locations, { CI: '1', NO_COLOR: '1', NPM_CONFIG_USERCONFIG: path.join(home, 'empty.npmrc'), NPM_CONFIG_GLOBALCONFIG: path.join(home, 'global.npmrc'), NPM_CONFIG_CACHE: path.join(home, 'npm-cache'), NPM_CONFIG_OFFLINE: 'true', NPM_CONFIG_AUDIT: 'false', NPM_CONFIG_FUND: 'false' })
  // Only the existing baseline parent receives the real home, for its privacy scanner.
  // That runner independently isolates every other suite, including Pi/XDG/AppData.
  if (originalHome) { env.HOME = originalHome; env.USERPROFILE = originalHome }
  return env
}
function sourceManifest() {
  const names = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\0').filter(file => file && file !== 'AGENTS.md' && fs.existsSync(path.join(root, file)) && fs.statSync(path.join(root, file)).isFile()).sort()
  return Object.fromEntries(names.map(file => [file, hash(path.join(root, file))]))
}
module.exports = { validateMatrix, evaluateProbes, isolatedEnvironment, sourceManifest }
