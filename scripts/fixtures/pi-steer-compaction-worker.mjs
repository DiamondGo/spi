// Method-level installed-Pi evidence, not a backend or full overflow-compaction E2E host.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const { Agent } = await import(pathToFileURL(spec.agentCoreEntry).href)
let modelCalls = 0
const results = []
for (const [implementation, file] of [['modular', spec.modularEntry], ['selected-cli-graph', spec.cliSessionEntry]]) {
  const { AgentSession } = await import(pathToFileURL(file).href)
  assert.equal(typeof AgentSession, 'function')
  assert.equal(typeof AgentSession.prototype.prompt, 'function')
  assert.equal(typeof AgentSession.prototype._handlePostAgentRun, 'function')
  const session = Object.create(AgentSession.prototype)
  session.agent = new Agent({ streamFn: () => { modelCalls++; throw Error('Model calls are forbidden in this method probe') } })
  session._isAgentRunActive = true; session._agentRunAbortRequested = false
  session._isEmittingAgentSettled = false; session._deferredSettledActions = []
  session._autoCompactionAbortController = new AbortController()
  session._promptPreflightCount = 0; session._queuedMessagesWithImages = new Set()
  session._steeringMessages = []; session._followUpMessages = []
  session._runInputHandlers = async (text, images) => ({ text, images })
  session._emit = () => {}
  Object.defineProperty(session, 'promptTemplates', { value: [] })
  assert.equal(session.isStreaming, true); assert.equal(session.isCompacting, true)
  let disposition
  await session.prompt('SYNTHETIC_COMPACTION_STEER', { streamingBehavior: 'steer', preflightResult: value => { disposition = value } })
  assert.equal(disposition, 'queued'); assert.equal(session.agent.hasQueuedMessages(), true)
  assert.equal(session._steeringMessages[0], 'SYNTHETIC_COMPACTION_STEER')
  assert.equal(await session._handlePostAgentRun(), true)
  session._autoCompactionAbortController = undefined; session._isAgentRunActive = false
  session._compactionAbortController = new AbortController()
  assert.equal(session.isStreaming, false); assert.equal(session.isCompacting, true)
  await assert.rejects(session.prompt('SYNTHETIC_MANUAL_STEER', { streamingBehavior: 'steer' }), /Cannot submit a prompt while compaction/)
  assert.equal(session._steeringMessages.length, 1); assert.equal(modelCalls, 0)
  results.push({ implementation, version: spec.version, autoCompactionPromptSteer: disposition, nativeQueued: session.agent.peekQueuedMessages().length, postRunWantsContinuation: true, manualPromptRejected: true, modelCalls })
}
console.log(JSON.stringify({ results }))
// Imported CLI definition modules must not keep this observational worker alive via idle handles.
process.exit(0)
