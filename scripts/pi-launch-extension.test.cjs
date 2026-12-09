// Check the shipped extension's process boundary without launching a GUI or touching a TUI.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const vm = require('node:vm')
const { transformSync } = require('esbuild')

async function main() {
  const file = path.resolve(__dirname, '../packages/pi-spi/extensions/launcher.ts')
  const cli = path.resolve(path.dirname(file), '../bin/spi.cjs')
  const commands = new Map(), children = [], notices = [], signals = []
  const env = Object.create(null)
  const fakeProcess = { env, execPath: process.execPath, kill: (...args) => signals.push(args) }
  const spawn = (executable, args, options) => {
    const child = new EventEmitter()
    const call = { executable, args: Array.from(args), options, unref: false }
    children.push(call)
    child.unref = () => { call.unref = true }
    queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 0) })
    return child
  }
  const compiled = transformSync(fs.readFileSync(file, 'utf8'), {
    loader: 'ts', format: 'cjs', define: { 'import.meta.url': JSON.stringify(pathToFileURL(file).href) }
  }).code
  const module = { exports: {} }
  vm.runInNewContext(compiled, { module, exports: module.exports, process: fakeProcess, URL, require(name) {
    if (name === 'node:child_process') return { spawn }
    assert.equal(name, 'node:url'); return require(name)
  } }, { filename: file })
  module.exports.default({ registerCommand: (name, command) => commands.set(name, command) })
  assert.deepEqual([...commands.keys()].sort(), ['spi', 'spi-install'])
  assert.equal(children.length, 0)

  const cwd = path.resolve('test directory with spaces')
  const ctx = { cwd, ui: { notify: (...args) => notices.push(args) } }
  env.SPI_PERMISSION_TOKEN = randomUUID()
  for (const command of commands.values()) await command.handler('', ctx)
  assert.equal(children.length, 0)
  assert.equal(notices.length, 2)
  assert.ok(notices.every(([message]) => message.includes('already managed')))

  delete env.SPI_PERMISSION_TOKEN
  await commands.get('spi').handler('', ctx)
  await commands.get('spi-install').handler('', ctx)
  assert.equal(children.length, 2)
  assert.deepEqual(children[0].args, [cli, '--cwd', cwd])
  assert.deepEqual(children[1].args, [cli, 'install'])
  for (const child of children) {
    assert.equal(child.executable, process.execPath)
    assert.equal(child.options.cwd, cwd)
    assert.equal(child.options.env, env)
  }
  assert.equal(children[0].options.detached, true)
  assert.equal(children[0].options.stdio, 'ignore')
  assert.equal(children[0].unref, true)
  assert.equal(children[1].options.detached, false)
  assert.equal(children[1].unref, false)
  assert.deepEqual(signals, [])
  console.log('RESULT PASS Pi manual launch/install, managed recursion guard, detached non-takeover contract')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
