import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, stat, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createFixtures } from './fixtures.mjs';

const BASE = 'dd530aa199249d2a0e671610a52f31c3ea457376';
const CANDIDATE = '84be3e36b32b5589d141fc4eff47af8443cac243';
const BRANCH = 'codex/590-desktop-range-dec14';
const BUNDLE_SHA = '7d79c99fdec06a0a9cce28db38c369f9aa24faf44f739a98decb17831a0dca7b';
const dir = dirname(fileURLToPath(import.meta.url));
const windows = process.platform === 'win32';
const git = (args, cwd) => command('git', args, cwd, true);
const MiB = 1024 ** 2;
const execEnv = { ...process.env, GIT_TERMINAL_PROMPT:'0',
  npm_config_registry:'https://registry.npmjs.org/',
  npm_config_replace_registry_host:'registry.npmmirror.com', CSC_IDENTITY_AUTO_DISCOVERY:'false',
};
for (const key of Object.keys(execEnv)) {
  if (/^ELECTRON_|^npm_config_electron_/i.test(key)) delete execEnv[key];
}
delete execEnv.GIT_DIR;
delete execEnv.GIT_WORK_TREE;
delete execEnv.GIT_INDEX_FILE;
Object.assign(execEnv, { NODE_USE_ENV_PROXY: '0', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_PURE: '1' });

function command(file, args, cwd, capture = false, env = execEnv) {
  const p = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 20 * 60_000, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  if (p.error) throw new Error(`${basename(file)}: ${p.error.code ?? p.error.name}`);
  if (p.status !== 0) throw new Error(`${basename(file)} ${args[0] ?? ''} failed (exit ${p.status})`);
  return capture ? p.stdout.trim() : undefined;
}
function npm(args, cwd) {
  // cmd.exe only receives fixed npm arguments, never a path or any user-provided input.
  const cli = process.env.ComSpec || 'cmd.exe';
  if (windows) command(cli, ['/d', '/s', '/c', 'npm.cmd ' + args.join(' ')], cwd);
  else command('npm', args, cwd);
}
const sha = async path => {
  const h = createHash('sha256');
  for await (const block of createReadStream(path)) h.update(block);
  return h.digest('hex');
};
const json = async (file, object) => writeFile(file, JSON.stringify(object, null, 2) + '\n');
const readJSON = async file => JSON.parse(await readFile(file, 'utf8'));
const availableBytes = async path => {
  const disk = await statfs(path);
  return disk.bavail * disk.bsize;
};

async function stageSources(source, work) {
  const mirror = join(work, 'objects');
  const bundle = join(dir, 'od590-candidate.bundle');
  assert.equal(await sha(bundle), BUNDLE_SHA, 'Candidate bundle SHA-256 mismatch.');
  git(['clone', '--quiet', '--shared', '--no-checkout', source, mirror], work);
  git(['cat-file', '-e', BASE + '^{commit}'], mirror);
  git(['bundle', 'verify', bundle], mirror);
  const remoteBranch = 'refs/heads/' + BRANCH;
  git(['fetch', '--quiet', '--no-tags', bundle, remoteBranch + ':refs/od590/candidate'], mirror);
  assert.equal(git(['rev-parse', 'refs/od590/candidate'], mirror), CANDIDATE);
  assert.equal(git(['rev-list', '--parents', '-n', '1', CANDIDATE], mirror), CANDIDATE + ' ' + BASE);
  for (const [variant, commit] of Object.entries({ base: BASE, candidate: CANDIDATE })) {
    git(['-c', 'core.autocrlf=false', 'worktree', 'add', '--quiet', '--detach', join(work, variant), commit], mirror);
  }
}
async function build(worktree, media) {
  const desktop = join(worktree, 'apps', 'desktop');
  await copyFile(join(dir, 'probe-window.mjs'), join(desktop, 'scripts', 'smoke-window.mjs'));
  assert.equal(git(['diff','--name-only','HEAD'],worktree),'apps/desktop/scripts/smoke-window.mjs');
  npm(['ci', '--no-audit', '--no-fund'], desktop);
  command(process.execPath, [join('scripts', 'prepare-runtime.mjs')], desktop, false, {
    ...execEnv, OPENDIRECTOR_FFMPEG_DIR: media, npm_config_audit: 'false', npm_config_fund: 'false',
  });
  npm(['run','pack:windows'], desktop);
  const version = (await readJSON(join(desktop, 'package.json'))).version;
  assert.match(version, /^\d+\.\d+\.\d+$/, 'Unexpected installer version');
  const runtime = await readJSON(join(desktop,'runtime','manifest.json'));
  assert.ok(runtime.platform === 'win32' && runtime.arch === 'x64', 'Wrong packaged runtime');
  const installer = join(desktop, 'build', `OpenDirector-v${version}-win-x64-unsigned.exe`);
  assert.ok((await stat(installer)).size > 50 * MiB, 'Missing packaged Windows installer');
  return installer;
}

function runInstaller(file, cwd, installDir) {
  const args = installDir ? '"/S /D=$env:OD590_INSTALL_DIR"' : "'/S'";
  const script = `$ErrorActionPreference = 'Stop'; $p = Start-Process -FilePath $env:OD590_INSTALLER_BINARY -ArgumentList ${args} -Wait -PassThru; exit $p.ExitCode`;
  command('powershell.exe', ['-NoProfile','-NonInteractive','-Command',script], cwd, false,
    {...execEnv,OD590_INSTALLER_BINARY:file,OD590_INSTALL_DIR:installDir ?? ''});
}

async function runElectron(work, engine, variant, item, repetition, phase, project) {
  const desktop = dirname(engine);
  const sampleId = `${variant}-${item.clip}-${repetition}-${phase}`;
  const resultPath = join(work, sampleId + '-result.json');
  const settingsPath = join(work, sampleId + '-settings.json');
  await json(settingsPath, { ...item, variant, phase, repetition, project, output: resultPath });
  const env = { ...execEnv };
  for (const key of Object.keys(env).filter(name => /^(OPENDIRECTOR_|ELECTRON_|NODE_OPTIONS$)/i.test(name))) delete env[key];
  Object.assign(env, {
    OPENDIRECTOR_ROOT: join(work, 'media-workspaces', project),
    OPENDIRECTOR_DESKTOP_DATA: join(work, 'desktop-profiles', project, phase),
    OPENDIRECTOR_DESKTOP_PORT: '0',
    OPENDIRECTOR_590_SETTINGS: settingsPath,
  });
  const log = createWriteStream(join(work, sampleId + '.log'));
  let error;
  const status = await new Promise(resolveRun => {
    const child = spawn(engine, ['--smoke'], { cwd: desktop, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
    const timer = setTimeout(() => {
      error = 'elapsed-timeout';
      if (child.pid && child.exitCode === null) {
        spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', timeout: 12_000 });
      }
      child.kill();
    }, 240_000);
    child.on('error', err => { error = err.code ?? 'launch-error'; });
    child.once('close', code => { clearTimeout(timer); log.end(); resolveRun(code); });
  });
  const sample = existsSync(resultPath) ? await readJSON(resultPath) : {
    ok: false, variant, clip:item.clip, repetition, phase, stage: 'installed-app-launch-or-Host',
    error: error ?? 'no-renderer-report',
  };
  if (sample.ok && status !== 0) Object.assign(sample, {ok:false,stage:'clean-Host-shutdown'});
  return { ...sample, exitCode: status };
}

const median = values => [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
export function summarize(samples, fixtures) {
  const cases = {};
  const timings = (group,key) => group.map(row=>row[key]);
  for (const [clip,n] of [['small',1],['moving4k',3]]) {
    const b = samples.filter(x => x.phase==='measure' && x.clip===clip && x.variant==='base');
    const c = samples.filter(x => x.phase==='measure' && x.clip===clip && x.variant==='candidate');
    const expected = fixtures.find(obj=>obj.clip===clip);
    const valid = x => x?.ok === true && x.trustedPlay === true && x.preloaded === false &&
      x.sha256 === expected.fingerprint && x.size === expected.size &&
      Number.isFinite(x.firstFrameMs) && x.firstFrameMs >= 0 && x.confirmedMovingMs > x.firstFrameMs &&
      x.source === (x.variant==='candidate' && clip==='moving4k' ? 'range' : 'blob') &&
      Number.isFinite(x.seek?.actual) && Math.abs(x.seek.actual - x.seek.target) <= Math.max(.12, expected.seconds * .015) &&
      /^[a-f0-9]{64}$/.test(x.frameSha256);
    const uniqueRounds = samples => n === new Set(samples.map(row=>row.repetition)).size;
    const complete = b.length===n && c.length===n && uniqueRounds(b) && uniqueRounds(c) && [...b,...c].every(valid);
    const alignedFrame = complete && new Set([...b,...c].map(x=>x.frameSha256)).size===1;
    const sameRuntime = complete && new Set([...b,...c].map(x=>x.electron+'/'+x.chrome)).size===1;
    cases[clip] = {complete, alignedFrame, sameRuntime,
      rangeSeekVerified:clip==='moving4k' ? complete && c.every(x=>x.seek.wasBuffered===false && x.seek.seekRead===true) : null,
      baseMs:complete ? timings(b,'firstFrameMs') : [],
      candidateMs:complete ? timings(c,'firstFrameMs') : [],
    };
    if (complete) Object.assign(cases[clip], {
      baseMedianMs:median(cases[clip].baseMs),candidateMedianMs:median(cases[clip].candidateMs),
      baseConfirmedMovingMs:timings(b,'confirmedMovingMs'),candidateConfirmedMovingMs:timings(c,'confirmedMovingMs'),
    });
  }
  const playbackVerified = Object.values(cases).every(x=>x.complete&&x.alignedFrame&&x.sameRuntime);
  return {cases, playbackVerified, rangeSeekVerified:playbackVerified&&cases.moving4k.rangeSeekVerified};
}

async function main() {
  const {values: args} = parseArgs({options:{
    repo:{type:'string'}, 'ffmpeg-dir':{type:'string'}, 'report-dir':{type:'string'},
    'prepare-only':{type:'boolean'},
  }});
  const hosted = windows && process.arch === 'x64' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'wangtiance/OpenDirector' &&
    process.env.GITHUB_REF === 'refs/heads/codex/590-windows-range-ab';
  assert.ok(hosted || args['prepare-only'], 'Installers are only run on the isolated, scoped hosted Windows runner');
  assert.ok(args.repo && args['ffmpeg-dir'] && args['report-dir'], '--repo, --ffmpeg-dir and --report-dir are required');
  const reportDir = resolve(args['report-dir']);
  const source = resolve(args.repo);
  assert.equal(git(['rev-parse','HEAD'],source),BASE,'Not the pinned public baseline');
  const media = resolve(args['ffmpeg-dir']);
  const work = await mkdtemp(join(tmpdir(),'OD590-hosted-'));
  await mkdir(reportDir,{recursive:true});
  const out = join(reportDir,'results.json');
  const report = {platform:process.platform, nativeHosted:hosted && !args['prepare-only'],
    base:BASE,candidate:CANDIDATE,samples:[],armFailures:[],playbackVerified:false,rangeSeekVerified:false,
    runner:{os:process.env.ImageOS??null,version:process.env.ImageVersion??null},
    coldScope:'new renderer and Host; filesystem cache not flushed',performanceGate:false};
  await json(out, report);
  let stage='prepare exact source';
  try {
    assert.ok(await availableBytes(work) >= 8 * 1024 ** 3 || args['prepare-only'],'Free space is insufficient');
    await stageSources(source,work);
    stage='prepare synthetic clips';
    const fixtures = await createFixtures(join(work,'fixtures'),media);
    report.fixtures = fixtures.map(({fixture,...facts})=>facts);
    if (args['prepare-only']) {
      report.preparedOnly = true;
      return;
    }
    const installers = new Map();
    for (const variant of ['base','candidate']) {
      stage = 'build-packaged-' + variant;
      installers.set(variant, await build(join(work,variant),media));
    }
    const small = fixtures.find(x=>x.clip==='small'), large = fixtures.find(x=>x.clip==='moving4k');
    // AB, BA, AB balances runs on one runner; the same install can stay
    // between adjacent samples of the same arm. Import and measurement start
    // separate app/Host processes and fresh renderer profiles each time.
    const sequence = [
      ['base', 1, [small,large]], ['candidate', 1, [small,large]],
      ['candidate', 2, [large]], ['base', 2, [large]],
      ['base', 3, [large]], ['candidate', 3, [large]],
    ];
    let active;
    const clean = async () => {
      if (!active) return;
      const previous = active;
      active = undefined;
      runInstaller(join(previous.path,'Uninstall OpenDirector.exe'),work);
      assert.ok(!existsSync(previous.engine),'Executable remains after uninstallation');
    };
    try {
      for (const [variant, round, clips] of sequence) {
        stage = 'install-' + variant;
        if (active?.variant !== variant) {
          await clean();
          const path = join(work,'installed-'+variant+'-'+round);
          runInstaller(installers.get(variant),work,path);
          active = {variant,path,engine:join(path,'OpenDirector.exe')};
          assert.ok((await stat(active.engine)).isFile(),'Packaged Electron app is absent');
        }
        for (const item of clips) {
          const project = randomUUID();
          try {
            for (const phase of ['import','measure']) {
              stage = `${variant}-${item.clip}-${round}-${phase}`;
              const sample = await runElectron(work,active.engine,variant,item,round,phase,project);
              report.samples.push(sample);
              console.log(stage+': '+(sample.ok ? 'ok' : sample.stage));
              await json(out,report);
              if (!sample.ok) break;
            }
          } finally {
            // Remove only the uniquely-owned synthetic project and profiles.
            const {rm} = await import('node:fs/promises');
            for (const folder of ['media-workspaces','desktop-profiles'])
              await rm(join(work,folder,project),{recursive:true,force:true,maxRetries:3});
          }
        }
      }
    } finally {
      try { await clean(); }
      catch (error) {
        report.armFailures.push({stage:'uninstall',errorCode:error.code??null});
        console.error('Uninstall did not finish: ' + error.message);
        process.exitCode=1;
      }
    }
    Object.assign(report,summarize(report.samples,fixtures));
    if (!report.playbackVerified || !report.rangeSeekVerified || report.armFailures.length) process.exitCode=1;
  } catch (error) {
    report.failure = {stage,errorCode:error.code??null};
    console.error(stage+': '+error.message);
    process.exitCode=1;
  } finally {
    await json(out,report);
    console.log('Report: '+out);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}
