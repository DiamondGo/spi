// Read-only installed-CLI parser/ACP probes. No credentials, login, update or inference.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto')
const { spawn, spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const loopback = 'http://127.0.0.1:9'

async function probeAcp(launcher, env) {
  const cwd = process.cwd()
  const child = spawn(launcher.path, ['--endpoint', loopback, 'acp'], {
    cwd, env, shell: false, stdio: ['pipe', 'pipe', 'ignore']
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ACP handshake timed out')), 12000)
      closed.then(() => { clearTimeout(timer); reject(new Error('ACP exited before completing the probe')) })
      child.once('error', () => reject(new Error('Unable to launch Cursor ACP')))
      child.stdin.on('error', () => reject(new Error('Unable to write to Cursor ACP')))
      const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      let received = 0, buf = '', capabilities
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        try {
          received += Buffer.byteLength(chunk)
          assert.ok(received <= 256 * 1024, 'ACP output exceeds probe limit')
          buf += chunk
          let end
          while ((end = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, end)
            buf = buf.slice(end + 1)
            if (!line.trim()) continue
            const frame = JSON.parse(line)
            assert.equal(frame?.jsonrpc, '2.0', 'Expected a JSON-RPC 2.0 reply')
            assert.equal(frame.method, undefined, 'Unexpected ACP request or notification in no-auth probe')
            if (!capabilities) {
              assert.equal(frame.id, 1, 'Expected initialize response')
              assert.equal(frame.error, undefined, 'Initialize failed')
              assert.equal(frame.result?.protocolVersion, 1, 'Unsupported ACP version')
              capabilities = frame.result.agentCapabilities
              assert.ok(capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities), 'Missing ACP capabilities')
              send(2, 'session/new', { cwd, mcpServers: [] })
            } else {
              assert.equal(frame.id, 2, 'Expected session/new response')
              assert.equal(frame.result, undefined, 'Unexpected session creation in credential-free probe')
              assert.ok(Number.isInteger(frame.error?.code) && /auth/i.test(frame.error?.message ?? ''), 'Expected an authentication error from session/new')
              resolve({ version: launcher.version, protocolVersion: 1, initialize: true,
                sessionNew: 'authentication-required', sessionNewErrorCode: frame.error.code,
                advertisesSessionLoad: capabilities.loadSession === true,
                advertisesSessionList: Boolean(capabilities.sessionCapabilities?.list),
                advertisesImagePrompts: capabilities.promptCapabilities?.image === true,
                toolPermissionRoundTrip: 'not-tested', externalInferenceRequests: 0, fixedEndpoint: 'loopback' })
              return
            }
          }
        } catch (error) {
          // Never include native wire frames in errors or evidence.
          reject(new Error(error instanceof SyntaxError ? 'Invalid ACP JSON' : error.message))
        }
      })
      send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
    })
  } finally {
    child.kill('SIGKILL')
    await closed
  }
}

async function worker() {
  for (const key of Object.keys(process.env)) assert.ok(!/^(CURSOR_|XAI_|ANTHROPIC_|OPENAI_|NPM_TOKEN$|NODE_AUTH_TOKEN$|GH_TOKEN$|GITHUB_TOKEN$)/.test(key), 'probe may not inherit credentials or provider configuration')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-cursor-probe-loader-'))
  try {
    const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, temp, module)
    const { findCursorLauncher, cursorEnvironment } = load('src/main/agents/backends/cursor/runtime.ts')
    const cliArg = process.argv.indexOf('--cli'), explicit = cliArg >= 0 ? process.argv[cliArg + 1] : undefined
    const launcher = await findCursorLauncher(explicit ? [path.dirname(fs.realpathSync(explicit))] : undefined)
    if (process.argv.includes('--acp')) {
      console.log(JSON.stringify(await probeAcp(launcher, cursorEnvironment())))
      return
    }
    const run = args => {
      const result = spawnSync(launcher.path, args, { cwd: process.cwd(), env: cursorEnvironment(), encoding: 'utf8', timeout: 12000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, shell: false })
      assert.equal(result.error, undefined, 'read-only CLI probe must finish within its timeout')
      return result
    }
    const flags = ['--print', '--output-format', 'stream-json', '--stream-partial-output']
    const old = run([...flags, '--', 'help'])
    assert.equal(old.status, 0); assert.match(old.stdout, /^Usage:/m)
    const leaf = run(['agent', '--help'])
    assert.equal(leaf.status, 0); assert.match(leaf.stdout, /^Usage:\s+\S+\s+agent\s/m); assert.doesNotMatch(leaf.stdout, /^Commands:/m)
    // Even if a platform-native credential source escaped HOME isolation, the
    // explicit loopback endpoint prevents an external inference request.
    const safe = run(['--endpoint', loopback, ...flags, launcher.promptRoute, '--', 'help'])
    assert.notEqual(safe.status, 0); assert.doesNotMatch(safe.stdout, /^Usage:/m)
    assert.match(safe.stderr, /Authentication required/i, 'dedicated route must enter chat auth, not dispatch root help')
    const optionText = run(['--endpoint', loopback, ...flags, launcher.promptRoute, '--', '--help'])
    assert.notEqual(optionText.status, 0); assert.doesNotMatch(optionText.stdout, /^Usage:/m)
    assert.match(optionText.stderr, /Authentication required/i, 'literal --help must not be reparsed as a child option')
    const sha = text => crypto.createHash('sha256').update(text).digest('hex')
    console.log(JSON.stringify({ version: launcher.version, promptRoute: launcher.promptRoute, rootHelpOperandDispatches: true, chatHelpOperandEntersAuth: true, literalHelpOptionEntersAuth: true, rootHelpSha256: sha(old.stdout), chatHelpSha256: sha(leaf.stdout), isolatedCredentials: true, externalInferenceRequests: 0, fixedEndpoint: 'loopback' }))
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}
if (process.argv.includes('--worker')) worker().catch(error => { console.error(error.message); process.exitCode = 1 })
else {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-cursor-native-no-auth-'))
  const env = require('./m3-baseline.cjs').isolatedEnvironment(home)
  env.PATH = [...new Set([...(env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin')])].join(path.delimiter)
  env.NO_OPEN_BROWSER = '1'; env.TERM = 'dumb'
  const cliArg = process.argv.indexOf('--cli'), explicit = cliArg >= 0 ? process.argv[cliArg + 1] : undefined
  const acp = process.argv.includes('--acp')
  const result = spawnSync(process.execPath, [__filename, '--worker', ...(acp ? ['--acp'] : []), ...(explicit ? ['--cli', path.resolve(explicit)] : [])], { cwd: home, env, encoding: 'utf8', timeout: 45000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 })
  try {
    assert.equal(result.status, 0, result.stderr || 'native CLI probe failed')
    const report = JSON.parse(result.stdout.trim())
    const evidence = path.join(root, '.pi/verification', acp ? 'cursor-cli-acp' : 'cursor-cli-route', new Date().toISOString().replace(/[:.]/g, '-'))
    fs.mkdirSync(evidence, { recursive: true }); fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    console.log(acp ? 'PASS installed Cursor ACP probe' : 'PASS installed Cursor parser regression', JSON.stringify(report)); console.log('EVIDENCE', evidence)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
  finally { fs.rmSync(home, { recursive: true, force: true }) }
}
