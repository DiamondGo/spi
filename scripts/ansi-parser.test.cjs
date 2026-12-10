const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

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
