const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { createSourceLoader } = require('./fixtures/source-module-loader.cjs')

function runNode(args, timeout) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024
  })
}

test('ANSI parsing and rendering finish within a parent process deadline', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-ansi-'))
  try {
    const result = runNode([path.join(__dirname, 'fixtures/ansi-parser-worker.cjs'), tmp], 5000)
    const diagnostic = [result.error, result.signal, result.stdout, result.stderr].filter(Boolean).join('\n')
    assert.equal(result.error, undefined, diagnostic)
    assert.equal(result.signal, null, diagnostic)
    assert.equal(result.status, 0, diagnostic)
    assert.match(result.stdout, /ANSI checks complete/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('the parent terminates a blocked worker and reports a timeout', () => {
  const result = runNode(['-e', 'require("node:fs").writeSync(1, "started"); while (true) {}'], 2000)
  assert.equal(result.stdout, 'started')
  assert.equal(result.error?.code, 'ETIMEDOUT')
  assert.equal(result.signal, 'SIGKILL')
  assert.equal(result.status, null)
})

// ---- SGR semantics (in-process: these inputs are short and well-formed) ----
test('SGR: empty parameters reset and extended-colour sub-parameters are not re-read as codes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-ansi-sgr-'))
  try {
    const { renderAnsi } = createSourceLoader(path.resolve(__dirname, '..'), tmp, module)('src/renderer/src/ansi.tsx')
    const esc = '\x1b['
    const plain = { color: undefined, backgroundColor: undefined, fontWeight: undefined, textDecoration: undefined }
    // Style of the last run, i.e. of the text after the final escape sequence.
    const last = input => renderAnsi(input).at(-1).props.style

    // ESC[m and ESC[;m mean "reset", exactly like ESC[0m.
    assert.deepEqual(last(`${esc}1;31mred${esc}mplain`), plain)
    assert.deepEqual(last(`${esc}1;31mred${esc};mplain`), plain)
    assert.deepEqual(last(`${esc}1;4;31mx${esc}0;mplain`), plain)

    // 38;2;r;g;b: the 1/4/31 inside must not become bold / underline / red.
    assert.deepEqual(last(`${esc}38;2;1;4;31mx`), { ...plain, color: '#01041f' })
    assert.deepEqual(last(`${esc}48;2;4;1;22mx`), { ...plain, backgroundColor: '#040116' })
    // Several extended colours in one sequence each use their own parameters.
    assert.deepEqual(last(`${esc}38;2;10;20;30;48;2;40;50;60mx`), { ...plain, color: '#0a141e', backgroundColor: '#28323c' })
    assert.deepEqual(last(`${esc}38;5;196;38;2;1;2;3mx`), { ...plain, color: '#010203' })

    // 256-colour cube is 16 + 36r + 6g + b with components 0-5.
    assert.equal(last(`${esc}38;5;16mx`).color, '#000000')
    assert.equal(last(`${esc}38;5;21mx`).color, '#0000ff') // b = 5
    assert.equal(last(`${esc}38;5;46mx`).color, '#00ff00') // g = 5
    assert.equal(last(`${esc}38;5;196mx`).color, '#ff0000') // r = 5
    assert.equal(last(`${esc}38;5;231mx`).color, '#ffffff')
    assert.equal(last(`${esc}38;5;22mx`).color, '#005f00') // xterm g = 1
    assert.equal(last(`${esc}38;5;67mx`).color, '#5f87af') // xterm levels 1/2/3
    // Greyscale ramp 232-255 is 8 + 10 * (n - 232).
    assert.equal(last(`${esc}38;5;232mx`).color, '#080808')
    assert.equal(last(`${esc}38;5;255mx`).color, '#eeeeee')

    // 0-15 reuse the SGR palette, for foreground and for background (48;5;n).
    assert.equal(last(`${esc}38;5;1mx`).color, last(`${esc}31mx`).color)
    assert.equal(last(`${esc}38;5;9mx`).color, last(`${esc}91mx`).color)
    assert.equal(last(`${esc}48;5;1mx`).backgroundColor, last(`${esc}41mx`).backgroundColor)
    assert.equal(last(`${esc}48;5;12mx`).backgroundColor, last(`${esc}104mx`).backgroundColor)
    assert.notEqual(last(`${esc}104mx`).backgroundColor, undefined) // bright backgrounds are defined
    // 48;5;n sets only the background.
    assert.deepEqual(last(`${esc}48;5;196mx`), { ...plain, backgroundColor: '#ff0000' })

    // Out-of-range / truncated extended colours are ignored and do not leak into later codes.
    assert.deepEqual(last(`${esc}38;5;300mx`), plain)
    assert.deepEqual(last(`${esc}38;2;1;2mx`), plain)
    assert.deepEqual(last(`${esc}31;38;5mx`), { ...plain, color: '#e06c75' })

    // 39 / 49 restore the default colours.
    assert.deepEqual(last(`${esc}31;41mx${esc}39;49my`), plain)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
