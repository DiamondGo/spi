#!/usr/bin/env node
// Synthetic Cursor CLI wire producer. Never imported or bundled by production.
const fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto')
const args = process.argv.slice(2), delimiter = args.indexOf('--'), options = delimiter >= 0 ? args.slice(0, delimiter) : args
const rootCommands = ['agent', 'help', 'status', 'whoami', 'logout', 'update', 'upgrade', 'install-shell-integration', 'uninstall-shell-integration', 'login', 'persist', 'create-chat', 'worker', 'models', 'about', 'ls', 'resume', 'mcp', 'plugin', 'generate-rule', 'rule', 'bedrock', 'hidden-fixture-side-effect']
const hidden = new Set(['upgrade', 'hidden-fixture-side-effect', 'whoami', 'rule'])
const rootHelp = 'Usage: cursor-agent [options] [command] [prompt...]\n\nStart the Cursor Agent\n\nOptions:\n  --print --output-format stream-json --stream-partial-output --resume --model --list-models\n\nCommands:\n' + rootCommands.filter(name => !hidden.has(name)).map(name => '  ' + (name === 'agent' ? 'agent [prompt...]' : name === 'status' ? 'status|whoami' : name === 'generate-rule' ? 'generate-rule|rule' : name) + '  Synthetic command').join('\n')
const chatHelp = 'Usage: cursor-agent agent [options] [prompt...]\n\nStart the Cursor Agent\n\nOptions:\n  -h, --help  Display help for command'
if (args.join(' ') === 'help acp') { console.log('Usage: agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server'); return }
if (args.join(' ') === 'acp') {
  let sessionId, prompt
  const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const result = (id, value) => send({ id, result: value })
  const log = value => fs.appendFileSync('cursor-acp-fixture.jsonl', JSON.stringify(value) + '\n')
  const update = value => send({ method: 'session/update', params: { sessionId, update: value } })
  const text = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result: response } = JSON.parse(line)
    log({ id, method, params, response })
    if (method === 'initialize') result(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
    else if (method === 'session/new' || method === 'session/load') {
      sessionId = params.sessionId ?? randomUUID()
      if (method === 'session/load') text('HISTORY REPLAY')
      result(id, { sessionId })
    } else if (method === 'session/prompt' && params.sessionId === sessionId) {
      prompt = params.prompt[0].text
      text('ACP 流式 ')
      if (prompt === 'direct') { text('done'); result(id, { stopReason: 'end_turn' }); process.on('SIGTERM', () => process.exit(143)); setInterval(() => {}, 100); return }
      const option = (optionId, kind, name = kind) => ({ optionId, name, kind })
      send({ id: 'perm-1', method: 'session/request_permission', params: { sessionId: prompt === 'foreign' ? randomUUID() : sessionId,
        toolCall: { toolCallId: 'fixture-tool', ...(prompt === 'deny' ? {} : { title: 'Write a marker' }) }, options: [option('always', 'allow_always', 'Always allow'),
          option('deny', 'reject_once', 'Allow'), option('one', 'allow_once', 'Continue'), ...(prompt === 'ambiguous' ? [option('two', 'allow_once')] : [])] } })
    } else if (id === 'perm-1' && response) {
      if (response.outcome.optionId === 'one') fs.writeFileSync('cursor-acp-marker', 'allowed once')
      text('ended'); result(3, { stopReason: 'end_turn' })
    } else process.exitCode = 1
  })
  return
}
// Model Commander's option/operand split AND its later root subcommand dispatch.
// -- does not stop the second stage. Only the dedicated agent action is a leaf.
const operands = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--') { operands.push(...args.slice(i + 1)); break }
  if (['--output-format', '--resume', '--model'].includes(args[i])) { i++; continue }
  if (!args[i].startsWith('-')) operands.push(args[i])
}
if (options.includes('--help')) { console.log(operands[0] === 'agent' ? chatHelp : rootHelp); process.exit(0) }
if (options.includes('--version')) { console.log('2026.09.02-fixture'); process.exit(0) }
if (options.includes('--list-models')) {
  if (fs.existsSync(path.join(process.cwd(), 'cursor-fixture-model-hang'))) { fs.writeFileSync(path.join(process.cwd(), 'cursor-fixture-model-pid'), String(process.pid)); setInterval(() => {}, 100); return }
  console.log('Available models\nauto - Auto\nfixture-model - Fixture Model (current)'); process.exit(0)
}
if (rootCommands.includes(operands[0]) && operands[0] !== 'agent') {
  fs.appendFileSync(path.join(process.cwd(), 'cursor-fixture-subcommands.jsonl'), JSON.stringify({ command: operands[0], args }) + '\n')
  console.log(operands[0] === 'help' ? rootHelp : 'FIXTURE_SUBCOMMAND:' + operands[0]); process.exit(0)
}
const get = flag => options.includes(flag) ? options[options.indexOf(flag) + 1] : undefined
const prompt = (operands[0] === 'agent' ? operands.slice(1) : operands).join(' '), id = get('--resume') || randomUUID()
fs.appendFileSync(path.join(process.cwd(), 'cursor-fixture-invocations.jsonl'), JSON.stringify({ args, prompt, id, cwd: process.cwd(), privateToken: !!process.env.SPI_PERMISSION_TOKEN, nodePreload: !!process.env.NODE_OPTIONS, browserDisabled: process.env.NO_OPEN_BROWSER === '1' }) + '\n')
const emit = e => process.stdout.write(JSON.stringify({ session_id: id, ...e }) + '\n')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let keep
process.on('SIGINT', () => { if (prompt !== 'FIXTURE_IGNORE_SIGNALS') { clearInterval(keep); process.exit(130) } })
process.on('SIGTERM', () => { if (prompt !== 'FIXTURE_IGNORE_SIGNALS') { clearInterval(keep); process.exit(143) } })
;(async () => {
  if (prompt === 'FIXTURE_AUTH_ERROR') { process.stderr.write('Authentication failed PRIVATE_AUTH_BODY'); process.exitCode = 1; return }
  emit({ type: 'system', subtype: 'init', cwd: process.cwd(), apiKeySource: 'PRIVATE_AUTH_SOURCE', model: 'Fixture Model', permissionMode: 'default' })
  if (prompt === 'FIXTURE_BAD_JSON') { process.stdout.write('{BROKEN PRIVATE_BODY\n'); keep = setInterval(() => {}, 100); return }
  if (prompt === 'FIXTURE_WRONG_SESSION') { emit({ type: 'assistant', session_id: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text: 'must not display' }] } }); return }
  if (prompt === 'FIXTURE_LARGE_FRAME') { process.stdout.write('x'.repeat(2 * 1024 * 1024 + 10)); return }
  if (prompt === 'FIXTURE_FUTURE') for (let i = 0; i < 100; i++) emit({ type: 'unknown-' + i, raw: 'PRIVATE_UNKNOWN_BODY' })
  emit({ type: 'thinking', subtype: 'delta', text: 'Synthetic reasoning' }); emit({ type: 'thinking', subtype: 'completed' })
  const unicode = Buffer.from(JSON.stringify({ type: 'assistant', session_id: id, message: { role: 'assistant', content: [{ type: 'text', text: '你好🙂 ' }] } }) + '\n')
  const split = unicode.indexOf(Buffer.from('🙂')) + 1
  process.stdout.write(unicode.subarray(0, split)); await sleep(8); process.stdout.write(unicode.subarray(split))
  if (['FIXTURE_HANG', 'FIXTURE_IGNORE_SIGNALS'].includes(prompt)) { keep = setInterval(() => {}, 100); return }
  if (prompt === 'FIXTURE_WAIT') while (!fs.existsSync(path.join(process.cwd(), 'cursor-fixture-release'))) await sleep(10)
  // The real CLI emits a segment summary in addition to --stream-partial-output deltas.
  emit({ type: 'assistant', model_call_id: 'model-call', message: { role: 'assistant', content: [{ type: 'text', text: '你好🙂 ' }] } })
  const tool = { args: { command: 'printf SYNTHETIC_OUTPUT' } }
  emit({ type: 'tool_call', subtype: 'started', call_id: 'same-native-call', tool_call: { shellToolCall: tool } })
  emit({ type: 'tool_call', subtype: 'completed', call_id: 'same-native-call', tool_call: { shellToolCall: { ...tool, result: { success: { stdout: 'SYNTHETIC_OUTPUT', privateNativeField: 'PRIVATE_TOOL_METADATA' } } } } })
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })
  if (prompt === 'FIXTURE_MISSING_RESULT') return
  if (prompt === 'FIXTURE_PROVIDER_ERROR') { emit({ type: 'result', subtype: 'error', is_error: true, error: 'rate limit PRIVATE_PROVIDER_BODY', result: 'PRIVATE_RESULT_BODY' }); process.exitCode = 1; return }
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })
  emit({ type: 'result', subtype: 'success', is_error: false, result: prompt === 'FIXTURE_CONFLICTING_RESULT' ? 'conflicting output' : '你好🙂 done', request_id: 'PRIVATE_REQUEST_ID', usage: { secretExtra: 'PRIVATE_USAGE' } })
  if (prompt === 'FIXTURE_RESULT_HANG') keep = setInterval(() => {}, 100)
})().catch(() => { process.exitCode = 1 })
