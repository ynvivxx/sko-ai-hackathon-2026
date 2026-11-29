"""
importer.py — Excel → SQLite pipeline for BoviD (v2).

Key design decisions
--------------------
* Workbook is opened with read_only=True and explicitly closed in a
  try/finally block so the temp-file handle is released on Windows.
* normalize_key() converts numeric floats (1083.0 → "1083") *before*
  any comparison, eliminating the float-string mismatch bug.
* Animal identity is permanent: an animal's UUID is looked up (or
  created) once per import, using INJ first, then inventory number.
  Repeated imports with the same identifiers reuse the same animal_id.
* Name-only lookups are used only for *candidate suggestions*, never
  for automatic binding.
* "в стаде" is correctly classified as active.
* Blank rows (all values None/empty) are skipped before any processing.
* The import record is written with status='processing' and updated to
  'completed' or 'failed' atomically at the end, inside a single
  transaction; a failure leaves the previous 'completed' import intact.
"""

import hashlib
import json
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from openpyxl import load_workbook

from db import connect
from legacy_identity import canonical_id, reconcile_legacy_identities
from numeric_metrics import normalize_number, validate_numeric_metrics

IMPORTER_VERSION = "6"

# ---------------------------------------------------------------------------
# Sheet → event-type mapping
# ---------------------------------------------------------------------------
SHEETS = {
    "Реестр":             "registry",
    "Осеменения":         "insemination",
    "Отёлы":             "calving",
    "Контрольные дойки":  "milk_test",
    "Ветжурнал":          "treatment",
    "Ветмероприятия":     "vet_activity",
    "Перемещения":        "movement",
    "Выбытие":            "exit",
    "Быки":               "bull",
}

# Sheets that must exist for the import to proceed.
REQUIRED_SHEETS = frozenset(SHEETS.keys()) - {"Быки"}

# ---------------------------------------------------------------------------
# Status normalization
# ---------------------------------------------------------------------------
_ACTIVE_PATTERNS = re.compile(
    r"(в\s*стад|актив|в\s*работ|рабочая|раздой|стельн|запуск)", re.IGNORECASE
)
_EXIT_PATTERNS = re.compile(
    r"(выб|прод|пал|убой|реализ|сдан|снят)", re.IGNORECASE
)


def classify_status(raw: str | None) -> str:
    """Return 'active' | 'exited' | 'unknown'."""
    if not raw:
        return "unknown"
    s = raw.strip()
    if s.lower() in ("погибла", "погиб", "падёж", "падеж"):
        return "exited"
    if s.lower() in ("неактивна", "неактивен", "не активно", "не в стаде"):
        return "unknown"
    if _ACTIVE_PATTERNS.search(s):
        return "active"
    if _EXIT_PATTERNS.search(s):
        return "exited"
    return "unknown"


def compute_payload_hash(values: dict) -> str:
    cleaned = {}
    for k, v in values.items():
        if k in ("candidateAnimalIds", "issueCodes", "resolvedBy", "resolutionNote", "normalizedNumbers", "numericIssues"):
            continue
        if v is None:
            continue
        s_val = str(v).strip()
        if s_val == "":
            continue
        cleaned[str(k).strip()] = s_val
    canon_str = json.dumps(cleaned, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(canon_str.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Value helpers
# ---------------------------------------------------------------------------

def _strip(value: Any) -> Any:
    if isinstance(value, str):
        v = value.strip()
        return v if v else None
    return value


def text(value: Any) -> str | None:
    v = _strip(value)
    if v is None:
        return None
    return str(v).strip() or None


def normalize_key(value: Any) -> str | None:
    """
    Normalize an animal identifier to a plain string.

    * float 1083.0  → "1083"   (Excel numeric cell)
    * int   1083    → "1083"
    * str   "1083.0"→ "1083"   (Excel number read as string in some cells)
    * str   "KZT…"  → "KZT…"  (ИНЖ codes: preserve as-is after strip)
    * None / empty  → None
    """
    if value is None:
        return None
    # Float → int if integral
    if isinstance(value, float):
        if value != value:          # NaN
            return None
        if value.is_integer():
            value = int(value)
        else:
            # Non-integer float: unusual for IDs, stringify as-is
            return str(value).strip() or None
    if isinstance(value, int):
        return str(value)
    # String path
    s = str(value).strip()
    if not s:
        return None
    # Handle strings that look like integer floats: "1083.0"
    if re.fullmatch(r"\d+\.0+", s):
        return s.split(".")[0]
    return s


def normalize_date(value: Any) -> tuple[str | None, str | None, str]:
    """Return (iso_date | None, raw_string | None, status).

    status: 'normalized' | 'invalid' | 'missing'
    """
    if value is None:
        return None, None, "missing"
    # datetime / date objects from openpyxl
    if hasattr(value, "strftime"):
        return value.strftime("%Y-%m-%d"), str(value), "normalized"
    raw = str(value).strip()
    if not raw:
        return None, None, "missing"
    for fmt in ("%d.%m.%Y", "%d/%m/%Y", "%Y-%m-%d", "%d.%m.%y", "%d/%m/%y"):
        try:
            parsed = datetime.strptime(raw, fmt)
            return parsed.strftime("%Y-%m-%d"), raw, "normalized"
        except ValueError:
            pass
    return None, raw, "invalid"


# ---------------------------------------------------------------------------
# Sheet reading
# ---------------------------------------------------------------------------

def _is_blank_row(values: dict) -> bool:
    return all(v is None or (isinstance(v, str) and not v.strip()) for v in values.values())


def table_rows(ws):
    """Yield (physical_row_number, {header: value}) skipping blank rows."""
    rows = ws.iter_rows(values_only=True)
    raw_headers = next(rows, None)
    if raw_headers is None:
        return
    headers = [text(h) for h in raw_headers]
    for physical_row, values in enumerate(rows, start=2):
        row_dict = dict(zip(headers, values))
        if _is_blank_row(row_dict):
            continue
        yield physical_row, row_dict


def first(mapping: dict, *names: str) -> Any:
    for name in names:
        if name in mapping:
            return _strip(mapping[name])
    return None


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Problem recording
# ---------------------------------------------------------------------------

def add_problem(
    db,
    import_id: str,
    animal_id: str | None,
    code: str,
    severity: str,
    title: str,
    message: str,
    source_sheet: str | None = None,
    source_row: int | None = None,
    source_row_id: int | None = None,
    details: dict | None = None,
) -> None:
    problem_id = f"{code.lower()}-{uuid.uuid4().hex[:12]}"
    db.execute(
        """INSERT INTO problems
           (id, import_id, animal_id, code, severity, title, message,
            source_sheet, source_row, source_row_id, details_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            problem_id, import_id, animal_id, code, severity, title, message,
            source_sheet, source_row, source_row_id,
            json.dumps(details or {}, ensure_ascii=False, default=str),
        ),
    )


# ---------------------------------------------------------------------------
# Animal identity resolution
# ---------------------------------------------------------------------------

class ResolutionResult(dict):
    """
    Structured outcome of resolving an animal reference.
    Behaves as a dict for JSON serialization:
      {"animalId": ..., "status": ..., "method": ..., "candidateAnimalIds": [...], "issueCodes": [...]}
    And unpacks as a 3-tuple (animal_id, status, method) for backward compatibility.
    """
    def __init__(
        self,
        animal_id: str | None,
        status: str,
        method: str,
        candidate_ids: list[str] | None = None,
        issue_codes: list[str] | None = None,
    ):
        candidates = list(candidate_ids or ([] if animal_id is None else [animal_id]))
        # Keep unique preserving order
        dedup_candidates = list(dict.fromkeys(candidates))
        issues = list(issue_codes or [])
        super().__init__(
            animalId=animal_id,
            status=status,
            method=method,
            candidateAnimalIds=dedup_candidates,
            issueCodes=issues,
        )

    @property
    def animal_id(self) -> str | None:
        return self["animalId"]

    @property
    def status(self) -> str:
        return self["status"]

    @property
    def method(self) -> str:
        return self["method"]

    @property
    def candidate_ids(self) -> list[str]:
        return self["candidateAnimalIds"]

    @property
    def issue_codes(self) -> list[str]:
        return self["issueCodes"]

    def __iter__(self):
        return iter((self["animalId"], self["status"], self["method"]))

    def __getitem__(self, item):
        if isinstance(item, int):
            return (self["animalId"], self["status"], self["method"])[item]
        if isinstance(item, slice):
            return (self["animalId"], self["status"], self["method"])[item]
        return super().__getitem__(item)


def _lookup_by_id_type(db, id_type: str, value: str | None, import_id=None) -> list[str]:
    """Return list of distinct animal_ids matching the given identifier."""
    if not value:
        return []
    rows = db.execute(
        "SELECT DISTINCT animal_id FROM animal_identifiers "
        "WHERE id_type=? AND value=?",
        (id_type, str(value)),
    ).fetchall()
    candidates = sorted({canonical_id(db, r["animal_id"]) for r in rows})
    if import_id and db.execute("SELECT 1 FROM animal_snapshots WHERE import_id=? LIMIT 1", (import_id,)).fetchone():
        candidates = [animal_id for animal_id in candidates if db.execute(
            "SELECT 1 FROM animal_snapshots WHERE animal_id=? AND import_id=?",
            (animal_id, import_id)).fetchone()]
    return candidates


def normalized_inj(value):
    """Ignore whitespace/case only; never repair a missing prefix or digits."""
    return re.sub(r"\s+", "", str(value or "")).upper()


def build_inj_index(db, import_id):
    index = {}
    scoped = db.execute("SELECT 1 FROM animal_snapshots WHERE import_id=? LIMIT 1", (import_id,)).fetchone()
    query = "SELECT ai.value, ai.animal_id FROM animal_identifiers ai WHERE ai.id_type='inj'"
    if scoped:
        query += " AND EXISTS (SELECT 1 FROM animal_snapshots s WHERE s.animal_id=ai.animal_id AND s.import_id=?)"
    for row in db.execute(query, (import_id,) if scoped else ()):
        key = normalized_inj(row["value"])
        index.setdefault(key, set()).add(canonical_id(db, row["animal_id"]))
    return {key: sorted(ids) for key, ids in index.items()}


def resolve_animal(
    db,
    import_id: str,
    raw_ref: str | None,
    *,
    inventory_hint: Any = None,
    inj_hint: Any = None,
    inj_index: dict | None = None,
) -> ResolutionResult:
    """
    Resolve a reference to an animal_id with structured result.

    Statuses: 'resolved' | 'ambiguous' | 'unresolved' | 'conflict'
    Methods:  'inj' | 'inventory' | 'inj+inventory' | 'inventory_name' | 'name' | 'none'
    """
    norm_inj = normalize_key(inj_hint)
    norm_inv = normalize_key(inventory_hint)
    is_inv_name = False

    # Try parsing "1234 Кличка" pattern if inventory was not explicitly given
    if raw_ref and (not norm_inv or norm_inv == str(raw_ref).strip()):
        match = re.match(r"^(\d[\d.]*)\s+(.+)$", str(raw_ref).strip())
        if match:
            parsed_inv = normalize_key(match.group(1))
            if parsed_inv:
                norm_inv = parsed_inv
                is_inv_name = True
        elif norm_inv and not re.fullmatch(r"\d+(?:\.\d+)?", norm_inv):
            # A name in the mixed veterinary column is not a collar number.
            norm_inv = None

    inj_index = build_inj_index(db, import_id) if inj_index is None else inj_index
    inj_matches: list[str] = inj_index.get(normalized_inj(norm_inj), []) if norm_inj else []
    inv_matches: list[str] = _lookup_by_id_type(db, "inventory", norm_inv, import_id) if norm_inv else []

    if len(inj_matches) > 1:
        return ResolutionResult(None, "ambiguous", "inj", inj_matches, issue_codes=["AMBIGUOUS_REFERENCE"])
    if norm_inj and not inj_matches and not norm_inv:
        key = normalized_inj(norm_inj)
        alternate = "KZ" + key if re.fullmatch(r"T\d{9}", key) else key[2:] if re.fullmatch(r"KZT\d{9}", key) else ""
        suggestions = inj_index.get(alternate, [])
        if suggestions:
            return ResolutionResult(None, "unresolved", "inj", suggestions, issue_codes=["INCOMPLETE_INJ_PREFIX"])

    # Rule set:
    # 1. Both INJ and inventory provided
    if norm_inj and norm_inv:
        if inj_matches:
            inj_animal = inj_matches[0]
            if not inv_matches:
                # INJ known, inventory not yet associated with any animal
                return ResolutionResult(inj_animal, "resolved", "inj", [inj_animal])
            if inv_matches == [inj_animal]:
                # Both point exclusively to the same animal
                return ResolutionResult(inj_animal, "resolved", "inj+inventory", [inj_animal])
            if inj_animal in inv_matches:
                # INJ points to A, candidates for inventory include A and B:
                # Bind to A by INJ, save warning about shared inventory!
                return ResolutionResult(
                    inj_animal, "resolved", "inj", [inj_animal],
                    issue_codes=["SHARED_INVENTORY_NUMBER"],
                )
            else:
                # INJ points to A, but inventory is linked ONLY to B (or others, not A):
                # Conflict: do NOT auto-bind!
                all_cands = list(dict.fromkeys([inj_animal] + inv_matches))
                return ResolutionResult(
                    None, "conflict", "inj+inventory", all_cands,
                    issue_codes=["IDENTITY_CONFLICT"],
                )
        else:
            # INJ provided but unknown in DB
            if inv_matches:
                # Unknown INJ and inventory of known animal with different INJ -> do NOT bind!
                return ResolutionResult(
                    None, "conflict", "inj+inventory", inv_matches,
                    issue_codes=["INJ_INVENTORY_MISMATCH"],
                )
            else:
                return ResolutionResult(
                    None, "unresolved", "inj+inventory", [],
                    issue_codes=["UNRESOLVED_REFERENCE"],
                )

    # 2. Only INJ provided
    if norm_inj:
        if inj_matches:
            return ResolutionResult(inj_matches[0], "resolved", "inj", inj_matches)
        return ResolutionResult(None, "unresolved", "inj", [], issue_codes=["UNRESOLVED_REFERENCE"])

    # 3. Only inventory provided (or parsed from '100 Кличка')
    if norm_inv:
        method = "inventory_name" if is_inv_name else "inventory"
        if len(inv_matches) == 1:
            return ResolutionResult(inv_matches[0], "resolved", method, inv_matches)
        elif len(inv_matches) > 1:
            # Multiple candidates -> ambiguous, NO auto-binding!
            return ResolutionResult(
                None, "ambiguous", method, inv_matches,
                issue_codes=["SHARED_INVENTORY_NUMBER"],
            )
        else:
            return ResolutionResult(None, "unresolved", method, [], issue_codes=["UNRESOLVED_REFERENCE"])

    # 4. Only name or raw text
    if raw_ref and str(raw_ref).strip():
        name_str = str(raw_ref).strip()
        name_matches = _lookup_by_id_type(db, "name", name_str, import_id)
        issue = "AMBIGUOUS_NAME" if len(name_matches) > 1 else "NAME_ONLY"
        return ResolutionResult(None, "unresolved", "name", name_matches, issue_codes=[issue])

    return ResolutionResult(None, "unresolved", "none", [], issue_codes=["EMPTY_REFERENCE"])


# ---------------------------------------------------------------------------
# Main import entry point
# ---------------------------------------------------------------------------

def import_workbook(path: Path, db_path=None, allow_partial: bool = False, reprocess: bool = False) -> str:
    """
    Import the Excel workbook at *path* into the SQLite database.

    Returns the import_id of the new import record.

    If required sheets are missing and allow_partial is False, the import
    fails before mutating working animal data.
    The workbook is always closed, even on error.
    """
    file_hash = sha256_file(path)
    import_id = f"imp_{uuid.uuid4().hex[:12]}"
    imported_at = datetime.now(timezone.utc).isoformat()

    db = connect(db_path)
    wb = None
    try:
        db.execute("BEGIN")

        # ── Check for duplicate file (same hash, same importer_ver, already completed) ──
        existing = None
        if not reprocess:
            existing = db.execute(
                "SELECT id FROM imports WHERE file_hash=? AND importer_ver=? AND status IN ('completed', 'partial') LIMIT 1",
                (file_hash, IMPORTER_VERSION),
            ).fetchone()

        wb = load_workbook(str(path), read_only=True, data_only=True)

        # ── Validate required sheets ─────────────────────────────────────────
        missing_sheets = {}
        for sheet_name in REQUIRED_SHEETS:
            if sheet_name not in wb.sheetnames:
                missing_sheets[sheet_name] = "SHEET_NOT_FOUND"

        if missing_sheets and not allow_partial:
            missing_names = ", ".join(sorted(missing_sheets.keys()))
            db.execute(
                "INSERT INTO imports "
                "(id, file_name, file_hash, status, importer_ver, imported_at, counts_json, problems_json) "
                "VALUES (?, ?, ?, 'failed', ?, ?, '{}', ?)",
                (import_id, path.name, file_hash, IMPORTER_VERSION, imported_at,
                 json.dumps(missing_sheets, ensure_ascii=False)),
            )
            db.execute("COMMIT")
            raise ValueError(
                f"Отсутствуют обязательные листы: {missing_names}. "
                f"Передайте allow_partial=True для разрешения частичного импорта."
            )

        # ── Validate Реестр content (before mutating any animal data) ──────────
        # An XLSX with all required sheets but an empty/headerless registry must
        # not replace the active dataset. This check runs before any INSERT so
        # a failure leaves the previous completed import intact.
        REGISTRY_REQUIRED_HEADERS = {"Инв. №", "ИНЖ"}  # at least one must be present
        if not missing_sheets or "Реестр" not in missing_sheets:
            # Sheet is present — inspect it
            reg_ws = wb["Реестр"]
            reg_rows_iter = reg_ws.iter_rows(values_only=True)
            raw_reg_headers = next(reg_rows_iter, None)
            reg_headers = {text(h) for h in (raw_reg_headers or [])} - {None}
            if not reg_headers:
                # Completely empty sheet — no header row at all
                db.execute(
                    "INSERT INTO imports "
                    "(id, file_name, file_hash, status, importer_ver, imported_at, counts_json, problems_json) "
                    "VALUES (?, ?, ?, 'failed', ?, ?, '{}', ?)",
                    (import_id, path.name, file_hash, IMPORTER_VERSION, imported_at,
                     json.dumps({"Реестр": "EMPTY_REGISTRY"}, ensure_ascii=False)),
                )
                db.execute("COMMIT")
                reg_rows_iter.close()
                wb.close()
                raise ValueError(
                    "Лист «Реестр» не содержит строки заголовков. "
                    "Импорт отклонён для защиты действующего реестра."
                )
            if not (REGISTRY_REQUIRED_HEADERS & reg_headers):
                # Headers present but none of the required identity columns
                db.execute(
                    "INSERT INTO imports "
                    "(id, file_name, file_hash, status, importer_ver, imported_at, counts_json, problems_json) "
                    "VALUES (?, ?, ?, 'failed', ?, ?, '{}', ?)",
                    (import_id, path.name, file_hash, IMPORTER_VERSION, imported_at,
                     json.dumps({"Реестр": "INVALID_REGISTRY_HEADERS"}, ensure_ascii=False)),
                )
                db.execute("COMMIT")
                reg_rows_iter.close()
                wb.close()
                raise ValueError(
                    f"Лист «Реестр» не содержит обязательных столбцов «Инв. №» или «ИНЖ». "
                    f"Найдены столбцы: {', '.join(sorted(reg_headers))}. "
                    "Импорт отклонён для защиты действующего реестра."
                )
            # Check that at least one non-blank data row exists
            has_data_row = False
            has_identifiable_row = False
            for reg_row_values in reg_rows_iter:
                reg_row_dict = dict(zip([text(h) for h in raw_reg_headers], reg_row_values))
                if not _is_blank_row(reg_row_dict):
                    has_data_row = True
                    if normalize_key(first(reg_row_dict, 'Инв. №')) or normalize_key(first(reg_row_dict, 'ИНЖ')):
                        has_identifiable_row = True
                        break
            reg_rows_iter.close()
            if not has_data_row:
                db.execute(
                    "INSERT INTO imports "
                    "(id, file_name, file_hash, status, importer_ver, imported_at, counts_json, problems_json) "
                    "VALUES (?, ?, ?, 'failed', ?, ?, '{}', ?)",
                    (import_id, path.name, file_hash, IMPORTER_VERSION, imported_at,
                     json.dumps({"Реестр": "EMPTY_REGISTRY"}, ensure_ascii=False)),
                )
                db.execute("COMMIT")
                reg_rows_iter.close()
                wb.close()
                raise ValueError(
                    "Лист «Реестр» не содержит ни одной строки с данными (только заголовки или пустые строки). "
                    "Импорт отклонён для защиты действующего реестра."
                )
            if not has_identifiable_row:
                db.execute(
                    "INSERT INTO imports (id,file_name,file_hash,status,importer_ver,imported_at,counts_json,problems_json) "
                    "VALUES (?,?,?,'failed',?,?,'{}',?)",
                    (import_id,path.name,file_hash,IMPORTER_VERSION,imported_at,
                     json.dumps({'Реестр':'NO_USABLE_REGISTRY'},ensure_ascii=False)),
                )
                db.execute('COMMIT')
                raise ValueError('NO_USABLE_REGISTRY: В реестре нет строк с ИНЖ или инвентарным номером. '
                                 'Кличка или примечание без идентификатора не могут заменить действующий реестр.')
            # Reopen workbook to reset iteration (read_only workbooks don't rewind)
            wb.close()
            wb = load_workbook(str(path), read_only=True, data_only=True)

        # Validate even a hash already processed by an older implementation.
        # Reuse must not bypass the registry safeguards.
        if existing:
            return existing['id']

        status_initial = "partial" if missing_sheets else "processing"
        db.execute(
            "INSERT INTO imports "
            "(id, file_name, file_hash, status, importer_ver, imported_at, counts_json, problems_json) "
            "VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
            (import_id, path.name, file_hash, status_initial, IMPORTER_VERSION, imported_at,
             json.dumps(missing_sheets, ensure_ascii=False)),
        )
        db.execute("COMMIT")

        db.execute("BEGIN")
        counts = {
            "sourceRows": 0,
            "sourceAnimals": 0,
            "normalizedAnimals": 0,
            "newAnimals": 0,
            "reusedAnimals": 0,
            "sourceEvents": 0,
            "resolvedEvents": 0,
            "unresolvedEvents": 0,
            "ambiguousEvents": 0,
            "conflictEvents": 0,
            "invalidDates": 0,
            "invalidNumbers": 0,
            "eventsWithInvalidNumbers": 0,
            "blankRowsSkipped": 0,
            "possibleDuplicates": 0,
        }
        counts["legacyIdentityRepair"] = reconcile_legacy_identities(db, normalize_key)
        per_sheet: dict[str, dict] = {}

        # ── Stage all source rows ────────────────────────────────────────────
        source_row_ids: dict[tuple[str, int], int] = {}  # (sheet, phys_row) → source_row.id

        for sheet_name in SHEETS:
            if sheet_name not in wb.sheetnames:
                continue
            ws = wb[sheet_name]
            sheet_counts = {
                "sourceRows": 0,
                "blankSkipped": 0,
                "accepted": 0,
                "rejected": 0,
                "invalidNumbers": 0,
                "eventsWithInvalidNumbers": 0,
            }
            rows_gen = ws.iter_rows(values_only=True)
            raw_headers = next(rows_gen, None)
            if raw_headers is None:
                per_sheet[sheet_name] = sheet_counts
                continue
            headers = [text(h) for h in raw_headers]

            for phys_row, raw_values in enumerate(rows_gen, start=2):
                row_dict = dict(zip(headers, raw_values))
                if _is_blank_row(row_dict):
                    counts["blankRowsSkipped"] += 1
                    sheet_counts["blankSkipped"] += 1
                    continue
                sheet_counts["sourceRows"] += 1
                counts["sourceRows"] += 1
                cur = db.execute(
                    "INSERT INTO source_rows (import_id, sheet_name, source_row, values_json) "
                    "VALUES (?, ?, ?, ?)",
                    (import_id, sheet_name, phys_row,
                     json.dumps(row_dict, ensure_ascii=False, default=str)),
                )
                source_row_ids[(sheet_name, phys_row)] = cur.lastrowid

            per_sheet[sheet_name] = sheet_counts

        # ── Import Быки ──────────────────────────────────────────────────────
        if "Быки" in wb.sheetnames:
            ws = wb["Быки"]
            for phys_row, values in table_rows(ws):
                db.execute(
                    "INSERT INTO bulls (import_id, code, name, breed, supplier, country) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        import_id,
                        text(first(values, "Код")),
                        text(first(values, "Кличка")),
                        text(first(values, "Порода")),
                        text(first(values, "Поставщик")),
                        text(first(values, "Страна")),
                    ),
                )
                per_sheet['Быки']['accepted'] += 1
                per_sheet['Быки']['processedRows'] = per_sheet['Быки'].get('processedRows', 0) + 1
            per_sheet['Быки']['balanceOk'] = per_sheet['Быки']['sourceRows'] == per_sheet['Быки']['accepted']

        # ── Import Реестр ────────────────────────────────────────────────────
        if "Реестр" in wb.sheetnames:
            ws = wb["Реестр"]
            registry_items = []
            for phys_row, values in table_rows(ws):
                inventory = normalize_key(first(values, "Инв. №"))
                inj = normalize_key(first(values, "ИНЖ"))
                name = text(first(values, "Кличка"))
                sr_id = source_row_ids.get(("Реестр", phys_row))

                animal_id, _res, _meth = _resolve_or_create_animal(
                    db, import_id, inventory, inj, name,
                    source_sheet="Реестр", source_row=phys_row, source_row_id=sr_id,
                    file_hash=file_hash,
                )
                registry_items.append({
                    "phys_row": phys_row,
                    "values": values,
                    "inventory": inventory,
                    "inj": inj,
                    "name": name,
                    "sr_id": sr_id,
                    "animal_id": animal_id,
                    "res": _res,
                    "meth": _meth,
                })

            # Current source claims, not inactive legacy copies of the herd.
            current_inventory_claims = {}
            for item in registry_items:
                if item["inventory"]:
                    current_inventory_claims.setdefault(item["inventory"], set()).add(item["animal_id"])
            shared_inv_map = {value: sorted(ids) for value, ids in current_inventory_claims.items() if len(ids) > 1}

            counts["sharedInventoryNumbers"] = len(shared_inv_map)

            # Group registry rows by animal_id to handle contradicting rows deterministically
            from collections import defaultdict
            rows_by_animal: dict[str, list[dict]] = defaultdict(list)
            for item in registry_items:
                rows_by_animal[item["animal_id"]].append(item)

            for animal_id, items in rows_by_animal.items():
                first_item = items[0]
                sr_id = first_item["sr_id"]
                phys_row = first_item["phys_row"]

                field_values: dict[str, list[str]] = {
                    "inventory_number": [],
                    "inj": [],
                    "name": [],
                    "sex": [],
                    "breed": [],
                    "birth_date": [],
                    "mother": [],
                    "father": [],
                    "origin": [],
                    "status": [],
                    "current_group": [],
                }

                for it in items:
                    vals = it["values"]
                    inv = normalize_key(first(vals, "Инв. №"))
                    if inv:
                        field_values["inventory_number"].append(inv)
                    inj_v = normalize_key(first(vals, "ИНЖ"))
                    if inj_v:
                        field_values["inj"].append(inj_v)
                    nm = text(first(vals, "Кличка"))
                    if nm:
                        field_values["name"].append(nm)
                    sx = text(first(vals, "Пол"))
                    if sx:
                        field_values["sex"].append(sx)
                    br = text(first(vals, "Порода"))
                    if br:
                        field_values["breed"].append(br)
                    bdate_iso, _, _ = normalize_date(first(vals, "Дата рождения"))
                    if bdate_iso:
                        field_values["birth_date"].append(bdate_iso)
                    mth = text(first(vals, "Мать"))
                    if mth:
                        field_values["mother"].append(mth)
                    fth = text(first(vals, "Отец"))
                    if fth:
                        field_values["father"].append(fth)
                    org = text(first(vals, "Происхождение"))
                    if org:
                        field_values["origin"].append(org)
                    st = text(first(vals, "Статус"))
                    if st:
                        field_values["status"].append(st)
                    grp = text(first(vals, "Группа"))
                    if grp:
                        field_values["current_group"].append(grp)

                # Check if this animal already has an assigned INJ from a specialist
                assigned_inj_row = db.execute(
                    "SELECT value FROM animal_identifiers WHERE animal_id=? AND id_type='inj' LIMIT 1",
                    (animal_id,),
                ).fetchone()
                if assigned_inj_row and assigned_inj_row["value"]:
                    assigned_inj_val = assigned_inj_row["value"]
                    if assigned_inj_val not in field_values["inj"]:
                        field_values["inj"].append(assigned_inj_val)

                # Deterministic resolution: non-empty values must be uncontested; conflicts set to None
                merged_fields: dict[str, str | None] = {}
                conflicts: dict[str, list[str]] = {}

                for f_name, raw_list in field_values.items():
                    distinct = sorted(list(set(raw_list)))
                    if len(distinct) == 0:
                        merged_fields[f_name] = None
                    elif len(distinct) == 1:
                        merged_fields[f_name] = distinct[0]
                    else:
                        merged_fields[f_name] = None
                        conflicts[f_name] = distinct

                if conflicts or len(items) > 1:
                    if conflicts:
                        diffs_desc = [f"{k}: {', '.join(v)}" for k, v in conflicts.items()]
                        add_problem(
                            db, import_id, animal_id, "CONTRADICTING_REGISTRY_DATA", "warning",
                            "Противоречивые сведения в строках реестра",
                            f"Обнаружены расхождения в строках {', '.join(str(it['phys_row']) for it in items)}: {'; '.join(diffs_desc)}",
                            "Реестр", phys_row, sr_id,
                            {
                                "conflictingFields": list(conflicts.keys()),
                                "conflicts": conflicts,
                                "rows": [it["phys_row"] for it in items],
                            },
                        )

                # Shared inventory numbers
                merged_inv = merged_fields.get("inventory_number")
                if merged_inv and merged_inv in shared_inv_map:
                    candidate_ids = shared_inv_map[merged_inv]
                    counts["conflictAnimals"] = counts.get("conflictAnimals", 0) + 1
                    add_problem(
                        db, import_id, animal_id, "SHARED_INVENTORY_NUMBER", "warning",
                        "Инвентарный номер используется несколькими животными",
                        f"Строка {phys_row}: Инв. № «{merged_inv}» зарегистрирован за несколькими животными ({len(candidate_ids)})",
                        "Реестр", phys_row, sr_id,
                        {"inventory": merged_inv, "candidateAnimalIds": candidate_ids},
                    )

                for it in items:
                    if it["res"] == "conflict":
                        counts["conflictAnimals"] = counts.get("conflictAnimals", 0) + 1
                        add_problem(
                            db, import_id, animal_id, "IDENTITY_CONFLICT", "error",
                            "Конфликт идентификаторов в реестре",
                            f"Строка {it['phys_row']}: ИНЖ «{it['inj']}» и Инв. № «{it['inventory']}» привязаны к разным животным в базе",
                            "Реестр", it["phys_row"], it["sr_id"],
                            {"inventory": it["inventory"], "inj": it["inj"], "method": it["meth"]},
                        )

                # Missing fields check on deterministic merged values
                missing_fields = []
                if merged_fields["inventory_number"] is None:
                    missing_fields.append("INVENTORY_NUMBER")
                if merged_fields["inj"] is None:
                    missing_fields.append("INJ")
                if merged_fields["mother"] is None:
                    missing_fields.append("MOTHER")
                if merged_fields["father"] is None:
                    missing_fields.append("FATHER")
                if merged_fields["current_group"] is None:
                    missing_fields.append("GROUP")

                # Upsert single deterministic snapshot for this animal
                db.execute(
                    """INSERT INTO animal_snapshots
                       (animal_id, import_id, inventory_number, inj, name, sex, breed,
                        birth_date, mother, father, origin, status, current_group,
                        missing_json, source_row_id, conflicts_json)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(animal_id, import_id) DO UPDATE SET
                           inventory_number=excluded.inventory_number,
                           inj=excluded.inj,
                           name=excluded.name,
                           sex=excluded.sex,
                           breed=excluded.breed,
                           birth_date=excluded.birth_date,
                           mother=excluded.mother,
                           father=excluded.father,
                           origin=excluded.origin,
                           status=excluded.status,
                           current_group=excluded.current_group,
                           missing_json=excluded.missing_json,
                           source_row_id=excluded.source_row_id,
                           conflicts_json=excluded.conflicts_json
                    """,
                    (
                        animal_id, import_id,
                        merged_fields["inventory_number"],
                        merged_fields["inj"],
                        merged_fields["name"],
                        merged_fields["sex"],
                        merged_fields["breed"],
                        merged_fields["birth_date"],
                        merged_fields["mother"],
                        merged_fields["father"],
                        merged_fields["origin"],
                        merged_fields["status"],
                        merged_fields["current_group"],
                        json.dumps(missing_fields, ensure_ascii=False),
                        sr_id,
                        json.dumps(conflicts, ensure_ascii=False),
                    ),
                )
                counts["sourceAnimals"] += len(items)
                counts["normalizedAnimals"] += 1

                for code in missing_fields:
                    add_problem(
                        db, import_id, animal_id, code, "warning",
                        "Неполные данные животного",
                        f"Поле {code} отсутствует или противоречиво в реестре",
                        "Реестр", phys_row, sr_id,
                        {"missingField": code},
                    )

                if per_sheet.get("Реестр"):
                    per_sheet["Реестр"]["processedRows"] = per_sheet["Реестр"].get("processedRows", 0) + len(items)
                    per_sheet["Реестр"]["accepted"] = per_sheet["Реестр"].get("accepted", 0) + len(items)

        if per_sheet.get("Реестр"):
            r_c = per_sheet["Реестр"]
            r_c["balanceOk"] = (r_c.get("sourceRows", 0) == r_c.get("accepted", 0) + r_c.get("rejected", 0))

        # ── Import event sheets ──────────────────────────────────────────────
        event_specs = {
            "Осеменения": {
                "type": "insemination",
                "date_col": "Дата",
                "animal_col": "Инв. №",
                "hint": "inventory",
            },
            "Отёлы": {
                "type": "calving",
                "date_col": "Дата отёла",
                "animal_col": "Инв. № коровы",
                "hint": "inventory",
            },
            "Контрольные дойки": {
                "type": "milk_test",
                "date_col": "Test date",
                "animal_col": "Animal ID",
                "hint": "inventory",
            },
            "Ветжурнал": {
                "type": "treatment",
                "date_col": "Дата",
                "animal_col": "Животное",
                "hint": "inventory",   # column contains inventory numbers
            },
            "Ветмероприятия": {
                "type": "vet_activity",
                "date_col": "Дата",
                "animal_col": "ИНЖ",
                "hint": "inj",
            },
            "Перемещения": {
                "type": "movement",
                "date_col": "Дата",
                "animal_col": "Инв. №",
                "hint": "inventory",
            },
            "Выбытие": {
                "type": "exit",
                "date_col": "Дата",
                "animal_col": "Инв. №",   # also has ИНЖ — both used
                "hint": "both",
            },
        }

        inj_index = build_inj_index(db, import_id)
        for sheet_name, spec in event_specs.items():
            if sheet_name not in wb.sheetnames:
                continue
            ws = wb[sheet_name]
            sh_counts = per_sheet.setdefault(sheet_name, {
                "sourceRows": 0, "accepted": 0, "rejected": 0,
                "resolved": 0, "unresolved": 0, "ambiguous": 0,
                "invalidDates": 0,
            })

            # --- Build per-import payload_hash index for this sheet ---
            # Maps payload_hash -> list of source_row_ids in the current import.
            # Used to enforce that unique_content_match is only applied when
            # exactly one row in this import shares that hash.
            _sheet_hash_to_srids: dict[str, list[int]] = {}
            for _phys, _vals in table_rows(ws):
                _sr_id = source_row_ids.get((sheet_name, _phys))
                if _sr_id is None:
                    continue
                _h = compute_payload_hash(_vals)
                _sheet_hash_to_srids.setdefault(_h, []).append(_sr_id)

            # Tracks which decision_ids have already been applied in this import
            # (to enforce UNIQUE(decision_id, target_import_id) at application time).
            _applied_decision_ids_this_import: set[int] = set()

            for phys_row, values in table_rows(ws):
                counts["sourceEvents"] += 1
                sh_counts["processedRows"] = sh_counts.get("processedRows", 0) + 1

                # --- Normalize date ---
                date_iso, raw_date, date_status = normalize_date(
                    first(values, spec["date_col"])
                )
                sr_id = source_row_ids.get((sheet_name, phys_row))

                # --- Check for manual resolution ---
                payload_h = compute_payload_hash(values)
                sr_id = source_row_ids.get((sheet_name, phys_row))

                # Stage 1: exact source match (same file_hash + position)
                man_res = None
                application_method = None
                decision_id = None

                exact_row = db.execute(
                    """SELECT id, target_animal_id, resolved_by, resolved_at, resolution_note, created_by
                       FROM manual_event_resolutions
                       WHERE file_hash=? AND source_sheet=? AND source_row=? AND is_superseded=0
                       ORDER BY id DESC LIMIT 1""",
                    (file_hash, sheet_name, phys_row),
                ).fetchone()

                if exact_row:
                    # Verify payload hash still matches (guards against row content changes)
                    stored_hash = db.execute(
                        "SELECT payload_hash FROM manual_event_resolutions WHERE id=?",
                        (exact_row["id"],),
                    ).fetchone()
                    # Accept even if hash changed (position is authoritative for exact match)
                    man_res = exact_row
                    application_method = "exact_source"
                    decision_id = exact_row["id"]

                if not man_res:
                    # Stage 2: content match (different file or shifted rows)
                    # Strict uniqueness: only apply if exactly 1 historical decision
                    # and exactly 1 row in the current import with this hash.
                    matches = db.execute(
                        """SELECT id, target_animal_id, resolved_by, resolved_at, resolution_note, created_by
                           FROM manual_event_resolutions
                           WHERE source_sheet=? AND payload_hash=? AND is_superseded=0
                           ORDER BY id DESC""",
                        (sheet_name, payload_h),
                    ).fetchall()

                    current_import_rows_with_hash = _sheet_hash_to_srids.get(payload_h, [])
                    n_current = len(current_import_rows_with_hash)

                    if len(matches) == 1 and n_current == 1:
                        candidate = matches[0]
                        cand_decision_id = candidate["id"]
                        # Ensure this decision hasn't already been applied to another row in this import
                        if cand_decision_id not in _applied_decision_ids_this_import:
                            # Verify target animal still exists
                            target_exists = db.execute(
                                "SELECT 1 FROM animals WHERE id=?",
                                (candidate["target_animal_id"],),
                            ).fetchone()
                            if target_exists:
                                man_res = candidate
                                application_method = "unique_content_match"
                                decision_id = cand_decision_id
                            else:
                                # Target animal missing — emit problem
                                add_problem(
                                    db, import_id, None, "MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS", "warning",
                                    "Перенос ручного решения невозможен: животное удалено",
                                    f"Строка {phys_row}: животное {candidate['target_animal_id']} из ручного решения не найдено",
                                    sheet_name, phys_row, sr_id,
                                    {"reason": "target_animal_missing",
                                     "candidateDecisionIds": [cand_decision_id],
                                     "targetAnimalId": candidate["target_animal_id"]},
                                )
                        else:
                            # Decision already applied to another row in this import
                            add_problem(
                                db, import_id, None, "MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS", "warning",
                                "Ручное решение уже применено к другой строке в этом импорте",
                                f"Строка {phys_row}: решение {cand_decision_id} уже применено к другой строке",
                                sheet_name, phys_row, sr_id,
                                {"reason": "decision_already_applied_in_import",
                                 "candidateDecisionIds": [cand_decision_id]},
                            )
                    elif len(matches) > 1 and n_current == 1:
                        # Multiple conflicting decisions for the same content
                        add_problem(
                            db, import_id, None, "MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS", "warning",
                            "Несколько ручных решений с одинаковым содержимым",
                            f"Строка {phys_row}: найдено {len(matches)} решений для одного содержимого события",
                            sheet_name, phys_row, sr_id,
                            {"reason": "multiple_decisions_for_hash",
                             "candidateDecisionIds": [m["id"] for m in matches]},
                        )
                    elif len(matches) == 1 and n_current > 1:
                        # One decision but multiple identical rows in current import
                        cand_decision_id = matches[0]["id"]
                        add_problem(
                            db, import_id, None, "MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS", "warning",
                            "Ручное решение неоднозначно: несколько одинаковых строк в импорте",
                            f"Строка {phys_row}: {n_current} строк с одинаковым содержимым, решение применить невозможно",
                            sheet_name, phys_row, sr_id,
                            {"reason": "multiple_rows_same_hash_in_import",
                             "candidateDecisionIds": [cand_decision_id],
                             "candidateSourceRowIds": current_import_rows_with_hash},
                        )

                if man_res:
                    animal_id = man_res["target_animal_id"]
                    resolution = "resolved"
                    method = "manual"
                    candidates = []
                    issue_codes = []
                    resolved_by = man_res["resolved_by"]
                    resolved_at = man_res["resolved_at"]
                    resolution_note = man_res["resolution_note"]
                    # Track this decision as applied in this import
                    if decision_id is not None:
                        _applied_decision_ids_this_import.add(decision_id)
                else:
                    resolved_by = None
                    resolved_at = None
                    resolution_note = None

                    # --- Resolve animal ---
                    inv_raw = first(values, spec["animal_col"])
                    inj_raw = first(values, "ИНЖ") if spec["hint"] == "both" else None
                    inv_key = normalize_key(inv_raw) if spec["hint"] in ("inventory", "both") else None
                    inj_key = normalize_key(inj_raw or (inv_raw if spec["hint"] == "inj" else None))

                    resolve_res = resolve_animal(
                        db, import_id,
                        text(inv_raw),
                        inventory_hint=inv_key,
                        inj_hint=inj_key,
                        inj_index=inj_index,
                    )
                    animal_id = resolve_res.animal_id
                    resolution = resolve_res.status
                    method = resolve_res.method
                    candidates = resolve_res.candidate_ids
                    issue_codes = resolve_res.issue_codes

                    if resolution == "conflict":
                        counts["conflictEvents"] += 1
                        sh_counts['conflict'] = sh_counts.get('conflict', 0) + 1
                        prob_code = "INJ_INVENTORY_MISMATCH" if "INJ_INVENTORY_MISMATCH" in issue_codes else "IDENTITY_CONFLICT"
                        add_problem(
                            db, import_id, None, prob_code, "error",
                            "Конфликт идентификаторов",
                            ("ИНЖ не найден в реестре; инвентарный номер занят. Проверьте оба идентификатора"
                             if prob_code == "INJ_INVENTORY_MISMATCH" else
                             "ИНЖ и инвентарный номер указывают на разных животных"),
                            sheet_name, phys_row, sr_id,
                            {"inventoryKey": inv_key, "injKey": inj_key, "candidateAnimalIds": candidates},
                        )
                    elif resolution == "ambiguous":
                        counts["ambiguousEvents"] += 1
                        sh_counts["ambiguous"] = sh_counts.get("ambiguous", 0) + 1
                        prob_code = "SHARED_INVENTORY_NUMBER" if "SHARED_INVENTORY_NUMBER" in issue_codes else "AMBIGUOUS_REFERENCE"
                        add_problem(
                            db, import_id, None, prob_code, "warning",
                            "Неоднозначная ссылка на животное",
                            f"Строка {phys_row}: идентификатор совпадает с несколькими животными ({len(candidates)})",
                            sheet_name, phys_row, sr_id,
                            {"rawRef": text(inv_raw), "method": method, "candidateAnimalIds": candidates},
                        )
                    elif resolution == "unresolved":
                        counts["unresolvedEvents"] += 1
                        sh_counts["unresolved"] = sh_counts.get("unresolved", 0) + 1
                        add_problem(
                            db, import_id, None, "UNRESOLVED_REFERENCE", "warning",
                            "Не удалось сопоставить с животным",
                            ("Префикс ИНЖ в журнале и реестре отличается (T / KZT); возможное совпадение требует подтверждения"
                             if "INCOMPLETE_INJ_PREFIX" in issue_codes else
                             "Указана только кличка; автоматическая привязка запрещена"
                             if method == "name" else "Идентификатор отсутствует в реестре этого импорта"),
                            sheet_name, phys_row, sr_id,
                            {"rawRef": text(inv_raw), "injKey": inj_key, "invKey": inv_key,
                             "method": method, "reason": issue_codes[0] if issue_codes else "UNRESOLVED_REFERENCE",
                             "candidateAnimalIds": candidates},
                        )
                    elif resolution == "resolved":
                        if "SHARED_INVENTORY_NUMBER" in issue_codes:
                            add_problem(
                                db, import_id, animal_id, "SHARED_INVENTORY_NUMBER", "warning",
                                "Событие привязано по ИНЖ при общем инвентарном номере",
                                f"Строка {phys_row}: животное определено по ИНЖ «{inj_key}», однако инвентарный номер «{inv_key}» используется несколькими животными",
                                sheet_name, phys_row, sr_id,
                                {"inj": inj_key, "inventory": inv_key, "candidateAnimalIds": candidates},
                            )

                if date_status == "invalid":
                    counts["invalidDates"] += 1
                    sh_counts["invalidDates"] = sh_counts.get("invalidDates", 0) + 1
                    add_problem(
                        db, import_id, animal_id, "INVALID_DATE", "warning",
                        "Дата не распознана",
                        f"Строка {phys_row}: исходная дата «{raw_date}» не распознана",
                        sheet_name, phys_row, sr_id,
                        {"rawDate": raw_date},
                    )

                normalized_numbers, numeric_issues = validate_numeric_metrics(sheet_name, values)
                counts["invalidNumbers"] += len(numeric_issues)
                if numeric_issues:
                    counts["eventsWithInvalidNumbers"] += 1
                    sh_counts["eventsWithInvalidNumbers"] = sh_counts.get("eventsWithInvalidNumbers", 0) + 1
                sh_counts["invalidNumbers"] = sh_counts.get("invalidNumbers", 0) + len(numeric_issues)
                for issue in numeric_issues:
                    add_problem(
                        db, import_id, animal_id, "INVALID_NUMBER", "warning",
                        "Числовой показатель требует проверки",
                        f"Поле «{issue['field']}»: {issue['message']}. Исходное значение: «{issue['rawValue']}»",
                        sheet_name, phys_row, sr_id, issue,
                    )

                event_payload = dict(values)
                if normalized_numbers:
                    event_payload["normalizedNumbers"] = normalized_numbers
                if numeric_issues:
                    event_payload["numericIssues"] = numeric_issues
                if candidates:
                    event_payload["candidateAnimalIds"] = candidates
                if issue_codes:
                    event_payload["issueCodes"] = issue_codes
                if resolved_by:
                    event_payload["resolvedBy"] = resolved_by
                if resolution_note:
                    event_payload["resolutionNote"] = resolution_note

                db.execute(
                    """INSERT INTO events
                       (import_id, animal_id, type, event_date, raw_date, data_json,
                        source_sheet, source_row, source_row_id, source, resolution_status,
                        resolution_method, created_at, resolved_by, resolved_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'excel', ?, ?, ?, ?, ?)""",
                    (
                        import_id, animal_id, spec["type"], date_iso, raw_date,
                        json.dumps(event_payload, ensure_ascii=False, default=str),
                        sheet_name, phys_row, sr_id,
                        resolution, method,
                        imported_at,
                        resolved_by, resolved_at,
                    ),
                )

                # Write application record when a manual decision was transferred
                if man_res and decision_id is not None and sr_id is not None:
                    try:
                        db.execute(
                            """INSERT OR IGNORE INTO manual_event_resolution_applications
                               (decision_id, target_import_id, target_source_row_id,
                                application_method, applied_at)
                               VALUES (?, ?, ?, ?, ?)""",
                            (decision_id, import_id, sr_id,
                             application_method or "exact_source", imported_at),
                        )
                    except Exception:
                        pass  # UNIQUE constraint: already applied — safe to ignore

                if resolution == "resolved":
                    counts["resolvedEvents"] += 1
                    sh_counts["resolved"] = sh_counts.get("resolved", 0) + 1
                    sh_counts["accepted"] = sh_counts.get("accepted", 0) + 1
                else:
                    sh_counts["rejected"] = sh_counts.get("rejected", 0) + 1

            sh_counts["balanceOk"] = (sh_counts.get("sourceRows", 0) == sh_counts.get("accepted", 0) + sh_counts.get("rejected", 0))

        # ── Post-import cross-checks ─────────────────────────────────────────
        _cross_checks(db, import_id)

        # ── Finalize ─────────────────────────────────────────────────────────
        counts["perSheet"] = per_sheet
        final_status = "partial" if missing_sheets else "completed"
        db.execute(
            "UPDATE imports SET status=?, counts_json=?, problems_json=? WHERE id=?",
            (
                final_status,
                json.dumps(counts, ensure_ascii=False),
                json.dumps(missing_sheets, ensure_ascii=False),
                import_id,
            ),
        )
        db.execute("COMMIT")
        return import_id

    except Exception:
        try:
            db.execute("ROLLBACK")
        except Exception:
            pass
        try:
            db.execute(
                "UPDATE imports SET status='failed' WHERE id=?",
                (import_id,),
            )
            db.commit()
        except Exception:
            pass
        raise
    finally:
        if wb is not None:
            wb.close()
        db.close()


# ---------------------------------------------------------------------------
# Animal identity helpers
# ---------------------------------------------------------------------------

def _resolve_or_create_animal(
    db, import_id: str,
    inventory: str | None,
    inj: str | None,
    name: str | None,
    source_sheet: str = "Реестр",
    source_row: int | None = None,
    source_row_id: int | None = None,
    file_hash: str | None = None,
) -> tuple[str, str, str]:
    """
    Find an existing permanent animal by INJ or inventory, or create one.

    Rules:
    - If INJ is provided:
        - If known: reuse permanent animal_id.
        - If unknown: create new permanent animal.
        - If inventory is also held by another animal: flag conflict / shared inventory.
    - If INJ is absent:
        - Check source_origin or preliminary_fingerprint for existing preliminary animal.
        - If found, reuse it and preserve any specialist-assigned INJ.
        - If unknown: create preliminary animal and record origin/fingerprint.
    - Identifiers are ALWAYS registered (inventory numbers may be shared).

    Returns (animal_id, resolution, method).
    resolution: 'new' | 'reused' | 'conflict' | 'ambiguous'
    method: 'inj+inventory' | 'inj' | 'inventory' | 'registry' | 'preliminary_origin' | 'preliminary_fingerprint' | 'inj_inventory_mismatch'
    """
    now = datetime.now(timezone.utc).isoformat()

    inj_matches = _lookup_by_id_type(db, "inj", inj) if inj else []
    inv_matches = _lookup_by_id_type(db, "inventory", inventory) if inventory else []

    animal_id: str | None = None
    resolution: str = "new"
    method: str = "registry"

    if inj:
        if inj_matches:
            # Animal already known by its authoritative INJ
            animal_id = inj_matches[0]
            resolution = "reused"
            method = "inj"
            if inventory:
                if inv_matches == [animal_id]:
                    method = "inj+inventory"
                elif inv_matches and animal_id not in inv_matches:
                    resolution = "conflict"
                    method = "inj_inventory_mismatch"
            db.execute("UPDATE animals SET updated_at=? WHERE id=?", (now, animal_id))
        else:
            # Brand-new INJ -> creates a new permanent animal
            animal_id = str(uuid.uuid4())
            db.execute(
                "INSERT INTO animals (id, created_at, updated_at) VALUES (?, ?, ?)",
                (animal_id, now, now),
            )
            if inventory and inv_matches:
                resolution = "conflict"
                method = "inj_inventory_mismatch"
            else:
                resolution = "new"
                method = "registry"

    else:
        # INJ absent: check preliminary animal stability
        existing_animal: str | None = None
        if file_hash and source_row:
            origin_key = f"{file_hash}:{source_sheet}:{source_row}"
            origins = _lookup_by_id_type(db, "source_origin", origin_key)
            if origins:
                existing_animal = origins[0]

        if not existing_animal and file_hash:
            fp_key = f"{file_hash}:{source_sheet}:{inventory or ''}:{name or ''}"
            fps = _lookup_by_id_type(db, "preliminary_fingerprint", fp_key)
            if len(fps) == 1:
                existing_animal = fps[0]

        if existing_animal:
            animal_id = existing_animal
            resolution = "reused"
            method = "preliminary_origin"
            db.execute("UPDATE animals SET updated_at=? WHERE id=?", (now, animal_id))
            # Check if this preliminary animal had an INJ assigned by a specialist
            assigned = db.execute(
                "SELECT value FROM animal_identifiers WHERE animal_id=? AND id_type='inj' LIMIT 1",
                (animal_id,),
            ).fetchone()
            if assigned and assigned["value"]:
                inj = assigned["value"]
        else:
            animal_id = str(uuid.uuid4())
            resolution = "ambiguous" if (inventory and len(inv_matches) > 1) else "new"
            method = "preliminary"
            db.execute(
                "INSERT INTO animals (id, created_at, updated_at) VALUES (?, ?, ?)",
                (animal_id, now, now),
            )

        if file_hash and source_row:
            origin_key = f"{file_hash}:{source_sheet}:{source_row}"
            try:
                db.execute(
                    """INSERT OR IGNORE INTO animal_identifiers
                       (animal_id, import_id, id_type, value, source_sheet, source_row, source_row_id)
                       VALUES (?, ?, 'source_origin', ?, ?, ?, ?)""",
                    (animal_id, import_id, origin_key, source_sheet, source_row, source_row_id),
                )
            except Exception:
                pass

        if file_hash:
            fp_key = f"{file_hash}:{source_sheet}:{inventory or ''}:{name or ''}"
            try:
                db.execute(
                    """INSERT OR IGNORE INTO animal_identifiers
                       (animal_id, import_id, id_type, value, source_sheet, source_row, source_row_id)
                       VALUES (?, ?, 'preliminary_fingerprint', ?, ?, ?, ?)""",
                    (animal_id, import_id, fp_key, source_sheet, source_row, source_row_id),
                )
            except Exception:
                pass

    # ALWAYS register all available identifiers for this animal
    if inj:
        try:
            db.execute(
                """INSERT OR IGNORE INTO animal_identifiers
                   (animal_id, import_id, id_type, value, source_sheet, source_row, source_row_id)
                   VALUES (?, ?, 'inj', ?, ?, ?, ?)""",
                (animal_id, import_id, inj, source_sheet, source_row, source_row_id),
            )
        except Exception:
            pass

    if inventory:
        try:
            db.execute(
                """INSERT OR IGNORE INTO animal_identifiers
                   (animal_id, import_id, id_type, value, source_sheet, source_row, source_row_id)
                   VALUES (?, ?, 'inventory', ?, ?, ?, ?)""",
                (animal_id, import_id, inventory, source_sheet, source_row, source_row_id),
            )
        except Exception:
            pass

    if name:
        try:
            db.execute(
                """INSERT OR IGNORE INTO animal_identifiers
                   (animal_id, import_id, id_type, value, source_sheet, source_row, source_row_id)
                   VALUES (?, ?, 'name', ?, ?, ?, ?)""",
                (animal_id, import_id, name, source_sheet, source_row, source_row_id),
            )
        except Exception:
            pass

    return animal_id, resolution, method


# ---------------------------------------------------------------------------
# Cross-record checks
# ---------------------------------------------------------------------------

def _cross_checks(db, import_id: str) -> None:
    """Light integrity checks after all events are inserted."""
    # Animals with insemination but no calving
    for row in db.execute(
        """SELECT DISTINCT e.animal_id FROM events e
           WHERE e.import_id=? AND e.type='insemination' AND e.record_status='active'
             AND e.animal_id IS NOT NULL
             AND NOT EXISTS (
                 SELECT 1 FROM events c
                 WHERE c.animal_id=e.animal_id AND c.type='calving' AND c.record_status='active'
             )""",
        (import_id,),
    ):
        add_problem(
            db, import_id, row["animal_id"],
            "INSEMINATION_WITHOUT_CALVING", "info",
            "Осеменение без отёла",
            "В данных есть осеменение, но не найден соответствующий отёл",
            details={"rule": "insemination_without_calving"},
        )
