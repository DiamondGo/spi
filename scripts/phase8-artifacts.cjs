// Compare a formal distribution with the exact build used by production smoke tests.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const asar = require('@electron/asar')

const root = path.resolve(__dirname, '..')
const out = path.join(root, 'out')
const digest = value => createHash('sha256').update(value).digest('hex')
const walk = directory => fs.readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() || entry.isSymbolicLink())
  .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')).sort()
const external = {
  'main/permissionExtension.js': 'spi-permission-extension.mjs',
  'main/piContextProtocol.js': 'spi-pi-context-protocol.mjs',
  'main/claudeAgentAcp.mjs': 'spi-claude-agent-acp.mjs',
  'main/claudeAgentAcp-NOTICES.txt': 'spi-claude-agent-acp-NOTICES.txt'
}
const testOnly = /fixtureAgentBackend|remoteSmokePiBackend|SPI_FIXTURE_(?:HOST|BACKEND)|(?:^|[\\/])(?:scripts[\\/]fixtures|tests?)[\\/]/i
function assertProduction(value, filename) {
  const match = testOnly.exec(value)
  assert.ok(!match, `${filename}: test-only marker ${match?.[0]}`)
}

function verifyArtifacts(resources) {
  const archive = path.join(resources, 'app.asar')
  const built = walk(out)
  const archived = asar.listPackage(archive).map(name => name.replace(/^[/\\]+/, '').replaceAll('\\', '/'))
  const shipped = archived.filter(name => name.startsWith('out/') && !asar.statFile(archive, name).files)
  assert.deepEqual(shipped.sort(), built.filter(name => !Object.hasOwn(external, name)).map(name => `out/${name}`).sort())
  const hashes = {}
  for (const name of built) {
    const bytes = fs.readFileSync(path.join(out, name))
    const actual = external[name] ? fs.readFileSync(path.join(resources, external[name])) : asar.extractFile(archive, `out/${name}`)
    assert.ok(actual.equals(bytes), `Packaged bytes differ from build: ${name}`)
    if (/\.(?:[cm]?js|json)$/.test(name)) assertProduction(bytes.toString(), name)
    hashes[`out/${name}`] = digest(actual)
  }
  for (const name of ['main/index.js', 'main/applicationCore.js', 'main/piAgentBackend.js', 'preload/index.cjs', 'renderer/index.html', ...Object.keys(external)]) {
    assert.ok(hashes[`out/${name}`], `Missing production entry: ${name}`)
  }
  const graph = JSON.parse(asar.extractFile(archive, 'out/main/applicationCore.dependencies.json'))
  assert.equal(graph.schemaVersion, 1)
  assert.ok(graph.chunks.length)
  for (const chunk of graph.chunks) {
    assert.equal(chunk.sha256, hashes[`out/main/${chunk.file}`], chunk.file)
    for (const source of [...chunk.modules, ...chunk.imports]) assertProduction(source, source)
  }
  for (const entry of [...archived.filter(name => !name.startsWith('node_modules/')), ...walk(resources)]) assertProduction(entry, entry)
  const native = walk(path.join(resources, 'app.asar.unpacked')).filter(name => name.endsWith('/pty.node'))
  assert.ok(native.length > 0, 'Native PTY module not unpacked')
  for (const name of native) assert.ok(asar.statFile(archive, name).unpacked, name)
  assert.ok(fs.statSync(path.join(resources, 'icon.png')).size > 0)
  return { builtFiles: hashes, bridgeResources: external, nativePty: native, asarSha256: digest(fs.readFileSync(archive)) }
}

module.exports = { verifyArtifacts }
if (require.main === module) {
  assert.ok(process.argv[2], 'Specify a packaged resources directory')
  console.log(JSON.stringify(verifyArtifacts(path.resolve(process.argv[2])), null, 2))
}
