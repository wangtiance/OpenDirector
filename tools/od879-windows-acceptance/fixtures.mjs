import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function createFixtures(dir, media) {
  await mkdir(dir,{recursive:true});
  const tool = (name,args) => {
    const binary = join(media, name + (process.platform === 'win32' ? '.exe' : ''));
    const r = spawnSync(binary,args,{cwd:dir,encoding:'utf8',timeout:120000});
    if (r.error || r.status !== 0) throw new Error(name + '-fixture-failed');
    return r.stdout;
  };
  const common = ['-hide_banner','-loglevel','error','-nostdin','-y'];
  const opts = ['-c:v','libx264','-threads','4','-preset','ultrafast','-pix_fmt','yuv420p','-an'];
  tool('ffmpeg',[...common,'-f','lavfi','-i','testsrc2=size=640x360:rate=24','-t','4',
    ...opts,'-movflags','+faststart','small.mp4']);
  tool('ffmpeg',[...common,'-f','lavfi','-i','testsrc2=size=3840x2160:rate=24','-t','4',
    ...opts,'-b:v','36M','-minrate','36M','-maxrate','36M','-bufsize','36M',
    '-x264-params','nal-hrd=cbr:force-cfr=1:keyint=24:scenecut=0','seed.mp4']);
  await writeFile(join(dir,'repeat.txt'), "file 'seed.mp4'\n".repeat(22));
  tool('ffmpeg',[...common,'-f','concat','-safe','0','-i','repeat.txt','-c','copy',
    '-movflags','+faststart','moving4k.mp4']);
  const fixtures = [];
  for (const [clip,width,height,seconds,minMiB] of [['small',640,360,4,0],['moving4k',3840,2160,88,300]]) {
    const fixture = join(dir,clip+'.mp4');
    const size = (await stat(fixture)).size;
    assert.ok(size > minMiB * 2**20);
    assert.equal(size >= 64 * 2**20, clip === 'moving4k');
    const info = JSON.parse(tool('ffprobe',['-v','error','-select_streams','v:0',
      '-show_entries','stream=width,height,codec_name,pix_fmt:format=duration','-of','json',fixture]));
    const stream = info.streams[0];
    assert.deepEqual([stream.width,stream.height,stream.codec_name,stream.pix_fmt],[width,height,'h264','yuv420p']);
    assert.ok(Math.abs(Number(info.format.duration)-seconds)<.1);
    const sha = createHash('sha256');
    for await (const data of createReadStream(fixture)) sha.update(data);
    fixtures.push({clip,fixture,width,height,size,seconds,fingerprint:'sha256:'+sha.digest('hex')});
  }
  return fixtures;
}

