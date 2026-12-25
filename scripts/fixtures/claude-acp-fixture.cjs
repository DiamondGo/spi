#!/usr/bin/env node
// Synthetic claude-agent-acp server modeled on the real adapter's ACP v1 traffic. Never imported or bundled by production.
const fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto')
const dir = process.env.CLAUDE_FIXTURE_DIR
if (!dir) { console.error('CLAUDE_FIXTURE_DIR is required'); process.exit(3) }
const storeFile = path.join(dir, 'sessions.json')
const load = () => fs.existsSync(storeFile) ? JSON.parse(fs.readFileSync(storeFile, 'utf8')) : {}
const save = store => fs.writeFileSync(storeFile, JSON.stringify(store))
const marker = name => fs.existsSync(path.join(dir, 'marker-' + name))
const log = value => fs.appendFileSync(path.join(dir, 'acp.jsonl'), JSON.stringify(value) + '\n')
log({ spawn: { executable: process.env.CLAUDE_CODE_EXECUTABLE, nodeMode: process.env.ELECTRON_RUN_AS_NODE, leakedToken: Object.keys(process.env).some(key => key.startsWith('SPI_')) } })

const MODELS = [{ value: 'default', name: 'Default (recommended)', description: 'Fixture Opus' }, { value: 'opus', name: 'Opus Fixture' }, { value: 'sonnet', name: 'Sonnet Fixture' }, { value: 'haiku', name: 'Haiku Fixture' }]
const MODES = [{ value: 'default', name: 'Manual' }, { value: 'acceptEdits', name: 'Accept edits' }, { value: 'plan', name: 'Plan' }, { value: 'auto', name: 'Auto' }, { value: 'bypassPermissions', name: 'Bypass permissions' }]
const EFFORTS = { opus: ['default', 'low', 'high', 'max'], sonnet: ['default', 'low', 'high'], haiku: [], default: ['default', 'low', 'high', 'max'] }
const sessions = new Map()
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let requestSeq = 0
const replies = new Map(), cancels = new Set(), steers = new Map()
function record(id, update) { const store = load(); if (store[id]) { store[id].history.push(update); store[id].updatedAt = new Date().toISOString(); save(store) } }
function update(id, value, keep = true) { send({ method: 'session/update', params: { sessionId: id, update: value } }); if (keep) record(id, value) }
const text = (id, value, kind = 'agent_message_chunk') => update(id, { sessionUpdate: kind, content: { type: 'text', text: value } })
function config(state) {
  const efforts = EFFORTS[state.model]
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: state.model, options: MODELS },
    ...(efforts.length ? [{ id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: efforts.includes(state.effort) ? state.effort : 'default', options: efforts.map(value => ({ value, name: value[0].toUpperCase() + value.slice(1) })) }] : []),
    { id: 'fast', name: 'Fast mode', category: 'speed', type: 'select', currentValue: state.fast, options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }] },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: state.mode, options: MODES }
  ]
}
function followUps(state) {
  const commands = marker('no-compact')
    ? [{ name: 'review', description: 'Review the diff' }, { name: 'bad name!' }]
    : [{ name: 'compact', description: 'Free up context', input: { hint: '<instructions>' } }, { name: 'review', description: 'Review the diff' }, { name: 'plugin:tool', description: 'Plugin command' }, { name: 'bad name!' }]
  return [{ sessionUpdate: 'available_commands_update', availableCommands: commands }, { sessionUpdate: 'usage_update', used: state.used, size: 200000, _meta: { '_claude/model': 'claude-fixture' } }]
}
function openResult(id, state) {
  return { sessionId: id, modes: { currentModeId: state.mode, availableModes: MODES.map(mode => ({ id: mode.value, name: mode.name })) }, configOptions: marker('no-models') ? config(state).filter(option => option.id !== 'model') : config(state) }
}
function opened(id, state) {
  setImmediate(() => { for (const value of followUps(state)) update(id, value, false) })
  return openResult(id, state)
}
function request(method, params) {
  const requestId = ++requestSeq
  send({ id: requestId, method, params })
  return new Promise(resolve => replies.set(requestId, resolve))
}
async function prompt(id, frame) {
  const state = sessions.get(id), blocks = frame.params.prompt, words = blocks.filter(b => b.type === 'text').map(b => b.text).join(' '), images = blocks.filter(b => b.type === 'image')
  for (const block of blocks) record(id, { sessionUpdate: 'user_message_chunk', content: block })
  state.turn = true
  const end = stopReason => { state.turn = false; send({ id: frame.id, result: { stopReason } }) }
  const store = load()
  if (store[id] && !store[id].title) { store[id].title = 'Fixture ' + words.slice(0, 20); save(store); update(id, { sessionUpdate: 'session_info_update', title: store[id].title }, false) }
  if (marker('crash-on-prompt')) { text(id, 'about to crash'); setTimeout(() => process.exit(9), 50); return }
  if (words === '/compact' || words.startsWith('/compact ')) {
    if (words.includes('slow-compact')) {
      for (let i = 0; i < 200; i++) {
        if (cancels.has(id)) { cancels.delete(id); return end('cancelled') }
        if (i === 0) text(id, 'compacting ')
        await sleep(40)
      }
    }
    state.used = Math.max(100, Math.floor(state.used / 2))
    text(id, `compacted: ${words}`)
    update(id, { sessionUpdate: 'usage_update', used: state.used, size: 200000 }, false)
    return end('end_turn')
  }
  if (words.includes('slow') || words.includes('steerable')) {
    for (let i = 0; i < 200; i++) {
      if (cancels.has(id)) { cancels.delete(id); return end('cancelled') }
      const steered = steers.get(id)
      if (steered) { steers.delete(id); text(id, `steered: ${steered}`); break }
      text(id, i + ' '); await sleep(40)
    }
  } else if (words.includes('tool') || words.includes('always')) {
    const tool = { toolCallId: 'toolu_' + requestSeq + 'x', _meta: { claudeCode: { toolName: 'Bash' } } }
    update(id, { sessionUpdate: 'tool_call', ...tool, name: 'Bash', rawInput: {}, status: 'pending', title: 'Terminal', kind: 'execute', content: [] })
    update(id, { sessionUpdate: 'tool_call_update', ...tool, rawInput: { command: 'touch claude-acp-marker' }, title: 'touch claude-acp-marker' })
    const options = [{ optionId: 'allow-once', name: 'Yes', kind: 'allow_once' }, { optionId: 'allow-with-updates', name: 'Yes, and don’t ask again', kind: 'allow_always' }, { optionId: 'reject', name: 'No', kind: 'reject_once' }]
    const outcome = (await request('session/request_permission', { sessionId: id, toolCall: { ...tool, name: 'Bash', status: 'pending', rawInput: { command: 'touch claude-acp-marker' }, title: 'touch claude-acp-marker', kind: 'execute' }, options })).outcome ?? {}
    log({ permission: outcome })
    if (outcome.outcome === 'selected' && outcome.optionId === 'allow-once') {
      fs.writeFileSync(path.join(state.cwd, 'claude-acp-marker'), '')
      update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'completed', rawOutput: '', content: [{ type: 'content', content: { type: 'text', text: '```console\nok\n```' } }] })
    } else update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'failed', rawOutput: 'The user doesn\'t want to proceed with this tool use.' })
    if (cancels.has(id)) { cancels.delete(id); return end('cancelled') }
  } else if (words.includes('ask')) {
    const tool = { toolCallId: 'toolu_ask', _meta: { claudeCode: { toolName: 'AskUserQuestion' } } }
    update(id, { sessionUpdate: 'tool_call', ...tool, name: 'AskUserQuestion', rawInput: { questions: [{ question: 'Pick a color' }] }, status: 'pending', title: 'Question', kind: 'other', content: [] })
    const schema = { type: 'object', properties: {
      question_0: { type: 'string', title: 'Color', oneOf: [{ const: 'Red', title: 'Red' }, { const: 'Blue', title: 'Blue' }] },
      question_0_custom: { type: 'string', title: 'Other', description: 'Type your own answer (optional).' },
      extras: { type: 'array', title: 'Extras', items: { anyOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] } },
      count: { type: 'integer', title: 'Count' },
      sure: { type: 'boolean', title: 'Sure?' }
    }, required: ['question_0'] }
    const response = words.includes('ask-url') ? await request('elicitation/create', { mode: 'url', sessionId: id, url: 'https://example.invalid', message: 'Open' })
      : await request('elicitation/create', { mode: 'form', sessionId: id, toolCallId: tool.toolCallId, message: 'Pick a color', requestedSchema: schema })
    log({ elicitation: response })
    update(id, { sessionUpdate: 'tool_call_update', ...tool, status: response.action === 'accept' ? 'completed' : 'failed', rawOutput: JSON.stringify(response) })
    text(id, `answer: ${JSON.stringify(response)} `)
    if (cancels.has(id)) { cancels.delete(id); return end('cancelled') }
  } else if (words.includes('edit')) {
    const tool = { toolCallId: 'toolu_edit', _meta: { claudeCode: { toolName: 'Write' } } }
    update(id, { sessionUpdate: 'tool_call', ...tool, name: 'Write', rawInput: {}, status: 'pending', title: 'Preparing file…', kind: 'edit', content: [], locations: [] })
    update(id, { sessionUpdate: 'tool_call_update', ...tool, rawInput: { file_path: path.join(state.cwd, 'hello.txt'), content: 'hi' }, title: 'Write hello.txt', content: [{ type: 'diff', path: path.join(state.cwd, 'hello.txt'), oldText: null, newText: 'hi' }] })
    update(id, { sessionUpdate: 'tool_call_update', ...tool, status: 'completed', rawOutput: 'File created successfully' })
  } else if (words.includes('unknown-update')) update(id, { sessionUpdate: 'fixture_future_update', value: 1 }, false)
  text(id, 'thinking about it', 'agent_thought_chunk')
  text(id, `echo: ${words}` + (images.length ? ` images: ${images.length} ${images[0].mimeType}` : '') + ` model: ${state.model} mode: ${state.mode}`)
  update(id, { sessionUpdate: 'plan', entries: [{ content: 'step', status: 'completed', priority: 'medium' }] }, false)
  state.used += 1000
  update(id, { sessionUpdate: 'usage_update', used: state.used, size: 200000, cost: { amount: 0.01, currency: 'USD' } }, false)
  end('end_turn')
}
function stateFor(id, cwd, saved) { const state = { cwd, model: saved?.model ?? 'opus', effort: 'high', fast: 'off', mode: saved?.mode ?? 'auto', used: saved ? 4242 : 0, turn: false }; sessions.set(id, state); return state }
function persist(id, state) { const store = load(); if (store[id]) { store[id].model = state.model; store[id].mode = state.mode; save(store) } }
async function receive(frame) {
  log({ method: frame.method, id: frame.id, params: frame.params, result: frame.result })
  if (frame.method === undefined) { const resolve = replies.get(frame.id); if (resolve) { replies.delete(frame.id); resolve(frame.result ?? {}) } return }
  const reply = result => send({ id: frame.id, result }), fail = message => send({ id: frame.id, error: { code: -32602, message } })
  switch (frame.method) {
    case 'initialize':
      setImmediate(() => {
        send({ method: '_auth/status_update', params: { authStatus: { kind: 'account', label: 'Fixture' } } })
        send({ method: 'auth/status_update', params: marker('logged-out') ? { state: 'unauthenticated' } : { state: 'authenticated', accounts: [{ label: 'Fixture', active: true }] } })
        send({ method: 'quota/status_update', params: { pools: [] } })
      })
      return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: !marker('no-images'), embeddedContext: true }, sessionCapabilities: { list: {}, delete: {}, title: {} } }, agentInfo: { name: '@agentclientprotocol/claude-agent-acp', version: '0.119.2-fixture' }, authMethods: [], _meta: { steering: { supported: !marker('no-steering') } } })
    case 'session/new': {
      if (marker('hang-open')) return
      if (marker('logged-out')) return fail('Authentication required')
      const id = randomUUID(), state = stateFor(id, frame.params.cwd)
      const store = load(); store[id] = { id, cwd: frame.params.cwd, title: '', updatedAt: new Date().toISOString(), history: [] }; save(store)
      // One write: the client reads the reply and the follow-up updates in a single chunk.
      const frames = [{ id: frame.id, result: openResult(id, state) }, ...followUps(state).map(value => ({ method: 'session/update', params: { sessionId: id, update: value } }))]
      process.stdout.write(frames.map(item => JSON.stringify({ jsonrpc: '2.0', ...item })).join('\n') + '\n')
      return
    }
    case 'session/load': {
      if (marker('hang-open')) return
      const store = load(), saved = store[frame.params.sessionId]
      if (!saved) return fail('Session not found')
      const state = stateFor(saved.id, frame.params.cwd, saved)
      for (const value of saved.history) update(saved.id, value, false)
      reply(opened(saved.id, state))
      if (saved.title) update(saved.id, { sessionUpdate: 'session_info_update', title: saved.title }, false)
      return
    }
    case 'session/list': {
      if (marker('hang-list')) return
      const all = Object.values(load()).filter(item => item.history.length && (!frame.params.cwd || item.cwd === frame.params.cwd)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      const offset = frame.params.cursor ? Number(frame.params.cursor.split(':')[1]) : 0, page = all.slice(offset, offset + 2)
      return reply({ sessions: page.map(item => ({ sessionId: item.id, cwd: item.cwd, title: item.title, updatedAt: item.updatedAt })), ...(offset + 2 < all.length ? { nextCursor: 'offset:' + (offset + 2) } : {}) })
    }
    case 'session/set_config_option': {
      const state = sessions.get(frame.params.sessionId), option = config(state ?? stateFor('x', '/')).find(item => item.id === frame.params.configId)
      if (!state || !option || !option.options.some(item => item.value === frame.params.value)) return fail('Invalid value for config option')
      state[frame.params.configId] = frame.params.value; persist(frame.params.sessionId, state)
      if (frame.params.configId === 'mode') update(frame.params.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: state.mode }, false)
      return reply({ configOptions: config(state) })
    }
    case 'session/set_title': {
      const store = load(), saved = store[frame.params.sessionId]
      if (!saved) return fail('Session not found')
      saved.title = frame.params.title; save(store)
      if (sessions.has(saved.id)) update(saved.id, { sessionUpdate: 'session_info_update', title: saved.title }, false)
      return reply({ title: saved.title })
    }
    case 'session/delete': {
      const store = load(); delete store[frame.params.sessionId]; save(store)
      return reply({})
    }
    case '_session/steering': {
      const state = sessions.get(frame.params.sessionId)
      if (!state?.turn) return reply({ outcome: 'promptRequired', reason: 'noRunningTurn' })
      steers.set(frame.params.sessionId, frame.params.prompt.filter(b => b.type === 'text').map(b => b.text).join(' '))
      return reply({ outcome: 'injected' })
    }
    case 'session/prompt': return prompt(frame.params.sessionId, frame)
    case 'session/cancel': {
      cancels.add(frame.params.sessionId)
      for (const [requestId, resolve] of replies) { replies.delete(requestId); resolve({ outcome: { outcome: 'cancelled' }, action: 'cancel' }) }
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
