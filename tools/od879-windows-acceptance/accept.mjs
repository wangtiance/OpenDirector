import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createFixtures } from './fixtures.mjs';
import { waitForAppDocument } from './app-document.mjs';

const [exe, ffmpeg, output, installer, origin] = process.argv.slice(2).map((v,i)=>i===4?v:resolve(v));
const sha = '22fe408636891a6b7b67b42cfa4fb87231788ff0';
assert.equal(process.platform,'win32');
assert.equal(process.env.GITHUB_REPOSITORY,'wangtiance/OpenDirector');
assert.equal(process.env.GITHUB_REF,'refs/heads/codex/879-windows-acceptance');
assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
const tmp = join(process.env.RUNNER_TEMP, 'od879-' + randomUUID());
const root = join(tmp,'workspace'), frameDir = join(tmp,'frames');
await mkdir(frameDir,{recursive:true});
await mkdir(output,{recursive:true});
const id=randomUUID(), route='/api/creation/projects/'+id;
let stage='fixture', seq=0, frames=[], capError, running, capture, p, api, activeProfile;
const report={head:sha, runner:process.env.ImageOS, packageOrigin:origin, pass:false, stages:[]};
await writeFile(join(output,'result.json'),JSON.stringify(report,null,2));
const h=createHash('sha256');
for await(const chunk of createReadStream(installer)) h.update(chunk);
report.installerSha256=h.digest('hex');
async function until(fn, name, ms=30000) {
  const end=Date.now()+ms;
  do { const v=await fn();if(v)return v;await sleep(80); }while(Date.now()<end);
  throw new Error(name);
}
function enter(name, facts={}) {
  stage=name; report.stages.push({name,...facts});console.log(name);
}
async function connect(url) {
  const ws=new WebSocket(url), pending=new Map(), handlers=new Map();
  let serial=0;
  await new Promise((yes,no)=>{ws.addEventListener('open',yes,{once:true});ws.addEventListener('error',no,{once:true});});
  ws.addEventListener('message',e=>{
    const x=JSON.parse(e.data);
    if(x.id){const job=pending.get(x.id); if(!job)return;pending.delete(x.id);clearTimeout(job.timer);
      if(x.error)job.no(new Error(x.error.message));else job.yes(x.result??{});}
    else for(const cb of handlers.get(x.method)??[])cb(x.params);
  });
  function send(method,params={}) {
    return new Promise((yes,no)=>{
      const id=++serial;
      const timer=setTimeout(()=>{pending.delete(id);no(new Error(method+' timed out'));},12000);
      pending.set(id,{yes,no,timer});
      ws.send(JSON.stringify({id,method,params}));
    });
  }
  return {send,on:(m,fn)=>handlers.set(m,[...(handlers.get(m)??[]),fn]),close:()=>ws.close(),
    exec:async expression=>{
      const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
      if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);
      return r.result.value;
    }};
}
async function launch(phase,port) {
  const profile=join(tmp,phase);
  activeProfile=profile;
  await mkdir(profile,{recursive:true});
  await writeFile(join(profile,'locale'),'en-US');
  p=spawn(exe,['--remote-debugging-address=127.0.0.1','--remote-debugging-port='+port],{
    cwd:dirname(exe),stdio:'inherit',env:{...process.env,OPENDIRECTOR_DESKTOP_DATA:profile,
      OPENDIRECTOR_ROOT:root,OPENDIRECTOR_DESKTOP_PORT:'0',
      OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_PURE:'1'}});
  p.on('error',e=>console.error(e.message));
  const tab=await until(async()=>{
    if(p.exitCode!==null)throw new Error('Installed app exited '+p.exitCode);
    try { const r=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(1000)});
      return (await r.json()).find(t=>t.type==='page'&&t.url.startsWith('opendirector://app/'));
    }catch{return null;}
  },'No installed Electron canvas CDP target',90000);
  api=await connect(tab.webSocketDebuggerUrl);
  await api.send('Page.enable');
  await waitForAppDocument(api.exec, { timeoutMs: 30_000, log: console.log });
  // Electron creates this BrowserWindow hidden and shows it only after its
  // initial loadURL resolves. Do not replace that initial navigation.
  await until(() => {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-Process -Id ' + p.pid + ' -ErrorAction Stop).MainWindowHandle.ToInt64()'],
      { encoding: 'utf8', timeout: 4000, windowsHide: true });
    return result.status === 0 && /^[1-9]\d*$/.test(result.stdout.trim());
  }, 'Initial installed app window was not shown', 30000);
  await api.exec("localStorage.setItem('opendirector.modelSetup.v1','dismissed');localStorage.setItem('opendirector.locale.v1','en-US');true");
}
async function stop(){
  if(api){try{await api.send('Browser.close');}catch{}api.close();api=null;}
  if(p?.pid&&p.exitCode===null){
    for(let i=0;i<20&&p.exitCode===null;i++)await sleep(100);
    if(p.exitCode===null)spawnSync('taskkill.exe',['/T','/F','/PID',String(p.pid)],{timeout:5000});
  }
  p=null;
}
async function request(path, body){
  return api.exec(`(async()=>{const r=await fetch(${JSON.stringify(route+path)},{headers:{'X-OpenDirector-Request':'1','Content-Type':'application/json'},${body?'method:"POST",body:'+JSON.stringify(JSON.stringify(body)):'method:"GET"'}});return {status:r.status,value:await r.json()};})()`);
}
async function openCanvas(){
  await api.send('Page.navigate',{url:'opendirector://app/ai-tool/ai-canvas/'+id});
  const mode=()=>api.exec("document.querySelector('.cw-edit-request') ? 'preview' : document.querySelector('.cw-save-status i.saved') ? 'editable' : null").catch(()=>null);
  if(await until(mode,'Canvas did not open',45000)==='preview'){
    await click('.cw-edit-request');
    await until(async()=>await mode()==='editable','Edit lease not reclaimed');
  }
  await until(()=>api.exec("document.visibilityState==='visible'"),'Canvas not visible');
}
const binding=async item=>{
  const r=await request('');
  if(r.status!==200)return null;
  const a=r.value.assets.find(a=>a.kind==='video'&&a.fingerprint===item.fingerprint&&a.metadata.size===item.size);
  return a&&{asset:a.id,node:r.value.canvasItems.find(n=>n.kind==='video'&&n.binding.role==='material'&&n.binding.objectRef.assetId===a.id)?.id};
};
async function click(selector, fraction=.5, key=false){
  const s=JSON.stringify(selector);
  if(key){
    assert.ok(await api.exec(`(()=>{const e=document.querySelector(${s});e?.focus({preventScroll:true});return !!e&&e===document.activeElement})()`),'Button not focusable: '+selector);
    for(const type of ['keyDown','keyUp']) await api.send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,...(type==='keyDown'?{text:'\r',unmodifiedText:'\r'}:{})});
  }else{
    const r=await api.exec(`(()=>{const r=document.querySelector(${s})?.getBoundingClientRect();return r?.width&&{x:r.x,y:r.y,w:r.width,h:r.height}})()`);
    assert.ok(r,'Control not visible: '+selector);
    const point={x:Math.round(r.x+r.w*fraction),y:Math.round(r.y+r.h*.5)};
    await api.send('Input.dispatchMouseEvent',{...point,type:'mousePressed',button:'left',buttons:1,clickCount:1});
    await api.send('Input.dispatchMouseEvent',{...point,type:'mouseReleased',button:'left',buttons:0,clickCount:1});
  }
}
function record(){
  running=true;
  capture=(async()=>{while(running){
    const t=Date.now();
    const x=await api.send('Page.captureScreenshot',{format:'jpeg',quality:84,fromSurface:true});
    const file='frame-'+String(++seq).padStart(5,'0')+'.jpg';
    await writeFile(join(frameDir,file),Buffer.from(x.data,'base64'));
    frames.push({file,t});await sleep(Math.max(0,115-(Date.now()-t)));
  }})().catch(e=>{capError=e;});
}
async function encode(){
  if(frames.length<20)throw new Error('Not enough recorded Windows frames');
  const lines=frames.map((f,i)=>"file '"+f.file+"'\nduration "+((i+1<frames.length?Math.max(20,frames[i+1].t-f.t):125)/1000).toFixed(3));
  await writeFile(join(frameDir,'list.txt'),lines.join('\n')+"\nfile '"+frames.at(-1).file+"'\n");
  const video=join(output,'Windows-canvas-acceptance.mp4');
  const v=spawnSync(join(ffmpeg,'ffmpeg.exe'),['-hide_banner','-loglevel','error','-y','-f','concat','-safe','1','-i','list.txt','-vf','scale=1280:-2,fps=24','-c:v','libx264','-preset','fast','-crf','21','-pix_fmt','yuv420p','-movflags','+faststart',video],{cwd:frameDir,stdio:'inherit',timeout:120000});
  assert.equal(v.status,0,'Could not encode recording');
  const decoded=spawnSync(join(ffmpeg,'ffmpeg.exe'),['-hide_banner','-v','error','-xerror','-i',video,'-f','null','-'],{stdio:'inherit',timeout:120000});
  assert.equal(decoded.status,0,'Recording must decode');
  assert.ok((await stat(video)).size>5000);
  report.recordedFrames=frames.length;
}
try{
  const clip=(await createFixtures(join(tmp,'fixtures'),ffmpeg)).find(f=>f.clip==='moving4k');
  report.fixture={bytes:clip.size,sha256:clip.fingerprint,duration:clip.seconds};
  enter('Import saved synthetic 4K original');
  await launch('import',19379);
  const created=await request('/commands',{type:'project.create',projectId:id,commandId:randomUUID(),payload:{name:'Windows acceptance - 879 - 22fe4086'}});
  assert.ok(created.status>=200&&created.status<300,'Project creation HTTP '+created.status);
  await openCanvas();
  const {root:doc}=await api.send('DOM.getDocument');
  const input=await api.send('DOM.querySelector',{nodeId:doc.nodeId,selector:'input[type=file][aria-label="Choose local asset files"]'});
  assert.ok(input.nodeId,'Local import control missing');
  await api.send('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[clip.fixture]});
  const bound=await until(async()=>{const b=await binding(clip);return b?.node?b:null;},'Saved video binding missing',120000);
  await stop();

  enter('Open production canvas in a fresh app process');
  await launch('accept',19380);
  const reads=new Map();
  let rangePath='/_video/'+id+'/'+bound.asset+'/';
  let wholePath=route+'/assets/'+bound.asset+'/content';
  api.on('Network.requestWillBeSent',({request,requestId})=>{
    let path;try{path=new URL(request.url).pathname;}catch{return;}
    if(path.startsWith(rangePath)||path===wholePath)reads.set(requestId,{range:path.startsWith(rangePath)});
  });
  api.on('Network.responseReceived',({requestId,response})=>{
    const x=reads.get(requestId);if(x){x.status=response.status;x.contentRange=Object.entries(response.headers).find(([k])=>k.toLowerCase()==='content-range')?.[1];}
  });
  api.on('Network.loadingFailed',({requestId,blockedReason,errorText})=>{const x=reads.get(requestId);if(x){x.failed=true;x.blockedReason=blockedReason??errorText;}});
  api.on('Network.loadingFinished',({requestId})=>{const x=reads.get(requestId);if(x)x.finished=true;});
  await api.send('Network.enable');
  await api.send('Network.setCacheDisabled',{cacheDisabled:true});
  const card='.react-flow__node[data-id="'+bound.node+'"]', play=card+' button[aria-label="Play"]', pause=card+' button[aria-label="Pause"]';
  const selector=card+' video.cw-video-preview', v='document.querySelector('+JSON.stringify(selector)+')';
  const shown=sel=>api.exec(`Boolean(document.querySelector(${JSON.stringify(sel)})?.offsetWidth)`);
  const current=()=>api.exec(`(()=>{const v=${v};return v&&{src:v.currentSrc,time:v.currentTime,paused:v.paused,ready:v.readyState,error:v.error?.code,width:v.videoWidth,buffered:Array.from({length:v.buffered.length},(_,i)=>[v.buffered.start(i),v.buffered.end(i)]),seeking:v.seeking}})()`);
  async function poster(){
    await openCanvas();
    await until(()=>api.exec(`Boolean(${v}?.poster.startsWith('blob:'))`),'Poster missing');
    await api.exec(`(()=>{const e=document.querySelector(${JSON.stringify(card)});e.focus();e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));})()`);
    await until(()=>shown(play),'Actual Play control missing');
  }
  async function playAndAdvance(kind, name){
    const prefix=kind==='range'?'opendirector://app/_video/':'blob:';
    const first=await until(async()=>{const x=await current();return x&&!x.paused&&x.ready>=2&&x.src.startsWith(prefix)&&x.width===clip.width?x:null;},name,90000);
    const later=await until(async()=>{const x=await current();return x&&!x.paused&&x.ready>=2&&x.src.startsWith(prefix)&&x.time>first.time+.15?x:null;},name+' did not advance');
    return {time:later.time,width:later.width};
  }
  await poster();
  assert.equal(reads.size,0,'Original network request before Play');
  assert.equal((await current()).src,'','Original source before Play');
  record(); await sleep(1300);
  enter('Play on demand, no original request before click',{preloaded:false});
  await click(play,.5,true);
  const started=await playAndAdvance('range','Ranged canvas playback missing');
  assert.ok([...reads.values()].some(r=>r.range&&r.status===206),'No native HTTP 206');
  assert.ok(![...reads.values()].some(r=>!r.range),'Whole original read during ranged playback');
  report.play=started;
  await sleep(850);
  await click(pause,.5,true);
  await until(async()=>(await current()).paused,'Could not pause for seek');
  const fraction=.81,target=clip.seconds*fraction;
  assert.ok(!(await current()).buffered.some(([a,b])=>a<=target&&target<=b),'Seek target already buffered');
  const n=reads.size;
  enter('Seek to unbuffered 81 percent',{target});
  await click(card+' [role="slider"]',fraction);
  const far=await until(async()=>{const x=await current();return !x.seeking&&x.ready>=2&&Math.abs(x.time-target)<1.35?x:null;},'Far frame not decoded');
  const part=await until(()=>[...reads.values()].slice(n).find(x=>x.status===206&&x.range&&Number(/^bytes (\d+)/.exec(x.contentRange??'')?.[1])>clip.size/2),'No nonzero far range confirmed');
  report.seek={time:far.time,buffered:false,contentRange:part.contentRange};
  await sleep(1600);

  // Reopen the same saved canvas so this deterministic failure happens on
  // the next native media read, not on a frame already held by Chromium.
  enter('Reopen saved clip and inject range-only network failure');
  await api.send('Network.setBlockedURLs',{urls:['opendirector://app'+rangePath+'*']});
  const prior=reads.size;
  await poster();
  await click(play,.5,true);
  const retry=card+' button.cw-placeholder-upload';
  await until(async()=>await api.exec(`(()=>{const e=document.querySelector(${JSON.stringify(retry)});return !!e?.offsetWidth && /retry/i.test((e.textContent??'')+' '+(e.getAttribute('aria-label')??''));})()`),'Range failure did not show Retry',45000);
  const failed=[...reads.values()].slice(prior).find(x=>x.range&&x.failed);
  assert.ok(failed,'No observed blocked range request');
  report.injectedRangeError=failed.blockedReason;
  await sleep(1800);
  enter('Click Retry with range still blocked, verify whole-file fallback');
  await click(retry);
  const recovered=await playAndAdvance('blob','Retry did not resume via the whole file');
  assert.ok([...reads.values()].slice(prior).some(r=>!r.range&&r.status===200&&r.finished),'No completed whole-file HTTP 200 on Retry');
  report.retry={...recovered,source:'blob',status:200,rangeStillBlocked:true};
  await sleep(2000);
  report.pass=true;
}catch(e){
  report.failure={stage,error:e.message};
  console.error(e.stack);
  if(activeProfile){
    const log=await readFile(join(activeProfile,'logs','desktop.log'),'utf8').catch(()=>null);
    if(log)await writeFile(join(output,'desktop-startup.log'),log);
  }
}finally{
  running=false;await capture;
  if(capError||frames.length){
    try{if(capError)throw capError;await encode();}catch(e){report.pass=false;report.recordingError=e.message;}
  }
  if(!report.recordedFrames)report.pass=false;
  await stop();
  await writeFile(join(output,'result.json'),JSON.stringify(report,null,2)+'\n');
  if(!report.pass)process.exitCode=1;
}


