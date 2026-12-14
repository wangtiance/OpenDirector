"""Create two ordinary, replayable synthetic projects through production commands."""
import json, sys, subprocess, struct
from io import BytesIO
from pathlib import Path
from uuid import uuid4
from PIL import Image
from opendirector.domain.creation.commands import parse_command
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.creation_uploads import CreationUploads
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.wiring import configure_runtime
configure_runtime()

root, out = map(Path, sys.argv[1:])
store = CreationProjects(LocalProjects(root))
clip_dir = out / 'clips'
clip_dir.mkdir(exist_ok=True)
def clip(i):
    file = clip_dir / f'clip-{i}.mp4'
    if not file.exists():
        subprocess.run(['ffmpeg','-nostdin','-hide_banner','-loglevel','error','-threads','2',
            '-f','lavfi','-i','testsrc2=s=1920x1080:r=24','-vf',f'hue=h={i*31}',
            '-filter_threads','1','-t','18','-c:v','libx264','-threads','2','-preset','ultrafast',
            '-pix_fmt','yuv420p','-crf','25','-movflags','+faststart',str(file)], check=True)
        # Padding is valid ignored MP4 data, used only if the real clip is below
        # the targeted body size. The picture varies per clip independently.
        pad = 28_200_000 - file.stat().st_size
        if pad >= 8:
            with file.open('ab') as f:
                f.write(struct.pack('>I4s', pad, b'free'))
                for _ in range((pad-8)//(1024*1024)):
                    f.write(b'\x04'*(1024*1024))
                f.write(b'\x04'*((pad-8)%(1024*1024)))
    return file

clips = [clip(i) for i in range(10)]
picture = BytesIO()
Image.new('RGB',(480,360),(234,111,49)).save(picture,'PNG')
asset_uploads = CreationUploads(store)
viewport = {'x': 0, 'y': 0, 'zoom': 0.88}
fixtures = []
for moves in (300, 600):
    pid, session, view = uuid4(), str(uuid4()), uuid4()
    name = f'Synthetic long history {moves}'
    def send(kind, payload, exp=(), with_lease=True):
        c = parse_command(dict(projectId=pid,commandId=uuid4(),type=kind,payload=payload,expectedVersions=exp))
        result = store.execute(c,session=session if with_lease else None)
        assert result.status == 'applied', (kind, result)
        return result
    send('project.create', {'name':name},with_lease=False)
    store.open(pid, session)
    nodes, key_assets, ops = [], [], []
    for i, file in enumerate([*clips,None]):
        kind = 'image' if file is None else 'video'
        name_i = 'Still.png' if file is None else file.name
        handle = uuid4()
        upload = asset_uploads.begin(pid,handle,session,name_i,expected_kind=kind)
        try:
            if file is None:
                upload.write(picture.getvalue())
            else:
                with file.open('rb') as f:
                    while b := f.read(1024*1024):
                        upload.write(b)
            up = upload.finish()
        finally:
            upload.abort()
        send('asset.import',{'uploadHandle':handle,'name':name_i,'expectedKind':kind})
        asset = next(a for a in store.snapshot(pid).assets if a.fingerprint == up.fingerprint)
        item = uuid4()
        if file is not None:
            nodes.append(str(item))
            key_assets.append(str(asset.id))
        ops.append(dict(type='canvas.show',payload=dict(item=dict(id=item,projectId=pid,kind=kind,
            title=name_i,position=dict(x=25+265*(i%5), y=35+203*(i//5)),width=239,height=172,
            binding=dict(role='material',objectRef=dict(assetId=asset.id,revision=asset.revision,fingerprint=asset.fingerprint,kind=kind))))))
    off = [uuid4() for _ in range(50)]
    ops += [dict(type='canvas.show', payload=dict(item=dict(id=id_,projectId=pid,kind='group',title=f'Offscreen {i}',
        position=dict(x=2600+240*(i%10),y=20+210*(i//10)), width=200, height=155))) for i,id_ in enumerate(off)]
    send('creation.batch',{'operations':ops})
    version = next(item.revision for item in store.snapshot(pid).canvasItems if item.id == off[0])
    for i in range(moves):
        req = send('canvas.move', {'items':[{'itemId':off[0],'position':{'x':3000+i,'y':45}}]},
                   [{'objectType':'canvas_item','id':off[0],'revision':version}])
        version = next(item.revision for item in req.changed if item.id == off[0])
    store.view(pid,view,dict(projectId=pid,clientId=view,viewport=viewport),session=session)
    store.local.release(session)
    path, manifest = store._published_manifest(pid)
    n = len(list((path/'commits').glob('*.json')))
    project = dict(id=str(pid),view=str(view),videoNodes=nodes,videoAssets=key_assets,name=name,moves=moves,
        history=n, sha=str(manifest.head), fileBytes=[p.stat().st_size for p in clips])
    print(json.dumps(project), flush=True)
    fixtures.append(project)
(out/'fixtures.json').write_text(json.dumps(fixtures,indent=2))
