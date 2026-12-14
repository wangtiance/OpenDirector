import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createFixtures } from './fixtures.mjs';

const BASE='4726bedbd196eaeab77193c2fae4d44013fb742c';
const {values:a}=parseArgs({options:{engine:{type:'string'},'ffmpeg-dir':{type:'string'},report:{type:'string'}}});
const env=process.env;
assert.ok(process.platform==='win32' && process.arch==='x64' && env.GITHUB_ACTIONS==='true' &&
  env.RUNNER_ENVIRONMENT==='github-hosted' && env.GITHUB_REPOSITORY==='wangtiance/OpenDirector' &&
  env.GITHUB_REF==='refs/heads/codex/590-windows-baseline', 'Diagnostic is only for its isolated Windows runner.');
assert.ok(a.engine && a['ffmpeg-dir'] && a.report);
const engine=resolve(a.engine), report=resolve(a.report);
assert.ok((await stat(engine)).isFile());
await mkdir(dirname(report),{recursive:true});
const work=await mkdtemp(join(tmpdir(),'OD590-installed-'));
const data={base:BASE,app:'NSIS installed',runner:{os:env.ImageOS??null,version:env.ImageVersion??null},
  fixtures:[],samples:[],performanceGate:false,clockOrigin:'trusted keyboard activation of the canvas Play button',
};
const save=()=>writeFile(report,JSON.stringify(data,null,2)+'\n');
const run=async (item,project,phase,repetition)=>{
  const file=join(work,`${item.clip}-${repetition}-${phase}-settings.json`);
  const output=join(work,`${item.clip}-${repetition}-${phase}-result.json`);
  await writeFile(file,JSON.stringify({...item,project,phase,repetition,output}));
  const childEnv={...env};
  for(const k of Object.keys(childEnv)) if (/^(OPENDIRECTOR_|ELECTRON_|NODE_OPTIONS$)/i.test(k)) delete childEnv[k];
  Object.assign(childEnv,{
    OPENDIRECTOR_ROOT:join(work,'workspaces',project),
    OPENDIRECTOR_DESKTOP_DATA:join(work,'profiles',project,phase),
    OPENDIRECTOR_DESKTOP_PORT:'0',OPENDIRECTOR_590_SETTINGS:file,
    OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_PURE:'1',
  });
  const result=await new Promise(done=>{
    let timedOut=false,launchError=false;
    const child=spawn(engine,['--smoke'],{cwd:dirname(engine),env:childEnv,stdio:'ignore'});
    const kill=setTimeout(()=>{
      timedOut=true;
      if(child.pid && child.exitCode===null) spawnSync('taskkill.exe',['/T','/F','/PID',String(child.pid)],{stdio:'ignore',timeout:10000});
      child.kill();
    },240000);
    child.once('error',()=>{ launchError=true; });
    child.once('close',code=>{clearTimeout(kill);done({exitCode:code,timedOut,launchError});});
  });
  let sample;
  try { sample=JSON.parse(await readFile(output,'utf8')); }
  catch { sample={ok:false,clip:item.clip,phase,repetition,stage:'installed-app-launch-or-Host'}; }
  if(sample.ok && result.exitCode!==0) Object.assign(sample,{ok:false,stage:'clean-Host-shutdown'});
  return {...sample,...result};
};
let stage='fixtures';
try {
  const fixtures=await createFixtures(join(work,'fixtures'),resolve(a['ffmpeg-dir']));
  data.fixtures=fixtures.map(({fixture,...f})=>f);
  await save();
  for(const f of fixtures) for(let round=1;round<=(f.clip==='padded'?1:3);round++) {
    const project=randomUUID();
    stage=f.clip+'-import';
    const imported=await run(f,project,'import',round);
    data.samples.push(imported);await save();
    if(!imported.ok) continue;
    stage=f.clip+'-measure';
    data.samples.push(await run(f,project,'measure',round));await save();
  }
  const successful=data.samples.filter(x=>x.ok&&x.clip==='moving4k'&&x.phase==='measure');
  const times=successful.map(x=>x.firstFrameMs).sort((a,b)=>a-b);
  data.summary={padded:data.samples.some(x=>x.ok&&x.clip==='padded'&&x.phase==='measure'),
    moving4kSuccessful:times.length, moving4kFirstFrameMs:times, moving4kMedianMs:times.length===3?times[1]:null,
    repeatableSecondsScale:times.length===3?times.filter(x=>x>=1000).length>=2:null};
  if(!data.summary.padded||times.length!==3) process.exitCode=1;
} catch {
  data.failure={stage};
  process.exitCode=1;
} finally { await save(); }
