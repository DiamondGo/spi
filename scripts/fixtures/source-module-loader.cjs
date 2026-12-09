// Unit-test TypeScript loader only. Never imported by production or used to replace formal core artifacts.
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript')
function createSourceLoader(root, temporaryDirectory, parent) {
  const scopes = new WeakMap(), emptyMocks = Object.freeze({})
  let sequence = 0
  function load(relative, mocks = emptyMocks) {
    let cache = scopes.get(mocks)
    if (!cache) { cache = new Map(); scopes.set(mocks, cache) }
    const original = path.resolve(root, relative)
    if (cache.has(original)) return cache.get(original).exports
    const filename = path.join(temporaryDirectory, 'source-module-' + sequence++ + '.cjs')
    const mod = new Module(filename, parent); mod.filename = filename; mod.paths = parent.paths
    const nativeRequire = Module.createRequire(original)
    mod.require = name => {
      if (Object.hasOwn(mocks, name)) return mocks[name]
      if (name.startsWith('.')) {
        const dependency = path.resolve(path.dirname(original), name) + '.ts'
        if (fs.existsSync(dependency)) return load(path.relative(root, dependency), mocks)
      }
      return nativeRequire(name)
    }
    // Match CommonJS cycle semantics: publish the module before executing it, not afterwards.
    cache.set(original, mod)
    try {
      mod._compile(ts.transpileModule(fs.readFileSync(original, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename)
      mod.loaded = true
      return mod.exports
    } catch (error) { cache.delete(original); throw error }
  }
  return load
}
module.exports = { createSourceLoader }
