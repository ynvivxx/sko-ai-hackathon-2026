"""Manual passport corrections overlay imports; original source rows stay intact."""
import json
import hashlib
from datetime import datetime, timezone, timedelta
from farm_time import cutoff_date, FARM_TIMEZONE

FIELDS = {"name", "breed", "birth_date", "mother", "father", "current_group", "inventory_number", "sex"}
MISSING_FIELDS = {"inventory_number": "INVENTORY_NUMBER", "inj": "INJ",
                  "mother": "MOTHER", "father": "FATHER", "current_group": "GROUP"}


def field_version(snapshot):
    return hashlib.sha256(json.dumps(snapshot,sort_keys=True,ensure_ascii=False,default=str).encode()).hexdigest()


def corrected_snapshot(db, animal_id, snapshot, as_of=None, correction_rows=None):
    if snapshot is None:
        return None
    as_of = cutoff_date(as_of)
    result = dict(snapshot)
    corrections = correction_rows if correction_rows is not None else db.execute(
        "SELECT field, value, updated_at, updated_by, note FROM animal_field_corrections WHERE animal_id=?",
        (animal_id,),
    ).fetchall()
    conflicts = json.loads(result.get("conflicts_json") or "{}")
    applied = []
    source_labels = {"name": "Кличка", "breed": "Порода", "birth_date": "Дата рождения",
                     "mother": "Мать", "father": "Отец", "current_group": "Группа",
                     "inventory_number": "Инвентарный номер", "sex": "Пол"}
    for correction in corrections:
        effective_date = datetime.fromisoformat(correction["updated_at"]).astimezone(FARM_TIMEZONE).date().isoformat()
        if as_of and effective_date > as_of:
            continue
        applied.append(dict(correction))
        result[correction["field"]] = correction["value"]
        conflicts.pop(correction["field"], None)
        conflicts.pop(source_labels.get(correction["field"], ""), None)
        if correction["field"] == "current_group":
            result["_group_corrected_at"] = correction["updated_at"]
    result["conflicts_json"] = json.dumps(conflicts, ensure_ascii=False)
    result["missing_json"] = json.dumps([code for field, code in MISSING_FIELDS.items() if not result.get(field)])
    result["corrections"] = applied
    return result
