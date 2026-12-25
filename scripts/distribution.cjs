const fs=require('node:fs'), path=require('node:path'), os=require('node:os'), crypto=require('node:crypto')
const {execFileSync}=require('node:child_process')
const {build}=require('esbuild'), tar=require('tar'), asar=require('@electron/asar')
const root=path.resolve(__dirname,'..'), pkg=require('../package.json')
const security=require('./security-policy.cjs')
// Platforms covered by the canonical GitHub Release. Windows has never been supported/published.
const RELEASE_TARGETS=['linux-x64','linux-arm64','darwin-arm64','darwin-x64']
const KNOWN_TARGETS=[...RELEASE_TARGETS,'win32-x64']
function config(){
  const defaults=require('../release.config.json')
  const file=path.join(root,'release.config.local.json'), local=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{}
  const result={version:pkg.version,repository:process.env.SPI_RELEASE_REPOSITORY||local.repository||defaults.repository,packageName:process.env.SPI_NPM_PACKAGE||local.npmPackage||defaults.npmPackage}
  if(result.repository&&!/^[\w.-]+\/[\w.-]+$/.test(result.repository))throw Error('Invalid repository')
  if(!/^(@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/.test(result.packageName))throw Error('Invalid npm package name')
  if(process.argv.includes('--production')&&(!result.repository||result.repository.includes('your-owner')||result.packageName.includes('your-scope')))throw Error('Configure real repository/npm package before publishing')
  return result
}
async function prepare(){
  const cfg=config(), out=path.join(root,'dist','npm-package')
  fs.rmSync(out,{recursive:true,force:true});fs.mkdirSync(path.join(out,'dist'),{recursive:true})
  const result=await build({entryPoints:[path.join(root,'packages/pi-spi/lib/installer.cjs')],outfile:path.join(out,'dist/spi.cjs'),bundle:true,platform:'node',format:'cjs',target:'node22',sourcemap:false,legalComments:'eof',metafile:true,define:{__SPI_RELEASE__:JSON.stringify(cfg)}})
  security.checkInputs(result.metafile.inputs)
  const notice=[];const seen=new Set()
  for(const input of Object.keys(result.metafile.inputs)){
    let dir=path.dirname(path.resolve(root,input))
    while(dir!==path.dirname(dir)&&!fs.existsSync(path.join(dir,'package.json')))dir=path.dirname(dir)
    if(!dir.includes('node_modules')||seen.has(dir))continue
    seen.add(dir);const p=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'))
    const license=fs.readdirSync(dir).find(f=>/^licen[sc]e(?:\.|$)/i.test(f))
    notice.push(p.name+' '+p.version+'\n'+(license?fs.readFileSync(path.join(dir,license),'utf8'):'License: '+p.license))
  }
  fs.writeFileSync(path.join(out,'INSTALLER-NOTICES.txt'),notice.join('\n\n---\n\n'))
  for(const name of ['bin','extensions'])fs.cpSync(path.join(root,'packages/pi-spi',name),path.join(out,name),{recursive:true})
  for(const name of ['README.md','CHANGELOG.md'])fs.copyFileSync(path.join(root,'packages/pi-spi',name),path.join(out,name))
  fs.writeFileSync(path.join(out,'package.json'),JSON.stringify({name:cfg.packageName,version:cfg.version,description:'sPi - Simple Pi Agent GUI installer and Pi launcher',type:'module',license:'UNLICENSED',engines:{node:'>=22.19.0'},keywords:['pi-package'],bin:{spi:'bin/spi.cjs'},scripts:{postinstall:'node dist/spi.cjs postinstall'},pi:{extensions:['extensions/launcher.ts']},peerDependencies:{'@earendil-works/pi-coding-agent':'*'},peerDependenciesMeta:{'@earendil-works/pi-coding-agent':{optional:true}},files:['bin','dist','extensions','README.md','CHANGELOG.md','INSTALLER-NOTICES.txt'],...(cfg.repository?{repository:{type:'git',url:'https://github.com/'+cfg.repository+'.git'}}:{})},null,2)+'\n')
  fs.chmodSync(path.join(out,'bin/spi.cjs'),0o755)
  const release=path.join(root,'dist','release');fs.mkdirSync(release,{recursive:true})
  fs.copyFileSync(path.join(out,'dist/spi.cjs'),path.join(release,'spi-installer.cjs'))
  fs.copyFileSync(path.join(out,'INSTALLER-NOTICES.txt'),path.join(release,'INSTALLER-NOTICES.txt'))
  // A release-specific bootstrap never follows a moving branch.
  const bootstrap=fs.readFileSync(path.join(root,'install.sh'),'utf8').replace(/^SPI_DEFAULT_REPOSITORY='[^']*'$/m,"SPI_DEFAULT_REPOSITORY='"+cfg.repository+"'").replace("SPI_BOOTSTRAP_VERSION='latest'","SPI_BOOTSTRAP_VERSION='"+cfg.version+"'")
  fs.writeFileSync(path.join(release,'install.sh'),bootstrap,{mode:0o755})
  console.log('Prepared light npm package and bootstrap (no desktop binaries in npm)')
}
// Native addon modules shipped in the runtime. node-pty is always rebuilt
// from source; bufferutil/utf-8-validate are optional websocket accelerators
// pulled in by the dev-tunnels relay and are rebuilt on native runners too.
const NATIVE_ADDONS={
  'node-pty':['build/Release/pty.node','build/Release/spawn-helper'],
  'bufferutil':['build/Release/bufferutil.node'],
  'utf-8-validate':['build/Release/validation.node']
}
function pruneAddon(directory,platform,arch,localArtifacts){
  if(!fs.existsSync(directory))return
  for(const name of fs.readdirSync(directory))if(!['lib','index.js','fallback.js','package.json','LICENSE','LICENSE.txt','build','prebuilds'].includes(name))fs.rmSync(path.join(directory,name),{recursive:true,force:true})
  const buildDir=path.join(directory,'build')
  if(fs.existsSync(buildDir))for(const name of fs.readdirSync(buildDir))if(name!=='Release')fs.rmSync(path.join(buildDir,name),{recursive:true,force:true})
  function runtimeOnly(dir){
    if(!fs.existsSync(dir))return
    for(const e of fs.readdirSync(dir,{withFileTypes:true})){
      const f=path.join(dir,e.name)
      if(e.isDirectory()){
        if(/^(?:obj(?:\..*)?|\.deps)$/.test(e.name))fs.rmSync(f,{recursive:true,force:true})
        else{runtimeOnly(f);if(!fs.readdirSync(f).length)fs.rmdirSync(f)}
      }else if(!/\.(node|dll|exe)$/i.test(e.name)&&e.name!=='spawn-helper')fs.rmSync(f,{force:true})
    }
  }
  runtimeOnly(path.join(buildDir,'Release'))
  const prebuilt=path.join(directory,'prebuilds')
  // Rebuilt addons load build/Release first. Do not ship unused upstream
  // prebuilds (which can contain their producer's absolute build paths); keep
  // them only as a fallback when no local rebuild is present.
  if(platform==='darwin'&&localArtifacts.every(a=>fs.existsSync(path.join(directory,a))))fs.rmSync(prebuilt,{recursive:true,force:true})
  if(fs.existsSync(prebuilt))for(const name of fs.readdirSync(prebuilt)){
    if(name!==platform+'-'+arch)fs.rmSync(path.join(prebuilt,name),{recursive:true,force:true})
    else runtimeOnly(path.join(prebuilt,name))
  }
}
function keepPty(directory,platform=process.platform,arch=process.arch){
  for(const [name,artifacts] of Object.entries(NATIVE_ADDONS)){
    const base=path.join(path.dirname(directory),name)
    if(name==='node-pty'||platform==='darwin')pruneAddon(base,platform,arch,artifacts)
  }
}
function stripMacDebug(directory,platform=process.platform,run=execFileSync){
  if(platform!=='darwin')return
  // ld's N_OSO debug-map entries can retain absolute object paths even when
  // clang's DWARF/source prefix maps are set. Strip debug metadata before
  // ASAR integrity is generated and before electron-builder signs the app.
  for(const name of ['pty.node','spawn-helper']){
    const file=path.join(directory,'build/Release',name)
    if(!fs.existsSync(file))throw Error('Missing rebuilt macOS PTY runtime: '+name)
    run('/usr/bin/strip',['-S',file],{stdio:['ignore','pipe','pipe']})
  }
  // Optional websocket accelerators are rebuilt alongside node-pty on native
  // runners and need the same debug-metadata removal before the privacy scan.
  for(const [addon,filename] of Object.entries({bufferutil:'bufferutil.node','utf-8-validate':'validation.node'})){
    const file=path.join(directory,'..',addon,'build/Release',filename)
    if(fs.existsSync(file))run('/usr/bin/strip',['-S',file],{stdio:['ignore','pipe','pipe']})
    const addonDirectory=path.join(directory,'..',addon)
    if(fs.existsSync(addonDirectory))require('./privacy.cjs').scanTree(addonDirectory,{binary:true})
  }
  require('./privacy.cjs').scanTree(directory,{binary:true})
}
function restoreUnpackedModes(original,extracted){
  if(!fs.existsSync(original))return
  function visit(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){
    const source=path.join(dir,e.name),target=path.join(extracted,path.relative(original,source))
    if(e.isSymbolicLink())continue
    if(e.isDirectory()){visit(source);continue}
    if(fs.existsSync(target)&&fs.lstatSync(target).isFile())fs.chmodSync(target,fs.statSync(source).mode&0o777)
  }}
  visit(original)
}
async function sanitizeRuntime(resources){
  const archive=path.join(resources,'app.asar'), tmp=fs.mkdtempSync(path.join(os.tmpdir(),'spi-public-runtime-'))
  try{
    asar.extractAll(archive,tmp)
    // ASAR unpacked entries omit executable metadata; extractAll otherwise
    // turns spawn-helper into a non-executable file. Preserve original modes,
    // without following links or retaining setuid/setgid bits.
    restoreUnpackedModes(archive+'.unpacked',tmp)
    const ptyDirectory=path.join(tmp,'node_modules','node-pty')
    keepPty(ptyDirectory)
    stripMacDebug(ptyDirectory)
    const manifest=JSON.parse(fs.readFileSync(path.join(tmp,'package.json'),'utf8'))
    // No developer scripts/paths are needed at runtime.
    delete manifest.scripts;delete manifest.devDependencies
    fs.writeFileSync(path.join(tmp,'package.json'),JSON.stringify(manifest))
    fs.rmSync(archive);fs.rmSync(archive+'.unpacked',{recursive:true,force:true})
    await asar.createPackageWithOptions(tmp,archive,{unpackDir:'node_modules/node-pty'})
  }finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
function copyRuntime(from,to){fs.cpSync(from,to,{recursive:true,dereference:false,verbatimSymlinks:true})}
function assertRuntimeResources(resources,entry){
  if(!fs.existsSync(entry))throw Error('Incomplete runtime: executable missing')
  for(const name of ['spi-permission-extension.mjs','spi-pi-context-protocol.mjs','spi-claude-agent-acp.mjs','spi-claude-agent-acp-NOTICES.txt']){
    const file=path.join(resources,name)
    if(!fs.existsSync(file)||!fs.lstatSync(file).isFile())throw Error('Incomplete runtime: '+name+' missing')
  }
}
async function archive(){
  const cfg=config(), args=process.argv, from=path.resolve(args[args.indexOf('--from')+1]||''), t=args[args.indexOf('--target')+1]
  if(!args.includes('--from')||!args.includes('--target')||!KNOWN_TARGETS.includes(t))throw Error('archive --from DIR --target PLATFORM-ARCH')
  if(t!==process.platform+'-'+process.arch)throw Error('Build/archive on the native target runner; architecture mismatch')
  const release=path.join(root,'dist/release');fs.mkdirSync(release,{recursive:true})
  const stage=fs.mkdtempSync(path.join(os.tmpdir(),'spi-runtime-archive-')), appDir=path.join(stage,'app')
  try{
    copyRuntime(from,appDir)
    const entry=t.startsWith('darwin')?'app/sPi.app/Contents/MacOS/sPi':t.startsWith('win32')?'app/sPi.exe':'app/spi'
    const resources=t.startsWith('darwin')?path.join(appDir,'sPi.app/Contents/Resources'):path.join(appDir,'resources')
    assertRuntimeResources(resources,path.join(stage,entry))
    // The in-app updater runs this standalone installer (resources/spi-installer.cjs); it must be
    // the exact build produced by `prepare`, never a stale or missing copy.
    const bundledInstaller=path.join(resources,'spi-installer.cjs'), preparedInstaller=path.join(release,'spi-installer.cjs')
    if(!fs.existsSync(bundledInstaller)||!fs.existsSync(preparedInstaller)||!fs.readFileSync(bundledInstaller).equals(fs.readFileSync(preparedInstaller)))throw Error('Runtime is missing the prepared standalone installer')
    if(!fs.existsSync(path.join(resources,'spi-installer-NOTICES.txt')))throw Error('Runtime is missing standalone installer notices')
    // Inventory the signed/extracted payload without modifying it; build-only exceptions never ship.
    const securityInventory=security.scanRuntime(resources,cfg.version)
    // Abort instead of publishing local build paths or user data hidden inside the ASAR.
    require('./privacy.cjs').scanTree(stage,{binary:true})
    const file='spi-'+cfg.version+'-'+t+(t.startsWith('linux')?'.tar.gz':'.zip'), dest=path.join(release,file)
    fs.rmSync(dest,{force:true})
    if(t.startsWith('linux'))await tar.c({gzip:true,file:dest,cwd:stage,portable:true},['app'])
    else if(t.startsWith('darwin'))execFileSync('ditto',['-c','-k','--norsrc','--keepParent',appDir,dest])
    else execFileSync('powershell',['-NoProfile','-NonInteractive','-Command','$ErrorActionPreference="Stop"; Compress-Archive -LiteralPath $env:SPI_ZIP_SOURCE -DestinationPath $env:SPI_ZIP_DEST'],{env:{...process.env,SPI_ZIP_SOURCE:appDir,SPI_ZIP_DEST:dest}})
    const item={file,size:fs.statSync(dest).size,sha256:crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex'),entry,permissionExtension:path.posix.join(path.posix.dirname(entry),t.startsWith('darwin')?'../Resources/spi-permission-extension.mjs':'resources/spi-permission-extension.mjs')}
    item.installerSha256=crypto.createHash('sha256').update(fs.readFileSync(path.join(resources,'spi-installer.cjs'))).digest('hex')
    item.securityInventory=securityInventory
    if(t.startsWith('linux'))item.minGlibc=process.report.getReport().header.glibcVersionRuntime
    // Manifest paths must be normalized and contained in app/.
    item.permissionExtension=path.posix.normalize(item.permissionExtension)
    fs.writeFileSync(path.join(release,t+'.json'),JSON.stringify({version:cfg.version,target:t,...item},null,2))
    console.log('Archived '+file)
  }finally{fs.rmSync(stage,{recursive:true,force:true})}
}
const sha256=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const safeRelative=value=>typeof value==='string'&&value.length>0&&!path.posix.isAbsolute(value)&&!path.win32.isAbsolute(value)&&!value.split(/[\\/]/).includes('..')
// Merge exact-target descriptors into the canonical manifest. Each descriptor is re-checked
// against its archive so artifacts that crossed job boundaries cannot be substituted silently.
// options.release additionally requires every canonical target, the native Mac signing/source
// reports and an exact source commit.
function manifest(options={}){
  const cfg=config(), release=options.dir||path.join(root,'dist/release'), targets={}
  if(options.release&&!/^[a-f0-9]{40}$/.test(options.sourceSha||''))throw Error('Release manifest requires the exact 40-character source commit')
  for(const name of fs.readdirSync(release).filter(n=>/^(linux|win32|darwin)-.+\.json$/.test(n))){
    const item=JSON.parse(fs.readFileSync(path.join(release,name)));if(item.version!==cfg.version)throw Error('Mixed versions')
    const {target,version,...rest}=item
    if(!KNOWN_TARGETS.includes(target)||name!==target+'.json')throw Error('Descriptor does not match its target: '+name)
    if(rest.file!=='spi-'+cfg.version+'-'+target+(target.startsWith('linux')?'.tar.gz':'.zip'))throw Error('Unexpected archive name for '+target)
    if(!safeRelative(rest.entry)||!safeRelative(rest.permissionExtension))throw Error('Unsafe descriptor path for '+target)
    const archive=path.join(release,rest.file)
    if(!fs.existsSync(archive)||!fs.lstatSync(archive).isFile()||fs.statSync(archive).size!==rest.size||sha256(archive)!==rest.sha256)throw Error('Archive does not match its descriptor: '+target)
    if(options.release&&rest.installerSha256!==sha256(path.join(release,'spi-installer.cjs')))throw Error('Bundled installer differs from the published installer: '+target)
    if(options.release)security.validateInventory(rest.securityInventory,cfg.version,rest.installerSha256)
    if(options.release&&target.startsWith('darwin')){
      const report=JSON.parse(fs.readFileSync(path.join(release,'macos-build-'+target+'.txt'),'utf8'))
      if(report.target!==target||report.version!==cfg.version||report.sourceCommit!==options.sourceSha)throw Error('Native Mac report does not match this release/source: '+target)
      if(report.signature!=='ad-hoc'||report.notarized!==false)throw Error('Unexpected Mac signing claim: '+target)
    }
    targets[target]=rest
  }
  if(!Object.keys(targets).length)throw Error('No verified target descriptors')
  if(options.release&&JSON.stringify(Object.keys(targets).sort())!==JSON.stringify([...RELEASE_TARGETS].sort()))throw Error('Release requires exactly: '+RELEASE_TARGETS.join(', ')+' (found '+Object.keys(targets).sort().join(', ')+')')
  fs.writeFileSync(path.join(release,'release-manifest.json'),JSON.stringify({schemaVersion:1,version:cfg.version,targets},null,2)+'\n')
  const files=fs.readdirSync(release).filter(n=>!n.endsWith('.json')||n==='release-manifest.json').filter(n=>n!=='SHA256SUMS').sort()
  fs.writeFileSync(path.join(release,'SHA256SUMS'),files.map(n=>sha256(path.join(release,n))+'  '+n).join('\n')+'\n')
}
function manifestOptions(args){const at=args.indexOf('--source-sha');return {release:args.includes('--release'),sourceSha:at>=0?args[at+1]:undefined}}
if(require.main===module)(async()=>{const cmd=process.argv[2];if(cmd==='prepare')await prepare();else if(cmd==='archive')await archive();else if(cmd==='manifest')manifest(manifestOptions(process.argv));else throw Error('prepare | archive | manifest [--release --source-sha SHA]')})().catch(e=>{console.error(e.message);process.exitCode=1})
module.exports={RELEASE_TARGETS,config,prepare,archive,manifest,sanitizeRuntime,keepPty,stripMacDebug,copyRuntime,restoreUnpackedModes,assertRuntimeResources,NATIVE_ADDONS}
