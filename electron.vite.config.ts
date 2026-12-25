import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve, relative } from 'path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'

function applicationCoreManifest(): Plugin {
  return { name: 'spi-application-core-manifest', generateBundle(_options, bundle) {
    const entry = Object.values(bundle).find(item => item.type === 'chunk' && item.isEntry && item.name === 'applicationCore')
    if (!entry || entry.type !== 'chunk') throw new Error('Application core build entry is missing')
    const seen = new Set<string>(), chunks: Array<{ file: string; sha256: string; imports: string[]; modules: string[] }> = []
    const visit = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const chunk = bundle[file]
      if (!chunk || chunk.type !== 'chunk') return
      chunks.push({ file, sha256: createHash('sha256').update(chunk.code).digest('hex'), imports: [...chunk.imports],
        modules: Object.keys(chunk.modules).map(id => relative(__dirname, id).replaceAll('\\', '/')) })
      for (const imported of chunk.imports) visit(imported)
    }
    visit(entry.fileName)
    this.emitFile({ type: 'asset', fileName: 'applicationCore.dependencies.json', source: JSON.stringify({ schemaVersion: 1, entry: entry.fileName, chunks }, null, 2) + '\n' })
  } }
}

function claudeAgentAcp(): Plugin {
  let outDir = resolve(__dirname, 'out/main')
  return {
    name: 'spi-claude-agent-acp', apply: 'build',
    configResolved(config) { outDir = resolve(config.root, config.build.outDir) },
    closeBundle() { execFileSync(process.execPath, [resolve(__dirname, 'scripts/claude-acp-bundle.cjs'), outDir], { stdio: 'inherit' }) }
  }
}

// Also covers direct Vite builds used by smoke tests and native release runners.
execFileSync(process.execPath, [resolve(__dirname, 'scripts/icons.cjs')], { stdio: 'inherit' })

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), applicationCoreManifest(), claudeAgentAcp()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts'), permissionExtension: resolve(__dirname, 'src/main/pi/permissionExtension.ts'), piContextProtocol: resolve(__dirname, 'src/main/pi/piContextProtocol.ts'), piAgentBackend: resolve(__dirname, 'src/main/agents/backends/pi/piAgentBackend.ts'), applicationCore: resolve(__dirname, 'src/main/applicationCore.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    publicDir: resolve(__dirname, 'resources'),
    plugins: [react()],
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src')
      }
    }
  }
})
