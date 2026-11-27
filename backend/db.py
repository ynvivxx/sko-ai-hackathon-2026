import sqlite3
from pathlib import Path


DB_PATH = Path(__file__).with_name("bovid.db")


def connect():
    connection = sqlite3.connect(DB_PATH)
    connection.row_factory = sqlite3.Row
    return connection


def init_db():
    with connect() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS imports (
                id TEXT PRIMARY KEY,
                file_name TEXT NOT NULL,
                status TEXT NOT NULL,
                imported_at TEXT NOT NULL,
                counts_json TEXT NOT NULL,
                problems_json TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS staging_rows (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                import_id TEXT NOT NULL,
                sheet_name TEXT NOT NULL,
                source_row INTEGER NOT NULL,
                values_json TEXT NOT NULL,
                FOREIGN KEY(import_id) REFERENCES imports(id)
            );

            CREATE TABLE IF NOT EXISTS animals (
                id TEXT PRIMARY KEY,
                import_id TEXT NOT NULL,
                inventory_number TEXT,
                inj TEXT,
                name TEXT,
                sex TEXT,
                breed TEXT,
                birth_date TEXT,
                mother TEXT,
                father TEXT,
                origin TEXT,
                status TEXT,
                current_group TEXT,
                missing_json TEXT NOT NULL,
                FOREIGN KEY(import_id) REFERENCES imports(id)
            );

            CREATE TABLE IF NOT EXISTS animal_aliases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                animal_id TEXT,
                alias_type TEXT NOT NULL,
                alias_value TEXT NOT NULL,
                FOREIGN KEY(animal_id) REFERENCES animals(id)
            );

            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                import_id TEXT NOT NULL,
                animal_id TEXT,
                type TEXT NOT NULL,
                event_date TEXT,
                raw_date TEXT,
                data_json TEXT NOT NULL,
                source_sheet TEXT NOT NULL,
                source_row INTEGER NOT NULL,
                source TEXT NOT NULL DEFAULT 'excel',
                resolution_status TEXT NOT NULL,
                FOREIGN KEY(import_id) REFERENCES imports(id),
                FOREIGN KEY(animal_id) REFERENCES animals(id)
            );

            CREATE TABLE IF NOT EXISTS problems (
                id TEXT PRIMARY KEY,
                import_id TEXT NOT NULL,
                animal_id TEXT,
                code TEXT NOT NULL,
                severity TEXT NOT NULL,
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                source_sheet TEXT,
                source_row INTEGER,
                details_json TEXT NOT NULL,
                FOREIGN KEY(import_id) REFERENCES imports(id),
                FOREIGN KEY(animal_id) REFERENCES animals(id)
            );

            CREATE INDEX IF NOT EXISTS idx_staging_import ON staging_rows(import_id);
            CREATE INDEX IF NOT EXISTS idx_animals_import ON animals(import_id);
            CREATE INDEX IF NOT EXISTS idx_alias_value ON animal_aliases(alias_value);
            CREATE INDEX IF NOT EXISTS idx_events_animal ON events(animal_id);
            CREATE INDEX IF NOT EXISTS idx_problems_import ON problems(import_id);
            """
        )
