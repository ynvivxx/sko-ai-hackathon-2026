import json
import re
import uuid
from datetime import datetime
from pathlib import Path

from openpyxl import load_workbook

from db import connect


SHEETS = {
    "Реестр": "registry",
    "Осеменения": "insemination",
    "Отёлы": "calving",
    "Контрольные дойки": "milk_test",
    "Ветжурнал": "treatment",
    "Ветмероприятия": "vet_activity",
    "Перемещения": "movement",
    "Выбытие": "exit",
    "Быки": "bull",
}


def clean(value):
    if value is None:
        return None
    if isinstance(value, str):
        value = value.strip()
        return value or None
    return value


def text(value):
    value = clean(value)
    return None if value is None else str(value)


def normalize_key(value):
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, int):
        return str(value)
    value = text(value)
    if value is None:
        return None
    return re.sub(r"[\s\-_/]+", "", value).upper()


def normalize_date(value):
    raw = text(value)
    if raw is None:
        return None, None, None

    if hasattr(value, "strftime"):
        return value.strftime("%Y-%m-%d"), raw, "normalized"

    for fmt in ("%d.%m.%Y", "%d/%m/%Y", "%Y-%m-%d", "%d.%m.%y", "%d/%m/%y"):
        try:
            parsed = datetime.strptime(raw, fmt)
            return parsed.strftime("%Y-%m-%d"), raw, "normalized"
        except ValueError:
            pass
    return None, raw, "invalid"


def normalize_number(value):
    raw = text(value)
    if raw is None:
        return None, None, None
    if isinstance(value, (int, float)):
        return float(value), raw, "normalized"
    normalized = raw.replace(" ", "").replace(",", ".")
    if re.fullmatch(r"[+-]?\d+(?:\.\d+)?", normalized):
        return float(normalized), raw, "normalized"
    return None, raw, "invalid"


def table_rows(ws):
    rows = ws.iter_rows(values_only=True)
    headers = [text(value) for value in next(rows)]
    for source_row, values in enumerate(rows, start=2):
        yield source_row, dict(zip(headers, values))


def first(mapping, *names):
    for name in names:
        if name in mapping:
            return clean(mapping[name])
    return None


def add_problem(db, import_id, animal_id, code, severity, title, message,
                source_sheet=None, source_row=None, details=None):
    problem_id = f"{code.lower()}-{uuid.uuid4().hex[:12]}"
    db.execute(
        """INSERT INTO problems
           (id, import_id, animal_id, code, severity, title, message,
            source_sheet, source_row, details_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (problem_id, import_id, animal_id, code, severity, title, message,
         source_sheet, source_row,
         json.dumps(details or {}, ensure_ascii=False, default=str)),
    )


def resolve_animal(db, import_id, value, inventory_hint=None, inj_hint=None):
    raw = text(value)
    inventory_hint = normalize_key(inventory_hint)
    inj_hint = normalize_key(inj_hint)

    if inj_hint:
        rows = db.execute(
            "SELECT id FROM animals WHERE import_id=? AND inj=?",
            (import_id, inj_hint),
        ).fetchall()
        if len(rows) == 1:
            return rows[0]["id"], "resolved", "inj"

    if inventory_hint:
        rows = db.execute(
            "SELECT id FROM animals WHERE import_id=? AND inventory_number=?",
            (import_id, inventory_hint),
        ).fetchall()
        if len(rows) == 1:
            return rows[0]["id"], "resolved", "inventory_number"

    name_hint = text(raw)
    if name_hint:
        match = re.match(r"^(\d+)\s+(.+)$", name_hint)
        if match:
            inv_hint = normalize_key(match.group(1))
            name_hint = match.group(2).strip()
            if inv_hint:
                rows = db.execute(
                    "SELECT id FROM animals WHERE import_id=? AND inventory_number=?",
                    (import_id, inv_hint),
                ).fetchall()
                if len(rows) == 1:
                    return rows[0]["id"], "resolved", "inventory_name"

        aliases = db.execute(
            "SELECT DISTINCT animal_id FROM animal_aliases "
            "WHERE alias_type='name' AND upper(alias_value)=?",
            (name_hint.upper(),),
        ).fetchall()
        if len(aliases) == 1:
            return aliases[0]["animal_id"], "resolved", "name"
        if len(aliases) > 1:
            return None, "ambiguous", "name"

    return None, "unresolved", "none"


def import_workbook(path: Path):
    import_id = f"imp_{uuid.uuid4().hex[:12]}"
    imported_at = datetime.now().astimezone().isoformat()
    wb = load_workbook(path, read_only=True, data_only=True)

    with connect() as db:
        db.execute(
            "INSERT INTO imports (id,file_name,status,imported_at,counts_json,problems_json) "
            "VALUES (?, ?, 'processing', ?, '{}', '{}')",
            (import_id, path.name, imported_at),
        )

        counts = {
            "sourceAnimals": 0,
            "normalizedAnimals": 0,
            "sourceEvents": 0,
            "normalizedEvents": 0,
            "invalidEvents": 0,
            "ambiguousLinks": 0,
            "unresolvedLinks": 0,
            "possibleDuplicates": 0,
        }
        missing = {}

        for sheet_name in SHEETS:
            if sheet_name not in wb.sheetnames:
                missing[sheet_name] = "SHEET_NOT_FOUND"
                continue
            ws = wb[sheet_name]
            for source_row, values in table_rows(ws):
                db.execute(
                    "INSERT INTO staging_rows "
                    "(import_id,sheet_name,source_row,values_json) VALUES (?,?,?,?)",
                    (import_id, sheet_name, source_row,
                     json.dumps(values, ensure_ascii=False, default=str)),
                )

        registry = wb["Реестр"] if "Реестр" in wb.sheetnames else None
        if registry is not None:
            for source_row, values in table_rows(registry):
                inventory = normalize_key(first(values, "Инв. №"))
                inj = normalize_key(first(values, "ИНЖ"))
                name = text(first(values, "Кличка"))
                missing_fields = []
                if inventory is None:
                    missing_fields.append("INVENTORY_NUMBER")
                if inj is None:
                    missing_fields.append("INJ")
                if text(first(values, "Мать")) is None:
                    missing_fields.append("MOTHER")
                if text(first(values, "Отец")) is None:
                    missing_fields.append("FATHER")
                if text(first(values, "Группа")) is None:
                    missing_fields.append("GROUP")

                animal_id = str(uuid.uuid4())
                counts["sourceAnimals"] += 1
                db.execute(
                    """INSERT INTO animals
                       (id,import_id,inventory_number,inj,name,sex,breed,birth_date,
                        mother,father,origin,status,current_group,missing_json)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        animal_id, import_id, inventory, inj, name,
                        text(first(values, "Пол")),
                        text(first(values, "Порода")),
                        normalize_date(first(values, "Дата рождения"))[0],
                        text(first(values, "Мать")),
                        text(first(values, "Отец")),
                        text(first(values, "Происхождение")),
                        text(first(values, "Статус")),
                        text(first(values, "Группа")),
                        json.dumps(missing_fields, ensure_ascii=False),
                    ),
                )
                counts["normalizedAnimals"] += 1
                if inventory:
                    db.execute(
                        "INSERT INTO animal_aliases (animal_id,alias_type,alias_value) "
                        "VALUES (?, 'inventory', ?)",
                        (animal_id, inventory),
                    )
                if inj:
                    db.execute(
                        "INSERT INTO animal_aliases (animal_id,alias_type,alias_value) "
                        "VALUES (?, 'inj', ?)",
                        (animal_id, inj),
                    )
                if name:
                    db.execute(
                        "INSERT INTO animal_aliases (animal_id,alias_type,alias_value) "
                        "VALUES (?, 'name', ?)",
                        (animal_id, name),
                    )

                for code in missing_fields:
                    add_problem(
                        db, import_id, animal_id, code, "warning",
                        "Неполные данные животного",
                        f"Поле {code} отсутствует в реестре",
                        "Реестр", source_row,
                        {"missingField": code, "sourceValues": values},
                    )

        event_specs = {
            "Осеменения": ("insemination", "Дата", "Инв. №", "Бык"),
            "Отёлы": ("calving", "Дата отёла", "Инв. № коровы", None),
            "Контрольные дойки": ("milk_test", "Test date", "Animal ID", None),
            "Ветжурнал": ("treatment", "Дата", "Животное", "Диагноз"),
            "Ветмероприятия": ("vet_activity", "Дата", "ИНЖ", "Мероприятие"),
            "Перемещения": ("movement", "Дата", "Инв. №", "Куда"),
            "Выбытие": ("exit", "Дата", "Инв. №", "Вид выбытия"),
        }

        for sheet_name, (event_type, date_col, animal_col, primary_col) in event_specs.items():
            if sheet_name not in wb.sheetnames:
                continue
            ws = wb[sheet_name]
            for source_row, values in table_rows(ws):
                counts["sourceEvents"] += 1
                raw_ref = text(first(values, animal_col))
                animal_id, resolution, method = resolve_animal(
                    db,
                    import_id,
                    raw_ref,
                    inventory_hint=raw_ref if sheet_name != "Ветжурнал" else None,
                    inj_hint=raw_ref if sheet_name == "Ветмероприятия" else None,
                )
                normalized_date, raw_date, date_status = normalize_date(
                    first(values, date_col)
                )
                if date_status == "invalid":
                    counts["invalidEvents"] += 1
                    add_problem(
                        db, import_id, animal_id, "INVALID_DATE", "warning",
                        "Дата не распознана",
                        "Исходная дата не соответствует поддерживаемому формату",
                        sheet_name, source_row,
                        {"rawDate": raw_date},
                    )

                if resolution == "ambiguous":
                    counts["ambiguousLinks"] += 1
                    add_problem(
                        db, import_id, animal_id, "AMBIGUOUS_NAME", "warning",
                        "Кличка не определяет животное однозначно",
                        "Запись привязана к нескольким животным по имени",
                        sheet_name, source_row,
                        {"rawReference": raw_ref, "method": method},
                    )
                if resolution == "unresolved":
                    counts["unresolvedLinks"] += 1
                    add_problem(
                        db, import_id, animal_id, "UNRESOLVED_REFERENCE", "warning",
                        "Не удалось сопоставить запись с животным",
                        "Ссылка на животное требует ручной проверки",
                        sheet_name, source_row,
                        {"rawReference": raw_ref, "method": method},
                    )

                db.execute(
                    """INSERT INTO events
                       (import_id,animal_id,type,event_date,raw_date,data_json,
                        source_sheet,source_row,source,resolution_status)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'excel', ?)""",
                    (
                        import_id, animal_id, event_type, normalized_date, raw_date,
                        json.dumps(values, ensure_ascii=False, default=str),
                        sheet_name, source_row, resolution,
                    ),
                )
                if resolution == "resolved":
                    counts["normalizedEvents"] += 1

        # Simple, explainable cross-record checks
        for row in db.execute(
            "SELECT a.id, a.inventory_number "
            "FROM animals a WHERE a.import_id=?",
            (import_id,),
        ):
            animal_id = row["id"]
            inseminations = db.execute(
                "SELECT 1 FROM events WHERE animal_id=? AND type='insemination' LIMIT 1",
                (animal_id,),
            ).fetchone()
            calving = db.execute(
                "SELECT 1 FROM events WHERE animal_id=? AND type='calving' LIMIT 1",
                (animal_id,),
            ).fetchone()
            if inseminations and not calving:
                add_problem(
                    db, import_id, animal_id,
                    "INSEMINATION_WITHOUT_CALVING", "info",
                    "Есть осеменение без отёла",
                    "В исходных данных для животного есть осеменение, но не найден отёл",
                    details={"rule": "insemination_without_calving"},
                )

        db.execute(
            "UPDATE imports SET status='completed', counts_json=?, problems_json=? WHERE id=?",
            (
                json.dumps(counts, ensure_ascii=False),
                json.dumps(missing, ensure_ascii=False),
                import_id,
            ),
        )
    return import_id
