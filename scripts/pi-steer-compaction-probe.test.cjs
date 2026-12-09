const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const R = require('./fixtures/pi-probe-resolver.cjs'), { options } = require('./pi-steer-compaction-probe.cjs')
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-probe-resolution-')))
let checks = 0
function check(name, run) { run(); checks++; console.log('PASS', name) }
function write(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file }
function release(version) {
  const folder = path.join(root, 'install/releases', version, 'node_modules/@earendil-works/pi-coding-agent')
  write(path.join(folder, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version, type: 'module', bin: { pi: 'dist/bundle/cli.js' } }))
  const cli = write(path.join(folder, 'dist/bundle/cli.js'), "import {createRequire} from 'node:module'; createRequire(import.meta.url)('./cli-runtime.js')")
  write(path.join(folder, 'dist/bundle/cli-runtime.js'), "import {AgentSession} from './parts/renamed-definition.js'; throw Error('Do not execute CLI during resolution')")
  write(path.join(folder, 'dist/bundle/parts/renamed-definition.js'), 'class InternalSession{};export {InternalSession as AgentSession}')
  return { folder, cli }
}
try {
  const old = release('1.0.0'), current = release('2.0.0')
  check('resolver follows current-version and never treats a retained old release as current', () => {
    const launcher = write(path.join(root, 'bin/pi'), '#!/bin/sh\n# current-version PI_MANAGED_INSTALL_ROOT\n')
    write(path.join(root, 'install/managed-install.json'), JSON.stringify({ kind: 'pi-managed-install', schemaVersion: 1, layout: 'releases-v1', entrypoint: { path: launcher } }))
    if (process.platform === 'win32') { console.log('SKIP managed shell file-symlink fixture on Windows; direct JS path tested below'); return }
    for (const item of [old, current]) {
      const bin = path.resolve(item.folder, '../../.bin/pi'); fs.mkdirSync(path.dirname(bin), { recursive: true }); fs.symlinkSync(path.relative(path.dirname(bin), item.cli), bin)
    }
    write(path.join(root, 'install/current-version'), '1.0.0\n')
    assert.equal(R.resolvePiPackage(launcher).version, '1.0.0')
    write(path.join(root, 'install/current-version'), '2.0.0\n')
    const selected = R.resolvePiPackage(launcher)
    assert.equal(selected.version, '2.0.0'); assert.equal(selected.root, current.folder)
    assert.equal(R.comparisonPackage(selected, '1.0.0').root, old.folder)
    assert.throws(() => R.verifyVersion('1.0.0', selected), /mismatch/)
    assert.equal(R.verifyVersion('2.0.0\n', selected), '2.0.0')
  })
  check('explicit direct JS selection remains pinned, while unknown wrappers fail instead of guessing', () => {
    assert.equal(R.resolvePiPackage(old.cli).version, '1.0.0')
    const unknown = write(path.join(root, 'unknown-wrapper'), '#!/bin/sh\nexec pi "$@"\n')
    assert.throws(() => R.resolvePiPackage(unknown), /Cannot prove|Unrecognized/)
    const outside = write(path.join(root, 'outside.js'), 'export const outside=true')
    assert.throws(() => R.packageFile(current.folder, path.relative(current.folder, outside)), /escapes/)
  })
  check('CLI graph handles createRequire bootstrap and renamed exports without executing CLI or fixed chunk names', () => {
    const graph = R.findCliSessionModule(R.packageInfo(current.folder))
    assert.equal(graph.entry, path.join(current.folder, 'dist/bundle/parts/renamed-definition.js'))
    assert.ok(graph.files.includes(path.join(current.folder, 'dist/bundle/cli-runtime.js')))
    assert.equal(graph.files.length, 3)
    const info = R.packageInfo(current.folder)
    assert.equal(R.verifyExecutedEntry([{ entry: current.cli, node: process.execPath }], info).cliEntry, current.cli)
    assert.throws(() => R.verifyExecutedEntry([{ entry: old.cli, node: process.execPath }], info), /does not match/)
    assert.throws(() => R.verifyExecutedEntry([], info), /does not match/)
  })
  check('GUI selection is read-only and missing/corrupt config or CLI arguments cannot silently select stale evidence', () => {
    const profile = path.join(root, 'profile')
    assert.equal(R.readSelection(profile).found, false); assert.equal(fs.existsSync(profile), false)
    write(path.join(profile, 'spi-config.json'), JSON.stringify({ piPath: current.cli, nodePath: process.execPath, secretNotForReport: 'synthetic-private' }))
    const selected = R.readSelection(profile)
    assert.deepEqual(Object.keys(selected).sort(), ['file', 'found', 'nodePath', 'piPath'])
    assert.ok(!JSON.stringify(selected).includes('synthetic-private'))
    write(path.join(profile, 'spi-config.json'), '{"private":"SYNTHETIC_CONFIG_SECRET",bad')
    assert.throws(() => R.readSelection(profile), error => error.message.includes('GUI path-selection') && !error.message.includes('SYNTHETIC_CONFIG_SECRET'))
    assert.deepEqual(options(['--compare-version', '1.0.0']).comparisons, ['1.0.0'])
    assert.throws(() => options(['--launcher'])); assert.throws(() => options(['--arbitrary-loader', old.cli]))
    assert.equal(R.defaultUserData({ XDG_CONFIG_HOME: '/synthetic-config' }, 'linux', '/synthetic-home'), path.join('/synthetic-config', 'spi'))
  })
  console.log('RESULT PASS', checks, 'version-aware Pi evidence resolver checks')
} finally { fs.rmSync(root, { recursive: true, force: true }) }
