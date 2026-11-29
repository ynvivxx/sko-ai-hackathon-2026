"""
state.py — Cattle state and herd status recalculation logic.

Computes the dynamic state of an animal taking into account:
1. Base registry snapshot (status, current_group, import date)
2. Cutoff date (as_of): future events (> as_of) do NOT determine current state
3. Undated events (event_date is NULL): shown separately, do NOT determine state
4. Confirmed movement events within active import/manual scope
5. Confirmed exit events within active import/manual scope
6. Contradictions (events occurring after confirmed exit, status conflicts)
"""

import json
from datetime import datetime, timezone, timedelta
from importer import classify_status
from passport_fields import corrected_snapshot
from farm_time import cutoff_date as resolve_cutoff, FARM_TIMEZONE


def compute_animal_state(
    db,
    animal_id: str,
    base_snapshot: dict | None = None,
    as_of: str | None = None,
    import_id: str | None = None,
    event_rows=None,
    correction_rows=None,
) -> dict:
    """
    Compute current state of an animal up to `as_of` date.

    Parameters:
    - animal_id: UUID of the animal
    - base_snapshot: registry snapshot dict (from animal_snapshots)
    - as_of: ISO cutoff date (YYYY-MM-DD). If None, defaults to the farm's UTC+5 date.
    - import_id: optional scope of import. If provided, considers events from this import + manual events.
    """
    contradictions = []
    farm_timezone = FARM_TIMEZONE
    cutoff_date = resolve_cutoff(as_of)

    # 1. Base values from registry snapshot if present
    base_snapshot = corrected_snapshot(db, animal_id, base_snapshot, as_of=cutoff_date, correction_rows=correction_rows)

    # Exclude animals whose confirmed birth date is strictly after the cutoff.
    # An animal cannot be in the herd before it was born.
    birth_date = base_snapshot.get("birth_date") if base_snapshot else None
    if birth_date and birth_date > cutoff_date:
        return {
            "status": "Не родилась",
            "statusCategory": "unknown",
            "currentGroup": None,
            "asOfDate": cutoff_date,
            "lastMovement": None,
            "exitDetails": None,
            "undatedEventsCount": 0,
            "futureEventsCount": 0,
            "contradictions": [
                f"Дата рождения ({birth_date}) позже даты среза ({cutoff_date}): "
                "животное не могло находиться в стаде на указанную дату."
            ],
            "excludedByBirthDate": True,
        }
    base_group = base_snapshot.get("current_group") if base_snapshot else "Не указана"
    raw_status = base_snapshot.get("status") if base_snapshot else "Не указан"
    # Registry status/group have no effective date in the case workbook. An
    # ingestion timestamp is not a historical fact: do not project these values
    # backwards before the day this snapshot was received.
    observed_at = base_snapshot.get('_registry_observed_at') if base_snapshot else None
    iid = (base_snapshot or {}).get('import_id') or import_id
    if observed_at is None and iid:
        imported = db.execute('SELECT imported_at FROM imports WHERE id=?',(iid,)).fetchone()
        observed_at = imported['imported_at'] if imported else None
    observed_day = None
    if observed_at:
        try:
            observed = datetime.fromisoformat(observed_at)
            if observed.tzinfo is None:
                observed = observed.replace(tzinfo=timezone.utc)
            observed_day = observed.astimezone(farm_timezone).date().isoformat()
        except (ValueError, TypeError):
            pass
    registry_applicable = cutoff_date >= (observed_day or resolve_cutoff())
    if not registry_applicable:
        raw_status = 'Нет данных на эту дату'
        if not (base_snapshot or {}).get('_group_corrected_at'):
            base_group = 'Нет данных на эту дату'
    base_category = classify_status(raw_status)

    # 2. Query dated, confirmed events up to cutoff_date
    sql = """
        SELECT type, event_date, data_json, source, import_id, created_at
        FROM events
        WHERE animal_id=?
          AND resolution_status='resolved' AND record_status='active'
          AND event_date IS NOT NULL
          AND event_date != ''
          AND event_date <= ?
    """
    params = [animal_id, cutoff_date]
    if import_id:
        sql += " AND (import_id=? OR source='manual')"
        params.append(import_id)

    sql += " ORDER BY event_date ASC, id ASC"
    events = db.execute(sql, params).fetchall() if event_rows is None else sorted(
        [ev for ev in event_rows if ev['event_date'] and ev['event_date'] <= cutoff_date],
        key=lambda ev: (ev['event_date'], ev['id']))

    computed_group = base_group or "Не указана"
    last_movement = None
    exit_details = None

    for ev in events:
        ev_type = ev["type"]
        ev_date = ev["event_date"]
        data = json.loads(ev["data_json"] or "{}")

        if ev_type == "movement":
            corrected_at = base_snapshot.get("_group_corrected_at") if base_snapshot else None
            if corrected_at:
                correction_date = datetime.fromisoformat(corrected_at).astimezone(farm_timezone).date().isoformat()
                if ev_date < correction_date or (ev_date == correction_date and (ev["created_at"] or "") <= corrected_at):
                    continue
            to_grp = (
                data.get("Куда")
                or data.get("to_group")
                or data.get("toGroup")
                or data.get("destination")
                or data.get("to")
            )
            from_grp = (
                data.get("Откуда")
                or data.get("from_group")
                or data.get("fromGroup")
                or data.get("from")
            )
            if to_grp and str(to_grp).strip():
                computed_group = str(to_grp).strip()
                last_movement = {
                    "date": ev_date,
                    "fromGroup": from_grp,
                    "toGroup": computed_group,
                    "source": ev["source"],
                }

        elif ev_type == "exit":
            exit_type = (
                data.get("Вид выбытия")
                or data.get("exit_type")
                or data.get("exitType")
            )
            reason = data.get("Причина") or data.get("reason")
            exit_details = {
                "date": ev_date,
                "exitType": exit_type,
                "reason": reason,
                "source": ev["source"],
            }

    # 3. Determine status and category
    if exit_details:
        computed_status = f"Выбытие ({exit_details.get('exitType') or 'выбыла'})"
        computed_category = "exited"
    elif base_category == "exited":
        computed_status = raw_status
        computed_category = "exited"
    elif base_category == "active":
        computed_status = raw_status
        computed_category = "active"
    elif last_movement:
        computed_status = 'В стаде (по перемещению)'
        computed_category = 'active'
    else:
        computed_status = raw_status or "Не указан"
        computed_category = "unknown"

    # 4. Check for future events (> cutoff_date) and undated events
    future_sql = """
        SELECT COUNT(*) FROM events
        WHERE animal_id=? AND resolution_status='resolved' AND record_status='active'
          AND event_date > ?
    """
    future_params = [animal_id, cutoff_date]
    if import_id:
        future_sql += " AND (import_id=? OR source='manual')"
        future_params.append(import_id)
    future_count = db.execute(future_sql, future_params).fetchone()[0] if event_rows is None else sum(
        bool(ev['event_date'] and ev['event_date'] > cutoff_date) for ev in event_rows)

    undated_sql = """
        SELECT COUNT(*) FROM events
        WHERE animal_id=? AND resolution_status='resolved' AND record_status='active'
          AND (event_date IS NULL OR event_date = '')
    """
    undated_params = [animal_id]
    if import_id:
        undated_sql += " AND (import_id=? OR source='manual')"
        undated_params.append(import_id)
    undated_count = db.execute(undated_sql, undated_params).fetchone()[0] if event_rows is None else sum(
        not ev['event_date'] for ev in event_rows)

    if future_count > 0:
        contradictions.append(
            f"Имеются будущие события ({future_count}) после даты среза {cutoff_date}"
        )

    # 5. Check for contradictions: events after exit
    if exit_details and exit_details.get("date"):
        exit_dt = exit_details["date"]
        for ev in events:
            if ev["type"] != "exit" and ev["event_date"] and ev["event_date"] > exit_dt:
                contradictions.append(
                    f"Событие «{ev['type']}» от {ev['event_date']} зафиксировано ПОСЛЕ выбытия ({exit_dt})"
                )

    return {
        "status": computed_status,
        "statusCategory": computed_category,
        "currentGroup": computed_group,
        "asOfDate": cutoff_date,
        "lastMovement": last_movement,
        "exitDetails": exit_details,
        "undatedEventsCount": undated_count,
        "futureEventsCount": future_count,
        "contradictions": contradictions,
        'registryStateApplicable': registry_applicable,
        'registryImportedOn': observed_day,
        'historicalNote': None if registry_applicable else (
            'Статус и группа реестра не датированы и не перенесены в прошлое. '
            'Состояние рассчитано по датированным перемещениям и выбытию; '
            'при отсутствии основания показано «Нет данных на эту дату».'),
    }
