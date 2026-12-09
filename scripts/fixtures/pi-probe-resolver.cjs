// Evidence tooling only. Resolve the selected installation; never guess a release from a version alone.
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript')
const PI = '@earendil-works/pi-coding-agent'
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
function packageFile(root, relative) {
  if (typeof relative !== 'string') throw Error('Missing package entry')
  const file = fs.realpathSync(path.resolve(root, relative)), rel = path.relative(fs.realpathSync(root), file)
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) throw Error('Package entry escapes its installation')
  return file
}
function packageInfo(root, selectedEntry) {
  root = fs.realpathSync(root)
  const manifest = path.join(root, 'package.json'), pkg = json(manifest)
  if (pkg.name !== PI || typeof pkg.version !== 'string') throw Error('Not a Pi JavaScript distribution')
  const declared = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pi
  const cli = selectedEntry ? packageFile(root, path.relative(root, selectedEntry)) : packageFile(root, declared)
  return { root, manifest, version: pkg.version, cli }
}
function enclosingPi(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest) && json(manifest).name === PI) return packageInfo(dir, file)
    if (path.dirname(dir) === dir) return null
  }
}
function resolvePiPackage(launcher, invocationEntry = launcher) {
  const realLauncher = fs.realpathSync(launcher), entry = fs.realpathSync(invocationEntry)
  if (/\.[cm]?js$/i.test(entry)) {
    const direct = enclosingPi(entry)
    if (direct) return { ...direct, kind: 'direct-js', launcher, realLauncher }
  }
  const managedRoot = path.resolve(path.dirname(realLauncher), '..', 'install')
  const marker = path.join(managedRoot, 'managed-install.json'), currentFile = path.join(managedRoot, 'current-version')
  if (!fs.existsSync(marker) || !fs.existsSync(currentFile)) throw Error('Cannot prove selected launcher package; use a direct Pi JS entry instead of an unknown wrapper')
  const meta = json(marker), source = fs.readFileSync(realLauncher, 'utf8')
  if (meta.kind !== 'pi-managed-install' || meta.schemaVersion !== 1 || meta.layout !== 'releases-v1' ||
      typeof meta.entrypoint?.path !== 'string' || fs.realpathSync(meta.entrypoint.path) !== realLauncher ||
      !source.includes('current-version') || !source.includes('PI_MANAGED_INSTALL_ROOT')) throw Error('Unrecognized managed launcher/metadata relationship')
  const version = fs.readFileSync(currentFile, 'utf8').trim()
  if (!/^[\w.+-]+$/.test(version) || version === '.' || version === '..') throw Error('Invalid managed current-version')
  const info = packageInfo(path.join(managedRoot, 'releases', version, 'node_modules', PI))
  const releaseBin = path.join(managedRoot, 'releases', version, 'node_modules', '.bin', 'pi')
  if (info.version !== version || !fs.existsSync(releaseBin) || fs.realpathSync(releaseBin) !== info.cli) throw Error('Managed version/package/release executable disagree')
  return { ...info, kind: 'managed', launcher, realLauncher, managedRoot, marker, currentFile, currentVersion: version }
}
function comparisonPackage(selected, version) {
  if (!selected.managedRoot) throw Error('--compare-version requires a proven managed installation')
  if (!/^[\w.+-]+$/.test(version) || version === '.' || version === '..') throw Error('Invalid comparison version')
  const info = packageInfo(path.join(selected.managedRoot, 'releases', version, 'node_modules', PI))
  if (info.version !== version) throw Error('Comparison directory/package version mismatch')
  return { ...info, kind: 'comparison', launcher: info.cli, realLauncher: info.cli }
}
function dependencyPackage(root, name) {
  for (let dir = root; ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'node_modules', name, 'package.json')
    if (fs.existsSync(file)) {
      const pkg = json(file)
      if (pkg.name !== name) throw Error('Dependency package name mismatch')
      const dependencyRoot = fs.realpathSync(path.dirname(file))
      const target = pkg.exports?.['.']?.import || pkg.main
      return { root: dependencyRoot, manifest: path.join(dependencyRoot, 'package.json'), version: pkg.version, entry: packageFile(dependencyRoot, target) }
    }
    if (path.dirname(dir) === dir) throw Error('Cannot resolve dependency: ' + name)
  }
}
function findCliSessionModule(info) {
  const queue = [info.cli], seen = new Set(), candidates = []
  while (queue.length) {
    const file = fs.realpathSync(queue.shift())
    if (seen.has(file)) continue
    seen.add(file)
    if (seen.size > 512 || fs.statSync(file).size > 32 * 1024 * 1024) throw Error('CLI dependency graph exceeds probe bounds')
    const text = fs.readFileSync(file, 'utf8')
    const references = ts.preProcessFile(text, true, true).importedFiles.map(item => item.fileName)
    // New managed CLIs may call the function returned by createRequire(import.meta.url).
    for (const match of text.matchAll(/\b(?:createRequire\([^)]*\)|require\d*)\s*\(\s*["']([^"']+)["']/g)) references.push(match[1])
    for (const reference of new Set(references)) {
      if (!reference.startsWith('.')) continue
      const base = path.resolve(path.dirname(file), reference)
      const dependency = [base, base + '.js', base + '.mjs', base + '.cjs'].find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
      if (!dependency || !/\.[cm]?js$/.test(dependency)) continue
      const relative = path.relative(info.root, fs.realpathSync(dependency))
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue
      queue.push(dependency)
    }
    // Never import the CLI entry/runtime (they execute main). Only select a definition/export module.
    if (file === info.cli || /(?:^|[\\/])cli(?:-runtime)?\.[cm]?js$/.test(file) || !text.includes('AgentSession')) continue
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
    const exportsSession = ast.statements.some(node =>
      ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.some(item => item.name.text === 'AgentSession') ||
      ts.isClassDeclaration(node) && node.name?.text === 'AgentSession' && node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
    if (exportsSession) candidates.push(file)
  }
  if (!candidates.length) throw Error('No AgentSession export proven reachable from the selected CLI; no stale chunk fallback')
  const preferred = candidates.find(file => fs.readFileSync(file, 'utf8').match(/(?:class\s+AgentSession\b|AgentSession\s*=\s*class\b)/)) || candidates.sort()[0]
  return { entry: preferred, files: [...seen].sort() }
}
function defaultUserData(env = process.env, platform = process.platform, home = require('node:os').homedir()) {
  return platform === 'win32' ? path.join(env.APPDATA || path.join(home, 'AppData/Roaming'), 'spi') : platform === 'darwin' ? path.join(home, 'Library/Application Support/spi') : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'spi')
}
function readSelection(userData) {
  const file = path.join(userData, 'spi-config.json')
  if (!fs.existsSync(file)) return { file, found: false, piPath: null, nodePath: null }
  let cfg
  try { cfg = json(file) } catch { throw Error('Cannot parse GUI path-selection config; refusing to guess a launcher') }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw Error('Invalid GUI selection config; refusing to guess a launcher')
  return { file, found: true, piPath: typeof cfg.piPath === 'string' ? cfg.piPath : null, nodePath: typeof cfg.nodePath === 'string' && cfg.nodePath ? cfg.nodePath : null }
}
function verifyVersion(output, info) {
  const match = /^(?:pi\s+)?v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s*$/.exec(output.trim())
  if (!match || match[1] !== info.version || info.currentVersion && info.currentVersion !== match[1]) throw Error('Selected launcher --version/package/current-version mismatch')
  return match[1]
}
function verifyExecutedEntry(records, info) {
  const entries = records.filter(record => typeof record.entry === 'string')
  if (entries.length !== 1 || fs.realpathSync(entries[0].entry) !== info.cli) throw Error('Executed launcher CLI entry does not match the resolved Pi package')
  return { cliEntry: fs.realpathSync(entries[0].entry), node: entries[0].node }
}
module.exports = { verifyExecutedEntry, packageInfo, packageFile, resolvePiPackage, comparisonPackage, dependencyPackage, findCliSessionModule, defaultUserData, readSelection, verifyVersion }
