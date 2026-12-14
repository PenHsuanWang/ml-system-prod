"""Index actual SVG geometry and relationship attributes without rendering views."""
from pathlib import Path
import json
import re
import subprocess
import xml.etree.ElementTree as ET

DOC = Path(__file__).resolve().parents[1]
BASELINE = '82325cb9a415c932f92495cb1279982c4b09daaf'
NS = '{http://www.w3.org/2000/svg}'


def check_baseline(expected=BASELINE):
    actual = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=DOC.parents[1], text=True).strip()
    if actual != expected:
        raise SystemExit(f'FAIL source baseline mismatch: expected {expected}, got {actual}')


def read_diagram(path):
    root = ET.parse(path).getroot()
    assert root.tag == NS+'svg', path
    nodes, groups, relations = [], [], []
    parents = {c:p for p in root.iter() for c in p}
    ids = {e.get('id'):e for e in root.iter() if e.get('id')}
    for g in root.iter(NS+'g'):
        box = g.find(NS+'rect')
        if not g.get('id') or box is None:
            continue
        text = g.find(NS+'title')
        title = text.text.split(' | ')[0] if text is not None else g.find(NS+'text').text
        b = dict(id=g.get('id'), title=title, type=g.get('data-kind', 'system'), parent=g.get('data-parent') or None)
        b.update({k:int(float(box.get(a))) for k,a in zip(('x','y','w','h'),('x','y','width','height'))})
        life = ids.get('life-'+b['id'])
        if life is not None:
            vals = list(map(int,re.findall(r'-?\d+',life.get('d'))))
            b.update(axis=vals[0], lifelineEnd=vals[-1])
        (groups if g.get('data-boundary')=='true' else nodes).append(b)
    for p in root.iter(NS+'path'):
        if p.get('data-source') is None:
            continue
        assert all(p.get(k) for k in ('id','data-target','data-kind','data-evidence')), path
        coords = list(map(int,re.findall(r'-?\d+',p.get('d'))))
        title = p.find(NS+'title')
        siblings = list(parents[p])
        label = title.text if title is not None else siblings[siblings.index(p)+1].text
        relations.append(dict(id=p.get('id'), source=p.get('data-source'), target=p.get('data-target'),
                              kind=p.get('data-kind'), evidence=p.get('data-evidence').split(','),
                              label=label, points=[list(p) for p in zip(coords[::2],coords[1::2])]))
    phases=[]
    for e in root.iter(NS+'rect'):
        if e.get('data-phase'):
            y=int(e.get('y'))
            phases.append(dict(title=e.get('data-phase'), y=y,relationships=[]))
    for i,p in enumerate(phases):
        end=phases[i+1]['y'] if i+1<len(phases) else float('inf')
        p['relationships']=[r['id'] for r in relations if p['y']<r['points'][0][1]<end]
    return dict(file=path.name, title=root.find(NS+'title').text, kind='sequence' if phases else ('context' if path.name.startswith('01') else 'topology'),
                width=int(root.get('width')),height=int(root.get('height')),nodes=nodes,groups=groups,relationships=relations,phases=phases)


def rebuild():
    check_baseline()
    model=dict(source_commit=BASELINE,provenance='Parsed from actual standalone SVG files',
               diagrams=[read_diagram(p) for p in sorted((DOC/'diagrams').glob('*.svg'))])
    (DOC/'diagram-model.json').write_text(json.dumps(model,indent=2,ensure_ascii=False)+'\n')
    print(f"Parsed {len(model['diagrams'])} SVGs into diagram-model.json")
    return model


if __name__=='__main__':
    rebuild()
