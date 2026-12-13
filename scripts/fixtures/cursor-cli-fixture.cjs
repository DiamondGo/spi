#!/usr/bin/env node
// Synthetic Cursor CLI exposing only its ACP server. Never imported or bundled by production.
const fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto')
const args = process.argv.slice(2), cwd = process.cwd(), command = args.join(' ')
if (command === '--help') { console.log('Usage: cursor-agent [options] [command] [prompt...]\n\nStart the Cursor Agent\n\nCommands:\n  agent [prompt...]  Start the Cursor Agent\n  login  Synthetic command'); return }
if (command === '--version') { console.log('2026.09.02-fixture'); return }
if (command === 'help acp') { console.log('Usage: cursor agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server\n\nOptions:\n  -h, --help  Display help for command'); return }
if (command !== 'acp') { fs.appendFileSync(path.join(cwd, 'cursor-fixture-subcommands.jsonl'), JSON.stringify({ args }) + '\n'); process.exit(2) }

// Tests select pre-prompt behavior with marker files, because the prompt is not known before session/prompt.
const marker = name => fs.existsSync(path.join(cwd, 'cursor-fixture-' + name))
const log = value => fs.appendFileSync(path.join(cwd, 'cursor-acp-fixture.jsonl'), JSON.stringify(value) + '\n')
const write = text => process.stdout.write(text)
const send = frame => write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const hang = () => { setInterval(() => {}, 100) }
let sessionId, loaded = false, promptId
const update = (value, id = sessionId) => send({ method: 'session/update', params: { sessionId: id, update: value } })
const text = (value, kind = 'agent_message_chunk') => update({ sessionUpdate: kind, content: { type: 'text', text: value } })
const finish = () => send({ id: promptId, result: { stopReason: 'end_turn' } })

function permission(prompt) {
  const option = (optionId, kind, name = kind) => ({ optionId, name, kind })
  send({ id: 'perm-1', method: 'session/request_permission', params: { sessionId: prompt === 'foreign' ? randomUUID() : sessionId,
    toolCall: { toolCallId: 'fixture-tool', ...(prompt === 'deny' ? {} : { title: 'Write a marker' }) }, options: [option('always', 'allow_always', 'Always allow'),
      option('deny', 'reject_once', 'Allow'), option('one', 'allow_once', 'Continue'), ...(prompt === 'ambiguous' ? [option('two', 'allow_once')] : [])] } })
}
async function run(prompt) {
  if (['manual', 'auto', 'deny', 'wait', 'ambiguous', 'foreign'].includes(prompt)) { text('ACP 流式 '); permission(prompt); return }
  // A real ACP server keeps running after its final response; the host must reap it.
  if (prompt === 'direct') {
    text('done'); finish(); update({ sessionUpdate: 'session_info_update', title: 'PRIVATE_LATE_TITLE' })
    process.on('SIGTERM', () => process.exit(143)); hang(); return
  }
  if (prompt === 'FIXTURE_IGNORE_SIGNALS') { process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}) }
  if (prompt === 'FIXTURE_BAD_JSON') { write('{BROKEN PRIVATE_BODY\n'); hang(); return }
  if (prompt === 'FIXTURE_WRONG_SESSION') { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PRIVATE_FOREIGN_TEXT' } }, randomUUID()); hang(); return }
  if (prompt === 'FIXTURE_LARGE_FRAME') { write('x'.repeat(2 * 1024 * 1024 + 10)); hang(); return }
  if (prompt === 'FIXTURE_PARTIAL_HANG' || prompt === 'FIXTURE_PARTIAL_EXIT') {
    write(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sessionId}","upd`)
    if (prompt === 'FIXTURE_PARTIAL_EXIT') setTimeout(() => process.exit(0), 20); else hang()
    return
  }
  if (prompt === 'FIXTURE_TOOL_FLOOD') {
    for (let i = 0; i < 1100; i++) update({ sessionUpdate: 'tool_call', toolCallId: 'flood-' + i, kind: 'execute', rawInput: { command: 'true' }, status: 'pending' })
    hang(); return
  }
  if (prompt === 'FIXTURE_STREAM_FLOOD') {
    const pad = 'x'.repeat(512 * 1024)
    for (;;) await new Promise(resolve => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'plan', entries: [], pad } } }) + '\n', resolve))
  }
  if (prompt === 'FIXTURE_FUTURE') for (let i = 0; i < 100; i++) {
    update({ sessionUpdate: 'future_update_' + i, raw: 'PRIVATE_UNKNOWN_BODY' })
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'PRIVATE_IMAGE_BODY' } })
  }
  if (prompt === 'FIXTURE_PROVIDER_ERROR') { text('partial '); send({ id: promptId, error: { code: -32603, message: 'rate limit PRIVATE_PROVIDER_BODY' } }); return }
  text('Synthetic reasoning', 'agent_thought_chunk')
  const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好🙂 ' } } } }) + '\n')
  const split = frame.indexOf(Buffer.from('🙂')) + 1
  write(frame.subarray(0, split)); await sleep(8); write(frame.subarray(split))
  if (prompt === 'FIXTURE_HANG' || prompt === 'FIXTURE_IGNORE_SIGNALS') { hang(); return }
  if (prompt === 'FIXTURE_WAIT') while (!fs.existsSync(path.join(cwd, 'cursor-fixture-release'))) await sleep(10)
  update({ sessionUpdate: 'tool_call', toolCallId: 'same-native-call', kind: 'execute', title: 'printf', rawInput: { command: 'printf SYNTHETIC_OUTPUT' }, status: 'pending' })
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'same-native-call', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'SYNTHETIC_OUTPUT' } }], rawOutput: { privateNativeField: 'PRIVATE_TOOL_METADATA' } })
  text('done')
  if (prompt === 'FIXTURE_MISSING_RESULT') { setTimeout(() => process.exit(0), 20); return }
  finish()
  if (prompt === 'FIXTURE_RESULT_HANG') { process.on('SIGTERM', () => {}); hang() }
}

require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result: response } = JSON.parse(line)
  log({ id, method, params, response })
  if (method === 'initialize') {
    if (marker('pre-init-hang')) { hang(); return }
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  } else if (method === 'session/new' || method === 'session/load') {
    if (marker('auth-error')) { send({ id, error: { code: -32000, message: 'Authentication required PRIVATE_AUTH_BODY' } }); return }
    loaded = method === 'session/load'; sessionId = loaded ? params.sessionId : randomUUID()
    if (loaded) text('HISTORY REPLAY')
    send({ id, result: loaded ? {} : { sessionId } })
    // Cursor publishes its command list right after the session response.
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'PRIVATE_COMMAND' }] })
  } else if (method === 'session/prompt' && params.sessionId === sessionId) {
    promptId = id
    const prompt = params.prompt.map(part => part.text).join('')
    fs.appendFileSync(path.join(cwd, 'cursor-fixture-invocations.jsonl'), JSON.stringify({ args, prompt, sessionId, loaded, privateToken: !!process.env.SPI_PERMISSION_TOKEN, nodePreload: !!process.env.NODE_OPTIONS, browserDisabled: process.env.NO_OPEN_BROWSER === '1' }) + '\n')
    run(prompt).catch(() => { process.exitCode = 1 })
  } else if (id === 'perm-1' && response) {
    if (response.outcome?.optionId === 'one') fs.writeFileSync(path.join(cwd, 'cursor-acp-marker'), 'allowed once')
    text('ended'); finish()
  } else process.exitCode = 1
})
