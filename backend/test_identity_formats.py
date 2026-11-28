"""Regressions for real workbook identity formats, without name-based merging."""
import gc
import json
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient
from openpyxl import load_workbook

import db
import main
from importer import import_workbook
from test_passport_ui import fixture


class IdentityFormats(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bovid_formats_")
        self.original = db.DB_PATH
        db.DB_PATH = Path(self.temp.name) / "test.db"
        db.init_db()
        self.path = Path(self.temp.name) / "animals.xlsx"
        fixture(self.path)
        book = load_workbook(self.path)
        registry = book['Реестр']
        registry['B2'] = 'KZ T1 23456789'
        registry['B3'] = 'KZT987654321'
        registry.append(['2004', 'KZT555555555', 'Берта', 'в стаде'])
        # A normalized collision must remain ambiguous even with an exact raw match.
        registry.append(['2005', 'KZ T5 55555555', 'Другая', 'в стаде'])
        registry.append(['2006', 'T222222222', 'Без префикса', 'в стаде'])
        sheet = book['Ветмероприятия']
        sheet.delete_rows(1, sheet.max_row)
        sheet.append(['Дата', 'ИНЖ'])
        for key in ['kzt123456789', ' KZT123456789 ', 'T123456789', 'KZT555555555', 'KZT111111111', 'KZT222222222']:
            sheet.append(['2022-01-01', key])
        sheet = book['Ветжурнал']
        sheet.delete_rows(1, sheet.max_row)
        sheet.append(['Дата', 'Животное'])
        for key in ['1001 Зорька', '1001.0 Зорька', 'Зорька', 'Берта']:
            sheet.append(['2022-01-01', key])
        sheet = book['Выбытие']
        sheet.delete_rows(1, sheet.max_row)
        sheet.append(['Дата', 'ИНЖ', 'Инв. №'])
        for inj, number in [('kzt123456789','1001'), ('KZT111111111','1001'), ('KZT987654321','1001')]:
            sheet.append(['2022-01-01', inj, number])
        book.save(self.path)
        book.close()
        self.iid = import_workbook(self.path)
        self.client = TestClient(main.app)
        token = self.client.post('/api/auth/login', json={'username':'zootechnician','password':'zootech123'}).json()['token']
        self.headers = {'Authorization': 'Bearer '+token}

    def tearDown(self):
        self.client.close()
        db.DB_PATH = self.original
        gc.collect()
        self.temp.cleanup()

    def events(self, sheet):
        with db.connect() as conn:
            return [dict(r) for r in conn.execute('SELECT * FROM events WHERE import_id=? AND source_sheet=? ORDER BY source_row', (self.iid,sheet))]

    def test_whitespace_case_only_normalization_and_collision(self):
        events = self.events('Ветмероприятия')
        self.assertEqual([e['resolution_status'] for e in events], ['resolved','resolved','unresolved','ambiguous','unresolved','unresolved'])
        self.assertEqual(events[0]['animal_id'],events[1]['animal_id'])
        self.assertIsNone(events[2]['animal_id'])
        with db.connect() as conn:
            raw = json.loads(conn.execute('SELECT values_json FROM source_rows WHERE id=?',(events[0]['source_row_id'],)).fetchone()[0])
        self.assertEqual(raw['ИНЖ'],'kzt123456789')

    def test_mixed_number_name_and_name_only(self):
        events = self.events('Ветжурнал')
        self.assertEqual([e['resolution_status'] for e in events], ['resolved','resolved','unresolved','unresolved'])
        self.assertEqual(events[0]['animal_id'],events[1]['animal_id'])
        response = self.client.get('/api/problems?code=UNRESOLVED_REFERENCE&sheet=Ветжурнал&status=open',headers=self.headers)
        self.assertEqual(response.status_code,200)
        for problem in response.json()['items']:
            self.assertTrue(problem['details']['candidateAnimalIds'])
            self.assertIn(problem['details']['reason'],['NAME_ONLY','AMBIGUOUS_NAME'])

    def test_missing_prefix_suggestion_is_not_an_automatic_binding(self):
        result=self.client.get('/api/problems?code=UNRESOLVED_REFERENCE&sheet=Ветмероприятия',headers=self.headers).json()
        suggested=[p for p in result['items'] if p['details']['reason']=='INCOMPLETE_INJ_PREFIX']
        self.assertEqual(len(suggested),2)
        self.assertEqual(len(suggested[0]['details']['candidateAnimalIds']),1)
        self.assertTrue(result['groups'])
        self.assertEqual(result['total'],3)
        filtered=self.client.get('/api/problems?code=UNRESOLVED_REFERENCE&sheet=Ветмероприятия&reason=INCOMPLETE_INJ_PREFIX',headers=self.headers).json()
        self.assertEqual(filtered['total'],2)

    def test_two_keys_do_not_bypass_conflict_after_normalization(self):
        self.assertEqual([e['resolution_status'] for e in self.events('Выбытие')], ['resolved','conflict','conflict'])

    def test_rebind_persists_and_open_queue_excludes_resolved(self):
        problems=self.client.get('/api/problems?code=UNRESOLVED_REFERENCE&sheet=Ветмероприятия&status=open',headers=self.headers).json()
        problem=next(p for p in problems['items'] if p['details']['reason']=='INCOMPLETE_INJ_PREFIX')
        animal=problem['details']['candidateAnimalIds'][0]
        response=self.client.post(f"/api/problems/{problem['id']}/resolution",headers=self.headers,json={'animalId':animal,'note':'Проверено по источнику'})
        self.assertEqual(response.status_code,200,response.text)
        result=self.client.get('/api/problems?code=UNRESOLVED_REFERENCE&sheet=Ветмероприятия&status=open',headers=self.headers).json()
        self.assertEqual(result['total'],2)
        result=self.client.get('/api/problems?code=UNRESOLVED_REFERENCE&sheet=Ветмероприятия&status=resolved',headers=self.headers).json()
        self.assertEqual(result['total'],1)
        updated = next(event for event in self.events('Ветмероприятия') if event['source_row'] == problem['source']['row'])
        self.assertEqual(updated['animal_id'],animal)


if __name__ == '__main__':
    unittest.main()
