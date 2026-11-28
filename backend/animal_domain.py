"""Conservative animal applicability and source references, without guessed facts."""
import re


def sex_category(value):
    value = str(value or '').strip().casefold()
    if value in {'бычок','бык','самец','male','m'}:
        return 'male'
    if value in {'тёлка','телка','тёлочка','телочка','корова','самка','female','f'}:
        return 'female'
    return 'unknown'


def display_reference(value):
    raw = str(value or '').strip()
    return re.sub(r'\.0+$','',raw) if re.fullmatch(r'\d+\.0+',raw) else raw


def parent_references(db, snapshot, iid):
    result = {}
    for field in ('mother','father'):
        raw = snapshot.get(field) if snapshot else None
        display = display_reference(raw)
        candidates = []
        if display:
            if field == 'mother':
                rows = db.execute('''SELECT s.animal_id,s.name,s.inj,s.inventory_number FROM animal_snapshots s
                    LEFT JOIN animal_field_corrections c ON c.animal_id=s.animal_id AND c.field='inventory_number'
                    WHERE s.import_id=? AND (COALESCE(c.value,s.inventory_number)=? OR s.inj=?)''',(iid,display,display)).fetchall()
                candidates = [{'id':r['animal_id'],'label':r['name'] or r['inj'] or r['inventory_number'],'kind':'animal'} for r in rows]
            else:
                rows = db.execute('SELECT id,name,code FROM bulls WHERE import_id=? AND (code=? OR code=? OR name=?)',
                    (iid,display,display.rsplit(' ',1)[-1],display)).fetchall()
                candidates = [{'id':str(r['id']),'label':' '.join(filter(None,[r['name'],r['code']])),'kind':'bull'} for r in rows]
        result[field] = {'raw':raw,'display':display or None,'confirmed':False,
            'status':'missing' if not display else 'candidate' if len(candidates)==1 else 'ambiguous' if candidates else 'unmatched',
            'candidateCount':len(candidates),'candidates':candidates[:10]}
    return result
