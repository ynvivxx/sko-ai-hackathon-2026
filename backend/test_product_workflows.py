"""Completed user workflows, isolated from the working database."""
import asyncio
import gc
import io
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from starlette.datastructures import UploadFile
from fastapi.testclient import TestClient
from openpyxl import load_workbook
import db
import main
from importer import import_workbook
from test_passport_ui import fixture
from animal_domain import display_reference, sex_category


class ProductWorkflows(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='bovid_workflow_')
        self.original=db.DB_PATH;db.DB_PATH=Path(self.temp.name)/'test.db';db.init_db()
        self.path=Path(self.temp.name)/'fixture.xlsx';fixture(self.path)
        book=load_workbook(self.path);registry=book['Реестр']
        registry['H1']='Пол';registry['H2']='тёлка';registry['H3']='бычок'
        registry['F2']='1003.0';registry['G2']='Bolero 011HO15017'
        registry.append(['1003','KZ1003','Ночка','в стаде','Группа 1',None,None,'корова'])
        sheet=book['Контрольные дойки'];sheet.delete_rows(1,sheet.max_row)
        sheet.append(['Test date','Animal ID','Milk (kg)']);sheet.append(['2022-01-02','2003',20])
        sheet=book['Быки'];sheet.delete_rows(1,sheet.max_row)
        sheet.append(['Код','Кличка']);sheet.append(['011HO15017','Bolero'])
        book.save(self.path);book.close();self.iid=import_workbook(self.path)
        self.client=TestClient(main.app);self.roles={}
        for name,password in [('zootechnician','zootech123'),('veterinarian','vet123'),('operator','operator123'),('manager','manager123')]:
            self.roles[name]={'Authorization':'Bearer '+self.client.post('/api/auth/login',json={'username':name,'password':password}).json()['token']}
        self.zoo=self.roles['zootechnician']
        self.animal=self.client.get('/api/animals?search=1001',headers=self.zoo).json()['items'][0]['id']
        self.male=self.client.get('/api/animals?search=2003',headers=self.zoo).json()['items'][0]['id']

    def tearDown(self):
        self.client.close();db.DB_PATH=self.original;gc.collect();self.temp.cleanup()

    def passport(self,animal=None):
        return self.client.get('/api/animals/'+(animal or self.animal),headers=self.zoo).json()

    def correct(self,fields,version=None):
        return self.client.patch(f'/api/animals/{self.animal}/fields',headers=self.zoo,
            json={'fields':fields,'note':'Сверено специалистом','fieldVersion':version or self.passport()['fieldVersion']})

    def test_inventory_correction_preserves_source_and_event_conflicts(self):
        with db.connect() as conn:
            before=dict(conn.execute('SELECT * FROM animal_snapshots WHERE animal_id=? AND import_id=?',(self.animal,self.iid)).fetchone())
            conn.execute("INSERT INTO problems(import_id,animal_id,code,severity,title,message) VALUES(?,?,'IDENTITY_CONFLICT','error','Проверка','Проверка события')",(self.iid,self.animal))
            conn.execute("INSERT INTO problems(import_id,animal_id,code,severity,title,message) VALUES(?,?,'CONTRADICTING_REGISTRY_DATA','warning','Реестр','Номер')",(self.iid,self.animal))
        response=self.correct({'inventory_number':'1272'})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.passport()['identity']['inventoryNumber'],'1272')
        self.assertEqual(self.client.get('/api/animals?search=1272',headers=self.zoo).json()['total'],1)
        with db.connect() as conn:
            self.assertEqual(before,dict(conn.execute('SELECT * FROM animal_snapshots WHERE animal_id=? AND import_id=?',(self.animal,self.iid)).fetchone()))
            self.assertIsNone(conn.execute("SELECT resolved_at FROM problems WHERE code='IDENTITY_CONFLICT' AND animal_id=?",(self.animal,)).fetchone()[0])
            self.assertIsNotNone(conn.execute("SELECT resolved_at FROM problems WHERE code='CONTRADICTING_REGISTRY_DATA' AND animal_id=?",(self.animal,)).fetchone()[0])
        self.assertEqual(self.correct({'inventory_number':'2003'}).status_code,409)
        self.assertEqual(self.correct({'inventory_number':None}).status_code,422)
        import_workbook(self.path,reprocess=True)
        self.assertEqual(self.passport()['identity']['inventoryNumber'],'1272')

    def test_passport_concurrency_and_roles(self):
        version=self.passport()['fieldVersion']
        self.assertEqual(self.correct({'name':'Первое исправление'},version).status_code,200)
        response=self.correct({'name':'Устаревшее исправление'},version)
        self.assertEqual(response.status_code,409)
        self.assertEqual(response.json()['detail']['error'],'PASSPORT_VERSION_CONFLICT')
        self.assertEqual(self.passport()['identity']['name'],'Первое исправление')
        for role in ('operator','veterinarian','manager'):
            self.assertEqual(self.client.patch(f'/api/animals/{self.animal}/fields',headers=self.roles[role],json={'fields':{'name':'X'},'note':'test','fieldVersion':version}).status_code,403)

    def test_binding_history_follows_the_row_across_imports(self):
        book = load_workbook(self.path)
        moves = book['Перемещения']
        moves['A2'] = 'неизвестно'
        moves['B2'] = '7777'
        book.save(self.path)
        old_import = import_workbook(self.path)

        def issue(import_id, code, row):
            issues = self.client.get('/api/problems', headers=self.zoo, params={
                'import_id': import_id, 'sheet': 'Перемещения', 'code': code,
            }).json()['items']
            return next(item['id'] for item in issues if item['source']['row'] == row)

        def rebind(problem_id, animal_id, note):
            response = self.client.post(f'/api/problems/{problem_id}/resolution', headers=self.zoo,
                json={'animalId': animal_id, 'note': note})
            self.assertEqual(response.status_code, 200, response.text)

        def history(problem_id):
            response = self.client.get(f'/api/problems/{problem_id}/resolution-history', headers=self.roles['manager'])
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()['items']

        original = issue(old_import, 'UNRESOLVED_REFERENCE', 2)
        self.assertEqual(history(original), [])
        for animal_id, note in [(self.animal, 'К A'), (self.male, 'К B'), (self.animal, 'Возврат к A')]:
            rebind(original, animal_id, note)
        decisions = history(original)
        self.assertEqual([d['resolutionNote'] for d in decisions], ['Возврат к A', 'К B', 'К A'])
        self.assertEqual([d['animal']['inventoryNumber'] for d in decisions], ['1001', '2003', '1001'])
        self.assertTrue(all(d['resolvedBy'] == 'zootechnician' and d['resolvedAt'] for d in decisions))
        self.assertEqual(self.client.get(f'/api/problems/{original}/resolution-history').status_code, 401)

        moves.insert_rows(2)
        for column, value in enumerate(['2022-01-01', '8888', 'Другая группа', 'Группа 2'], 1):
            moves.cell(row=2, column=column, value=value)
        book.save(self.path)
        book.close()
        new_import = import_workbook(self.path)
        unrelated = issue(new_import, 'UNRESOLVED_REFERENCE', 2)
        self.assertEqual(history(unrelated), [])
        rebind(unrelated, self.male, 'Для другой строки')
        transferred = issue(new_import, 'INVALID_DATE', 3)
        self.assertEqual(history(transferred), decisions)
        rebind(transferred, self.male, 'Уточнение в новом импорте')
        self.assertEqual(history(transferred)[1:], decisions)
        self.assertEqual(history(original), decisions)
        self.assertEqual([d['resolutionNote'] for d in history(unrelated)], ['Для другой строки'])

    def test_male_actions_blocked_without_losing_imported_history(self):
        for kind,fields in [('milk_test',{'milk_kg':20}),('calving',{}),('insemination',{'bull':'B1'})]:
            response=self.client.post('/api/events',headers=self.zoo,json={'animalId':self.male,'type':kind,'date':'2022-02-01',**fields})
            self.assertEqual(response.status_code,422,response.text)
            self.assertEqual(response.json()['detail']['error'],'EVENT_NOT_APPLICABLE')
        response=self.client.get(f'/api/animals/{self.male}/events?event_type=milk_test',headers=self.zoo)
        self.assertEqual(response.json()['total'],1)
        self.assertEqual(self.passport(self.male)['identity']['sexCategory'],'male')
        rows=self.client.get('/api/milk-restrictions?include_exited=true',headers=self.zoo).json()['items']
        self.assertNotIn(self.male,[r['id'] for r in rows])
        self.assertEqual(self.client.post('/api/events',headers=self.zoo,json={'animalId':self.animal,'type':'milk_test','date':'2022-02-01','milk_kg':20}).status_code,200)
        self.assertEqual(sex_category(None),'unknown')
        male=self.passport(self.male)
        response=self.client.patch(f'/api/animals/{self.male}/fields',headers=self.zoo,
            json={'fieldVersion':male['fieldVersion'],'fields':{'sex':'самка'},'note':'Исправлен ошибочный пол по первоисточнику'})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.passport(self.male)['identity']['sexCategory'],'female')
        with db.connect() as conn:
            self.assertEqual(conn.execute('SELECT sex FROM animal_snapshots WHERE animal_id=? AND import_id=?',(self.male,self.iid)).fetchone()[0],'бычок')

    def test_parent_references_are_readable_and_never_auto_confirmed(self):
        result=self.passport();ref=result['parentReferences']['mother']
        self.assertEqual(result['identity']['mother'],'1003.0')
        self.assertEqual(ref['display'],'1003');self.assertEqual(ref['candidateCount'],1)
        self.assertFalse(ref['confirmed']);self.assertTrue(result['registrySources'])
        self.assertEqual(display_reference('001003'),'001003')
        self.assertEqual(display_reference('Maverick'),'Maverick')
        self.assertEqual(result['parentReferences']['father']['status'],'candidate')

    def test_real_upload_keeps_http_available_and_survives_request_cancellation(self):
        original_import=main.import_workbook;started=threading.Event();release=threading.Event()
        paths=[]
        def slow_import(path,**kwargs):
            paths.append(path);started.set()
            if not release.wait(10):raise RuntimeError('test worker timed out')
            self.assertTrue(path.exists())
            return original_import(path,**kwargs)
        with db.connect() as conn:
            user=dict(conn.execute("SELECT * FROM users WHERE username='zootechnician'").fetchone())
        async def exercise():
            request=asyncio.create_task(main.upload_import(UploadFile(filename='fixture.xlsx',file=io.BytesIO(self.path.read_bytes())),False,True,user))
            try:
                for _ in range(500):
                    if started.is_set():break
                    await asyncio.sleep(.01)
                self.assertTrue(started.is_set())
                self.assertFalse(main._import_lock.acquire(blocking=False))
                self.assertEqual(self.client.get('/api/health').status_code,200)
                self.assertEqual(self.client.get('/api/animals',headers=self.zoo).status_code,200)
                self.assertEqual(self.client.get('/api/animals/'+self.animal,headers=self.zoo).status_code,200)
                request.cancel()
                with self.assertRaises(asyncio.CancelledError):await request
                self.assertTrue(paths[0].exists());self.assertTrue(main._import_lock.locked())
                response=self.client.post('/api/imports',headers=self.zoo,files={'file':('second.xlsx',self.path.read_bytes())})
                self.assertEqual(response.status_code,409)
            finally:
                release.set()
                if not request.done():
                    try:await request
                    except asyncio.CancelledError:pass
                for _ in range(1000):
                    if not main._import_lock.locked():break
                    await asyncio.sleep(.01)
                self.assertFalse(main._import_lock.locked())
        with patch('main.import_workbook',side_effect=slow_import):asyncio.run(exercise())
        self.assertFalse(paths[0].exists())
        self.assertEqual(self.client.post('/api/imports',headers=self.zoo,files={'file':('again.xlsx',self.path.read_bytes())}).status_code,200)


if __name__=='__main__':unittest.main()
