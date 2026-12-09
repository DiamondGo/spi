const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { validateMatrix, evaluateProbes, isolatedEnvironment } = require('./m3-baseline.cjs')
const matrix = require('./fixtures/m3-migration-matrix.json')
let checks = 0
function check(name, run) { run(); checks++; console.log('PASS', name) }
check('mapping has real source/suite links and explicit permission, target, layer and later gate ownership', () => {
  assert.deepEqual(validateMatrix(), { features: 27, probes: 11, futureGates: 11 })
  for (const list of [matrix.features, matrix.probes, matrix.futureGates]) assert.ok(list.length > 0)
})
check('tracked feature table and negative observations enumerate every matrix feature/probe', () => {
  const text = fs.readFileSync(path.join(__dirname, '../docs/history/m3-feature-test-mapping.md'), 'utf8')
  for (const row of [...matrix.features, ...matrix.probes]) assert.ok(text.includes('| ' + row.id + ' |'), row.id)
  assert.ok(text.includes('step1Passed=true') && text.includes('m3Ready=false'))
  assert.ok(text.includes('successor tests') && text.includes('not-executed'))
})
check('missing sources, unknown suites, missing gates and duplicate IDs cannot silently disappear', () => {
  for (const mutate of [m => m.features[0].sources.push('missing-m3-source.ts'), m => m.features[0].suites.push('test:missing-m3-suite'), m => m.features[0].gates.push('MISSING'), m => m.probes.push({ ...m.probes[0] })]) {
    const copy = structuredClone(matrix); mutate(copy); assert.throws(() => validateMatrix(copy))
  }
})
check('a completed characterization keeps known gaps separate from preserved protections', () => {
  const rows = matrix.probes.map(spec => ({ id: spec.id, kind: spec.kind, status: spec.kind === 'protection' ? 'satisfied' : 'gap-reproduced' }))
  const verdict = evaluateProbes(rows)
  assert.equal(verdict.complete, true); assert.equal(verdict.safeCharacterization, true)
  assert.equal(verdict.gaps, 6); assert.equal(verdict.protected, 5)
  assert.equal(verdict.m3Ready, undefined, 'a characterization cannot grant M3 readiness')
})
check('missing/duplicate/unknown probes, protection regression, execution errors and invalid statuses fail closed', () => {
  const rows = matrix.probes.map(spec => ({ id: spec.id, kind: spec.kind, status: 'satisfied' }))
  for (const alter of [r => r.pop(), r => { r[1] = { ...r[0] } }, r => { r[0].id = 'unknown' }, r => { r[0].status = 'regression' }, r => { r[0].status = 'probe-error' }, r => { r[0].status = 'gap-reproduced' }, r => { r[0].status = 'not-run' }]) {
    const copy = structuredClone(rows); alter(copy); assert.equal(evaluateProbes(copy).safeCharacterization, false)
  }
  assert.equal(evaluateProbes([]).safeCharacterization, false)
})
check('runner child env excludes credentials, NODE_OPTIONS and arbitrary Pi/npm overrides', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-m3-env-test-'))
  const keys = ['NODE_OPTIONS', 'SPI_TEST_PI_PATH', 'ANTHROPIC_API_KEY', 'NPM_CONFIG_REGISTRY'], previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    for (const key of keys) process.env[key] = 'synthetic-do-not-inherit'
    const env = isolatedEnvironment(home)
    for (const key of keys) assert.equal(env[key], undefined)
    assert.equal(env.HOME, home); assert.equal(env.PI_CODING_AGENT_DIR, path.join(home, 'agent'))
    assert.equal(env.NPM_CONFIG_OFFLINE, 'true'); assert.ok(env.NPM_CONFIG_USERCONFIG.startsWith(home))
    const scanner = isolatedEnvironment(home, '/synthetic/privacy-home')
    assert.equal(scanner.HOME, '/synthetic/privacy-home'); assert.ok(scanner.PI_CODING_AGENT_DIR.startsWith(home))
  } finally {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key] }
    fs.rmSync(home, { recursive: true, force: true })
  }
})
console.log('RESULT PASS', checks, 'M3 mapping/report-boundary checks; no M3 feature acceptance')
