"""Non-destructive reconciliation of legacy per-import animal UUIDs.

Old snapshots/source events stay untouched. Only unambiguous identical INJs
establish redirects. Inventory numbers and names never establish equivalence.
Run inside the import transaction so a failure leaves the old active data intact.
"""
import json
from collections import defaultdict
from datetime import datetime, timezone


def canonical_id(db, animal_id):
    if not animal_id:
        return animal_id
    seen = set()
    while animal_id not in seen:
        seen.add(animal_id)
        row = db.execute("SELECT canonical_id FROM animal_identity_redirects WHERE alias_id=?", (animal_id,)).fetchone()
        if row is None:
            return animal_id
        animal_id = row[0]
    raise ValueError("Cycle in legacy animal identity redirects")


def reconcile_legacy_identities(db, normalize):
    claims = defaultdict(set)
    owners = defaultdict(set)
    for row in db.execute("SELECT animal_id,inj FROM animal_snapshots WHERE inj IS NOT NULL AND inj!=''"):
        value = normalize(row["inj"])
        if value:
            claims[row["animal_id"]].add(value)
    for row in db.execute("SELECT animal_id,value FROM animal_identifiers WHERE id_type='inj'"):
        value = normalize(row["value"])
        if value:
            claims[row["animal_id"]].add(value)
            owners[value].add(row["animal_id"])
    groups = defaultdict(set)
    blocked = []
    for animal_id, values in claims.items():
        if len(values) == 1:
            groups[next(iter(values))].add(animal_id)
        else:
            blocked.append(animal_id)
    now = datetime.now(timezone.utc).isoformat()
    created = 0
    for inj, members in groups.items():
        if len(members) < 2:
            continue
        registered = owners[inj]
        # A registered owner carrying contradictory INJs must be reviewed,
        # never replaced silently by another animal.
        if registered - members:
            continue
        candidates = registered or members
        chosen = canonical_id(db, sorted(candidates)[0])
        if chosen not in members:
            continue
        for alias in sorted(members - {chosen}):
            old = db.execute("SELECT canonical_id FROM animal_identity_redirects WHERE alias_id=?", (alias,)).fetchone()
            if old and old[0] != chosen:
                raise ValueError("Conflicting legacy identity redirect; manual review required")
            if not old:
                db.execute("""INSERT INTO animal_identity_redirects
                    (alias_id,canonical_id,inj,reason,created_at) VALUES(?,?,?,?,?)""",
                    (alias, chosen, inj, "same_unambiguous_inj_in_legacy_snapshots", now))
                created += 1
    # Preserve all original UUID rows and old imported history. Transfer only
    # user-authored references so new active passports retain their work.
    manual_updates = db.execute("""UPDATE events SET animal_id=(
        SELECT canonical_id FROM animal_identity_redirects r WHERE r.alias_id=events.animal_id)
        WHERE source='manual' AND animal_id IN (SELECT alias_id FROM animal_identity_redirects)""").rowcount
    decision_updates = db.execute("""UPDATE manual_event_resolutions SET target_animal_id=(
        SELECT canonical_id FROM animal_identity_redirects r WHERE r.alias_id=manual_event_resolutions.target_animal_id)
        WHERE target_animal_id IN (SELECT alias_id FROM animal_identity_redirects)""").rowcount
    correction_updates = 0
    for row in db.execute("""SELECT c.* FROM animal_field_corrections c
        JOIN animal_identity_redirects r ON r.alias_id=c.animal_id""").fetchall():
        target = canonical_id(db, row["animal_id"])
        current = db.execute("SELECT updated_at FROM animal_field_corrections WHERE animal_id=? AND field=?", (target, row["field"])).fetchone()
        if current is None or current[0] < row["updated_at"]:
            db.execute("""INSERT INTO animal_field_corrections VALUES(?,?,?,?,?,?)
                ON CONFLICT(animal_id,field) DO UPDATE SET value=excluded.value,
                updated_at=excluded.updated_at,updated_by=excluded.updated_by,note=excluded.note""",
                (target, row["field"], row["value"], row["updated_at"], row["updated_by"], row["note"]))
            correction_updates += 1
    result = {"createdRedirects": created, "manualEventsTransferred": manual_updates,
              "decisionsTransferred": decision_updates, "correctionsCopied": correction_updates,
              "contradictoryIdentityIds": blocked}
    if created or manual_updates or decision_updates or correction_updates:
        db.execute("""INSERT INTO audit_log(username,action,entity,details_json,created_at)
            VALUES('system','reconcile_legacy_identities','animal',?,?)""",
            (json.dumps(result, ensure_ascii=False), now))
    return result
