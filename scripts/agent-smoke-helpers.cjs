const { randomUUID } = require('node:crypto')
// Test-only helpers for the formal preload. Never override window.spi or add production backdoors.
const liveTabs = '.session-tab[data-generation]:not([data-generation=""])'
async function call(page, namespace, method, request) {
  return page.eval(`(async()=>{const r=await window.spi[${JSON.stringify(namespace)}][${JSON.stringify(method)}](${request === undefined ? '' : JSON.stringify(request)});if(!r.ok)throw Error('Agent smoke '+${JSON.stringify(namespace + '.' + method)}+': '+r.error.code);return r.value})()`)
}
const agent = (page, method, request) => call(page, 'agent', method, request)
async function binding(page, id) {
  const rows = await agent(page, 'list'), row = rows.find(row => row.sessionId === id)
  if (!row) throw Error('Missing Agent smoke binding: ' + id)
  return row
}
async function target(page, id) { const row = await binding(page, id); return { sessionId: row.sessionId, generation: row.generation } }
async function snapshot(page, id) { return agent(page, 'snapshot', await target(page, id)) }
/** For waitFor polling: a read during an active task may answer `conflict` by design, which means "not yet". */
async function pollSnapshot(page, id) {
  try { return await snapshot(page, id) } catch (error) { if (/Agent smoke agent.snapshot: conflict\b/.test(String(error?.message ?? error))) return null; throw error }
}
async function terminal(page, method, id, fields = {}) { return call(page, 'agentTerminal', method, { target: await target(page, id), ...fields }) }
async function terminalWrite(page, info, data) {
  return page.eval(`window.spi.agentTerminal.write(${JSON.stringify({ target: { sessionId: info.sessionId, generation: info.generation }, terminalId: info.terminalId, attachmentToken: info.attachmentToken, data })})`)
}
async function layout(page) { const view = await call(page, 'agentState', 'get'); if (!view.layout) throw Error('Agent layout is not ready: ' + view.phase); return view.layout }
async function automationSessions(page) {
  const rows = await agent(page, 'list')
  return { sessions: Object.fromEntries(await Promise.all(rows.map(async ({ sessionId, generation }) => {
    const state = await agent(page, 'snapshot', { sessionId, generation })
    return [sessionId, { ready: state.state.ready, enabled: state.automation.enabled }]
  }))) }
}
/** Native snapshot boundaries may transiently reject a read, including during initial attach. */
async function pollAutomationSessions(page) {
  try { return await automationSessions(page) } catch (error) { if (/Agent smoke agent.snapshot: conflict\b/.test(String(error?.message ?? error))) return null; throw error }
}
async function setAutomation(page, id, enabled) { return agent(page, 'setAutomation', { target: await target(page, id), enabled }) }
const rowKey = reference => JSON.stringify([reference.agentBackendId, reference.profileId, reference.locator])
async function selectModel(page, id, name = 'fixture') {
  const t = await target(page, id), models = await agent(page, 'models', t)
  const model = models.find(m => m.label === (name === 'fixture' ? 'sPi deterministic test' : name))
  if (!model) throw Error('Missing smoke model: ' + name)
  await agent(page, 'selectModel', { target: t, key: model.key })
  return model
}
async function submit(page, id, text, images) { return agent(page, 'submit', { target: await target(page,id), message: { clientId: randomUUID(), text, images } }) }
async function command(page,id,label,args='') {
  const t=await target(page,id), found=(await agent(page,'commands',t)).find(cmd=>cmd.label===label)
  if(!found)throw Error('Missing standard smoke command '+label)
  return agent(page,'invokeCommand',{target:t,commandId:found.id,argumentsText:args})
}
module.exports = { call, agent, binding, target, snapshot, pollSnapshot, terminal, terminalWrite, layout, liveTabs, rowKey, selectModel, automationSessions, pollAutomationSessions, setAutomation, submit, command }
