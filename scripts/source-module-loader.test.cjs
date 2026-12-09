const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { createSourceLoader } = require('./fixtures/source-module-loader.cjs')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-source-loader-')), load = createSourceLoader(root, root, module)
let checks = 0
function check(name, run) { run(); checks++; console.log('PASS', name) }
try {
  check('source loader caches normalized modules and class identity across relative imports', () => {
    fs.writeFileSync(path.join(root, 'identity.ts'), 'export class SyntheticError extends Error {}')
    fs.writeFileSync(path.join(root, 'consumer.ts'), "export { SyntheticError } from './identity'")
    const direct = load('identity.ts'), consumer = load('consumer.ts')
    assert.equal(load('./identity.ts'), direct)
    assert.equal(consumer.SyntheticError, direct.SyntheticError)
    assert.ok(new consumer.SyntheticError() instanceof direct.SyntheticError)
  })
  check('source loader registers modules before compilation so CommonJS cycles terminate', () => {
    fs.writeFileSync(path.join(root, 'cycle-a.ts'), "import { readA } from './cycle-b'; export const a='synthetic-a'; export const read=()=>readA()")
    fs.writeFileSync(path.join(root, 'cycle-b.ts'), "import { a } from './cycle-a'; export function readA(){return a}")
    assert.equal(load('cycle-a.ts').read(), 'synthetic-a')
  })
  check('source loader isolates distinct mock environments and propagates one scope through dependencies', () => {
    fs.writeFileSync(path.join(root, 'dependency.ts'), 'export const value=3')
    fs.writeFileSync(path.join(root, 'middle.ts'), "export { value } from './dependency'")
    fs.writeFileSync(path.join(root, 'entry.ts'), "export { value } from './middle'")
    const one = { './dependency': { value: 1 } }, two = { './dependency': { value: 2 } }
    assert.equal(load('entry.ts', one).value, 1); assert.equal(load('entry.ts', two).value, 2)
    assert.equal(load('entry.ts').value, 3); assert.equal(load('entry.ts', one), load('entry.ts', one))
  })
  check('source loader discards failed modules instead of reusing partially initialized exports', () => {
    const file = path.join(root, 'retry.ts'); fs.writeFileSync(file, "export const partial=true; throw new Error('synthetic load failure')")
    assert.throws(() => load('retry.ts'), /synthetic load failure/)
    fs.writeFileSync(file, 'export const complete=true')
    assert.deepEqual(load('retry.ts'), { complete: true })
  })
  console.log('RESULT PASS', checks, 'source module loader checks')
} finally { fs.rmSync(root, { recursive: true, force: true }) }
