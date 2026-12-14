import json
from pathlib import Path
import statistics
import sys

directory = Path(sys.argv[1])
samples = []
views = []
for cohort in (300, 600):
    cohort_samples = []
    for rep in range(1,4):
        for phase in ('cold','warm'):
            entries = [json.loads((directory/f'{cohort}-{rep}-{label}-{phase}.json').read_text())
                       for label in ('baseline','candidate')]
            main, patch = entries
            assert main['history'] == patch['history'] == cohort+13
            assert main['hashes'] == patch['hashes'] and len(main['hashes']) == 10
            assert len({v['sha256'] for v in main['hashes'].values()}) == 10
            for e in entries:
                assert len({r['asset'] for r in e['requests']}) == 10
                assert not any(x['type'] == 'content' for x in e['requests'])
                e.update(pair=rep)
            cohort_samples.extend(entries)
    samples.extend(cohort_samples)
    for phase in ('cold','warm'):
        view = {'history':cohort+13, 'phase':phase, 'pairs':3}
        for label in ('baseline','candidate'):
            matches = [s for s in cohort_samples if s['phase']==phase and s['label']==label]
            view[label] = {field:round(statistics.median(d[field] for d in matches),2)
                           for field in ('firstMs','allMs')}
        views.append(view)

print(json.dumps(dict(medians=views, identicalPosterHashesInAllPairs=True, samples=samples), indent=2))
