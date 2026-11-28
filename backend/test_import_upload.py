"""HTTP upload regressions: new file, duplicate, retry and visible rejection."""
import gc
import io
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook

import db
import main
from test_passport_ui import fixture


class ImportUpload(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bovid_upload_")
        self.original = db.DB_PATH
        db.DB_PATH = Path(self.temp.name) / "test.db"
        db.init_db()
        self.path = Path(self.temp.name) / "animals.xlsx"
        fixture(self.path)
        self.content = self.path.read_bytes()
        self.client = TestClient(main.app)
        token = self.client.post("/api/auth/login", json={"username": "zootechnician", "password": "zootech123"}).json()["token"]
        self.headers = {"Authorization": "Bearer " + token}

    def tearDown(self):
        self.client.close()
        db.DB_PATH = self.original
        gc.collect()
        self.temp.cleanup()

    def upload(self, content=None, name="animals.xlsx", reprocess=False):
        return self.client.post(f"/api/imports?reprocess={str(reprocess).lower()}",
            headers=self.headers, files={"file": (name, self.content if content is None else content)})

    def test_duplicate_reports_reuse_without_renaming_original(self):
        first = self.upload()
        self.assertEqual(first.status_code, 200)
        self.assertFalse(first.json()["reused"])
        second = self.upload(name="renamed.xlsx")
        self.assertEqual(second.status_code, 200)
        self.assertTrue(second.json()["reused"])
        self.assertEqual(second.json()["submittedFileName"], "renamed.xlsx")
        self.assertEqual(second.json()["fileName"], "animals.xlsx")
        self.assertEqual(first.json()["importId"], second.json()["importId"])
        third = self.upload(reprocess=True)
        self.assertEqual(third.status_code, 200)
        self.assertFalse(third.json()["reused"])
        self.assertNotEqual(first.json()["importId"], third.json()["importId"])

    def test_changed_file_becomes_current(self):
        first = self.upload().json()
        workbook = load_workbook(self.path)
        workbook["Реестр"]["C2"] = "Новое имя"
        stream = io.BytesIO()
        workbook.save(stream)
        workbook.close()
        second = self.upload(stream.getvalue(), "updated.xlsx")
        self.assertEqual(second.status_code, 200)
        self.assertFalse(second.json()["reused"])
        self.assertNotEqual(first["importId"], second.json()["importId"])
        animal = self.client.get("/api/animals?search=1001", headers=self.headers).json()["items"][0]
        self.assertEqual(animal["name"], "Новое имя")

    def test_invalid_file_has_readable_error_and_keeps_active_data(self):
        first = self.upload().json()
        bad = self.upload(b"not an excel file", "broken.xlsx")
        self.assertEqual(bad.status_code, 400)
        self.assertEqual(bad.json()["detail"]["error"], "INVALID_WORKBOOK")
        self.assertTrue(bad.json()["detail"]["message"])
        workbook = Workbook()
        workbook.active.title = "Другая таблица"
        stream = io.BytesIO()
        workbook.save(stream)
        workbook.close()
        missing = self.upload(stream.getvalue(), "other.xlsx")
        self.assertEqual(missing.status_code, 400)
        self.assertIn("Реестр", missing.json()["detail"]["message"])
        connection = db.connect()
        self.assertEqual(main._current_import_id(connection), first["importId"])
        connection.close()

    def test_operator_is_denied_explicitly(self):
        token = self.client.post("/api/auth/login", json={"username": "operator", "password": "operator123"}).json()["token"]
        self.headers = {"Authorization": "Bearer " + token}
        response = self.upload()
        self.assertEqual(response.status_code, 403)
        self.assertTrue(response.json()["detail"]["message"])


if __name__ == "__main__":
    unittest.main()
