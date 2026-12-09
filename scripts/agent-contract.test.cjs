const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const { spawnSync } = require('node:child_process')
const esbuild = require('esbuild')
const root = path.resolve(__dirname, '..')
let dir
try {
  // Fixture code is typechecked too; esbuild alone would erase invalid contract assignments.
  const check = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '-p', 'tsconfig.agent-tests.json'], { cwd: root, stdio: 'inherit' })
  if (check.error) throw check.error
  if (check.status !== 0) { process.exitCode = 1; return }

  const isolated = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/agents/agentManager.ts', 'src/main/agents/agentBackendRegistry.ts', 'src/main/agents/agentBackend.ts', 'src/shared/agent/interactions.ts', 'src/shared/agent/messages.ts'], outdir: 'unused', bundle: true, platform: 'node', format: 'cjs', write: false, metafile: true })
  for (const output of isolated.outputFiles) {
    const exports = {}, module = { exports }
    vm.runInNewContext(output.text, { exports, module, require(name) { if (name === 'node:async_hooks') return { AsyncLocalStorage: class { getStore() { throw Error('Import cannot read invocation context') } run() { throw Error('Import cannot run invocation context') } exit() { throw Error('Import cannot run background work') } } }; if (name === 'crypto' || name === 'node:crypto') return { createHash() { throw Error('Unexpected import-side hash') }, randomUUID() { throw Error('Unexpected import-side ID') } }; throw Error('Unexpected import-side dependency: ' + name) } }, { timeout: 1000 })
  }
  console.log('PASS contract/registry import requires no process, Electron, filesystem, timers or network')

  const production = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/index.ts', 'src/main/pi/permissionExtension.ts', 'src/main/pi/piContextProtocol.ts'], outdir: 'unused', bundle: true, packages: 'external', platform: 'node', format: 'esm', write: false, metafile: true })
  assert.ok(Object.keys(production.metafile.inputs).every(name => !name.replaceAll('\\', '/').includes('scripts/fixtures/')))
  for (const output of production.outputFiles) for (const marker of ['FixtureAgentBackend', 'FixtureAgentSession', 'fixture-memory', 'SPI_TEST_AGENT_BACKEND']) assert.ok(!output.text.includes(marker), 'Fixture marker in production graph: ' + marker)
  console.log('PASS production main/bridge source dependency graph excludes fixture modules and activation markers')

  const hostRoot = path.join(root, '.spi-test', 'agent-host')
  fs.mkdirSync(hostRoot, { recursive: true }); dir = fs.mkdtempSync(path.join(hostRoot, 'contract-'))
  const outfile = path.join(dir, 'contract.cjs')
  esbuild.buildSync({ absWorkingDir: root, entryPoints: ['scripts/fixtures/agent-contract.test.ts'], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node22' })
  const run = spawnSync(process.execPath, [outfile], { cwd: root, stdio: 'inherit', timeout: 20_000 })
  if (run.error) throw run.error
  if (run.status !== 0) process.exitCode = 1
} catch (error) { console.error(error); process.exitCode = 1 }
finally { if (dir) fs.rmSync(dir, { recursive: true, force: true }) }
