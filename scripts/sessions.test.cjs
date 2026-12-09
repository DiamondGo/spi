const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const root = path.resolve(__dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spi-sessions-unit-'))
let checks = 0
const instances = []
const controls = { hold: false, failNext: false }
function deferred() { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b }); return { promise, resolve, reject } }
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
class FakePiSession {
  constructor(id, cwd, file, pi, extension, token) {
    this.id=id; this.cwd=cwd; this.token=token; this.child={stdin:{write(){}}}; this.onEvent=()=>{}; this.onExit=()=>{}
    this.state={sessionFile:file || path.join(tmp, 'new-'+id+'.jsonl'),isStreaming:false}
    this.initial=deferred(); this.fail=controls.failNext; controls.failNext=false
    instances.push(this)
    if (!controls.hold) queueMicrotask(()=>this.ready())
  }
  ready() {
    if (this.exited) return
    if (this.fail) { this.exit(); return }
    this.onEvent({type:'extension_ui_request',method:'notify',message:'spi-session-current:'+this.token+':'+JSON.stringify({cwd:this.cwd,file:this.state.sessionFile,reason:'startup'})})
    this.onEvent({type:'extension_ui_request',method:'notify',message:'spi-permission-ready:'+this.token})
    this.initial.resolve()
  }
  sendCommand(command) {
    if (command==='get_state') return this.initial.promise.then(()=>({...this.state}))
    return Promise.resolve({})
  }
  exit() { if(this.exited)return; this.exited=true; this.initial.reject(new Error('pi exited')); this.onExit(0); this.onDrained?.() }
  close() { this.exit() }
  kill() { this.exit() }
  async waitForExit() {}
  async terminate() { this.exit() }
}
const { PiManager } = load('src/main/pi/piManager.ts', {'./piSession':{PiSession:FakePiSession},'./extensionUi':load('src/main/pi/extensionUi.ts')})
const { YoloPolicy } = load('src/main/pi/yolo.ts')
const extension = path.join(tmp, 'gate.mjs'), file = path.join(tmp, 'history.jsonl')
fs.writeFileSync(extension,'// fixture'); fs.writeFileSync(path.join(tmp,'piContextProtocol.js'),'// fixture protocol'); fs.writeFileSync(file,'{}\n')
const managers=[]
function manager() {
  controls.hold=false; controls.failNext=false
  const p=new YoloPolicy(()=>{})
  const m=new PiManager('fake-pi',p,extension,()=>{},()=>{}); managers.push(m); return m
}
async function check(name, fn) {
  await fn(); checks++; console.log('PASS',name)
  for(const m of managers)await m.closeAll()
}
async function main() {
  await check('backend reuses an opened file and preserves its YOLO switch',async()=>{
    const m=manager(), n=instances.length, a=await m.open(tmp,file)
    m.yolo.setEnabled(a.sessionId,true)
    const b=await m.open(tmp,file)
    assert.equal(a.sessionId,b.sessionId); assert.equal(instances.length,n+1); assert.equal(m.size,1)
    assert.equal(m.yolo.snapshot().sessions[a.sessionId].enabled,true)
  })
  await check('concurrent backend opens share one startup/handshake and one pi',async()=>{
    const m=manager(), n=instances.length; controls.hold=true
    const requests=Array.from({length:10},()=>m.open(tmp,file))
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(instances.length,n+1); assert.equal(m.size,1)
    instances.at(-1).ready()
    assert.equal(new Set((await Promise.all(requests)).map(r=>r.sessionId)).size,1)
  })
  await check('a different saved-file open waits for an initializing fresh writer before calibrating its version',async()=>{
    const m=manager(), n=instances.length;controls.hold=true
    const first=m.open(tmp), firstPi=instances.at(-1), second=m.open(tmp,file)
    await new Promise(resolve=>setImmediate(resolve));assert.equal(instances.length,n+1)
    firstPi.ready();await first
    await new Promise(resolve=>setImmediate(resolve));assert.equal(instances.length,n+2)
    instances.at(-1).ready();const b=await second
    assert.notEqual(b.sessionId,firstPi.id);assert.equal(m.size,2)
    assert.equal((await m.open(tmp,firstPi.state.sessionFile)).sessionId,firstPi.id)
  })
  await check('relative paths, dot segments and symlinks identify the same session file',async()=>{
    const m=manager(), a=await m.open(tmp,'./history.jsonl'), alias=path.join(tmp,'alias.jsonl')
    fs.symlinkSync(file,alias)
    assert.equal((await m.open(tmp,tmp+'/./history.jsonl')).sessionId,a.sessionId)
    assert.equal((await m.open(tmp,alias)).sessionId,a.sessionId); assert.equal(m.size,1)
  })
  await check('new sessions in the same cwd stay separate and can later be found by their actual file',async()=>{
    const m=manager(), [a,b]=await Promise.all([m.open(tmp),m.open(tmp)])
    assert.notEqual(a.sessionId,b.sessionId); assert.equal(m.size,2)
    assert.equal((await m.open(tmp,a.state.sessionFile)).sessionId,a.sessionId)
  })
  await check('failed startup releases its pending key and permissions so retry can succeed',async()=>{
    const m=manager(); controls.failNext=true
    await assert.rejects(m.open(tmp,file),/exited/)
    assert.equal(m.size,0); assert.equal(Object.keys(m.yolo.snapshot().sessions).length,0)
    assert.ok((await m.open(tmp,file)).sessionId); assert.equal(m.size,1)
  })
  await check('closing files are not reused; after exit reopening creates a fresh session',async()=>{
    const m=manager(), a=await m.open(tmp,file), closing=m.close(a.sessionId)
    await assert.rejects(m.open(tmp,file),/closing/); await closing
    assert.equal(m.size,0); assert.notEqual((await m.open(tmp,file)).sessionId,a.sessionId)
  })
  await check('a pi-side file switch does not keep the previous file permanently reserved',async()=>{
    const m=manager(), a=await m.open(tmp,file), pi=instances.at(-1), switched=path.join(tmp,'switched.jsonl')
    pi.state.sessionFile=switched
    const b=await m.open(tmp,file)
    assert.notEqual(b.sessionId,a.sessionId); assert.equal((await m.open(tmp,switched)).sessionId,a.sessionId)
  })
  await check('an unknown native session lifecycle event proactively refreshes file ownership without a client snapshot',async()=>{
    const m=manager(), a=await m.open(tmp,file), pi=instances.at(-1), next=path.join(tmp,'future-context.jsonl')
    pi.state.sessionFile=next;pi.onEvent({type:'session_context_changed'})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(m.sessionForFile(next),a.sessionId);assert.equal(m.sessionForFile(file),undefined)
    assert.equal((await m.open(tmp,next)).sessionId,a.sessionId)
  })
  await check('closing during startup rejects the shared open and does not leave a reusable ghost',async()=>{
    const m=manager(); controls.hold=true
    const request=m.open(tmp,file), rejection=assert.rejects(request,/exited|closed/)
    await new Promise(resolve=>setImmediate(resolve))
    await m.close(instances.at(-1).id); await rejection
    assert.equal(m.size,0); controls.hold=false
    assert.ok((await m.open(tmp,file)).sessionId)
  })

  // Standard renderer session reuse and draft isolation are covered by agent-store and session-dedup-smoke.
  console.log('RESULT PASS',checks,'checks',tmp)
}
main().finally(async()=>{for(const m of managers)await m.closeAll();delete global.window}).catch(error=>{console.error(error);process.exitCode=1})
