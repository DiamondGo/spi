const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), { spawnSync } = require('node:child_process'), esbuild = require('esbuild')
const root = path.resolve(__dirname, '..')
let directory
try {
  const check = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '-p', 'tsconfig.agent-tests.json'], { cwd: root, stdio: 'inherit' })
  if (check.error) throw check.error
  if (check.status !== 0) { process.exitCode = 1; return }
  const isolated = esbuild.buildSync({ absWorkingDir: root, entryPoints: ['src/main/agents/agentManager.ts', 'src/main/agents/executionGuard.ts', 'src/main/agents/yoloAutomation.ts', 'src/main/agents/interactionManager.ts', 'src/main/agents/agentLifecycle.ts', 'src/main/agents/agentCompaction.ts'], outdir: 'unused', bundle: true, platform: 'node', format: 'cjs', write: false, metafile: true })
  assert.ok(Object.keys(isolated.metafile.inputs).every(file => !/\/backends\/|\/pi\/|\/compat\//.test(file.replaceAll('\\', '/'))), 'generic manager cannot depend on native Pi/compatibility code')
  for (const output of isolated.outputFiles) {
    const module = { exports: {} }
    vm.runInNewContext(output.text + ';for(const name of ["AgentManager","ExecutionGuard","YoloAutomation","InteractionManager","AgentLifecycle","AgentCompaction"])if(module.exports[name])new module.exports[name](name === "InteractionManager" ? {} : undefined)', { module, exports: module.exports, require(name) { if (name === 'node:async_hooks') return { AsyncLocalStorage: class { getStore() { throw Error('Import/create cannot read invocation context') } run() { throw Error('Import/create cannot run invocation context') } exit() { throw Error('Import/create cannot run background work') } } }; if (name === 'crypto' || name === 'node:crypto') return { createHash() { throw Error('Import/create cannot hash') }, randomUUID() { throw Error('Import/create cannot generate IDs') } }; throw Error('Unexpected dependency: ' + name) } }, { timeout: 1000 })
  }
  console.log('PASS generic manager/guard/automation import/create has no Pi, process, Electron, filesystem, timers or network dependency')
  const host = path.join(root, '.spi-test', 'agent-host'); fs.mkdirSync(host, { recursive: true })
  directory = fs.mkdtempSync(path.join(host, 'manager-'))
  for (const fixture of ['agent-manager', 'agent-safety', 'agent-operation-policies', 'agent-message-queue', 'agent-capabilities', 'agent-interactions', 'agent-lifecycle', 'agent-compaction', 'agent-orchestration-regressions']) {
    const outfile = path.join(directory, fixture + '.cjs')
    esbuild.buildSync({ absWorkingDir: root, entryPoints: ['scripts/fixtures/' + fixture + '.test.ts'], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node22' })
    const run = spawnSync(process.execPath, [outfile], { cwd: root, stdio: 'inherit', timeout: 20_000 })
    if (run.error) throw run.error
    if (run.status !== 0) { process.exitCode = 1; break }
  }
} catch (error) { console.error(error); process.exitCode = 1 }
finally { if (directory) fs.rmSync(directory, { recursive: true, force: true }) }
