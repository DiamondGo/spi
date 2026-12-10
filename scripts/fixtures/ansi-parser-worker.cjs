const assert = require('node:assert/strict')
const path = require('node:path')
const { createSourceLoader } = require('./source-module-loader.cjs')

const load = createSourceLoader(path.resolve(__dirname, '../..'), process.argv[2], module)
const { renderAnsi } = load('src/renderer/src/ansi.tsx')
const esc = '\x1b'
const csi = `${esc}[`
const text = input => renderAnsi(input).map(node => node.props.children).join('')

assert.equal(text('plain text'), 'plain text')
assert.equal(text(esc), esc)
for (const tail of ['', '38;5;', '12 ', '9'.repeat(100_000)]) {
  assert.equal(text(`abc${csi}${tail}`), 'abc')
}
assert.equal(text(`a${csi}31\nremaining`), 'a\nremaining')
assert.equal(text(`a${csi}1 2remaining`), 'a2remaining')
assert.equal(text(`a${csi}31${csi}32mb`), 'ab')
assert.equal(text(`a${csi}2J${csi}12 Ab`), 'ab')
assert.equal(text(`a${csi}31;${'9'.repeat(100_000)}mb`), 'ab')
assert.equal(text(`${csi}123`.repeat(50_000)), '')

const runs = input => renderAnsi(input).map(({ props }) => [props.children, props.style])
const plain = { color: undefined, backgroundColor: undefined, fontWeight: undefined, textDecoration: undefined }
assert.deepEqual(runs(`a${csi}1;4;31mred${csi}0mb`), [
  ['a', plain],
  ['red', { ...plain, color: '#e06c75', fontWeight: 700, textDecoration: 'underline' }],
  ['b', plain]
])
assert.deepEqual(runs(`${csi}31Hmiddle`), [['middle', plain]])
assert.deepEqual(runs(`${csi}31;?m${csi}31 m${csi}38;2msafe`), [['safe', plain]])
assert.deepEqual(runs(`${csi}32mgreen`), [['green', { ...plain, color: '#98c379' }]])
assert.deepEqual(runs('new call'), [['new call', plain]])

let seed = 0x51a7
const alphabet = `abc012;? m[\n\u0000${esc}`
for (let trial = 0; trial < 500; trial++) {
  let input = ''
  for (let i = 0; i < 128; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    input += alphabet[(seed >>> 16) % alphabet.length]
  }
  assert.ok(text(input).length <= input.length)
}

console.log('ANSI checks complete')
