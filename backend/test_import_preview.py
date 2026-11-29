"""Preview isolation, explicit publication, stale confirmation and durable retries."""
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from openpyxl import load_workbook
import db
import main
import import_preview
from test_passport_ui import fixture


class ImportPreviewTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.old = db.DB_PATH
        db.DB_PATH = Path(self.directory.name)/'test.db'
        db.init_db()
        self.path = Path(self.directory.name)/'fixture.xlsx'
        fixture(self.path)
        self.client = TestClient(main.app)
        self.headers = self.login('zootechnician','zootech123')

    def tearDown(self):
        self.client.close()
        db.DB_PATH = self.old
        self.directory.cleanup()

    def login(self, username, password):
        response = self.client.post('/api/auth/login',json={'username':username,'password':password})
        self.assertEqual(response.status_code,200,response.text)
        return {'Authorization':'Bearer '+response.json()['token']}

    def upload(self, content=None):
        response = self.client.post('/api/imports',headers=self.headers,files={'file':('base.xlsx',content or self.path.read_bytes())})
        self.assertEqual(response.status_code,200,response.text)
        return response.json()

    def smaller(self):
        book = load_workbook(self.path)
        book['Реестр'].delete_rows(3)
        book['Реестр']['C2'] = 'Подтверждённое новое имя'
        stream=io.BytesIO();book.save(stream);book.close()
        return stream.getvalue()

    def preview(self, content=None):
        response=self.client.post('/api/import-previews',headers=self.headers,files={'file':('candidate.xlsx',content or self.smaller())})
        self.assertEqual(response.status_code,200,response.text)
        return response.json()

    def summary(self):
        return self.client.get('/api/herd/summary',headers=self.headers).json()

    def confirm(self, preview):
        return self.client.post('/api/import-previews/'+preview['previewId']+'/activate',headers=self.headers)

    def test_preview_does_not_change_sources_animals_or_active_dataset(self):
        original=self.upload()
        with db.connect() as conn:
            before=[conn.execute('SELECT COUNT(*) FROM '+table).fetchone()[0] for table in ('imports','animals','events','source_rows')]
        preview=self.preview()
        self.assertEqual(preview['delta'],{'before':2,'after':1,'added':0,'removed':1})
        self.assertEqual(self.summary()['importId'],original['importId'])
        self.assertEqual(self.summary()['animals']['total'],2)
        with db.connect() as conn:
            self.assertEqual(before,[conn.execute('SELECT COUNT(*) FROM '+table).fetchone()[0] for table in ('imports','animals','events','source_rows')])
        restored=self.client.get('/api/import-previews/'+preview['previewId'],headers=self.headers)
        self.assertEqual(restored.json()['status'],'ready')

    def test_confirmation_preserves_new_manual_work_and_is_idempotent_after_client_restart(self):
        original=self.upload();preview=self.preview()
        animal=self.client.get('/api/animals?search=1001',headers=self.headers).json()['items'][0]['id']
        operator=self.login('operator','operator123')
        event=self.client.post('/api/events',headers=operator,json={'animalId':animal,'type':'milk_test','date':'2022-01-02','milk_kg':27.25})
        self.assertEqual(event.status_code,200,event.text)
        confirmed=self.confirm(preview)
        self.assertEqual(confirmed.status_code,200,confirmed.text)
        self.assertEqual(self.summary()['animals']['total'],1)
        self.assertNotEqual(self.summary()['importId'],original['importId'])
        events=self.client.get('/api/animals/'+animal+'/events',headers=self.headers).json()['items']
        self.assertIn(event.json()['id'],[item['id'] for item in events])
        self.client.close();self.client=TestClient(main.app)
        repeated=self.confirm(preview)
        self.assertEqual(repeated.json(),confirmed.json())
        state=self.client.get('/api/import-previews/'+preview['previewId'],headers=self.headers).json()
        self.assertEqual(state['status'],'activated')
        with db.connect() as conn:self.assertEqual(conn.execute('SELECT COUNT(*) FROM imports').fetchone()[0],2)

    def test_changed_active_dataset_requires_another_preview(self):
        self.upload();preview=self.preview();new=self.upload(self.smaller())
        response=self.confirm(preview)
        self.assertEqual(response.status_code,409,response.text)
        self.assertEqual(response.json()['detail']['error'],'ACTIVE_IMPORT_CHANGED')
        self.assertEqual(self.summary()['importId'],new['importId'])

    def test_initial_preview_and_failed_publication_never_become_active_by_fallback(self):
        preview=self.preview(self.path.read_bytes())
        self.assertIsNone(self.summary()['importId'])
        with patch('main._audit',side_effect=RuntimeError('Audit unavailable')):
            with self.assertRaises(RuntimeError):self.confirm(preview)
        self.assertIsNone(self.summary()['importId'])
        self.assertEqual(self.confirm(preview).status_code,200)
        self.assertEqual(self.summary()['animals']['total'],2)

    def test_expiry_ownership_and_rollback_version(self):
        original=self.upload();preview=self.preview()
        manager=self.login('manager','manager123')
        self.assertEqual(self.client.get('/api/import-previews/'+preview['previewId'],headers=manager).status_code,403)
        metadata,_=import_preview.paths(db.DB_PATH,preview['previewId'])
        manifest=json.loads(metadata.read_text(encoding='utf-8'));manifest['userId']='another-user'
        import_preview.save(db.DB_PATH,manifest)
        self.assertEqual(self.confirm(preview).status_code,404)
        manifest['userId']=self.client.get('/api/auth/me',headers=self.headers).json()['id']
        manifest['expiresAt']='2000-01-01T00:00:00+00:00';import_preview.save(db.DB_PATH,manifest)
        self.assertEqual(self.confirm(preview).status_code,410)
        new=self.upload(self.smaller())
        response=self.client.post('/api/imports/'+original['importId']+'/activate',headers=self.headers,json={'expectedActiveImportId':original['importId']})
        self.assertEqual(response.status_code,409)
        response=self.client.post('/api/imports/'+original['importId']+'/activate',headers=self.headers,json={'expectedActiveImportId':new['importId']})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.summary()['animals']['total'],2)


if __name__=='__main__':unittest.main()
