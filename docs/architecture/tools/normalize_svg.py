"""Apply bounded compatibility fixes without moving reviewed boxes or connectors."""
from pathlib import Path
import xml.etree.ElementTree as ET
from PIL import ImageFont
from svg_model import BASELINE, DOC, check_baseline

NS='{http://www.w3.org/2000/svg}'
ET.register_namespace('',NS[1:-1])
FONT=Path('/System/Library/Fonts/Supplemental/Arial.ttf')


def normalize():
    check_baseline()
    for path in sorted((DOC/'diagrams').glob('*.svg')):
        root=ET.parse(path).getroot()
        parent_ids={e.get('data-parent') for e in root.iter() if e.get('data-parent')}
        for g in root.iter(NS+'g'):
            box=g.find(NS+'rect')
            if not g.get('id') or box is None:
                continue
            boundary=g.get('id') in parent_ids or box.get('stroke-dasharray')=='6 4' or g.get('data-boundary')=='true'
            g.set('data-boundary',str(boundary).lower())
            if g.get('id')=='system' and path.name.startswith('01'):
                g.set('data-parent','product')
        for p in root.iter(NS+'path'):
            if p.get('data-source') and not p.get('data-kind'):
                p.set('data-kind',p.get('marker-end').removeprefix('url(#arrow-').removesuffix(')'))
        for parent in list(root.iter()):
            children=list(parent)
            for i,e in enumerate(children):
                if e.tag==NS+'rect' and e.get('fill')=='#e7efed' and e.get('height')=='27':
                    title=children[i+1].text
                    if title=='Independent operator requests after eligible evidence exists':
                        title='Independent approval / deployment · eligible evidence required · ACK is not a prerequisite'
                        children[i+1].text=title
                    e.set('data-phase',title)
                if e.tag!=NS+'text' or not e.text:
                    continue
                e.text=e.text.replace('8c9023b00828000287e169ac760afe57102d7353',BASELINE).replace('8c9023b00828',BASELINE[:12]).replace('8c9023b0',BASELINE[:8])
                if e.text.isdigit():
                    caption={'06-local-runtime.svg':'Save','07-docker-compose-runtime.svg':'Start'}.get(path.name)
                    if path.name.startswith('08'):
                        caption='Publish' if e.text=='6' else 'HTTP'
                    if caption:
                        e.text=caption
                        e.set('font-size','10')
                        prev=children[i-1]
                        if prev.tag==NS+'rect':
                            font=ImageFont.truetype(str(FONT),10)
                            w=round(font.getlength(caption))+6
                            prev.set('width',str(w));prev.set('x',str(float(e.get('x'))-w/2))
                elif __import__('re').match(r'^\d+ (Launch|Publish|Forward|Store)', e.text):
                    # Remove obsolete numbered edge keys after replacing their callouts.
                    parent.remove(e)
                    continue
                if e.get('paint-order'):
                    # A real opaque backing works in SVG renderers that omit paint-order.
                    size=int(e.get('font-size'))
                    fp=FONT.with_name('Arial Bold.ttf') if e.get('font-weight')=='bold' else FONT
                    font=ImageFont.truetype(str(fp),size)
                    x,y=float(e.get('x')),float(e.get('y'))
                    l,t,r,b=font.getbbox(e.text,anchor='ms' if e.get('text-anchor')=='middle' else 'ls')
                    backing=ET.Element(NS+'rect',x=str(x+l-2),y=str(y+t-1),width=str(r-l+4),height=str(b-t+2),fill='white')
                    parent.insert(list(parent).index(e),backing)
                    for key in ('paint-order','stroke','stroke-width','stroke-linejoin'):
                        e.attrib.pop(key,None)
        for e in root.iter():
            if e.text and e.tag in {NS+'desc'}:
                e.text=e.text.replace('8c9023b00828000287e169ac760afe57102d7353',BASELINE)
        ET.indent(root)
        path.write_text(ET.tostring(root,encoding='unicode')+'\n')
    print('Normalized SVG metadata, descriptive callouts and opaque text backings')


if __name__=='__main__':
    normalize()
