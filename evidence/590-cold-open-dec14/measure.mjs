import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");

const [cohort, phase, destination, label] = process.argv.slice(2);
const fixture = JSON.parse(await readFile(process.env.BENCH_FIXTURES, 'utf8'))
  .find(p => p.moves === Number(cohort));
const videoAssets = new Set(fixture.videoAssets);
const expectedPath = label === 'baseline' ? 'thumbnail' : 'canvas-thumbnail';
const web = process.env.CREATION_WEB_URL;
const browser = await chromium.launch({channel: undefined, executablePath: process.env.BROWSER_PATH,
  args: ['--no-sandbox','--disable-dev-shm-usage']});
try {
  for (const mode of (phase === 'both' ? ['cold','warm'] : [phase])) {
    const context = await browser.newContext({locale:'en-US',viewport:{width:1800,height:1050}});
    try {
      const page = await context.newPage();
      const errors = [], requests = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('request', request => {
        const match = new URL(request.url()).pathname.match(/\/assets\/([^/]+)\/(content|thumbnail|canvas-thumbnail|preview)$/);
        if (match && videoAssets.has(match[1])) requests.push({asset:match[1],type:match[2]});
      });
      await page.addInitScript(({view,nodes}) => {
        localStorage.setItem('opendirector.modelSetup.v1','dismissed');
        sessionStorage.setItem('opendirector.creation.viewClientId',view);
        const info = globalThis.__posterMeasure = {results:{},started:[]};
        function showTime() {
          if ((performance.now() > 20000) || Object.keys(info.results).length === nodes.length) return;
          for (const id of nodes) {
            if (info.started.includes(id)) continue;
            const selector = '.react-flow__node[data-id="' + id + '"] video.cw-video-preview';
            const v = document.querySelector(selector);
            if (!v?.poster?.startsWith('blob:')) continue;
            const rect = v.getBoundingClientRect();
            if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight) continue;
            info.started.push(id);
            const img = new Image();
            img.src = v.poster;
            img.decode().then(() => {
              if (document.querySelector(selector)?.poster !== img.src || !img.naturalWidth) return;
              requestAnimationFrame(() => { info.results[id] = {time:performance.now(),width:img.naturalWidth,height:img.naturalHeight}; });
            }).catch(() => { info.started.splice(info.started.indexOf(id),1); });
          }
          requestAnimationFrame(showTime);
        }
        requestAnimationFrame(showTime);
      },{view:fixture.view,nodes:fixture.videoNodes});
      await page.goto(web + '/ai-tool/ai-canvas/' + fixture.id, {waitUntil:'commit'});
      try {
        await page.waitForFunction(n => Object.keys(globalThis.__posterMeasure?.results ?? {}).length === n,
          fixture.videoNodes.length,{timeout:16000,polling:'raf'});
      } catch (err) {
        console.error(await page.evaluate(() => ({measure:globalThis.__posterMeasure,title:document.title,
          videos:[...document.querySelectorAll('video.cw-video-preview')].map(v=>({p:v.poster,b:v.getBoundingClientRect().toJSON()}))})));
        console.error({requests,errors}); throw err;
      }
      const stats = await page.evaluate(() => globalThis.__posterMeasure.results);
      const times = Object.values(stats).map(x=>x.time);
      assert.deepEqual(errors, []);
      assert.equal(requests.filter(r=>r.type==='content').length, 0);
      assert.equal(new Set(requests.filter(r=>r.type===expectedPath).map(r=>r.asset)).size, fixture.videoNodes.length);
      assert.ok(Object.values(stats).every(x=>x.width > 0 && x.width <= 640 && x.height > 0));
      const hashes = await page.evaluate(async (ids) => Object.fromEntries(await Promise.all(ids.map(async id => {
        const video = document.querySelector('.react-flow__node[data-id="' + id + '"] video.cw-video-preview');
        const bytes = await fetch(video.poster).then(r => r.arrayBuffer());
        const digest = await crypto.subtle.digest('SHA-256',bytes);
        return [id, {size:bytes.byteLength,sha256:Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')}];
      }))), fixture.videoNodes);
      if (process.env.SAVE_AFTER && mode==='cold') await page.screenshot({path:destination+'-canvas.png'});
      const result = {label,phase:mode,firstMs:Math.min(...times),allMs:Math.max(...times),nodes:stats,requests,hashes,history:fixture.history,videoCount:fixture.videoNodes.length};
      await writeFile(destination + '-' + mode + '.json', JSON.stringify(result,null,2));
      console.log(JSON.stringify({label,phase:mode,history:fixture.history,firstMs:result.firstMs,allMs:result.allMs}));
      // Close the page normally, so the application drops its edit session.
      await page.goto(web + '/?bench=complete', {waitUntil:'commit'});
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
