#!/usr/bin/env node
// Synthetic agy CLI: help/version, `conversations clean` and a long-lived ACP server. Never imported or bundled by production.
const fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto')
const args = process.argv.slice(2), command = args.join(' ')
const dir = process.env.AGY_FIXTURE_DIR
if (!dir) { console.error('AGY_FIXTURE_DIR is required'); process.exit(3) }
const storeFile = path.join(dir, 'conversations.json')
const load = () => fs.existsSync(storeFile) ? JSON.parse(fs.readFileSync(storeFile, 'utf8')) : {}
const save = store => fs.writeFileSync(storeFile, JSON.stringify(store))
const marker = name => fs.existsSync(path.join(dir, 'marker-' + name))
const log = value => fs.appendFileSync(path.join(dir, 'acp.jsonl'), JSON.stringify(value) + '\n')
if (command === 'help acp') { console.error('Usage: agy acp [flags]\n\nStart the Agent Client Protocol (ACP) stdio server\n\nFlags:\n  -h  Show help'); process.exit(0) }
if (command === '--version') { console.log('1.6.3-fixture'); process.exit(0) }
if (args[0] === 'conversations' && args[1] === 'clean') {
  fs.appendFileSync(path.join(dir, 'subcommands.jsonl'), JSON.stringify({ args }) + '\n')
  const id = args[args.length - 1], store = load()
  if (!args.includes('--yes') && !args.includes('-y')) process.exit(4)
  if (!store[id]) { console.error(`Error: conversation "${id}" not found`); process.exit(1) }
  delete store[id]; save(store); console.log('Deleted 1 conversation'); process.exit(0)
}
if (command !== 'acp') process.exit(2)

const MODELS = [{ modelId: 'fx-neon-high', name: 'Fixture Neon (High)' }, { modelId: 'fx-neon-low', name: 'Fixture Neon (Low)' }, { modelId: 'fx-carbon-high', name: 'Fixture Carbon (High)' }]
const MODES = [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }, { value: 'plan', name: 'Plan' }]
const sessions = new Map()
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let permissionSeq = 0
const permissions = new Map(), cancels = new Set()
function record(id, update) { const store = load(); if (store[id]) { store[id].history.push(update); store[id].updatedAt = new Date().toISOString(); save(store) } }
function update(id, value, keep = true) { send({ method: 'session/update', params: { sessionId: id, update: value } }); if (keep) record(id, value) }
const text = (id, value, kind = 'agent_message_chunk') => update(id, { sessionUpdate: kind, content: { type: 'text', text: value } })
function config(state) {
  const [family, level] = [state.model.replace(/-(high|low)$/, ''), state.model.match(/-(high|low)$/)[1]]
  return [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: state.mode, options: MODES },
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: family, options: [{ value: 'fx-neon', name: 'Fixture Neon' }, { value: 'fx-carbon', name: 'Fixture Carbon' }] },
    { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: level, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }]
}
function opened(id, state) {
  const models = marker('no-models') ? {} : { models: { availableModels: MODELS, currentModelId: state.model } }
  setImmediate(() => {
    const commands = marker('no-compact')
      ? [{ name: 'plan', description: 'Plan first' }, { name: 'bad name!' }]
      : [{ name: 'compact', description: 'Compact the conversation' }, { name: 'plan', description: 'Plan first' }, { name: 'bad name!' }]
    update(id, { sessionUpdate: 'available_commands_update', availableCommands: commands }, false)
    update(id, { sessionUpdate: 'usage_update', used: state.used, size: 1048576 }, false)
  })
  return { sessionId: id, ...models, configOptions: config(state) }
}
function permission(id, tool, options) {
  const requestId = 'p' + ++permissionSeq
  send({ id: requestId, method: 'session/request_permission', params: { sessionId: id, toolCall: { ...tool, status: 'pending' }, options } })
  return new Promise(resolve => permissions.set(requestId, resolve))
}
async function prompt(id, frame) {
  const state = sessions.get(id), blocks = frame.params.prompt, words = blocks.filter(b => b.type === 'text').map(b => b.text).join(' '), images = blocks.filter(b => b.type === 'image')
  record(id, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: words } })
  const store = load()
  if (store[id] && !store[id].title) { store[id].title = 'Fixture ' + words.slice(0, 20) + '\uFFFD...'; save(store); update(id, { sessionUpdate: 'session_info_update', title: store[id].title }, false) }
  if (marker('crash-on-prompt')) { text(id, 'about to crash'); setTimeout(() => process.exit(9), 50); return }
  if (words === '/compact' || words.startsWith('/compact ')) {
    if (words.includes('slow-compact')) {
      for (let i = 0; i < 200; i++) {
        if (cancels.has(id) && !marker('ignore-cancel')) { cancels.delete(id); send({ id: frame.id, result: { stopReason: 'cancelled' } }); return }
        if (i === 0) text(id, 'compacting ')
        await sleep(40)
      }
    }
    state.used = Math.max(100, Math.floor(state.used / 2))
    text(id, `compacted: ${words}`)
    update(id, { sessionUpdate: 'usage_update', used: state.used, size: 1048576 }, false)
    send({ id: frame.id, result: { stopReason: 'end_turn' } })
    return
  }
  if (words.includes('slow')) {
    for (let i = 0; i < 200; i++) {
      if (cancels.has(id) && !marker('ignore-cancel')) { cancels.delete(id); send({ id: frame.id, result: { stopReason: 'cancelled' } }); return }
      text(id, i + ' '); await sleep(40)
    }
  } else if (words.includes('tool') || words.includes('always')) {
    const tool = { toolCallId: 'call_' + permissionSeq + '_x', name: 'run_command', kind: 'execute', title: 'touch marker', rawInput: { CommandLine: 'touch agy-acp-marker' } }
    update(id, { sessionUpdate: 'tool_call', ...tool, status: 'in_progress' })
    const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
    if (words.includes('always')) options.unshift({ optionId: 'forever', name: 'Always allow', kind: 'allow_always' })
    const outcome = await permission(id, tool, options)
    log({ permission: outcome })
    if (outcome.outcome === 'selected' && outcome.optionId === 'allow') {
      fs.writeFileSync(path.join(state.cwd, 'agy-acp-marker'), '')
      update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.' } }] })
    } else update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'failed', rawOutput: 'user denied permission' })
    if (cancels.has(id)) { cancels.delete(id); send({ id: frame.id, result: { stopReason: 'cancelled' } }); return }
  } else if (words.includes('edit')) {
    const tool = { toolCallId: 'call_edit', name: 'write_file', kind: 'edit', title: 'File hello.txt', rawInput: { Path: path.join(state.cwd, 'hello.txt'), Content: 'hi' } }
    update(id, { sessionUpdate: 'tool_call', ...tool, status: 'in_progress' })
    update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'completed', content: [{ type: 'diff', path: path.join(state.cwd, 'hello.txt'), newText: 'hi' }] })
  } else if (words.includes('unknown-update')) update(id, { sessionUpdate: 'fixture_future_update', value: 1 }, false)
  text(id, 'thinking about it', 'agent_thought_chunk')
  text(id, `echo: ${words}` + (images.length ? ` images: ${images.length} ${images[0].mimeType}` : '') + ` model: ${state.model}`)
  state.used += 1000
  update(id, { sessionUpdate: 'usage_update', used: state.used, size: 1048576 }, false)
  send({ id: frame.id, result: { stopReason: 'end_turn' } })
}
async function receive(frame) {
  log({ method: frame.method, id: frame.id, params: frame.params, result: frame.result })
  if (frame.method === undefined) { const resolve = permissions.get(frame.id); if (resolve) { permissions.delete(frame.id); resolve(frame.result?.outcome ?? {}) } return }
  const reply = result => send({ id: frame.id, result }), fail = message => send({ id: frame.id, error: { code: -32602, message } })
  switch (frame.method) {
    case 'initialize': return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: !marker('no-images') }, sessionCapabilities: { list: {}, load: {} } }, agentInfo: { name: 'Fixture ACP', version: '1.6.3-fixture' } })
    case 'session/new': {
      if (marker('hang-open')) return
      if (marker('slow-open')) await sleep(1500)
      const id = randomUUID(), state = { cwd: frame.params.cwd, model: 'fx-neon-high', mode: 'default', used: 0 }
      const store = load(); store[id] = { id, cwd: frame.params.cwd, title: '', updatedAt: new Date().toISOString(), history: [] }; save(store)
      sessions.set(id, state); return reply(opened(id, state))
    }
    case 'session/load': {
      if (marker('hang-open')) return
      const store = load(), saved = store[frame.params.sessionId]
      if (!saved) return fail('conversation not found')
      const state = { cwd: frame.params.cwd, model: 'fx-neon-high', mode: 'default', used: 4242 }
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
    case 'session/set_model': {
      const state = sessions.get(frame.params.sessionId)
      if (!state || !MODELS.some(model => model.modelId === frame.params.modelId)) return fail('Unknown model ID')
      state.model = frame.params.modelId; reply({})
      return update(frame.params.sessionId, { sessionUpdate: 'config_option_update', configOptions: config(state) }, false)
    }
    case 'session/set_config_option': {
      const state = sessions.get(frame.params.sessionId)
      if (!state || frame.params.configId !== 'mode' || !MODES.some(mode => mode.value === frame.params.value)) return fail('bad option')
      state.mode = frame.params.value; return reply({ configOptions: config(state).filter(option => option.id === 'mode') })
    }
    case 'session/prompt': return prompt(frame.params.sessionId, frame)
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
process.stdin.on('end', () => process.exit(0))
