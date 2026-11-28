"""Persist a decision with a proven source scope, including hash-less legacy imports."""


def save_resolution(db, ev, file_hash, payload_hash, raw_ref, target, user, note, now):
    if file_hash is None:
        scope, value = 'source_import_id=? AND file_hash IS NULL', ev['import_id']
    else:
        scope, value = 'file_hash=?', file_hash
    prior = {row[0] for row in db.execute(f"""SELECT id FROM manual_event_resolutions WHERE {scope}
        AND source_sheet=? AND source_row=? AND is_superseded=0""",
        (value,ev['source_sheet'],ev['source_row']))}
    # A transferred application's link proves the previous decision for this row,
    # even if the source file hash changed. Do not guess from NULL equality.
    if ev['source_row_id'] is not None:
        prior.update(row[0] for row in db.execute("""SELECT d.id FROM manual_event_resolutions d
            JOIN manual_event_resolution_applications a ON a.decision_id=d.id
            WHERE a.target_source_row_id=? AND d.is_superseded=0""",(ev['source_row_id'],)))
    decision = db.execute("""INSERT INTO manual_event_resolutions
        (file_hash,source_import_id,source_sheet,source_row,event_type,raw_date,raw_animal_ref,payload_hash,
         target_animal_id,resolved_by,resolved_at,resolution_note,created_by,is_superseded)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)""",
        (file_hash,ev['import_id'],ev['source_sheet'],ev['source_row'],ev['type'],ev['raw_date'],raw_ref,payload_hash,
         target,user['username'],now,note,ev['created_by'])).lastrowid
    for previous in prior:
        db.execute('UPDATE manual_event_resolutions SET is_superseded=1,superseded_by=?,superseded_at=? WHERE id=?',
            (decision,now,previous))
    if ev['source_row_id'] is not None:
        db.execute('DELETE FROM manual_event_resolution_applications WHERE target_source_row_id=?', (ev['source_row_id'],))
        db.execute("""INSERT INTO manual_event_resolution_applications
            (decision_id,target_import_id,target_source_row_id,application_method,applied_at)
            VALUES(?,?,?,'direct_manual',?)""",(decision,ev['import_id'],ev['source_row_id'],now))
    return decision
