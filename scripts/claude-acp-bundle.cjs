// Bundles the Claude ACP adapter (a devDependency) into one ESM file that Electron runs in node mode.
// The SDK's platform-specific Claude Code binaries are never bundled: sPi points the adapter at the user's own `claude`.
const fs = require('node:fs'), path = require('node:path')
const ADAPTER = '@agentclientprotocol/claude-agent-acp'
const BANNER = "import { createRequire as __spiCreateRequire } from 'node:module'; const require = __spiCreateRequire(import.meta.url);"
function packageOf(file) {
  let dir = path.dirname(file)
  while (dir !== path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest)) { const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')); if (pkg.name && pkg.version) return { dir, pkg } }
    dir = path.dirname(dir)
  }
}
function notices(root, inputs) {
  const seen = new Map()
  for (const input of inputs) {
    const found = packageOf(path.resolve(root, input))
    if (found && !seen.has(found.pkg.name)) seen.set(found.pkg.name, found)
  }
  return [...seen.values()].sort((a, b) => a.pkg.name.localeCompare(b.pkg.name)).map(({ dir, pkg }) => {
    const license = fs.readdirSync(dir).find(name => /^licen[sc]e(?:\.|$)/i.test(name))
    return pkg.name + ' ' + pkg.version + '\n' + (license ? fs.readFileSync(path.join(dir, license), 'utf8').trim() : 'License: ' + (pkg.license ?? 'unspecified'))
  }).join('\n\n---\n\n') + '\n'
}
async function bundleClaudeAcp(outDir, root = path.resolve(__dirname, '..')) {
  const esbuild = require('esbuild')
  const manifest = require.resolve(ADAPTER + '/package.json', { paths: [root] }), adapter = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  const entry = path.join(path.dirname(manifest), adapter.bin['claude-agent-acp'])
  const outfile = path.join(outDir, 'claudeAgentAcp.mjs')
  // The adapter reads only these fields from its own manifest; inlining all of it would ship its publish metadata.
  const manifestFields = { name: 'claude-acp-manifest', setup(build) {
    build.onLoad({ filter: /[\\/]package\.json$/ }, args => path.resolve(args.path) !== path.resolve(manifest) ? undefined
      : { loader: 'json', contents: JSON.stringify({ name: adapter.name, version: adapter.version, minimumClaudeCodeVersion: adapter.minimumClaudeCodeVersion }) })
  } }
  const result = await esbuild.build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile, absWorkingDir: root, banner: { js: BANNER }, metafile: true, logLevel: 'error', legalComments: 'none', plugins: [manifestFields] })
  const inputs = Object.keys(result.metafile.inputs)
  if (inputs.some(input => /claude-agent-sdk-(?:linux|darwin|win32)/.test(input))) throw Error('A platform-specific Claude Code binary was bundled')
  fs.writeFileSync(path.join(outDir, 'claudeAgentAcp-NOTICES.txt'), notices(root, inputs))
  return outfile
}
module.exports = { bundleClaudeAcp }
if (require.main === module) bundleClaudeAcp(path.resolve(process.argv[2] ?? 'out/main')).then(file => console.log('Bundled ' + file)).catch(error => { console.error(error); process.exitCode = 1 })
