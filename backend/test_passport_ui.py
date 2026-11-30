"""HTTP regressions for passport corrections and user-facing search (temporary DB)."""
import gc
import json
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timezone, timedelta
from pathlib import Path

from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook

import db
import main
from importer import SHEETS, import_workbook


def fixture(path):
    workbook = Workbook()
    workbook.remove(workbook.active)
    for name in SHEETS:
        sheet = workbook.create_sheet(name)
        if name == "Реестр":
            sheet.append(["Инв. №", "ИНЖ", "Кличка", "Статус", "Группа", "Мать", "Отец"])
            sheet.append(["1001", "KZ1001", "Зорька", "в стаде", None, "M1", "Bull1"])
            sheet.append(["2003", "KZ2003", "Берта", "погибла", "Группа 1", None, None])
        elif name == "Перемещения":
            sheet.append(["Дата", "Инв. №", "Откуда", "Куда"])
            sheet.append(["2022-01-01", "1001", "Группа 0", "Старая группа"])
        else:
            sheet.append(["Дата"])
    workbook.save(path)
    workbook.close()


class PassportUIRegression(unittest.TestCase):
    def test_passport_marks_fallback_snapshot_outside_selected_registry(self):
        other_file = Path(self.directory.name) / "other-registry.xlsx"
        fixture(other_file)
        with closing(load_workbook(other_file)) as workbook:
            registry = workbook["Реестр"]
            registry.delete_rows(2, registry.max_row - 1)
            registry.append(["9001", "KZ9001", "Лира", "в стаде", "Группа 1"])
            workbook.save(other_file)
        other_import = import_workbook(other_file)

        url = f"/api/animals/{self.animal}"
        original = self.client.get(url, headers=self.headers, params={"import_id": self.import_id})
        other = self.client.get(url, headers=self.headers, params={"import_id": other_import})
        self.assertEqual(original.status_code, 200)
        self.assertEqual(other.status_code, 200)
        self.assertIs(original.json()["inSelectedRegistry"], True)
        self.assertIs(other.json()["inSelectedRegistry"], False)
        self.assertEqual(other.json()["identity"]["name"], original.json()["identity"]["name"])

    def test_unicode_search_matches_cyrillic_case_and_preserves_display(self):
        for search in ('Зорька','зорька','ЗОРЬКА'):
            response=self.client.get('/api/animals',params={'search':search},headers=self.headers)
            self.assertEqual(response.status_code,200,response.text)
            self.assertEqual(response.json()['total'],1)
            self.assertEqual(response.json()['items'][0]['name'],'Зорька')

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="bovid_passport_ui_")
        self.original_path = db.DB_PATH
        db.DB_PATH = Path(self.directory.name) / "test.db"
        db.init_db()
        self.file = Path(self.directory.name) / "fixture.xlsx"
        fixture(self.file)
        self.import_id = import_workbook(self.file)
        self.client = TestClient(main.app)
        self.headers = self.login("zootechnician", "zootech123")
        self.animal = self.client.get("/api/animals?search=1001", headers=self.headers).json()["items"][0]["id"]

    def tearDown(self):
        self.client.close()
        db.DB_PATH = self.original_path
        gc.collect()
        self.directory.cleanup()

    def login(self, username, password):
        response = self.client.post("/api/auth/login", json={"username": username, "password": password})
        self.assertEqual(response.status_code, 200)
        return {"Authorization": "Bearer " + response.json()["token"]}

    def test_search_ignores_technical_identifiers(self):
        connection = db.connect()
        other = connection.execute("SELECT animal_id FROM animal_identifiers WHERE id_type='inj' AND value='KZ2003'").fetchone()[0]
        connection.execute("INSERT INTO animal_identifiers(animal_id,import_id,id_type,value) VALUES(?,?,?,?)",
                           (other, self.import_id, "source_origin", "hash-containing-1001"))
        connection.commit()
        connection.close()
        response = self.client.get("/api/animals?search=1001", headers=self.headers).json()
        self.assertEqual([row["inventoryNumber"] for row in response["items"]], ["1001"])
        self.assertIsInstance(response["items"][0]["missing"], list)
        other = self.client.get("/api/animals?search=2003", headers=self.headers).json()["items"][0]
        self.assertEqual(other["statusCategory"], "exited")

    def test_correction_survives_import_without_changing_source(self):
        original = self.client.get(f"/api/animals/{self.animal}", headers=self.headers).json()
        self.assertEqual(original["identity"]["mother"], "M1")
        self.assertEqual(original["computedState"]["currentGroup"], "Старая группа")
        response = self.client.patch(f"/api/animals/{self.animal}/fields", headers=self.headers,
            json={"fieldVersion": original["fieldVersion"], "fields": {"mother": "M2", "current_group": "Подтверждённая группа"}, "note": "Сверено с журналом"})
        self.assertEqual(response.status_code, 200, response.text)
        import_workbook(self.file, reprocess=True)
        current = self.client.get(f"/api/animals/{self.animal}", headers=self.headers).json()
        self.assertEqual(current["identity"]["mother"], "M2")
        self.assertEqual(current["computedState"]["currentGroup"], "Подтверждённая группа")
        self.assertNotIn("GROUP", current["completeness"]["missing"])
        summary = self.client.get("/api/herd/summary", headers=self.headers).json()
        self.assertIn("Подтверждённая группа", [group["name"] for group in summary["groups"]])
        connection = db.connect()
        source = json.loads(connection.execute("SELECT values_json FROM source_rows WHERE sheet_name='Реестр' ORDER BY id LIMIT 1").fetchone()[0])
        self.assertEqual(source["Мать"], "M1")
        self.assertIsNone(source["Группа"])
        self.assertEqual(connection.execute("SELECT count(*) FROM audit_log WHERE action='correct_passport_fields'").fetchone()[0], 1)
        connection.close()
        now = datetime.now(timezone(timedelta(hours=5))).strftime("%Y-%m-%d")
        movement = self.client.post("/api/events", headers=self.headers,
            json={"animalId": self.animal, "type": "movement", "date": now, "to_group": "Новая группа"})
        self.assertEqual(movement.status_code, 200)
        current = self.client.get(f"/api/animals/{self.animal}", headers=self.headers).json()
        self.assertEqual(current["computedState"]["currentGroup"], "Новая группа")

    def test_correction_permissions_and_validation(self):
        operator = self.login("operator", "operator123")
        path = f"/api/animals/{self.animal}/fields"
        payload = {"fields": {"name": "Новое имя"}, "note": "Проверка"}
        self.assertEqual(self.client.patch(path, json=payload).status_code, 401)
        self.assertEqual(self.client.patch(path, headers=operator, json=payload).status_code, 403)
        for bad in [{"fields": {"name": "Имя"}}, {"fields": {"inj": "NEW"}, "note": "test"},
                    {"fields": {"birth_date": "2099-01-01"}, "note": "test"}]:
            self.assertEqual(self.client.patch(path, headers=self.headers, json=bad).status_code, 422)


if __name__ == "__main__":
    unittest.main()
