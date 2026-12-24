#!/usr/bin/env node
// Synthetic Cursor CLI exposing a long-lived ACP server. Never imported or bundled by production.
const fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto')
const args = process.argv.slice(2), cwd = process.cwd(), command = args.join(' ')
const dir = process.env.CURSOR_FIXTURE_DIR || cwd
if (command === '--help') { console.log('Usage: cursor-agent [options] [command] [prompt...]\n\nStart the Cursor Agent\n\nCommands:\n  agent [prompt...]  Start the Cursor Agent\n  login  Synthetic command'); process.exit(0) }
if (command === '--version') { console.log('2026.09.02-fixture'); process.exit(0) }
if (command === 'help acp') { console.log('Usage: cursor agent acp [options]\n\nStart the Cursor Agent as an ACP (Agent Client Protocol) server\n\nOptions:\n  -h, --help  Display help for command'); process.exit(0) }
if (command !== 'acp') { fs.appendFileSync(path.join(dir, 'cursor-fixture-subcommands.jsonl'), JSON.stringify({ args }) + '\n'); process.exit(2) }

const storeFile = path.join(dir, 'conversations.json')
const load = () => fs.existsSync(storeFile) ? JSON.parse(fs.readFileSync(storeFile, 'utf8')) : {}
const save = store => fs.writeFileSync(storeFile, JSON.stringify(store))
const marker = name => fs.existsSync(path.join(dir, 'cursor-fixture-' + name)) || fs.existsSync(path.join(cwd, 'cursor-fixture-' + name))
const log = value => fs.appendFileSync(path.join(dir, 'cursor-acp-fixture.jsonl'), JSON.stringify(value) + '\n')
const write = value => process.stdout.write(value)
const send = frame => write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const MODELS = [
  { modelId: 'fx-opus[context=300k]', name: 'Fixture Opus 5.5' },
  { modelId: 'fx-sonnet[context=200k]', name: 'Fixture Sonnet 4.6' }
]
const MODES = [
  { value: 'agent', name: 'Agent' },
  { value: 'plan', name: 'Plan' },
  { value: 'ask', name: 'Ask' }
]
const sessions = new Map(), permissions = new Map(), cancels = new Set()
let permissionSeq = 0

function record(id, value) {
  const store = load()
  if (store[id]) { store[id].history.push(value); store[id].updatedAt = new Date().toISOString(); save(store) }
}
function update(id, value, keep = true) { send({ method: 'session/update', params: { sessionId: id, update: value } }); if (keep) record(id, value) }
const text = (id, value, kind = 'agent_message_chunk') => update(id, { sessionUpdate: kind, content: { type: 'text', text: value } })
function config(state) {
  return [
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: state.mode, options: MODES },
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: state.model, options: MODELS.map(m => ({ value: m.modelId, name: m.name })) }
  ]
}
function opened(id, state) {
  setImmediate(() => {
    update(id, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'simplify', description: 'Simplify changed code' },
        { name: 'multi-model-review', description: 'Review across models' },
        { name: 'bad name!' }
      ]
    }, false)
  })
  return {
    sessionId: id,
    modes: { currentModeId: state.mode, availableModes: MODES.map(m => ({ id: m.value, name: m.name })) },
    models: { currentModelId: state.model, availableModels: MODELS },
    configOptions: config(state)
  }
}
function askPermission(id, tool, options, targetSessionId = id) {
  const requestId = 'perm-' + ++permissionSeq
  send({ id: requestId, method: 'session/request_permission', params: { sessionId: targetSessionId, toolCall: { ...tool, status: 'pending' }, options } })
  return new Promise(resolve => permissions.set(requestId, resolve))
}

async function runPrompt(id, frame) {
  const state = sessions.get(id), blocks = frame.params.prompt
  const words = blocks.filter(b => b.type === 'text').map(b => b.text).join('')
  const images = blocks.filter(b => b.type === 'image')
  const invocation = JSON.stringify({
    args, prompt: words, images: images.length, sessionId: id, mode: state.mode,
    privateToken: !!process.env.SPI_PERMISSION_TOKEN, nodePreload: !!process.env.NODE_OPTIONS, browserDisabled: process.env.NO_OPEN_BROWSER === '1'
  }) + '\n'
  fs.appendFileSync(path.join(dir, 'cursor-fixture-invocations.jsonl'), invocation)
  if (state.cwd && state.cwd !== dir && fs.existsSync(state.cwd)) fs.appendFileSync(path.join(state.cwd, 'cursor-fixture-invocations.jsonl'), invocation)
  record(id, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: words } })
  const store = load()
  if (store[id] && !store[id].title) {
    store[id].title = 'Cursor ' + words.slice(0, 20) + '\uFFFD...'
    save(store)
    update(id, { sessionUpdate: 'session_info_update', title: store[id].title }, false)
  }
  if (marker('crash-on-prompt')) { text(id, 'about to crash'); setTimeout(() => process.exit(9), 40); return }
  if (words === 'FIXTURE_BAD_JSON') { write('{BROKEN PRIVATE_BODY\n'); return }
  if (words === 'FIXTURE_PROVIDER_ERROR') { text(id, 'partial '); send({ id: frame.id, error: { code: -32603, message: 'rate limit PRIVATE_PROVIDER_BODY' } }); return }
  if (words === 'FIXTURE_FUTURE') {
    for (let i = 0; i < 20; i++) {
      update(id, { sessionUpdate: 'future_update_' + i, raw: 'PRIVATE_UNKNOWN_BODY' }, false)
      update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'PRIVATE_IMAGE_BODY' } }, false)
    }
    text(id, 'future done')
    send({ id: frame.id, result: { stopReason: 'end_turn' } })
    return
  }
  if (words === 'FIXTURE_HANG' || words === 'FIXTURE_IGNORE_SIGNALS' || words.includes('slow')) {
    if (words === 'FIXTURE_IGNORE_SIGNALS') { process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}) }
    for (let i = 0; i < 250; i++) {
      if (cancels.has(id) && !marker('ignore-cancel')) { cancels.delete(id); send({ id: frame.id, result: { stopReason: 'cancelled' } }); return }
      text(id, i + ' ')
      await sleep(30)
    }
  }
  if (['manual', 'auto', 'deny', 'wait', 'ambiguous', 'foreign'].includes(words)) {
    const tool = { toolCallId: 'call_' + permissionSeq + '_x', name: 'run_command', kind: 'execute', ...(words === 'deny' ? {} : { title: 'Write a marker' }), rawInput: { command: 'touch cursor-acp-marker' } }
    update(id, { sessionUpdate: 'tool_call', ...tool, status: 'in_progress' })
    const options = [
      { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
      { optionId: 'deny', kind: 'reject_once', name: 'Allow' },
      { optionId: 'one', kind: 'allow_once', name: 'Continue' },
      ...(words === 'ambiguous' ? [{ optionId: 'two', kind: 'allow_once', name: 'Also' }] : [])
    ]
    const outcome = await askPermission(id, tool, options, words === 'foreign' ? randomUUID() : id)
    log({ permission: outcome })
    if (outcome.outcome === 'selected' && outcome.optionId === 'one') {
      fs.writeFileSync(path.join(state.cwd, 'cursor-acp-marker'), 'allowed once')
      update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.' } }] })
    } else {
      update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'failed', rawOutput: 'user denied permission' })
    }
    if (cancels.has(id)) { cancels.delete(id); send({ id: frame.id, result: { stopReason: 'cancelled' } }); return }
    text(id, 'ended')
    send({ id: frame.id, result: { stopReason: 'end_turn' } })
    return
  }
  if (words.includes('edit')) {
    const tool = { toolCallId: 'call_edit', name: 'write_file', kind: 'edit', title: 'File hello.txt', rawInput: { path: path.join(state.cwd, 'hello.txt') } }
    update(id, { sessionUpdate: 'tool_call', ...tool, status: 'in_progress' })
    update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'completed', content: [{ type: 'diff', path: path.join(state.cwd, 'hello.txt'), newText: 'hi' }] })
  } else {
    update(id, { sessionUpdate: 'tool_call', toolCallId: 'same-native-call', kind: 'execute', title: 'printf', rawInput: { command: 'printf SYNTHETIC_OUTPUT' }, status: 'pending' })
    update(id, { sessionUpdate: 'tool_call_update', toolCallId: 'same-native-call', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'SYNTHETIC_OUTPUT' } }], rawOutput: { privateNativeField: 'PRIVATE_TOOL_METADATA' } })
  }
  if (words === 'FIXTURE_WAIT') while (!marker('release')) await sleep(10)
  text(id, 'Synthetic reasoning', 'agent_thought_chunk')
  const chunk = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好🙂 ' } } } }) + '\n')
  const split = chunk.indexOf(Buffer.from('🙂')) + 1
  write(chunk.subarray(0, split)); await sleep(8); write(chunk.subarray(split))
  record(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好🙂 ' } })
  text(id, `echo: ${words}` + (images.length ? ` images: ${images.length} ${images[0].mimeType}` : '') + ` mode: ${state.mode} done`)
  if (marker('usage')) {
    state.used += 1500
    update(id, { sessionUpdate: 'usage_update', used: state.used, size: 300000 }, false)
  }
  send({ id: frame.id, result: { stopReason: 'end_turn' } })
}

async function receive(frame) {
  log({ id: frame.id, method: frame.method, params: frame.params, result: frame.result })
  if (frame.method === undefined) {
    const resolve = permissions.get(frame.id)
    if (resolve) { permissions.delete(frame.id); resolve(frame.result?.outcome ?? {}) }
    return
  }
  const reply = result => send({ id: frame.id, result }), fail = (message, code = -32602) => send({ id: frame.id, error: { code, message } })
  switch (frame.method) {
    case 'initialize': {
      if (marker('hang-open')) return
      return reply({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: !marker('no-images') }, sessionCapabilities: { list: {} } },
        agentInfo: { name: 'Fixture Cursor ACP', version: '2026.09.02-fixture' }
      })
    }
    case 'session/new': {
      if (marker('hang-open')) return
      if (marker('slow-open')) await sleep(1200)
      if (marker('auth-error')) return fail('Authentication required PRIVATE_AUTH_BODY', -32000)
      const id = randomUUID(), state = { cwd: frame.params.cwd, model: 'fx-opus[context=300k]', mode: 'agent', used: 0 }
      const store = load(); store[id] = { id, cwd: frame.params.cwd, title: '', updatedAt: new Date().toISOString(), history: [] }; save(store)
      sessions.set(id, state); return reply(opened(id, state))
    }
    case 'session/load': {
      if (marker('hang-open')) return
      if (marker('auth-error')) return fail('Authentication required PRIVATE_AUTH_BODY', -32000)
      const store = load(), saved = store[frame.params.sessionId]
      if (!saved) return fail('conversation not found')
      const state = { cwd: frame.params.cwd, model: 'fx-opus[context=300k]', mode: 'agent', used: 2000 }
      sessions.set(saved.id, state)
      for (const value of saved.history) update(saved.id, value, false)
      reply(opened(saved.id, state))
      if (saved.title) update(saved.id, { sessionUpdate: 'session_info_update', title: saved.title }, false)
      return
    }
    case 'session/list': {
      if (marker('hang-list')) return
      return reply({ sessions: Object.values(load()).filter(item => item.history.length).map(item => ({ sessionId: item.id, cwd: item.cwd, title: item.title, updatedAt: item.updatedAt })) })
    }
    case 'session/set_config_option': {
      const state = sessions.get(frame.params.sessionId)
      if (!state || frame.params.configId !== 'mode' || !MODES.some(mode => mode.value === frame.params.value)) return fail('bad option')
      state.mode = frame.params.value
      update(frame.params.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: state.mode }, false)
      return reply({ configOptions: config(state) })
    }
    case 'session/prompt': return runPrompt(frame.params.sessionId, frame)
    case 'session/cancel': {
      cancels.add(frame.params.sessionId)
      for (const [requestId, resolve] of permissions) { permissions.delete(requestId); resolve({ outcome: 'cancelled' }) }
      return
    }
    default: if (frame.id !== undefined) send({ id: frame.id, error: { code: -32601, message: 'Method not found' } })
  }
}

let buffer = ''
process.stdin.on('data', data => {
  buffer += data
  let end
  while ((end = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); if (line.trim()) void receive(JSON.parse(line)) }
})
process.stdin.on('end', () => {
  // Real cursor-agent acp can linger after EOF unless killed, so exit cleanly only when not testing ignore-signals.
  process.exit(0)
})
