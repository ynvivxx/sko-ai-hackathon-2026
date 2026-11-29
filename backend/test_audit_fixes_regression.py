"""
test_audit_fixes_regression.py — Regression tests for BoviD post-audit fixes:
1. Milk restriction clarification conflict handling (imported review + manual correction).
2. Active registry protection upon bad imports and controlled activation of previous import.
3. Non-blocking Excel import off HTTP event loop.
4. Historical cutoff semantics (birth date > as_of, birth date == as_of, active count alignment).
"""

import gc
import io
import json
import os
import sys
import tempfile
import time
import unittest
import uuid
from datetime import datetime, timezone
from pathlib import Path

backend_dir = Path(__file__).resolve().parent
if str(backend_dir) not in sys.path:
    sys.path.insert(0, str(backend_dir))

from openpyxl import Workbook
from fastapi.testclient import TestClient

import db
import main
from importer import import_workbook, SHEETS, REQUIRED_SHEETS


def _create_minimal_xlsx(registry_rows, missing_sheets=None, corrupted=False):
    """Generate an in-memory XLSX workbook with all required sheets."""
    if corrupted:
        return b"PK\x03\x04corrupted_bytes_not_a_valid_zip"

    wb = Workbook()
    ws_reg = wb.active
    ws_reg.title = "Реестр"
    for r in registry_rows:
        ws_reg.append(r)

    for s_name in sorted(REQUIRED_SHEETS):
        if s_name == "Реестр":
            continue
        if missing_sheets and s_name in missing_sheets:
            continue
        ws = wb.create_sheet(title=s_name)
        if s_name == "Ветжурнал":
            ws.append(["Инв. №", "ИНЖ", "Дата", "Диагноз", "Препарат", "Срок ожидания (дней)"])
        else:
            ws.append(["Инв. №", "ИНЖ", "Дата", "Значение"])

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _err_code(resp):
    data = resp.json()
    if isinstance(data, dict):
        if "detail" in data and isinstance(data["detail"], dict) and "error" in data["detail"]:
            return data["detail"]["error"]
        if "code" in data:
            return data["code"]
        if "error" in data:
            return data["error"]
    return None


class TestAuditFixesRegression(unittest.TestCase):
    def setUp(self):
        self.orig_env_bovid_db = os.environ.get("BOVID_DB")
        self.orig_db_path = db.DB_PATH
        self.orig_main_db_path = main.database_module.DB_PATH

        self.tmpdir = tempfile.TemporaryDirectory()
        self.test_db_path = Path(self.tmpdir.name) / f"test_{uuid.uuid4().hex[:8]}.db"
        db.init_db(self.test_db_path)

        db.DB_PATH = self.test_db_path
        main.database_module.DB_PATH = self.test_db_path
        os.environ["BOVID_DB"] = str(self.test_db_path)

        self.client = TestClient(main.app)

        self.zoo_token = self._login("zootechnician", "zootech123")
        self.vet_token = self._login("veterinarian", "vet123")
        self.oper_token = self._login("operator", "operator123")
        self.mgr_token = self._login("manager", "manager123")

    def tearDown(self):
        try:
            if hasattr(self, "client") and self.client:
                self.client.close()
        finally:
            if self.orig_env_bovid_db is None:
                os.environ.pop("BOVID_DB", None)
            else:
                os.environ["BOVID_DB"] = self.orig_env_bovid_db
            db.DB_PATH = self.orig_db_path
            main.database_module.DB_PATH = self.orig_main_db_path
            gc.collect()
            if hasattr(self, "tmpdir"):
                self.tmpdir.cleanup()

    def _login(self, username, password):
        resp = self.client.post("/api/auth/login", json={"username": username, "password": password})
        self.assertEqual(resp.status_code, 200, f"Login failed for {username}: {resp.text}")
        return resp.json()["token"]

    def _headers(self, token):
        return {"Authorization": f"Bearer {token}"}

    # =========================================================================
    # Task 1: Milk Review & Manual Event Version Conflict Scenarios
    # =========================================================================

    def test_task1_imported_treatment_review_conflict(self):
        now = datetime.now(timezone.utc).isoformat()
        with db.connect(self.test_db_path) as conn:
            conn.execute("INSERT INTO imports (id, file_name, file_hash, status, importer_ver, imported_at) VALUES ('imp1','f.xlsx','h','completed','2','2026-01-01T00:00:00Z')")
            conn.execute("INSERT INTO animals (id, created_at, updated_at) VALUES ('cow-1', ?, ?)", (now, now))
            conn.execute("INSERT INTO animal_snapshots (animal_id, import_id, inventory_number, inj, name, status, birth_date, current_group) VALUES ('cow-1','imp1','101','KZT101','Зорька','в стаде','2020-01-01','Дойное 1')")
            treatment_data = json.dumps({
                "diagnosis": "Мастит",
                "drug": "Амоксициллин",
                "milk_withhold_days": 5,
                "treatment_completed": True,
                "withdrawal_note": "Первичное назначение 5 дн"
            })
            conn.execute("""
                INSERT INTO events (id, import_id, animal_id, type, event_date, data_json, source, source_sheet, source_row, resolution_status, record_status, version)
                VALUES (101, 'imp1', 'cow-1', 'treatment', '2026-05-01', ?, 'import', 'Ветжурнал', 1, 'resolved', 'active', 1)
            """, (treatment_data,))

        vet_h = self._headers(self.vet_token)

        # Tab 2 updates withhold to 9 days
        tab2_payload = {
            "eventVersion": 1,
            "reviewVersion": 0,
            "milk_withhold_days": 9,
            "last_administration_at": "2026-05-01T10:00:00+05:00",
            "treatment_completed": True,
            "withdrawal_note": "Корректировка ветврача 9 дней"
        }
        r2 = self.client.post("/api/events/101/milk-review", json=tab2_payload, headers=vet_h)
        self.assertEqual(r2.status_code, 200, f"Tab 2 save failed: {r2.text}")
        self.assertEqual(r2.json()["reviewVersion"], 1)

        # Tab 1 sends update under stale reviewVersion = 0 -> 409
        tab1_stale = {
            "eventVersion": 1,
            "reviewVersion": 0,
            "milk_withhold_days": 5,
            "last_administration_at": "2026-05-01T10:00:00+05:00",
            "treatment_completed": True,
            "withdrawal_note": "Уточнение основания от Таб 1"
        }
        r1_stale = self.client.post("/api/events/101/milk-review", json=tab1_stale, headers=vet_h)
        self.assertEqual(r1_stale.status_code, 409)
        self.assertEqual(_err_code(r1_stale), "MILK_REVIEW_VERSION_CONFLICT")

        # Tab 1 re-reads during active restriction window (2026-05-05)
        r_re_read = self.client.get("/api/animals/cow-1/milk-restrictions?at=2026-05-05T00:00:00%2B05:00", headers=vet_h)
        self.assertEqual(r_re_read.status_code, 200)
        self.assertEqual(r_re_read.json()["status"], "restricted")

        # Tab 1 submits with reviewVersion=1 and withhold=9
        tab1_fresh = {
            "eventVersion": 1,
            "reviewVersion": 1,
            "milk_withhold_days": 9,
            "last_administration_at": "2026-05-01T10:00:00+05:00",
            "treatment_completed": True,
            "withdrawal_note": "Актуализированное основание с сохранением 9 дней"
        }
        r1_fresh = self.client.post("/api/events/101/milk-review", json=tab1_fresh, headers=vet_h)
        self.assertEqual(r1_fresh.status_code, 200)
        self.assertEqual(r1_fresh.json()["reviewVersion"], 2)

        # Operator sees restricted status
        oper_h = self._headers(self.oper_token)
        r_oper = self.client.get("/api/animals/cow-1/milk-restrictions?at=2026-05-05T00:00:00%2B05:00", headers=oper_h)
        self.assertEqual(r_oper.status_code, 200)
        self.assertEqual(r_oper.json()["status"], "restricted")

    def test_task1_manual_treatment_conflict(self):
        vet_h = self._headers(self.vet_token)
        now = datetime.now(timezone.utc).isoformat()
        with db.connect(self.test_db_path) as conn:
            conn.execute("INSERT INTO imports (id, file_name, file_hash, status, importer_ver, imported_at) VALUES ('imp1','f.xlsx','h','completed','2','2026-01-01T00:00:00Z')")
            conn.execute("INSERT INTO animals (id, created_at, updated_at) VALUES ('cow-2', ?, ?)", (now, now))
            conn.execute("INSERT INTO animal_snapshots (animal_id, import_id, inventory_number, inj, name, status, birth_date, current_group) VALUES ('cow-2','imp1','102','KZT102','Белянка','в стаде','2020-01-01','Дойное 1')")
            treatment_data = json.dumps({
                "diagnosis": "Эндометрит",
                "drug": "Метромакс",
                "milk_withhold_days": 5,
                "treatment_completed": True,
                "withdrawal_note": "Начальный курс 5 дней"
            })
            conn.execute("""
                INSERT INTO events (id, import_id, animal_id, type, event_date, raw_date, data_json, source, source_sheet, source_row, resolution_status, record_status, version)
                VALUES (202, 'imp1', 'cow-2', 'treatment', '2026-05-01', '2026-05-01', ?, 'manual', 'manual', 0, 'resolved', 'active', 1)
            """, (treatment_data,))

        # Tab 2 updates withhold to 9 days
        r2 = self.client.patch("/api/events/202", json={
            "version": 1,
            "note": "Увеличение срока до 9 дней",
            "data": {
                "diagnosis": "Эндометрит",
                "drug": "Метромакс",
                "milk_withhold_days": 9,
                "last_administration_at": "2026-05-01T10:00:00+05:00",
                "treatment_completed": True,
                "withdrawal_note": "Увеличение срока до 9 дней"
            }
        }, headers=vet_h)
        self.assertEqual(r2.status_code, 200, f"Tab 2 manual patch failed: {r2.text}")
        self.assertEqual(r2.json()["version"], 2)

        # Tab 1 sends update with version=1 -> 409 EVENT_VERSION_CONFLICT
        r1_stale = self.client.patch("/api/events/202", json={
            "version": 1,
            "note": "Опоздавшее исправление",
            "data": {
                "diagnosis": "Эндометрит",
                "drug": "Метромакс",
                "milk_withhold_days": 5,
                "last_administration_at": "2026-05-01T10:00:00+05:00",
                "treatment_completed": True,
                "withdrawal_note": "Старый ввод"
            }
        }, headers=vet_h)
        self.assertEqual(r1_stale.status_code, 409)
        self.assertEqual(_err_code(r1_stale), "EVENT_VERSION_CONFLICT")

        # Tab 1 re-reads history
        r_hist = self.client.get("/api/events/202/history", headers=vet_h)
        self.assertEqual(r_hist.status_code, 200)
        latest_ev = r_hist.json()["event"]
        self.assertEqual(latest_ev["version"], 2)
        self.assertEqual(latest_ev["data"]["milk_withhold_days"], 9)

        # Tab 1 saves under version 2 with withhold = 9
        r1_fresh = self.client.patch("/api/events/202", json={
            "version": 2,
            "note": "Уточнение основания с сохранением 9 дней",
            "data": {
                "diagnosis": "Эндометрит",
                "drug": "Метромакс",
                "milk_withhold_days": 9,
                "last_administration_at": "2026-05-01T10:00:00+05:00",
                "treatment_completed": True,
                "withdrawal_note": "Уточнение основания с сохранением 9 дней"
            }
        }, headers=vet_h)
        self.assertEqual(r1_fresh.status_code, 200)
        self.assertEqual(r1_fresh.json()["version"], 3)

    # =========================================================================
    # Task 2: Active Registry Protection & Controlled Rollback
    # =========================================================================

    def test_task2_active_registry_protection_and_rollback(self):
        zoo_h = self._headers(self.zoo_token)

        initial_reg = [
            ["Инв. №", "ИНЖ", "Кличка", "Пол", "Порода", "Дата рождения",
             "Мать", "Отец", "Происхождение", "Номер страны происхождения",
             "Дата поступления", "Группа", "Статус", "Примечание"],
            ["1001", "KZT1001", "Зорька", "Тёлка", "Голштинская", "2020-01-01",
             None, None, None, None, "2020-01-01", "Группа 1", "в стаде", None],
            ["1002", "KZT1002", "Ночка", "Тёлка", "Голштинская", "2020-02-01",
             None, None, None, None, "2020-02-01", "Группа 1", "в стаде", None],
        ]
        init_xlsx = _create_minimal_xlsx(initial_reg)
        r_init = self.client.post("/api/imports", files={"file": ("initial.xlsx", init_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}, headers=zoo_h)
        self.assertEqual(r_init.status_code, 200, f"Initial import failed: {r_init.text}")
        init_id = r_init.json()["importId"]

        # Verify 2 animals in herd
        r_herd = self.client.get("/api/herd/summary", headers=zoo_h)
        self.assertEqual(r_herd.json()["animals"]["total"], 2)

        # 1. Registry without rows (empty sheet)
        bad_xlsx1 = _create_minimal_xlsx([])
        r1 = self.client.post("/api/imports", files={"file": ("bad1.xlsx", bad_xlsx1, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}, headers=zoo_h)
        self.assertEqual(r1.status_code, 400)
        self.assertEqual(_err_code(r1), "EMPTY_REGISTRY")
        self.assertEqual(self.client.get("/api/herd/summary", headers=zoo_h).json()["animals"]["total"], 2)

        # 2. Registry with only headers and blank rows
        blank_reg = [
            ["Инв. №", "ИНЖ", "Кличка", "Пол", "Порода", "Дата рождения",
             "Мать", "Отец", "Происхождение", "Номер страны происхождения",
             "Дата поступления", "Группа", "Статус", "Примечание"],
            [None, None, None, None, None, None, None, None, None, None, None, None, None, None],
            ["", "", "", "", "", "", "", "", "", "", "", "", "", ""],
        ]
        bad_xlsx2 = _create_minimal_xlsx(blank_reg)
        r2 = self.client.post("/api/imports", files={"file": ("bad2.xlsx", bad_xlsx2, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}, headers=zoo_h)
        self.assertEqual(r2.status_code, 400)
        self.assertEqual(_err_code(r2), "EMPTY_REGISTRY")
        self.assertEqual(self.client.get("/api/herd/summary", headers=zoo_h).json()["animals"]["total"], 2)

        # 3. Registry with invalid headers (missing required "Инв. №" or "ИНЖ")
        inv_headers = [
            ["Колонка1", "Колонка2", "Колонка3"],
            ["Значение1", "Значение2", "Значение3"],
        ]
        bad_xlsx3 = _create_minimal_xlsx(inv_headers)
        r3 = self.client.post("/api/imports", files={"file": ("bad3.xlsx", bad_xlsx3, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}, headers=zoo_h)
        self.assertEqual(r3.status_code, 400)
        self.assertEqual(_err_code(r3), "INVALID_REGISTRY_HEADERS")
        self.assertEqual(self.client.get("/api/herd/summary", headers=zoo_h).json()["animals"]["total"], 2)

        # 4. Corrupted XLSX
        corrupted = _create_minimal_xlsx([], corrupted=True)
        r4 = self.client.post("/api/imports", files={"file": ("corrupt.xlsx", corrupted, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}, headers=zoo_h)
        self.assertEqual(r4.status_code, 400)
        self.assertEqual(_err_code(r4), "INVALID_WORKBOOK")
        self.assertEqual(self.client.get("/api/herd/summary", headers=zoo_h).json()["animals"]["total"], 2)

        # 5. Valid book with 1 error row
        reg_with_err = [
            ["Инв. №", "ИНЖ", "Кличка", "Пол", "Порода", "Дата рождения",
             "Мать", "Отец", "Происхождение", "Номер страны происхождения",
             "Дата поступления", "Группа", "Статус", "Примечание"],
            ["2001", "KZT2001", "Ромашка", "Тёлка", "Голштинская", "2020-01-01",
             None, None, None, None, "2020-01-01", "Группа 1", "в стаде", None],
            ["2002", "KZT2002", "Лютик", "Тёлка", "Голштинская", "INVALID_DATE_ABC",
             None, None, None, None, "2020-01-01", "Группа 1", "в стаде", None],
        ]
        book5 = _create_minimal_xlsx(reg_with_err)
        r5 = self.client.post("/api/imports", files={"file": ("book5.xlsx", book5, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}, headers=zoo_h)
        self.assertEqual(r5.status_code, 200)
        self.assertEqual(r5.json()["status"], "completed")

        # 6. Second valid book with 3 animals
        reg_book6 = [
            ["Инв. №", "ИНЖ", "Кличка", "Пол", "Порода", "Дата рождения",
             "Мать", "Отец", "Происхождение", "Номер страны происхождения",
             "Дата поступления", "Группа", "Статус", "Примечание"],
            ["3001", "KZT3001", "А1", "Тёлка", "Голштинская", "2020-01-01", None, None, None, None, "2020-01-01", "Группа 1", "в стаде", None],
            ["3002", "KZT3002", "А2", "Тёлка", "Голштинская", "2020-01-01", None, None, None, None, "2020-01-01", "Группа 1", "в стаде", None],
            ["3003", "KZT3003", "А3", "Тёлка", "Голштинская", "2020-01-01", None, None, None, None, "2020-01-01", "Группа 1", "в стаде", None],
        ]
        book6 = _create_minimal_xlsx(reg_book6)
        r6 = self.client.post("/api/imports", files={"file": ("book6.xlsx", book6, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}, headers=zoo_h)
        self.assertEqual(r6.status_code, 200)
        self.assertEqual(self.client.get("/api/herd/summary", headers=zoo_h).json()["animals"]["total"], 3)

        # Rollback / activate previous import (init_id with 2 animals)
        r_act = self.client.post(f"/api/imports/{init_id}/activate", headers=zoo_h)
        self.assertEqual(r_act.status_code, 200)
        self.assertEqual(r_act.json()["status"], "activated")

        # Verify active import is now init_id and herd shows 2 animals again!
        r_herd_rolled = self.client.get("/api/herd/summary", headers=zoo_h)
        self.assertEqual(r_herd_rolled.json()["importId"], init_id)
        self.assertEqual(r_herd_rolled.json()["animals"]["total"], 2)

    # =========================================================================
    # Task 3: Non-blocking import off HTTP event loop & concurrency protection
    # =========================================================================

    def test_task3_import_does_not_block_http_and_rejects_parallel_upload(self):
        zoo_h = self._headers(self.zoo_token)

        r_health = self.client.get("/api/health")
        self.assertEqual(r_health.status_code, 200)

        acquired = main._import_lock.acquire(blocking=False)
        self.assertTrue(acquired)
        try:
            dummy_xlsx = _create_minimal_xlsx([["Инв. №", "ИНЖ"], ["1", "K1"]])
            r_par = self.client.post("/api/imports", files={"file": ("par.xlsx", dummy_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}, headers=zoo_h)
            self.assertEqual(r_par.status_code, 409)
            self.assertEqual(_err_code(r_par), "IMPORT_IN_PROGRESS")

            t0 = time.perf_counter()
            r_health2 = self.client.get("/api/health")
            elapsed = time.perf_counter() - t0
            self.assertEqual(r_health2.status_code, 200)
            self.assertLess(elapsed, 0.5)
        finally:
            main._import_lock.release()

    # =========================================================================
    # Task 4: Historical Cutoff Semantics (birth_date > as_of, as_of == birth_date)
    # =========================================================================

    def test_task4_historical_cutoff_semantics(self):
        zoo_h = self._headers(self.zoo_token)
        now = datetime.now(timezone.utc).isoformat()
        with db.connect(self.test_db_path) as conn:
            conn.execute("INSERT INTO imports (id, file_name, file_hash, status, importer_ver, imported_at) VALUES ('imp_h','f.xlsx','h','completed','2','2026-01-01T00:00:00Z')")
            conn.execute("INSERT INTO animals (id, created_at, updated_at) VALUES ('cow-future-born', ?, ?)", (now, now))
            conn.execute("INSERT INTO animals (id, created_at, updated_at) VALUES ('cow-already-born', ?, ?)", (now, now))
            conn.execute("""
                INSERT INTO animal_snapshots (animal_id, import_id, inventory_number, inj, name, status, birth_date, current_group)
                VALUES ('cow-future-born','imp_h','501','KZT501','Малышка','в стаде','2020-04-14','Телята')
            """)
            conn.execute("""
                INSERT INTO animal_snapshots (animal_id, import_id, inventory_number, inj, name, status, birth_date, current_group)
                VALUES ('cow-already-born','imp_h','502','KZT502','Взрослая','в стаде','2018-01-01','Дойное 1')
            """)

        # 1. Cutoff before birth: 2020-01-01
        cutoff_pre = "2020-01-01"
        r_pre_pass = self.client.get(f"/api/animals/cow-future-born?as_of={cutoff_pre}", headers=zoo_h)
        self.assertEqual(r_pre_pass.status_code, 200)
        state_pre = r_pre_pass.json()["computedState"]
        self.assertEqual(state_pre["status"], "Не родилась")
        self.assertEqual(state_pre["statusCategory"], "unknown")
        self.assertTrue(state_pre.get("excludedByBirthDate"))
        self.assertTrue(any("позже даты среза" in c for c in state_pre.get("contradictions", [])))

        # 2. Cutoff on day of birth: 2020-04-14
        cutoff_birth = "2020-04-14"
        r_birth_pass = self.client.get(f"/api/animals/cow-future-born?as_of={cutoff_birth}", headers=zoo_h)
        self.assertEqual(r_birth_pass.status_code, 200)
        state_birth = r_birth_pass.json()["computedState"]
        self.assertNotEqual(state_birth["status"], "Не родилась")
        self.assertEqual(state_birth["statusCategory"], "unknown")  # Birth alone does not date the registry's current status.

        # 3. Verify herd summary count matches list_animals count for cows on 2020-01-01
        # From 2 cows, only 1 was born by cutoff -> herd total=1, group sum=1
        r_sum = self.client.get(f"/api/herd/summary?as_of={cutoff_pre}", headers=zoo_h)
        self.assertEqual(r_sum.status_code, 200)
        sum_data = r_sum.json()
        self.assertEqual(sum_data["animals"]["total"], 1)
        self.assertEqual(sum_data["animals"]["active"], 0)
        self.assertEqual(sum_data["animals"]["unknown"], 1)
        self.assertEqual(sum(g["count"] for g in sum_data["groups"]), 1)

        r_list = self.client.get(f"/api/animals?as_of={cutoff_pre}", headers=zoo_h)
        self.assertEqual(r_list.status_code, 200)
        self.assertEqual(r_list.json()["total"], 1)
        self.assertEqual(len(r_list.json()["items"]), 1)
        self.assertEqual(r_list.json()["items"][0]["id"], "cow-already-born")

        # Second animal is accessible via direct link with clear note/contradiction
        r_direct = self.client.get(f"/api/animals/cow-future-born?as_of={cutoff_pre}", headers=zoo_h)
        self.assertEqual(r_direct.status_code, 200)
        self.assertEqual(r_direct.json()["computedState"]["status"], "Не родилась")
        self.assertTrue(r_direct.json()["computedState"]["excludedByBirthDate"])

    # =========================================================================
    # Task 5: Zootechnician inventory number correction & conflict validation
    # =========================================================================

    def test_task5_zootechnician_resolves_inventory_number_and_rejects_duplicate(self):
        zoo_h = self._headers(self.zoo_token)
        vet_h = self._headers(self.vet_token)
        now = datetime.now(timezone.utc).isoformat()
        with db.connect(self.test_db_path) as conn:
            conn.execute("INSERT INTO imports (id, file_name, file_hash, status, importer_ver, imported_at) VALUES ('imp_inv','f.xlsx','h_inv','completed','2','2026-01-01T00:00:00Z')")
            conn.execute("INSERT INTO animals (id, created_at, updated_at) VALUES ('cow-A', ?, ?)", (now, now))
            conn.execute("INSERT INTO animals (id, created_at, updated_at) VALUES ('cow-B', ?, ?)", (now, now))
            conn.execute("INSERT INTO animal_snapshots (animal_id, import_id, inventory_number, inj, name, status, current_group) VALUES ('cow-A','imp_inv','101','KZT101','Зорька','в стаде','Группа 1')")
            conn.execute("INSERT INTO animal_snapshots (animal_id, import_id, inventory_number, inj, name, status, current_group) VALUES ('cow-B','imp_inv','102','KZT102','Буренка','в стаде','Группа 1')")
            conn.execute("INSERT INTO animal_identifiers (animal_id, id_type, value, import_id) VALUES ('cow-A', 'inventory', '101', 'imp_inv')")
            conn.execute("INSERT INTO animal_identifiers (animal_id, id_type, value, import_id) VALUES ('cow-B', 'inventory', '102', 'imp_inv')")

        # 1. Non-zootechnician (vet) gets 403
        r_vet = self.client.patch("/api/animals/cow-A/fields", json={"fieldVersion": self.client.get("/api/animals/cow-A", headers=zoo_h).json()["fieldVersion"], "fields": {"inventory_number": "103"}, "note": "Проверка"}, headers=vet_h)
        self.assertEqual(r_vet.status_code, 403)

        # 2. Zootechnician tries to assign already occupied inventory number 102 to cow-A -> 409 IDENTITY_CONFLICT
        r_dup = self.client.patch("/api/animals/cow-A/fields", json={"fieldVersion": self.client.get("/api/animals/cow-A", headers=zoo_h).json()["fieldVersion"], "fields": {"inventory_number": "102"}, "note": "Ошибочное дублирование"}, headers=zoo_h)
        self.assertEqual(r_dup.status_code, 409)
        self.assertEqual(_err_code(r_dup), "IDENTITY_CONFLICT")

        # 3. Zootechnician assigns free confirmed number 103 with note -> 200 OK
        r_ok = self.client.patch("/api/animals/cow-A/fields", json={"fieldVersion": self.client.get("/api/animals/cow-A", headers=zoo_h).json()["fieldVersion"], "fields": {"inventory_number": "103"}, "note": "Сверено с актом мечения №45"}, headers=zoo_h)
        self.assertEqual(r_ok.status_code, 200)

        # 4. Verify passport reflects new inventory number 103
        r_pass = self.client.get("/api/animals/cow-A", headers=zoo_h)
        self.assertEqual(r_pass.status_code, 200)
        self.assertEqual(r_pass.json()["identity"]["inventoryNumber"], "103")


if __name__ == "__main__":
    unittest.main()
