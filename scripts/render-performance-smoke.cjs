const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const os = require('node:os')
const H = require('./agent-smoke-helpers.cjs')
const { TEXT, COMMAND } = require('./render-performance-fixture.cjs')

module.exports = async function ({ app, waitFor, pass, artifacts, performanceMetrics }) {
  const id = await app.eval('document.querySelector(".session-tab.active").dataset.sessionId')
  await H.command(app, id, '/fixture-perf-history')
  await waitFor(() => app.eval('document.querySelectorAll(".msg").length===500'), '500 synthetic history messages', 60000)
  await H.selectModel(app, id)
  await H.setAutomation(app, id, true)
  // Bound instrumentation memory: do NOT retain 5000 cumulative standard message/tool events.
  await app.eval(`(() => {
    window.__smokeOff(); window.__smokeEvents=[];
    const p=window.__perf={ frames:0, maxFrameMs:0, events:0, changes:{}, lastEventAt:Date.now(), settledAt:null, replyRenderedAt:null, gaps:[] };
    let previous=performance.now();
    const frame=now=>{const gap=now-previous;previous=now;p.frames++;p.maxFrameMs=Math.max(p.maxFrameMs,gap);if(gap>=200&&p.gaps.length<20)p.gaps.push(gap);p.frameId=requestAnimationFrame(frame)};
    p.frameId=requestAnimationFrame(frame);
    p.off=window.spi.agent.onEvent(e=>{p.events++;p.changes[e.change.type]=(p.changes[e.change.type]||0)+1;p.lastEventAt=Date.now();if(e.change.type==='state'&&e.change.state.task?.status==='settled')p.settledAt=Date.now()});
    const el=document.querySelector('.chat-message-items');
    p.lastMutationAt=Date.now();p.observer=new MutationObserver(()=>{p.lastMutationAt=Date.now()});p.observer.observe(el,{subtree:true,childList:true,characterData:true});
  })()`)
  await H.submit(app, id, 'SPI_PERF_STREAM')
  await waitFor(() => app.errors.length || app.eval(`(() => {const p=window.__perf;if(document.querySelector('.chat-message-items > .msg:last-child')?.textContent.includes('SPI_PERF_REPLY_DONE'))p.replyRenderedAt??=Date.now();return p.replyRenderedAt!==null})()`), 'synthetic stream settled and rendered', 180000)
  if (!app.errors.length) await waitFor(() => app.eval('Date.now()-Math.max(window.__perf.lastEventAt,window.__perf.lastMutationAt)>250'), 'renderer quiescence', 30000)
  const measurement = await app.eval(`(() => {const p=window.__perf;cancelAnimationFrame(p.frameId);p.observer.disconnect();p.off();const {observer,off,frameId,...result}=p;return result})()`)
  fs.writeFileSync(path.join(artifacts, 'render-performance-sample.json'), JSON.stringify({ server: performanceMetrics, renderer: measurement, errors: app.errors }, null, 2) + '\n')
  assert.equal(app.errors.length, 0, 'renderer exception; see render-performance-sample.json')
  const snapshot = await H.snapshot(app, id)
  assert.equal(snapshot.state.execution, 'idle')
  const assistantText = snapshot.messages.flatMap(m => m.blocks).filter(b => b.kind === 'text').map(b => b.text).join('\n')
  assert.ok(assistantText.includes(TEXT), 'all streamed text preserved in authoritative snapshot')
  const tool = snapshot.tools.find(t => t.status === 'succeeded')
  assert.equal(tool?.input.command, COMMAND, 'all streamed tool arguments preserved')
  // Check the visible DOM too: snapshot-only verification can miss a lost final notification.
  assert.ok(await app.eval(`document.querySelector('.chat-messages').textContent.includes('SPI_PERF_TEXT_DONE')`))
  assert.ok(await app.eval(`document.querySelector('.chat-messages').textContent.includes(${JSON.stringify(TEXT.replace(/\*\*|`/g, ''))})`), 'all visible streamed text preserved')
  assert.equal(await app.eval(`JSON.parse(document.querySelector('.tool-args pre').textContent).command`), COMMAND)
  assert.ok(await app.eval(`document.querySelector('.tool-output-text').textContent.includes('SPI_PERF_TOOL_DONE')`))
  assert.equal(performanceMetrics.textChunks, 2500)
  assert.equal(performanceMetrics.argumentChunks, 2500)
  assert.ok(measurement.frames > 10, 'frame sampler ran during the stream')
  assert.equal(app.errors.length, 0, JSON.stringify(app.errors))
  const sources = ['src/renderer/src/agentStore.ts', 'src/renderer/src/components/agent/AgentChatView.tsx', 'scripts/render-performance-smoke.cjs', 'scripts/render-performance-fixture.cjs']
  const report = {
    environment: { platform: process.platform, arch: process.arch, node: process.version, cpu: os.cpus()[0]?.model, appVersion: require('../package.json').version },
    sourceSha256: Object.fromEntries(sources.map(file => [file, createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')])),
    workload: { history: 500, textChunks: 2500, argumentChunks: 2500, textCharacters: TEXT.length, toolCommandCharacters: COMMAND.length, pacingMs: 1 },
    server: performanceMetrics,
    renderer: measurement,
    // End-to-end backlog includes Pi parsing, transport and tool execution, not just React.
    endToEndDrainMs: Math.max(measurement.lastEventAt, measurement.lastMutationAt) - performanceMetrics.endedAt,
    rendererDrainMs: measurement.settledAt === null ? null : Math.max(0, measurement.lastMutationAt - measurement.settledAt),
    thresholds: { maxFrameMs: 200, endToEndDrainMs: 2000 },
  }
  report.meetsTargets = report.renderer.maxFrameMs < 200 && report.endToEndDrainMs < 2000
  fs.writeFileSync(path.join(artifacts, 'render-performance.json'), JSON.stringify(report, null, 2) + '\n')
  pass('500-message / 5000-fragment synthetic streaming workload is lossless', report)
  if (process.argv.includes('--assert-performance-targets')) assert.ok(report.meetsTargets, 'render performance targets not met; see render-performance.json')
}
