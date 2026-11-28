"""Regression: repeated old imports -> recovery -> HTTP passport, no lost manual work."""
import gc
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import db
import main
import importer
from legacy_identity import canonical_id
from test_passport_ui import fixture
from repair_legacy import recover, maintenance_marker


class LegacyRecovery(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bovid_legacy_regression_")
        self.old_path = db.DB_PATH
        db.DB_PATH = Path(self.temp.name) / "test.db"
        db.init_db()
        self.file = Path(self.temp.name) / "source.xlsx"
        fixture(self.file)
        self.initial = importer.import_workbook(self.file)
        connection = db.connect()
        self.canonical = connection.execute("SELECT animal_id FROM animal_identifiers WHERE id_type='inj' AND value='KZ1001'").fetchone()[0]
        # Simulate old importer: two extra UUIDs with the same INJ, only one
        # registered INJ owner due to the unique constraint; duplicate collars.
        for n in (1, 2):
            iid, aid = f"legacy_import_{n}", f"legacy_animal_{n}"
            connection.execute("INSERT INTO imports(id,file_name,status,imported_at,counts_json,problems_json) VALUES(?,?,'completed','2022-01-01','{}','{}')", (iid, "source.xlsx"))
            connection.execute("INSERT INTO animals VALUES(?,'2022-01-01','2022-01-01')", (aid,))
            connection.execute("INSERT INTO animal_snapshots(animal_id,import_id,inventory_number,inj,name,status,missing_json) VALUES(?,?,?,'KZ1001','Зорька','в стаде','[]')", (aid, iid, "1001"))
            connection.execute("INSERT INTO animal_identifiers(animal_id,import_id,id_type,value) VALUES(?,?,'inventory','1001')", (aid, iid))
        self.alias = "legacy_animal_2"
        connection.execute("""INSERT INTO events(import_id,animal_id,type,event_date,data_json,source_sheet,source_row,source,resolution_status,resolution_method)
            VALUES('legacy_import_2',?,'movement','2026-01-01',?, 'manual',0,'manual','resolved','manual')""",
            (self.alias, json.dumps({"from": "Раздой", "to": "Ручная группа"}, ensure_ascii=False)))
        self.event_id = connection.execute("SELECT last_insert_rowid()").fetchone()[0]
        connection.commit()
        connection.close()

    def tearDown(self):
        db.DB_PATH = self.old_path
        gc.collect()
        self.temp.cleanup()

    def test_recovery_retains_manual_event_and_old_bookmark(self):
        report = recover(db.DB_PATH, self.file)
        repaired = report["importId"]
        self.assertTrue(Path(report["backup"]).is_file())
        self.assertFalse(maintenance_marker(db.DB_PATH).exists())
        connection = db.connect()
        self.assertEqual(canonical_id(connection, self.alias), self.canonical)
        self.assertEqual(connection.execute("SELECT animal_id FROM events WHERE id=?", (self.event_id,)).fetchone()[0], self.canonical)
        self.assertEqual(connection.execute("SELECT COUNT(*) FROM events WHERE source='manual'").fetchone()[0], 1)
        self.assertEqual(connection.execute("SELECT COUNT(*) FROM events WHERE import_id=? AND type='movement' AND animal_id=?", (repaired, self.canonical)).fetchone()[0], 1)
        # Old evidence remains accessible, not physically deleted/rewritten.
        self.assertIsNotNone(connection.execute("SELECT id FROM animals WHERE id=?", (self.alias,)).fetchone())
        self.assertEqual(connection.execute("SELECT animal_id FROM animal_snapshots WHERE import_id='legacy_import_2'").fetchone()[0], self.alias)
        self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        connection.close()
        with TestClient(main.app) as client:
            token = client.post("/api/auth/login", json={"username": "zootechnician", "password": "zootech123"}).json()["token"]
            headers = {"Authorization": "Bearer " + token}
            passport = client.get(f"/api/animals/{self.alias}", headers=headers).json()
            self.assertEqual(passport["id"], self.canonical)
            self.assertEqual(passport["computedState"]["currentGroup"], "Ручная группа")
            self.assertEqual(len(passport["events"]), 2)
            listed = client.get("/api/animals?search=1001", headers=headers).json()
            self.assertEqual(listed["total"], 1)
        importer.import_workbook(self.file, reprocess=True)
        connection = db.connect()
        self.assertEqual(connection.execute("SELECT count(*) FROM animal_identity_redirects").fetchone()[0], 2)
        self.assertEqual(connection.execute("SELECT count(*) FROM events WHERE source='manual'").fetchone()[0], 1)
        connection.close()

    def test_failure_rolls_back_identity_changes(self):
        with patch.object(importer, "_cross_checks", side_effect=RuntimeError("intentional failure")):
            with self.assertRaises(RuntimeError):
                importer.import_workbook(self.file, reprocess=True)
        connection = db.connect()
        self.assertEqual(connection.execute("SELECT count(*) FROM animal_identity_redirects").fetchone()[0], 0)
        self.assertEqual(connection.execute("SELECT animal_id FROM events WHERE id=?", (self.event_id,)).fetchone()[0], self.alias)
        self.assertEqual(main._current_import_id(connection), self.initial)
        connection.close()

    def test_previous_resolution_schema_upgrades(self):
        path = Path(self.temp.name) / "previous_schema.db"
        db.init_db(path)
        connection = sqlite3.connect(path)
        connection.execute("DROP TABLE manual_event_resolution_applications")
        connection.execute("DROP TABLE manual_event_resolutions")
        connection.execute("""CREATE TABLE manual_event_resolutions(
            id INTEGER PRIMARY KEY, file_hash TEXT, source_sheet TEXT,
            source_row INTEGER, payload_hash TEXT, target_animal_id TEXT,
            resolved_by TEXT, resolved_at TEXT, resolution_note TEXT, created_by TEXT)""")
        connection.commit()
        connection.close()

        db.init_db(path)
        connection = db.connect(path)
        self.assertIn("is_superseded", {r[1] for r in connection.execute("PRAGMA table_info(manual_event_resolutions)")})
        connection.close()

    def test_recovery_blocks_concurrent_mutations(self):
        marker = maintenance_marker(db.DB_PATH)
        marker.write_text("test recovery", encoding="utf-8")
        try:
            with TestClient(main.app) as client:
                response = client.post("/api/auth/login", json={"username": "zootechnician", "password": "zootech123"})
                self.assertEqual(response.status_code, 503)
                self.assertEqual(response.json()["detail"]["error"], "DATABASE_RECOVERY")
        finally:
            marker.unlink()


if __name__ == "__main__":
    unittest.main()
