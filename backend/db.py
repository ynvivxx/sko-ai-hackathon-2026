"""
db.py — database connection and schema initialisation for BoviD.

Schema version: 2
"""
import os
import sqlite3
from pathlib import Path
import env_loader  # Automatically loads .env if present

# DB_PATH can be overridden by the BOVID_DB environment variable.
# Example: set BOVID_DB=C:\data\bovid.db  (Windows)
#          export BOVID_DB=/var/lib/bovid/bovid.db  (Linux)
_env_db = os.environ.get("BOVID_DB")
DB_PATH: Path = Path(_env_db) if _env_db else Path(__file__).with_name("bovid.db")

# ---------------------------------------------------------------------------
# Schema — created with IF NOT EXISTS so reruns are idempotent.
# Column additions are handled by _migrate() below.
# ---------------------------------------------------------------------------
_SCHEMA_V1 = """
CREATE TABLE IF NOT EXISTS active_dataset (
    singleton_id INTEGER PRIMARY KEY CHECK(singleton_id=1),
    import_id TEXT REFERENCES imports(id),
    activated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS import_preview_activations (
    preview_id TEXT PRIMARY KEY,
    import_id TEXT NOT NULL REFERENCES imports(id),
    user_id TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
PRAGMA journal_mode=WAL;

CREATE TABLE IF NOT EXISTS animal_identity_redirects (
    alias_id TEXT PRIMARY KEY REFERENCES animals(id),
    canonical_id TEXT NOT NULL REFERENCES animals(id),
    inj TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    CHECK(alias_id != canonical_id)
);
CREATE INDEX IF NOT EXISTS idx_identity_redirect_canonical ON animal_identity_redirects(canonical_id);

CREATE TABLE IF NOT EXISTS animal_field_corrections (
    animal_id TEXT NOT NULL REFERENCES animals(id),
    field TEXT NOT NULL,
    value TEXT,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    note TEXT NOT NULL,
    PRIMARY KEY(animal_id, field)
);

-- ── Imports ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS imports (
    id            TEXT PRIMARY KEY,
    file_name     TEXT NOT NULL,
    file_hash     TEXT,                   -- SHA-256 of the uploaded bytes
    status        TEXT NOT NULL,          -- processing | completed | failed
    importer_ver  TEXT NOT NULL DEFAULT '2',
    imported_at   TEXT NOT NULL,
    counts_json   TEXT NOT NULL DEFAULT '{}',
    problems_json TEXT NOT NULL DEFAULT '{}'  -- {sheet: "SHEET_NOT_FOUND"}
);

-- ── Source rows (raw Excel data, never altered) ────────────────────────────
CREATE TABLE IF NOT EXISTS source_rows (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id   TEXT    NOT NULL,
    sheet_name  TEXT    NOT NULL,
    source_row  INTEGER NOT NULL,
    values_json TEXT    NOT NULL,
    FOREIGN KEY(import_id) REFERENCES imports(id)
);
CREATE INDEX IF NOT EXISTS idx_source_rows_import ON source_rows(import_id);
CREATE INDEX IF NOT EXISTS idx_source_rows_sheet  ON source_rows(import_id, sheet_name);

-- ── Permanent animal identities ────────────────────────────────────────────
-- animal_id is stable across imports.  One row per unique real animal.
CREATE TABLE IF NOT EXISTS animals (
    id               TEXT PRIMARY KEY,  -- UUID, permanent
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
);

-- ── Animal identifiers ─────────────────────────────────────────────────────
-- Multiple identifiers per animal; multiple imports may add new ones.
CREATE TABLE IF NOT EXISTS animal_identifiers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    animal_id    TEXT    NOT NULL,
    import_id    TEXT    NOT NULL,     -- which import added this identifier
    id_type      TEXT    NOT NULL,     -- inj | inventory | name
    value        TEXT    NOT NULL,
    source_sheet TEXT,
    source_row   INTEGER,
    source_row_id INTEGER,
    FOREIGN KEY(animal_id) REFERENCES animals(id),
    FOREIGN KEY(import_id) REFERENCES imports(id),
    FOREIGN KEY(source_row_id) REFERENCES source_rows(id)
);
-- Unique only for inj — inventory numbers may repeat across multiple animals
CREATE UNIQUE INDEX IF NOT EXISTS idx_anident_inj_value
    ON animal_identifiers(value) WHERE id_type='inj';
-- Prevent duplicate assertions for the exact same animal-type-value tuple
CREATE UNIQUE INDEX IF NOT EXISTS idx_anident_animal_type_val
    ON animal_identifiers(animal_id, id_type, value);
CREATE INDEX IF NOT EXISTS idx_anident_type_value
    ON animal_identifiers(id_type, value);
CREATE INDEX IF NOT EXISTS idx_anident_animal ON animal_identifiers(animal_id);

-- ── Animal snapshots (one per import) ─────────────────────────────────────
-- Snapshot of fields from the registry for a given import.
CREATE TABLE IF NOT EXISTS animal_snapshots (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    animal_id        TEXT    NOT NULL,
    import_id        TEXT    NOT NULL,
    inventory_number TEXT,
    inj              TEXT,
    name             TEXT,
    sex              TEXT,
    breed            TEXT,
    birth_date       TEXT,
    mother           TEXT,
    father           TEXT,
    origin           TEXT,
    status           TEXT,
    current_group    TEXT,
    missing_json     TEXT    NOT NULL DEFAULT '[]',
    conflicts_json   TEXT    NOT NULL DEFAULT '{}',
    source_row_id    INTEGER,
    FOREIGN KEY(animal_id)   REFERENCES animals(id),
    FOREIGN KEY(import_id)   REFERENCES imports(id),
    FOREIGN KEY(source_row_id) REFERENCES source_rows(id)
);
CREATE INDEX IF NOT EXISTS idx_snapshot_animal ON animal_snapshots(animal_id);
CREATE INDEX IF NOT EXISTS idx_snapshot_import ON animal_snapshots(import_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshot_animal_import
    ON animal_snapshots(animal_id, import_id);

-- ── Events ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id         TEXT    NOT NULL,
    animal_id         TEXT,            -- NULL for unresolved events
    type              TEXT    NOT NULL,
    event_date        TEXT,
    raw_date          TEXT,
    data_json         TEXT    NOT NULL DEFAULT '{}',
    source_sheet      TEXT    NOT NULL,
    source_row        INTEGER NOT NULL DEFAULT 0,
    source_row_id     INTEGER,
    source            TEXT    NOT NULL DEFAULT 'excel',  -- excel | manual
    resolution_status TEXT    NOT NULL,  -- resolved | ambiguous | unresolved
    resolution_method TEXT,              -- inj | inventory | inventory_name | name | manual
    created_by        TEXT,
    created_at        TEXT,
    resolved_by       TEXT,
    resolved_at       TEXT,
    record_status     TEXT NOT NULL DEFAULT 'active',
    version           INTEGER NOT NULL DEFAULT 1,
    updated_by        TEXT,
    updated_at        TEXT,
    cancellation_note TEXT,
    FOREIGN KEY(import_id)    REFERENCES imports(id),
    FOREIGN KEY(animal_id)    REFERENCES animals(id),
    FOREIGN KEY(source_row_id) REFERENCES source_rows(id)
);
CREATE INDEX IF NOT EXISTS idx_events_animal   ON events(animal_id);
CREATE INDEX IF NOT EXISTS idx_events_import   ON events(import_id);
CREATE INDEX IF NOT EXISTS idx_events_type     ON events(import_id, type);
CREATE INDEX IF NOT EXISTS idx_events_date     ON events(animal_id, event_date);
CREATE INDEX IF NOT EXISTS idx_events_manual_source ON events(source) WHERE source='manual';

CREATE TABLE IF NOT EXISTS event_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES events(id),
    version INTEGER NOT NULL,
    action TEXT NOT NULL,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    changed_at TEXT NOT NULL,
    note TEXT NOT NULL,
    UNIQUE(event_id, version)
);

-- ── Bulls ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS milk_treatment_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES events(id),
    revision INTEGER NOT NULL,
    event_version INTEGER NOT NULL,
    animal_id TEXT NOT NULL REFERENCES animals(id),
    binding_decision_id INTEGER,
    data_json TEXT NOT NULL,
    reviewed_by TEXT NOT NULL,
    reviewed_at TEXT NOT NULL,
    UNIQUE(event_id, revision)
);

CREATE TABLE IF NOT EXISTS bulls (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id TEXT NOT NULL,
    code      TEXT,
    name      TEXT,
    breed     TEXT,
    supplier  TEXT,
    country   TEXT,
    FOREIGN KEY(import_id) REFERENCES imports(id)
);
CREATE INDEX IF NOT EXISTS idx_bulls_import ON bulls(import_id);

-- ── Data problems ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS problems (
    id            TEXT PRIMARY KEY,
    import_id     TEXT    NOT NULL,
    animal_id     TEXT,
    code          TEXT    NOT NULL,
    severity      TEXT    NOT NULL,  -- error | warning | info
    title         TEXT    NOT NULL,
    message       TEXT    NOT NULL,
    source_sheet  TEXT,
    source_row    INTEGER,
    source_row_id INTEGER,
    details_json  TEXT    NOT NULL DEFAULT '{}',
    resolved_at   TEXT,
    resolved_by   TEXT,
    resolution_note TEXT,
    FOREIGN KEY(import_id)    REFERENCES imports(id),
    FOREIGN KEY(animal_id)    REFERENCES animals(id),
    FOREIGN KEY(source_row_id) REFERENCES source_rows(id)
);
CREATE INDEX IF NOT EXISTS idx_problems_import ON problems(import_id);
CREATE INDEX IF NOT EXISTS idx_problems_animal ON problems(animal_id);
CREATE INDEX IF NOT EXISTS idx_problems_code   ON problems(import_id, code);

-- ── Manual event resolutions (persistent across reprocesses) ─────────────
CREATE TABLE IF NOT EXISTS manual_event_resolutions (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    file_hash         TEXT,
    source_import_id  TEXT REFERENCES imports(id),
    source_sheet      TEXT NOT NULL,
    source_row        INTEGER NOT NULL,
    event_type        TEXT,
    raw_date          TEXT,
    raw_animal_ref    TEXT,
    payload_hash      TEXT,
    target_animal_id  TEXT NOT NULL,
    resolved_by       TEXT NOT NULL,
    resolved_at       TEXT NOT NULL,
    resolution_note   TEXT,
    created_by        TEXT,
    is_superseded     INTEGER NOT NULL DEFAULT 0,
    superseded_by     INTEGER REFERENCES manual_event_resolutions(id),
    superseded_at     TEXT,
    FOREIGN KEY(target_animal_id) REFERENCES animals(id)
);
CREATE INDEX IF NOT EXISTS idx_mer_file_pos ON manual_event_resolutions(file_hash, source_sheet, source_row);
CREATE INDEX IF NOT EXISTS idx_mer_payload ON manual_event_resolutions(source_sheet, payload_hash);

-- ── Manual event resolution applications ──────────────────────────────────
-- Tracks each individual application of a manual decision to a source row.
-- Invariant: one decision cannot be applied to two distinct rows in the same import.
CREATE TABLE IF NOT EXISTS manual_event_resolution_applications (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    decision_id      INTEGER NOT NULL REFERENCES manual_event_resolutions(id),
    target_import_id TEXT    NOT NULL,
    target_source_row_id INTEGER NOT NULL REFERENCES source_rows(id),
    application_method TEXT  NOT NULL,  -- direct_manual | exact_source | unique_content_match
    applied_at       TEXT    NOT NULL,
    UNIQUE(target_source_row_id),               -- at most one active decision per source row
    UNIQUE(decision_id, target_import_id)       -- one decision cannot apply to 2 rows in same import
);
CREATE INDEX IF NOT EXISTS idx_mera_decision ON manual_event_resolution_applications(decision_id);
CREATE INDEX IF NOT EXISTS idx_mera_import ON manual_event_resolution_applications(target_import_id);

-- ── Users ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
    id           TEXT PRIMARY KEY,
    username     TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role         TEXT NOT NULL,  -- operator | zootechnician | veterinarian | manager
    created_at   TEXT NOT NULL
);

-- ── Auth tokens ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS auth_tokens (
    token       TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id);

-- Successful operations only; committed atomically with the event and audit.
CREATE TABLE IF NOT EXISTS idempotency_results (
    user_id TEXT NOT NULL REFERENCES users(id),
    route TEXT NOT NULL,
    operation_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    event_id INTEGER NOT NULL REFERENCES events(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY(user_id, route, operation_key)
);

-- ── Audit log ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT,
    username   TEXT,
    action     TEXT    NOT NULL,
    entity     TEXT,
    entity_id  TEXT,
    details_json TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);
"""


class ClosingConnection(sqlite3.Connection):
    """SQLite connection that automatically closes when exiting a `with` context."""
    def __exit__(self, exc_type, exc_val, exc_tb):
        try:
            super().__exit__(exc_type, exc_val, exc_tb)
        finally:
            self.close()


def connect(path: Path | None = None) -> sqlite3.Connection:
    """Return a connection with WAL mode, FK enforcement, and Row factory."""
    conn = sqlite3.connect(str(path or DB_PATH), factory=ClosingConnection)
    conn.row_factory = sqlite3.Row
    conn.create_function('unicode_casefold', 1, lambda value: str(value).casefold() if value is not None else None, deterministic=True)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db(path: Path | None = None) -> None:
    """Create all tables and run pending migrations."""
    conn = sqlite3.connect(str(path or DB_PATH))
    conn.row_factory = sqlite3.Row
    conn.isolation_level = None  # Autocommit mode: PRAGMA foreign_keys=OFF takes effect immediately
    try:
        conn.execute("PRAGMA foreign_keys=OFF")
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(_SCHEMA_V1)
        _migrate(conn)
        conn.execute("PRAGMA foreign_keys=ON")
    finally:
        conn.close()


def _migrate(conn: sqlite3.Connection) -> None:
    """Add columns / indexes and migrate tables from older schema versions."""
    old_tables = {
        row[0]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        ).fetchall()
    }

    # 1. Staging rows → source_rows
    if "staging_rows" in old_tables and "source_rows" in old_tables:
        count = conn.execute("SELECT COUNT(*) FROM source_rows").fetchone()[0]
        if count == 0:
            conn.execute(
                """INSERT INTO source_rows (import_id, sheet_name, source_row, values_json)
                   SELECT import_id, sheet_name, source_row, values_json FROM staging_rows"""
            )

    # 2. Imports table columns
    imp_cols = {row[1] for row in conn.execute("PRAGMA table_info(imports)").fetchall()}
    if "file_hash" not in imp_cols:
        conn.execute("ALTER TABLE imports ADD COLUMN file_hash TEXT")
    if "importer_ver" not in imp_cols:
        conn.execute("ALTER TABLE imports ADD COLUMN importer_ver TEXT NOT NULL DEFAULT '2'")

    # 3. Events table columns
    if "events" in old_tables:
        ev_cols = {row[1] for row in conn.execute("PRAGMA table_info(events)").fetchall()}
        for name, definition in {
            'record_status': "TEXT NOT NULL DEFAULT 'active'",
            'version': 'INTEGER NOT NULL DEFAULT 1',
            'updated_by': 'TEXT', 'updated_at': 'TEXT', 'cancellation_note': 'TEXT',
        }.items():
            if name not in ev_cols:
                conn.execute(f'ALTER TABLE events ADD COLUMN {name} {definition}')
        if "resolution_method" not in ev_cols:
            conn.execute("ALTER TABLE events ADD COLUMN resolution_method TEXT")
        if "source_row_id" not in ev_cols:
            conn.execute("ALTER TABLE events ADD COLUMN source_row_id INTEGER")
        if "created_by" not in ev_cols:
            conn.execute("ALTER TABLE events ADD COLUMN created_by TEXT")
        if "created_at" not in ev_cols:
            conn.execute("ALTER TABLE events ADD COLUMN created_at TEXT")
        if "resolved_by" not in ev_cols:
            conn.execute("ALTER TABLE events ADD COLUMN resolved_by TEXT")
        if "resolved_at" not in ev_cols:
            conn.execute("ALTER TABLE events ADD COLUMN resolved_at TEXT")

    # 4. Problems table columns
    if "problems" in old_tables:
        prob_cols = {row[1] for row in conn.execute("PRAGMA table_info(problems)").fetchall()}
        if "source_row_id" not in prob_cols:
            conn.execute("ALTER TABLE problems ADD COLUMN source_row_id INTEGER")
        if "resolved_at" not in prob_cols:
            conn.execute("ALTER TABLE problems ADD COLUMN resolved_at TEXT")
        if "resolved_by" not in prob_cols:
            conn.execute("ALTER TABLE problems ADD COLUMN resolved_by TEXT")
        if "resolution_note" not in prob_cols:
            conn.execute("ALTER TABLE problems ADD COLUMN resolution_note TEXT")

    # 5. Animals table schema upgrade (legacy had NOT NULL import_id constraint)
    if "animals" in old_tables:
        an_cols = {row[1] for row in conn.execute("PRAGMA table_info(animals)").fetchall()}
        now = __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()
        if "import_id" in an_cols:
            # Clean SQLite table recreate: create new table, copy, drop old, rename new
            conn.execute(
                """CREATE TABLE IF NOT EXISTS _animals_new (
                    id         TEXT PRIMARY KEY,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )"""
            )
            conn.execute(
                f"""INSERT OR IGNORE INTO _animals_new (id, created_at, updated_at)
                    SELECT id, '{now}', '{now}' FROM animals"""
            )
            conn.execute(
                """INSERT OR IGNORE INTO animal_snapshots
                   (animal_id, import_id, inventory_number, inj, name, sex, breed,
                    birth_date, mother, father, origin, status, current_group, missing_json)
                   SELECT id, import_id, inventory_number, inj, name, sex, breed,
                          birth_date, mother, father, origin, status, current_group, missing_json
                   FROM animals WHERE import_id IS NOT NULL"""
            )
            conn.execute("DROP TABLE animals")
            conn.execute("ALTER TABLE _animals_new RENAME TO animals")
        else:
            if "created_at" not in an_cols:
                conn.execute(f"ALTER TABLE animals ADD COLUMN created_at TEXT DEFAULT '{now}'")
            if "updated_at" not in an_cols:
                conn.execute(f"ALTER TABLE animals ADD COLUMN updated_at TEXT DEFAULT '{now}'")

    # 6. Migrate animal_aliases into animal_identifiers
    if "animal_aliases" in old_tables and "animal_identifiers" in old_tables:
        ident_count = conn.execute("SELECT COUNT(*) FROM animal_identifiers").fetchone()[0]
        if ident_count == 0:
            conn.execute(
                """INSERT OR IGNORE INTO animal_identifiers (animal_id, import_id, id_type, value)
                   SELECT a.animal_id,
                          COALESCE((SELECT import_id FROM animal_snapshots WHERE animal_id = a.animal_id LIMIT 1),
                                   (SELECT id FROM imports LIMIT 1)),
                          a.alias_type, a.alias_value
                   FROM animal_aliases a"""
            )

    # 6b. Animal identifiers: drop global inventory unique index, add source provenance columns
    if "animal_identifiers" in old_tables:
        conn.execute("DROP INDEX IF EXISTS idx_anident_inv_value")
        ident_cols = {row[1] for row in conn.execute("PRAGMA table_info(animal_identifiers)").fetchall()}
        if "source_sheet" not in ident_cols:
            conn.execute("ALTER TABLE animal_identifiers ADD COLUMN source_sheet TEXT")
        if "source_row" not in ident_cols:
            conn.execute("ALTER TABLE animal_identifiers ADD COLUMN source_row INTEGER")
        if "source_row_id" not in ident_cols:
            conn.execute("ALTER TABLE animal_identifiers ADD COLUMN source_row_id INTEGER")
        conn.execute(
            """CREATE UNIQUE INDEX IF NOT EXISTS idx_anident_animal_type_val
               ON animal_identifiers(animal_id, id_type, value)"""
        )
        conn.execute(
            """CREATE INDEX IF NOT EXISTS idx_anident_type_value
               ON animal_identifiers(id_type, value)"""
        )

        # 6c. Recover missing INJs and inventory numbers from snapshots where unambiguous
        if "animal_snapshots" in old_tables:
            missing_injs = conn.execute(
                """SELECT s.animal_id, s.import_id, s.inj, s.source_row_id
                   FROM animal_snapshots s
                   WHERE s.inj IS NOT NULL AND s.inj != ''
                     AND NOT EXISTS (
                         SELECT 1 FROM animal_identifiers i
                         WHERE i.animal_id = s.animal_id AND i.id_type = 'inj'
                     )"""
            ).fetchall()
            for r in missing_injs:
                # Only restore if INJ is not already registered to a different animal
                taken = conn.execute(
                    "SELECT animal_id FROM animal_identifiers WHERE id_type='inj' AND value=?",
                    (r["inj"],),
                ).fetchone()
                if not taken:
                    conn.execute(
                        """INSERT OR IGNORE INTO animal_identifiers
                           (animal_id, import_id, id_type, value, source_sheet, source_row_id)
                           VALUES (?, ?, 'inj', ?, 'Реестр', ?)""",
                        (r["animal_id"], r["import_id"], r["inj"], r["source_row_id"]),
                    )

            missing_invs = conn.execute(
                """SELECT s.animal_id, s.import_id, s.inventory_number, s.source_row_id
                   FROM animal_snapshots s
                   WHERE s.inventory_number IS NOT NULL AND s.inventory_number != ''
                     AND NOT EXISTS (
                         SELECT 1 FROM animal_identifiers i
                         WHERE i.animal_id = s.animal_id AND i.id_type = 'inventory' AND i.value = s.inventory_number
                     )"""
            ).fetchall()
            for r in missing_invs:
                conn.execute(
                    """INSERT OR IGNORE INTO animal_identifiers
                       (animal_id, import_id, id_type, value, source_sheet, source_row_id)
                       VALUES (?, ?, 'inventory', ?, 'Реестр', ?)""",
                    (r["animal_id"], r["import_id"], r["inventory_number"], r["source_row_id"]),
                )

        # 6d. Animal snapshots: conflicts_json column
        if "animal_snapshots" in old_tables:
            snap_cols = {row[1] for row in conn.execute("PRAGMA table_info(animal_snapshots)").fetchall()}
            if "conflicts_json" not in snap_cols:
                conn.execute("ALTER TABLE animal_snapshots ADD COLUMN conflicts_json TEXT NOT NULL DEFAULT '{}'")

    # 6e. Ensure manual_event_resolutions exists
    conn.execute(
        """CREATE TABLE IF NOT EXISTS manual_event_resolutions (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            file_hash         TEXT,
            source_sheet      TEXT NOT NULL,
            source_row        INTEGER NOT NULL,
            event_type        TEXT,
            raw_date          TEXT,
            raw_animal_ref    TEXT,
            payload_hash      TEXT,
            target_animal_id  TEXT NOT NULL,
            resolved_by       TEXT NOT NULL,
            resolved_at       TEXT NOT NULL,
            resolution_note   TEXT,
            created_by        TEXT,
            is_superseded     INTEGER NOT NULL DEFAULT 0,
            superseded_by     INTEGER REFERENCES manual_event_resolutions(id),
            superseded_at     TEXT,
            FOREIGN KEY(target_animal_id) REFERENCES animals(id)
        )"""
    )
    mer_cols = {row[1] for row in conn.execute("PRAGMA table_info(manual_event_resolutions)").fetchall()}
    if 'source_import_id' not in mer_cols:
        conn.execute('ALTER TABLE manual_event_resolutions ADD COLUMN source_import_id TEXT REFERENCES imports(id)')
    if "is_superseded" not in mer_cols:
        conn.execute("ALTER TABLE manual_event_resolutions ADD COLUMN is_superseded INTEGER NOT NULL DEFAULT 0")
    if "superseded_by" not in mer_cols:
        conn.execute("ALTER TABLE manual_event_resolutions ADD COLUMN superseded_by INTEGER")
    if "superseded_at" not in mer_cols:
        conn.execute("ALTER TABLE manual_event_resolutions ADD COLUMN superseded_at TEXT")

    conn.execute("CREATE INDEX IF NOT EXISTS idx_mer_file_pos ON manual_event_resolutions(file_hash, source_sheet, source_row)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_mer_payload ON manual_event_resolutions(source_sheet, payload_hash)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_mer_active ON manual_event_resolutions(source_sheet, payload_hash) WHERE is_superseded = 0")

    # 6f. Ensure manual_event_resolution_applications exists
    conn.execute(
        """CREATE TABLE IF NOT EXISTS manual_event_resolution_applications (
            id               INTEGER PRIMARY KEY AUTOINCREMENT,
            decision_id      INTEGER NOT NULL REFERENCES manual_event_resolutions(id),
            target_import_id TEXT    NOT NULL,
            target_source_row_id INTEGER NOT NULL REFERENCES source_rows(id),
            application_method TEXT  NOT NULL,
            applied_at       TEXT    NOT NULL,
            UNIQUE(target_source_row_id),
            UNIQUE(decision_id, target_import_id)
        )"""
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_mera_decision ON manual_event_resolution_applications(decision_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_mera_import ON manual_event_resolution_applications(target_import_id)")
    # Restore legacy origin only when an application proves a single import.
    conn.execute("""UPDATE manual_event_resolutions SET source_import_id=(
        SELECT MIN(target_import_id) FROM manual_event_resolution_applications a WHERE a.decision_id=manual_event_resolutions.id AND a.application_method='direct_manual')
        WHERE source_import_id IS NULL AND id IN (
        SELECT decision_id FROM manual_event_resolution_applications WHERE application_method='direct_manual' GROUP BY decision_id HAVING COUNT(DISTINCT target_import_id)=1)""")
    null_imports = conn.execute('SELECT id FROM imports WHERE file_hash IS NULL').fetchall()
    if len(null_imports) == 1:
        conn.execute("""UPDATE manual_event_resolutions SET source_import_id=? WHERE file_hash IS NULL AND source_import_id IS NULL
            AND EXISTS (SELECT 1 FROM events e WHERE e.import_id=? AND e.source_sheet=manual_event_resolutions.source_sheet
                AND e.source_row=manual_event_resolutions.source_row)""", (null_imports[0][0],null_imports[0][0]))

    # 7. Seed default users if the users table is empty
    # Set BOVID_SEED_USERS=0 to disable automatic demo user creation in production
    # If BOVID_SEED_USERS=0 and demo users exist, optionally wipe them or leave manual users
    seed_users = os.environ.get("BOVID_SEED_USERS", "0").strip().lower() in ('1','true','yes')
    if seed_users:
        if conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0:
            import uuid as _uuid
            from passwords import hash_password
            now = __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()

            def _hash(pw: str) -> str:
                return hash_password(pw)

            defaults = [
                (_uuid.uuid4().hex, "operator",      _hash("operator123"),      "operator",      now),
                (_uuid.uuid4().hex, "zootechnician", _hash("zootech123"),       "zootechnician", now),
                (_uuid.uuid4().hex, "veterinarian",  _hash("vet123"),           "veterinarian",  now),
                (_uuid.uuid4().hex, "manager",        _hash("manager123"),       "manager",       now),
            ]
            conn.executemany(
                "INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)",
                defaults,
            )
    else:
        # Revoke unsafe demo sessions without deleting users/audit ownership.
        # Login also rejects these public credentials until a CLI password change.
        from passwords import verify_password
        demo_logins = ("operator", "zootechnician", "veterinarian", "manager")
        for u in demo_logins:
            row = conn.execute("SELECT id, password_hash FROM users WHERE username=?", (u,)).fetchone()
            if row:
                uid, pw_hash = row[0], row[1]
                default_pw = {"operator": "operator123", "zootechnician": "zootech123",
                              "veterinarian": "vet123", "manager": "manager123"}[u]
                if verify_password(pw_hash,default_pw):
                    # Preserve users and operation receipts; revoke access only.
                    conn.execute("DELETE FROM auth_tokens WHERE user_id=?", (uid,))
