"""Contracts for passport tabs, manual fact validation and reversible history."""
import gc
import json
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from openpyxl import load_workbook

import db
import main
from importer import import_workbook
from test_passport_ui import fixture


class EventLifecycle(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='bovid_lifecycle_')
        self.original=db.DB_PATH
        db.DB_PATH=Path(self.temp.name)/'test.db'
        db.init_db()
        self.path=Path(self.temp.name)/'animals.xlsx'
        fixture(self.path)
        book=load_workbook(self.path)
        book['Реестр']['H1']='Дата рождения'
        book['Реестр']['H2']='2020-01-01'
        book['Реестр']['H3']='2020-01-01'
        for name,headers,values in [
            ('Ветжурнал',['Дата','Животное','Диагноз'],['2022-01-01','1001','Осмотр']),
            ('Ветмероприятия',['Дата','ИНЖ','Мероприятие'],['2022-01-02','KZ1001','Осмотр']),
            ('Контрольные дойки',['Test date','Animal ID','Milk (kg)'],['2022-02-01','1001',20]),
        ]:
            sheet=book[name];sheet.delete_rows(1,sheet.max_row);sheet.append(headers)
            for _ in range(40 if name=='Контрольные дойки' else 2):sheet.append(values)
        book.save(self.path);book.close()
        self.iid=import_workbook(self.path)
        self.client=TestClient(main.app)
        self.zoo=self.login('zootechnician','zootech123')
        self.vet=self.login('veterinarian','vet123')
        self.operator=self.login('operator','operator123')
        self.manager=self.login('manager','manager123')
        self.animal=self.client.get('/api/animals?search=1001',headers=self.zoo).json()['items'][0]['id']
        self.other=self.client.get('/api/animals?search=2003',headers=self.zoo).json()['items'][0]['id']

    def tearDown(self):
        self.client.close();db.DB_PATH=self.original;gc.collect();self.temp.cleanup()

    def login(self,user,password):
        return {'Authorization':'Bearer '+self.client.post('/api/auth/login',json={'username':user,'password':password}).json()['token']}

    def create(self,**changes):
        return self.client.post('/api/events',headers=self.zoo,json={
            'animalId':self.animal,'type':'movement','date':'2022-02-10','to_group':'Новая группа',**changes})

    def history(self,event_id):
        response=self.client.get(f'/api/events/{event_id}/history',headers=self.zoo)
        self.assertEqual(response.status_code,200,response.text)
        return response.json()

    def test_multi_type_filter_counts_before_pagination(self):
        url=f'/api/animals/{self.animal}/events'
        pages=[]
        for offset in [0,2]:
            response=self.client.get(url,headers=self.manager,params={'event_types':'treatment,vet_activity,treatment','limit':2,'offset':offset,'newest_first':'true','import_id':self.iid})
            self.assertEqual(response.status_code,200,response.text)
            result=response.json();self.assertEqual(result['total'],4)
            self.assertTrue(all(e['type'] in ['treatment','vet_activity'] for e in result['items']))
            pages.extend(e['id'] for e in result['items'])
        self.assertEqual(len(set(pages)),4)
        self.assertEqual(self.client.get(url,headers=self.zoo,params={'event_type':'milk_test'}).json()['total'],40)
        for params in [{'event_types':''},{'event_types':'treatment,'},{'event_types':'unknown'},{'event_types':'treatment','event_type':'movement'}]:
            self.assertEqual(self.client.get(url,headers=self.zoo,params=params).status_code,422)

    def test_manual_dates_required_finite_and_not_before_birth(self):
        for date in [None,'','bad','2099-01-01','2019-12-31']:
            response=self.create(date=date)
            self.assertEqual(response.status_code,422,response.text)
        response=self.create(date='10.02.2022')
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(response.json()['date'],'2022-02-10')

    def test_invalid_manual_date_has_readable_api_message(self):
        response = self.create(date='2022-02-30')
        self.assertEqual(response.status_code, 422)
        detail = response.json()['detail']
        self.assertEqual(detail['error'], 'INVALID_DATE')
        self.assertEqual(detail['message'], 'Дата «2022-02-30» не распознана. Используйте формат ГГГГ-ММ-ДД.')

    def test_manual_date_uses_farm_midnight(self):
        with patch('farm_time.datetime') as clock:
            clock.now.return_value=datetime(2022,1,1,18,59,59,tzinfo=timezone.utc)
            self.assertEqual(self.create(date='2022-01-02').status_code,422)
            clock.now.return_value=datetime(2022,1,1,19,0,0,tzinfo=timezone.utc)
            self.assertEqual(self.create(date='2022-01-02').status_code,200)

    def test_late_entry_before_exit_allowed_after_exit_blocked(self):
        exit_event=self.create(type='exit',date='2022-02-15',exit_type='продажа')
        self.assertEqual(exit_event.status_code,200,exit_event.text)
        self.assertEqual(self.create(date='2022-02-14').status_code,200)
        blocked=self.create(date='2022-02-16')
        self.assertEqual(blocked.status_code,409,blocked.text)
        self.assertEqual(blocked.json()['detail']['error'],'EVENT_AFTER_EXIT')
        cancelled=self.client.post(f"/api/events/{exit_event.json()['id']}/cancel",headers=self.zoo,json={'version':1,'note':'Ошибочно указано выбытие'})
        self.assertEqual(cancelled.status_code,200,cancelled.text)
        self.assertEqual(self.create(date='2022-02-16').status_code,200)

    def test_unknown_exit_date_is_explicit_warning_not_invented_date(self):
        result=self.create(animalId=self.other)
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(result.json()['warnings'][0]['code'],'EXIT_DATE_UNKNOWN')

    def test_correction_and_cancel_preserve_versions_and_recompute_group(self):
        created=self.create().json();eid=created['id']
        result=self.client.patch(f'/api/events/{eid}',headers=self.zoo,json={'version':1,'note':'Исправлена группа','data':{'to_group':'Правильная группа'}})
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(result.json()['version'],2)
        passport=self.client.get(f'/api/animals/{self.animal}?as_of=2022-03-01',headers=self.zoo).json()
        self.assertEqual(passport['computedState']['currentGroup'],'Правильная группа')
        cancelled=self.client.post(f'/api/events/{eid}/cancel',headers=self.zoo,json={'version':2,'note':'Запись внесена по ошибке'})
        self.assertEqual(cancelled.status_code,200,cancelled.text)
        self.assertEqual(cancelled.json()['recordStatus'],'cancelled')
        self.assertEqual(cancelled.json()['version'],3)
        history=self.history(eid)
        self.assertEqual([r['version'] for r in history['revisions']],[2,3])
        self.assertEqual(history['revisions'][0]['before']['data']['to_group'],'Новая группа')
        self.assertEqual(history['revisions'][0]['after']['data']['to_group'],'Правильная группа')
        active=self.client.get(f'/api/animals/{self.animal}/events',headers=self.zoo).json()
        all_events=self.client.get(f'/api/animals/{self.animal}/events?include_cancelled=true',headers=self.zoo).json()
        self.assertNotIn(eid,[e['id'] for e in active['items']])
        self.assertIn(eid,[e['id'] for e in all_events['items']])
        passport=self.client.get(f'/api/animals/{self.animal}?as_of=2022-03-01',headers=self.zoo).json()
        self.assertEqual(passport['computedState']['currentGroup'],'Старая группа')

    def test_stale_edit_and_invalid_edit_do_not_change_event(self):
        eid=self.create().json()['id']
        for payload,status in [({'version':0,'note':'reason','data':{'to_group':'bad'}},422),
                               ({'version':2,'note':'reason','data':{'to_group':'bad'}},409),
                               ({'version':1,'note':'','data':{'to_group':'bad'}},422),
                               ({'version':1,'note':'reason','date':'2099-01-01'},422),
                               ({'version':1,'note':'reason','data':{'to_group':''}},422)]:
            response=self.client.patch(f'/api/events/{eid}',headers=self.zoo,json=payload)
            self.assertEqual(response.status_code,status,response.text)
        history=self.history(eid)
        self.assertEqual(history['event']['version'],1);self.assertEqual(history['revisions'],[])

    def test_correcting_wrong_animal_moves_event_and_preserves_before_identity(self):
        eid=self.create().json()['id']
        response=self.client.patch(f'/api/events/{eid}',headers=self.zoo,json={'version':1,'note':'Выбрано другое животное','animalId':self.other})
        self.assertEqual(response.status_code,200,response.text)
        old=self.client.get(f'/api/animals/{self.animal}/events',headers=self.zoo).json()['items']
        new=self.client.get(f'/api/animals/{self.other}/events',headers=self.zoo).json()['items']
        self.assertNotIn(eid,[e['id'] for e in old]);self.assertIn(eid,[e['id'] for e in new])
        revision=self.history(eid)['revisions'][0]
        self.assertEqual(revision['before']['animalId'],self.animal)
        self.assertEqual(revision['after']['animalId'],self.other)

    def test_vet_and_operator_can_correct_their_event_types(self):
        for headers,event_type,data,changes in [
            (self.vet,'treatment',{'diagnosis':'Осмотр','milk_withhold_days':3},{'milk_withhold_days':4}),
            (self.operator,'milk_test',{'milk_kg':20},{'milk_kg':25}),
        ]:
            response=self.client.post('/api/events',headers=headers,json={'animalId':self.animal,'type':event_type,'date':'2022-02-10',**data})
            self.assertEqual(response.status_code,200,response.text)
            eid=response.json()['id']
            changed=self.client.patch(f'/api/events/{eid}',headers=headers,json={'version':1,'note':'Уточнено значение','data':changes})
            self.assertEqual(changed.status_code,200,changed.text)
            self.assertTrue(all(changed.json()['data'][key]==value for key,value in changes.items()))

    def test_cancellation_survives_application_restart_and_is_excluded_from_bulk_state(self):
        eid=self.create().json()['id']
        self.assertEqual(self.client.post(f'/api/events/{eid}/cancel',headers=self.zoo,json={'version':1,'note':'Ошибка'}).status_code,200)
        # Exercise the same startup migration on an existing file, then a fresh client.
        db.init_db()
        new_client=TestClient(main.app)
        try:
            history=new_client.get(f'/api/events/{eid}/history',headers=self.zoo).json()
            self.assertEqual(history['event']['recordStatus'],'cancelled')
            self.assertEqual(history['revisions'][0]['after']['version'],2)
        finally:new_client.close()
        book=load_workbook(self.path)
        for index in range(110):book['Реестр'].append([str(5000+index),f'KZ{5000+index}','Проверка','в стаде','Группа 1','M','F','2020-01-01'])
        book.save(self.path);book.close();import_workbook(self.path)
        result=self.client.get('/api/animals?limit=500',headers=self.zoo).json()
        self.assertEqual(next(a for a in result['items'] if a['id']==self.animal)['currentGroup'],'Старая группа')

    def test_permissions_and_source_immutability(self):
        eid=self.create().json()['id']
        for headers in [self.vet,self.operator,self.manager]:
            self.assertEqual(self.client.post(f'/api/events/{eid}/cancel',headers=headers,json={'version':1,'note':'test'}).status_code,403)
        self.assertEqual(self.client.post(f'/api/events/{eid}/cancel',json={'version':1,'note':'test'}).status_code,401)
        imported=self.client.get(f'/api/animals/{self.animal}/events?event_type=movement',headers=self.zoo).json()['items']
        imported=next(e for e in imported if e['source']['kind']=='excel')
        self.assertEqual(self.client.post(f"/api/events/{imported['id']}/cancel",headers=self.zoo,json={'version':1,'note':'test'}).status_code,409)
        self.assertEqual(self.client.post(f'/api/events/{eid}/rebind',headers=self.zoo,json={'animalId':self.other}).status_code,409)

    def test_idempotent_creation_does_not_resurrect_cancelled_event(self):
        body={'animalId':self.animal,'type':'movement','date':'2022-02-10','to_group':'Новая группа'}
        headers={**self.zoo,'Idempotency-Key':'lifecycle'}
        first=self.client.post('/api/events',headers=headers,json=body)
        eid=first.json()['id']
        self.client.post(f'/api/events/{eid}/cancel',headers=self.zoo,json={'version':1,'note':'ошибка'})
        replay=self.client.post('/api/events',headers=headers,json=body)
        self.assertEqual(replay.json(),first.json())
        self.assertEqual(self.history(eid)['event']['recordStatus'],'cancelled')
        import_workbook(self.path,reprocess=True)
        self.assertEqual(self.history(eid)['event']['recordStatus'],'cancelled')

    def test_concurrent_edits_only_one_wins(self):
        eid=self.create().json()['id'];barrier=threading.Barrier(2)
        def send(group):
            client=TestClient(main.app)
            try:
                barrier.wait(timeout=5)
                return client.patch(f'/api/events/{eid}',headers=self.zoo,json={'version':1,'note':'Проверено','data':{'to_group':group}}).status_code
            finally:client.close()
        with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(send,['A','B']))
        self.assertEqual(sorted(results),[200,409])
        self.assertEqual(len(self.history(eid)['revisions']),1)

    def test_audit_failure_rolls_back_revision_and_event(self):
        eid=self.create().json()['id'];client=TestClient(main.app,raise_server_exceptions=False)
        try:
            with patch('main._audit',side_effect=RuntimeError('injected failure')):
                response=client.patch(f'/api/events/{eid}',headers=self.zoo,json={'version':1,'note':'reason','data':{'to_group':'changed'}})
            self.assertEqual(response.status_code,500)
        finally:client.close()
        history=self.history(eid)
        self.assertEqual(history['event']['version'],1);self.assertEqual(history['revisions'],[])

    def make_problem(self,iid,name):
        conn=db.connect()
        try:
            conn.execute('UPDATE imports SET file_hash=NULL WHERE id=?',(iid,))
            event=conn.execute("SELECT * FROM events WHERE import_id=? AND source_sheet='Перемещения' ORDER BY id LIMIT 1",(iid,)).fetchone()
            conn.execute("""INSERT INTO problems(id,import_id,code,severity,title,message,source_sheet,source_row,source_row_id)
                VALUES(?,?,'AMBIGUOUS_REFERENCE','warning','test','test',?,?,?)""",(name,iid,event['source_sheet'],event['source_row'],event['source_row_id']))
            conn.commit()
            return event['id']
        finally:conn.close()

    def test_null_file_hash_resolution_versions_are_scoped_to_import(self):
        self.make_problem(self.iid,'null-one')
        for target in [self.animal,self.other,self.animal]:
            response=self.client.post('/api/problems/null-one/resolution',headers=self.zoo,json={'animalId':target,'note':'Проверено'})
            self.assertEqual(response.status_code,200,response.text)
        book=load_workbook(self.path)
        book['Перемещения']['D2']='Другая исходная запись'
        book.save(self.path);book.close()
        new_import=import_workbook(self.path,reprocess=True)
        self.make_problem(new_import,'null-two')
        self.assertEqual(self.client.post('/api/problems/null-two/resolution',headers=self.zoo,json={'animalId':self.other,'note':'Другой импорт'}).status_code,200)
        conn=db.connect()
        try:
            rows=conn.execute('SELECT source_import_id,is_superseded FROM manual_event_resolutions ORDER BY id').fetchall()
            self.assertEqual(sum(r['is_superseded']==0 and r['source_import_id']==self.iid for r in rows),1)
            self.assertEqual(sum(r['is_superseded']==0 and r['source_import_id']==new_import for r in rows),1)
            self.assertEqual(sum(r['is_superseded']==1 for r in rows),2)
        finally:conn.close()


if __name__=='__main__':unittest.main()
