import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const headers = { 'X-OpenDirector-Request': '1', 'Content-Type': 'application/json' };
async function until(check, code, ms = 15000) {
  const end = performance.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(50);
  } while (performance.now() < end);
  throw new Error(code);
}

// Package unchanged product code with only this smoke hook replaced. Warmup,
// import, and byte verification never run in the measured renderer/Host.
export async function smokeWindow({ window, host }) {
  const file = process.env.OPENDIRECTOR_590_SETTINGS;
  assert.ok(file && process.env.OPENDIRECTOR_ROOT && process.env.OPENDIRECTOR_DESKTOP_DATA);
  const args = JSON.parse(await readFile(file, 'utf8'));
  assert.ok(['import', 'measure'].includes(args.phase));
  assert.match(args.project, /^[0-9a-f-]{36}$/);
  const index = '/api/creation/projects/' + args.project;
  const am = (route, options) => fetch(host.url + index + route, {
    headers, signal: AbortSignal.timeout(15000), ...options,
  });
  const wc = window.webContents, cdp = wc.debugger;
  const exec = js => wc.executeJavaScript(js);
  let stage = 'project', assetId = null, probe = null, editable = null, originalT0 = null;
  let beforePlay = null, ownershipOnOpen = null;
  const original = [];
  const digest = args.fingerprint;
  const report = sample => writeFile(args.output, JSON.stringify({
    phase: args.phase, clip: args.clip, repetition: args.repetition, size: args.size,
    sha256: digest, electron: process.versions.electron, chrome: process.versions.chrome,
    platform: process.platform, arch: process.arch, ...sample,
  }, null, 2) + '\n');
  const snapshot = async () => {
    const r = await am('');
    assert.equal(r.status, 200, 'read-project');
    return r.json();
  };
  const binding = async () => {
    const { assets, canvasItems } = await snapshot();
    const asset = assets.find(a => a.kind === 'video' && a.metadata.size === args.size && a.fingerprint === digest);
    if (!asset) return null;
    const node = canvasItems.find(n => n.kind === 'video' && n.binding.role === 'material' &&
      n.binding.objectRef.assetId === asset.id);
    return node ? { asset: asset.id, node: node.id, revision: asset.revision } : null;
  };
  cdp.attach('1.3');
  const tracked = new Map();
  const onNetwork = (_event, method, p) => {
    if (method === 'Network.requestWillBeSent' && assetId !== null) {
      if (URL.parse(p.request.url)?.pathname !== index + '/assets/' + assetId + '/content') return;
      const row = { at: p.wallTime, status: null, bytes: 0, finished: false };
      tracked.set(p.requestId, row);
      original.push(row);
    } else if (tracked.has(p.requestId)) {
      const row = tracked.get(p.requestId);
      if (method === 'Network.responseReceived') row.status = p.response.status;
      if (method === 'Network.dataReceived') row.bytes += p.dataLength;
      if (method === 'Network.loadingFinished') row.finished = true;
      if (method === 'Network.loadingFailed') row.failed = true;
    }
  };
  cdp.on('message', onNetwork);
  const assertReady = async () => {
    stage = 'open/edit-lock';
    const mode = await until(() => exec(`document.querySelector('.cw-edit-request') ? 'preview'
      : document.querySelector('.cw-save-status i.saved') ? 'editable' : null`), 'canvas-mode-not-reported', 20000);
    ownershipOnOpen = mode;
    if (mode === 'preview') {
      // Only on the new synthetic project: the previous diagnostic can have
      // left its lease behind. Log the mode; don't include takeover in timing.
      await exec("document.querySelector('.cw-edit-request').click()");
      await until(() => exec("document.querySelector('.cw-save-status i.saved') !== null"), 'synthetic-edit-takeover-failed', 15000);
    }
    editable = true;
    window.show(); window.focus(); wc.focus();
    await until(() => exec("document.visibilityState === 'visible'"), 'test-window-hidden');
  };
  try {
    await cdp.sendCommand('Network.enable');
    if (args.phase === 'import') {
      const response = await am('/commands', { method:'POST', body:JSON.stringify({
        type:'project.create', projectId:args.project, commandId:crypto.randomUUID(),
        payload:{ name:'Synthetic playback diagnostic' },
      })});
      assert.ok(response.ok, 'create-project');
    } else {
      assetId = (await binding())?.asset ?? null;
      assert.ok(assetId, 'persisted-binding-missing');
    }
    await exec("localStorage.setItem('opendirector.modelSetup.v1', 'dismissed');localStorage.setItem('opendirector.locale.v1','en-US');true");
    // Keep the pointer off the frame on navigation. Network tracking was
    // registered before entering this project and is not reset at the poster.
    await cdp.sendCommand('Input.dispatchMouseEvent', { type:'mouseMoved', x:8, y:90 });
    await window.loadURL('opendirector://app/ai-tool/ai-canvas/' + args.project);
    await assertReady();
    if (args.phase === 'import') {
      stage = 'synthetic-clip-import';
      const { root } = await cdp.sendCommand('DOM.getDocument');
      const { nodeId } = await cdp.sendCommand('DOM.querySelector', {
        nodeId:root.nodeId, selector:'input[type=file][aria-label="Choose local asset files"]',
      });
      assert.ok(nodeId, 'file-picker-missing');
      await cdp.sendCommand('DOM.setFileInputFiles', { nodeId, files:[args.fixture] });
      await until(binding, 'clip-did-not-save', 90000);
      await report({ok:true, editable:true, ownershipOnOpen});
      return {ok:true, phase:args.phase};
    }

    const { node } = await binding();
    const card = '.react-flow__node[data-id="' + node + '"]';
    const media = card + ' video.cw-video-preview';
    const play = card + ' button[aria-label="Play"]';
    const video = 'document.querySelector(' + JSON.stringify(media) + ')';
    stage = 'poster-only';
    await until(() => exec(`Boolean(${video}?.poster.startsWith('blob:'))`), 'poster-not-ready', 30000);
    const posterWidth = await exec(`(async()=>{const image=new Image();image.src=${video}.poster;
      await image.decode();return image.naturalWidth;})()`);
    assert.ok(posterWidth > 0 && posterWidth <= 640, 'unexpected-poster');
    stage = 'select-play-control';
    await exec(`(() => {
      const e = document.querySelector(${JSON.stringify(card)}); e.focus();
      e.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', bubbles:true }));
    })()`);
    await until(() => exec(`Boolean(document.querySelector(${JSON.stringify(play)})?.offsetWidth)`), 'real-play-control-missing');
    beforePlay = await exec(`({src:Boolean(${video}.currentSrc || ${video}.getAttribute('src')),time:${video}.currentTime})`);
    assert.deepEqual(beforePlay, {src:false,time:0}, 'source-was-preloaded');
    assert.equal(original.length, 0, 'network-preload-before-play');

    stage = 'trusted-play';
    probe = () => exec(`(() => {
      const p=window.__od590Probe,v=${video}; return {...p,
        attached:Boolean(v.currentSrc || v.getAttribute('src')), readyState:v.readyState,
        paused:v.paused, mediaError:v.error?.code ?? null, width:v.videoWidth, height:v.videoHeight};
    })()`);
    await exec(`(() => {
      const v=${video}, button=document.querySelector(${JSON.stringify(play)});
      if (!v.requestVideoFrameCallback) return false;
      const p=window.__od590Probe={click:0, trusted:false, events:{}, first:null, second:null};
      for (const name of ['loadstart','loadeddata','playing','error','stalled']) {
        v.addEventListener(name, () => { if (p.click) p.events[name] ??= performance.now()-p.click; });
      }
      const frame=(_,meta)=>{
        if (p.click && !v.paused) {
          const s={ms:performance.now()-p.click,t:meta.mediaTime,frames:meta.presentedFrames};
          if (!p.first) p.first=s;
          else if(s.t > p.first.t && s.frames > p.first.frames) { p.second=s;return; }
        }
        v.requestVideoFrameCallback(frame);
      };
      button.addEventListener('click', ev=>{
        p.click=performance.now(); p.wall=(performance.timeOrigin+p.click)/1000;
        p.trusted=ev.isTrusted;v.requestVideoFrameCallback(frame);
      },{capture:true,once:true});
      button.focus({preventScroll:true});return button === document.activeElement;
    })()`).then(ok => assert.ok(ok,'real-play-focus-or-frame-callback-unavailable'));
    // Keyboard activates the real Play button and creates a trusted click.
    // Unlike mouse positioning, it cannot issue a hover-request before Play.
    for (const type of ['keyDown','keyUp']) await cdp.sendCommand('Input.dispatchKeyEvent', {
      type, key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13,
      ...(type === 'keyDown' ? {text:'\r',unmodifiedText:'\r'} : {}),
    });
    const clicked = await until(async()=>{const p=await probe();return p.trusted&&p.click?p:null;},
      'trusted-click-not-delivered', 5000);
    originalT0 = clicked.wall;
    const progress = async () => {
      const p = await probe();
      if (p.mediaError) throw new Error('media-error-' + p.mediaError);
      return p;
    };
    stage = 'original-request';
    const request = await until(() => original[0], 'no-original-request', 20000);
    // Compare the renderer event clock and CDP wall clock. Allow up to 2 ms
    // rounding/quantization; substantial negative ordering is a prewarm.
    assert.ok(request.at + 0.002 >= originalT0, 'request-started-before-play');
    stage = 'original-source';
    await until(async()=> (await progress()).attached, 'original-source-not-attached', 90000);
    stage = 'loadeddata';
    await until(async()=> (await progress()).readyState >= 2, 'video-data-not-decoded', 30000);
    stage = 'moving-frame';
    const moving = await until(async()=>{const p=await progress();return p.second?p:null;},
      'no-two-advancing-presented-frames', 30000);
    assert.ok(original.length === 1 && request.status === 200 && request.finished, 'expected-one-complete-original-get');
    assert.equal(moving.width, args.width, 'unexpected-width');
    assert.equal(moving.height, args.height, 'unexpected-height');
    assert.ok(moving.second.t > moving.first.t && moving.second.frames > moving.first.frames);
    await report({ok:true, editable, ownershipOnOpen, posterWidth, preloaded:false, trustedPlay:true,
      coldScope:'new renderer and Host; filesystem cache not flushed',
      requestAfterClickMs:Math.max(0,(request.at-originalT0)*1000),
      firstFrameMs:moving.first.ms, confirmedMovingMs:moving.second.ms,
      eventsMs:moving.events, presented:[moving.first,moving.second],
      originalGets:original.length, originalDataBytes:request.bytes,
    });
    return {ok:true, phase:args.phase};
  } catch (error) {
    const seen = probe ? await probe().catch(()=>null) : null;
    // Emit only measurements, synthetic identity, and stable failure stage.
    const known = /^[-a-z0-9]+$/.test(error.message) ? error.message : 'diagnostic-assertion';
    await report({ok:false, stage, code:known, editable, ownershipOnOpen, beforePlay,
      originalGets:original.length, httpStatuses:original.map(r=>r.status),
      readyState:seen?.readyState??null, mediaError:seen?.mediaError??null,
      frameCount:seen?.second?2:seen?.first?1:0,
    });
    throw new Error(stage + ': ' + known);
  } finally {
    cdp.removeListener('message',onNetwork);
    if (cdp.isAttached()) cdp.detach();
  }
}
