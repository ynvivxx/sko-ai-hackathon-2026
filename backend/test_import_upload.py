"""HTTP upload regressions: new file, duplicate, retry and visible rejection."""
import gc
import io
import tempfile
import unittest
import asyncio
import threading
import hashlib
from unittest.mock import patch
from pathlib import Path

from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook

import db
import main
import importer
from httpx import ASGITransport, AsyncClient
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

    def test_nonempty_registry_without_identifiers_does_not_replace_active_animals(self):
        first = self.upload().json()
        before = self.client.get('/api/animals', headers=self.headers).json()
        workbook = load_workbook(self.path)
        sheet = workbook['Реестр']
        sheet.delete_rows(2, sheet.max_row)
        sheet.append([None, None, 'Только кличка', 'в стаде', 'Группа', None, None])
        stream = io.BytesIO()
        workbook.save(stream)
        workbook.close()
        response = self.upload(stream.getvalue(), 'no-identifiers.xlsx')
        self.assertEqual(response.status_code, 400, response.text)
        self.assertEqual(response.json()['detail']['error'], 'NO_USABLE_REGISTRY')
        after = self.client.get('/api/animals', headers=self.headers).json()
        self.assertEqual(after['importId'], first['importId'])
        self.assertEqual(after['items'], before['items'])
        with db.connect() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM animals').fetchone()[0], 2)
            # A success record left by older code must not bypass new validation.
            conn.execute('INSERT INTO imports(id,file_name,file_hash,status,importer_ver,imported_at) VALUES(?,?,?,?,?,?)',
                ('old-unusable','old.xlsx',hashlib.sha256(stream.getvalue()).hexdigest(),'completed',importer.IMPORTER_VERSION,'2020-01-01T00:00:00Z'))
        self.assertEqual(self.upload(stream.getvalue(), 'old-unusable.xlsx').status_code, 400)
        self.assertEqual(self.client.get('/api/animals',headers=self.headers).json()['importId'], first['importId'])
        # A useful identity later in the sheet still makes the registry usable.
        workbook = load_workbook(self.path)
        workbook['Реестр'].insert_rows(2)
        workbook['Реестр']['C2'] = 'Примечание без номера'
        stream = io.BytesIO()
        workbook.save(stream)
        workbook.close()
        self.assertEqual(self.upload(stream.getvalue(), 'identity-later.xlsx').status_code, 200)

    def test_reading_old_data_during_real_open_import_transaction(self):
        first = self.upload().json()
        entered, release = threading.Event(), threading.Event()
        resolve = importer._resolve_or_create_animal

        def paused_resolution(*args, **kwargs):
            entered.set()
            if not release.wait(10):
                raise RuntimeError('Test did not release import transaction')
            return resolve(*args, **kwargs)

        async def exercise():
            async with AsyncClient(transport=ASGITransport(app=main.app), base_url='http://test') as client:
                task = asyncio.create_task(client.post('/api/imports?reprocess=true', headers=self.headers,
                    files={'file': ('new.xlsx', self.content)}))
                try:
                    self.assertTrue(await asyncio.to_thread(entered.wait, 5))
                    for endpoint in ('/api/health', '/api/animals?search=1001', '/api/milk-restrictions', '/api/herd/summary'):
                        result = await asyncio.wait_for(client.get(endpoint, headers=self.headers), timeout=2)
                        self.assertEqual(result.status_code, 200, result.text)
                        self.assertFalse(task.done(), 'Reader must finish while writer is still paused')
                        if endpoint == '/api/herd/summary':
                            self.assertEqual(result.json()['importId'], first['importId'])
                    competing = await client.post('/api/imports', headers=self.headers, files={'file': ('other.xlsx', self.content)})
                    self.assertEqual(competing.status_code, 409)
                finally:
                    release.set()
                    response = await asyncio.wait_for(task, timeout=10)
                self.assertEqual(response.status_code, 200, response.text)
                summary = (await client.get('/api/herd/summary', headers=self.headers)).json()
                self.assertEqual(summary['importId'], response.json()['importId'])

        with patch.object(importer, '_resolve_or_create_animal', side_effect=paused_resolution):
            asyncio.run(exercise())


if __name__ == "__main__":
    unittest.main()
