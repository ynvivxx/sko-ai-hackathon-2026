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


def resolution_history(db, problem):
    # A transferred application identifies the row after a workbook change.
    # Legacy rows may instead be traced to their original import or exact workbook.
    return db.execute("""WITH RECURSIVE applied(id) AS (
        SELECT decision_id FROM manual_event_resolution_applications
        WHERE target_source_row_id=:source_row_id AND target_import_id=:import_id
    ), history(id) AS (
        SELECT id FROM applied
        UNION
        SELECT d.id FROM manual_event_resolutions d JOIN imports i ON i.id=:import_id
        WHERE NOT EXISTS (SELECT 1 FROM applied)
            AND d.source_sheet=:source_sheet AND d.source_row=:source_row
            AND (d.source_import_id=i.id OR (d.source_import_id IS NULL AND d.file_hash=i.file_hash))
        UNION
        SELECT d.id FROM manual_event_resolutions d JOIN history h ON d.superseded_by=h.id
    )
    SELECT d.id, d.target_animal_id, d.resolved_by, d.resolved_at, d.resolution_note,
           s.inventory_number, s.inj, s.name
    FROM history h JOIN manual_event_resolutions d ON d.id=h.id
    LEFT JOIN animal_snapshots s ON s.animal_id=d.target_animal_id
        AND s.import_id=COALESCE(d.source_import_id,:import_id)
    ORDER BY d.id DESC""", dict(problem)).fetchall()
