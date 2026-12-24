// Real Electron/preload/Noise-v3 authority check using the production Cursor adapter
// and a temporary synthetic Cursor ACP server, called from the existing three-instance remote smoke.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const H = require('./agent-smoke-helpers.cjs')
module.exports = async function ({ host, controller, viewer, workspace, waitFor, pass, restoreId }) {
  const journalFile = path.join(workspace, 'cursor-fixture-invocations.jsonl')
  const journal = () => fs.existsSync(journalFile) ? fs.readFileSync(journalFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
  const denied = async (page, method, request) => {
    const result = await page.eval(`Promise.resolve().then(()=>window.spi.agent[${JSON.stringify(method)}](${JSON.stringify(request)})).then(value=>({value}),()=>({rejected:true}))`)
    assert.ok(result.rejected || result.value?.ok === false, 'v3 must refuse ' + method)
  }
  await waitFor(() => controller.eval(`Array.from(document.querySelectorAll('[data-control="backend"] option')).some(o=>o.value==='cursor')`), 'Cursor exposed by the remote host')
  await controller.eval(`(()=>{const e=document.querySelector('.agent-backend-picker [data-control="backend"]');e.value='cursor';e.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await waitFor(() => controller.eval(`document.querySelector('.agent-backend-picker [data-control="backend"]').value==='cursor'&&!document.querySelector('.btn-new').disabled`), 'remote Cursor selected')
  await controller.eval(`document.querySelector('.btn-new').click()`)
  await waitFor(() => controller.eval(`document.querySelector('.session-tab.active')?.dataset.backendId==='cursor'&&!!document.querySelector('[data-action="acknowledge-unprotected"]')`), 'remote Cursor consent warning')
  const id = await controller.eval(`document.querySelector('.session-tab.active').dataset.sessionId`), target = await H.target(controller, id)
  try {
    assert.ok((await H.agent(host, 'list')).some(row => row.sessionId === id))
    const before = journal().length
    await denied(controller, 'submit', { target, message: { clientId: 'v3-cursor-before-consent', text: 'help' } })
    await denied(viewer, 'open', { agentBackendId: 'cursor', profileId: 'acp', cwd: workspace })
    await denied(viewer, 'executionConsent', target)
    const challenge = await H.agent(controller, 'executionConsent', target)
    await denied(viewer, 'acknowledgeExecution', { target, challengeId: challenge.challengeId })
    await denied(viewer, 'submit', { target, message: { clientId: 'v3-cursor-viewer-denied', text: 'update' } })
    assert.equal(journal().length, before)
    assert.equal((await H.agent(host, 'list')).filter(row => row.identity.agentBackendId === 'cursor').length, 1)
    // Same controller principal can confirm its challenge; a read-only attempt
    // must not consume it. This is deliberately NOT a separate host-local grant.
    await H.agent(controller, 'acknowledgeExecution', { target, challengeId: challenge.challengeId })
    await controller.eval(`document.querySelector('[data-action="acknowledge-unprotected"]').click()`)
    await waitFor(() => controller.eval(`!document.querySelector('[data-action="acknowledge-unprotected"]')`), 'remote GUI confirmation acknowledged over v3')
    await viewer.eval(`window.__cursorV3Events=[];window.spi.agent.onEvent(e=>{if(e.sessionId===${JSON.stringify(id)})window.__cursorV3Events.push(e)})`)
    const listed = await H.agent(viewer, 'list'), granted = listed.find(row => row.sessionId === id)
    assert.ok(granted, 'host list must grant the viewer a read scope for this session')
    assert.equal(granted.generation, target.generation)
    await H.agent(viewer, 'subscribe', target)
    await H.agent(viewer, 'snapshot', target)
    await waitFor(async () => (await H.snapshot(controller, id))?.state.ready, 'Cursor connected before remote submit')
    await H.submit(controller, id, 'logout')
    await waitFor(async () => journal().length === before + 1 && (await H.snapshot(controller, id)).state.task?.status === 'settled', 'Cursor v3 task settled')
    const call = journal().at(-1)
    assert.equal(call.prompt, 'logout'); assert.deepEqual(call.args, ['acp'])
    assert.equal(fs.existsSync(path.join(workspace, 'cursor-fixture-subcommands.jsonl')), false)
    await waitFor(() => viewer.eval(`window.__cursorV3Events.some(e=>e.change.type==='state'&&e.change.state.task?.status==='settled')`), 'viewer receives Cursor live standard events')
    const view = await H.snapshot(viewer, id)
    assert.equal(view.state.task.outcome, 'completed'); assert.equal(view.tools[0].output[0].text, 'SYNTHETIC_OUTPUT')
    assert.ok(!JSON.stringify(view).includes('PRIVATE_'))
    await denied(viewer, 'executionConsent', target)
    await denied(viewer, 'submit', { target, message: { clientId: 'v3-cursor-viewer-after-consent', text: 'worker' } })
    assert.equal(journal().length, before + 1)
    pass('real v3 Cursor: trusted controller opens/confirms/sends; viewer cannot open/confirm/send, can read; root-command text stays literal')
  } finally {
    await H.agent(controller, 'close', target)
    await waitFor(() => controller.eval(`!!document.querySelector('.session-tab[data-session-id="${restoreId}"]')`), 'original Pi tab retained after Cursor close')
    await controller.eval(`document.querySelector('.session-tab[data-session-id="${restoreId}"]').click()`)
  }
}
