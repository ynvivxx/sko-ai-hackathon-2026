"""Herd-to-list contract, computed filters and UTC+5 midnight regressions."""
import gc
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from openpyxl import load_workbook

import db
import main
from farm_time import cutoff_date
from importer import import_workbook
from test_passport_ui import fixture


class HerdOverview(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='bovid_herd_')
        self.original = db.DB_PATH
        db.DB_PATH = Path(self.temp.name) / 'test.db'
        db.init_db()
        self.path = Path(self.temp.name) / 'animals.xlsx'
        fixture(self.path)
        book = load_workbook(self.path)
        book['Реестр'].append(['3000','KZ3000','Без истории','в стаде','Группа 10','M','F'])
        sheet = book['Перемещения']
        sheet.append(['2022-02-01','1001','Старая группа','Группа 1'])
        sheet.append(['2099-01-01','1001','Группа 1','Будущая группа'])
        sheet.append([None,'1001','Группа 1','Без даты'])
        sheet.append(['2022-02-01','99999',None,'Не найдена'])
        sheet = book['Выбытие']
        sheet.delete_rows(1,sheet.max_row)
        sheet.append(['Дата','ИНЖ','Инв. №','Вид выбытия'])
        sheet.append(['2022-03-01','KZ1001','1001','продажа'])
        book.save(self.path)
        book.close()
        self.iid = import_workbook(self.path)
        self.client = TestClient(main.app)
        self.headers = self.login('zootechnician','zootech123')

    def login(self,user,password):
        token=self.client.post('/api/auth/login',json={'username':user,'password':password}).json()['token']
        return {'Authorization':'Bearer '+token}

    def tearDown(self):
        self.client.close()
        db.DB_PATH = self.original
        gc.collect()
        self.temp.cleanup()

    def get(self,path,params=None,headers=None):
        response=self.client.get(path,params=params,headers=headers or self.headers)
        self.assertEqual(response.status_code,200,response.text)
        return response.json()

    def test_summary_equals_lists_for_each_dimension_and_date(self):
        for day in ['2022-01-31','2022-02-01','2022-03-01']:
            summary=self.get('/api/herd/summary',{'as_of':day})
            base={'as_of':day,'import_id':summary['importId']}
            self.assertEqual(summary['animals']['total'],3)
            self.assertEqual(sum(g['count'] for g in summary['groups']),3)
            self.assertEqual(sum(summary['animals'][s] for s in ['active','exited','unknown']),3)
            for status in ['active','exited','unknown']:
                result=self.get('/api/animals',{**base,'status':status,'limit':1})
                self.assertEqual(result['total'],summary['animals'][status])
                self.assertLessEqual(len(result['items']),1)
            for group in summary['groups']:
                result=self.get('/api/animals',{**base,'group':group['name']})
                self.assertEqual(result['total'],group['count'])
                self.assertTrue(all(a['currentGroup']==group['name'] for a in result['items']))
            for flag,key in [('incomplete','incomplete'),('needs_review','needsReview'),('without_history','withoutHistory')]:
                result=self.get('/api/animals',{**base,flag:'true'})
                inverse=self.get('/api/animals',{**base,flag:'false'})
                self.assertEqual(result['total'],summary['animals'][key])
                self.assertEqual(result['total']+inverse['total'],3)
            self.assertEqual(summary['unassignedEvents'],1)

    def test_computed_group_and_exit_replace_raw_snapshot_filter(self):
        before=self.get('/api/animals',{'as_of':'2022-01-31','group':'Старая группа'})
        after=self.get('/api/animals',{'as_of':'2022-02-01','group':'Группа 1','status':'active'})
        self.assertEqual(before['total'],1)
        self.assertEqual(after['total'],1)
        animal=after['items'][0]['id']
        self.assertEqual(self.get('/api/animals',{'as_of':'2022-02-01','group':'Группа 10'})['total'],0)
        self.assertEqual(self.get('/api/animals',{'as_of':'2022-02-01','group':'Нет данных на эту дату'})['total'],2)
        self.assertEqual(self.get('/api/animals',{'as_of':'2022-02-01','group':'Будущая группа'})['total'],0)
        exited=self.get('/api/animals',{'as_of':'2022-03-01','status':'exited'})
        self.assertEqual(exited['total'],1)  # The other exit exists only in an undated registry field.
        passport=self.get(f'/api/animals/{animal}',{'as_of':'2022-02-01'})
        self.assertEqual(passport['computedState']['currentGroup'],'Группа 1')
        self.assertEqual(passport['computedState']['statusCategory'],'active')

    def test_default_cutoff_crosses_midnight_in_farm_timezone(self):
        before=datetime(2022,1,31,18,59,59,tzinfo=timezone.utc)
        after=datetime(2022,1,31,19,0,0,tzinfo=timezone.utc)
        self.assertEqual(cutoff_date(now=before),'2022-01-31')
        self.assertEqual(cutoff_date(now=after),'2022-02-01')
        with patch('farm_time.datetime') as clock:
            clock.now.return_value=after
            summary=self.get('/api/herd/summary')
            result=self.get('/api/animals',{'search':'1001'})
            passport=self.get('/api/animals/'+result['items'][0]['id'])
            self.assertEqual(summary['asOfDate'],'2022-02-01')
            self.assertEqual(result['asOfDate'],summary['asOfDate'])
            self.assertEqual(passport['computedState']['asOfDate'],summary['asOfDate'])
            self.assertEqual(passport['computedState']['currentGroup'],'Группа 1')
            self.assertEqual(self.get('/api/herd/summary',{'as_of':'2022-01-31'})['asOfDate'],'2022-01-31')

    def test_invalid_cutoff_rejected_consistently(self):
        animal=self.get('/api/animals')['items'][0]['id']
        for day in ['2022-02-30','20220201','garbage','']:
            for url in ['/api/herd/summary','/api/animals','/api/animals/'+animal]:
                self.assertEqual(self.client.get(url,params={'as_of':day},headers=self.headers).status_code,422)

    def test_all_roles_read_same_overview_and_no_auth_is_rejected(self):
        expected=self.get('/api/herd/summary',{'as_of':'2022-02-01'})
        for user,password in [('operator','operator123'),('veterinarian','vet123'),('manager','manager123')]:
            self.assertEqual(self.get('/api/herd/summary',{'as_of':'2022-02-01'},self.login(user,password)),expected)
        self.assertEqual(self.client.get('/api/herd/summary').status_code,401)

    def test_corrections_count_once_and_apply_only_from_effective_date(self):
        animal=self.get('/api/animals',{'search':'1001'})['items'][0]['id']
        with db.connect() as conn:
            for field,value in [('mother','M'),('father','F'),('current_group','Исправленная группа')]:
                conn.execute('INSERT INTO animal_field_corrections VALUES(?,?,?,?,?,?)',(animal,field,value,'2022-02-01T19:00:00+00:00','test','verified'))
        before=self.get('/api/animals',{'as_of':'2022-02-01','search':'1001'})['items'][0]
        after=self.get('/api/animals',{'as_of':'2022-02-02','search':'1001'})['items'][0]
        self.assertTrue(before['incomplete'])
        self.assertFalse(after['incomplete'])
        self.assertEqual(after['currentGroup'],'Исправленная группа')
        summary=self.get('/api/herd/summary',{'as_of':'2022-02-02'})
        self.assertEqual(summary['animals']['incomplete'],self.get('/api/animals',{'as_of':'2022-02-02','incomplete':'true'})['total'])

    def test_bulk_overview_matches_individual_passport_calculation(self):
        book=load_workbook(self.path)
        for index in range(110):
            book['Реестр'].append([str(5000+index),f'KZ{5000+index}','Проверка','в стаде','Группа 1','M','F'])
        book.save(self.path)
        book.close()
        import_workbook(self.path)
        for day in ['2022-01-31','2022-02-01','2022-03-01']:
            bulk=self.get('/api/animals',{'as_of':day,'limit':500})
            single=self.get('/api/animals',{'as_of':day,'search':'1001'})['items'][0]
            self.assertEqual(next(a for a in bulk['items'] if a['id']==single['id']),single)
            summary=self.get('/api/herd/summary',{'as_of':day})
            self.assertEqual(summary['animals']['total'],113)
            self.assertEqual(summary['animals']['active'],sum(a['statusCategory']=='active' for a in bulk['items']))

    def test_undated_registry_state_is_not_a_fact_about_the_past(self):
        before=self.get('/api/animals',{'search':'2003','as_of':'2022-02-01'})['items'][0]
        self.assertEqual(before['statusCategory'],'unknown')
        self.assertEqual(before['currentGroup'],'Нет данных на эту дату')
        passport=self.get('/api/animals/'+before['id'],{'as_of':'2022-02-01'})
        self.assertFalse(passport['computedState']['registryStateApplicable'])
        self.assertTrue(passport['computedState']['historicalNote'])
        # Receiving the snapshot does not erase its current registry status.
        current=self.get('/api/animals',{'search':'2003'})['items'][0]
        self.assertEqual(current['statusCategory'],'exited')
        self.assertEqual(current['currentGroup'],'Группа 1')

    def test_event_cutoff_filters_before_pagination_and_full_history_remains_available(self):
        animal=self.get('/api/animals',{'search':'1001'})['items'][0]['id']
        endpoint='/api/animals/'+animal+'/events'
        full=self.get(endpoint,{'event_type':'movement'})
        self.assertTrue(any(item['date'] is None for item in full['items']))
        self.assertTrue(any(item['date']=='2099-01-01' for item in full['items']))
        cutoff=self.get(endpoint,{'event_type':'movement','as_of':'2022-01-31','limit':1})
        self.assertEqual(cutoff['total'],1)
        self.assertEqual(cutoff['items'][0]['date'],'2022-01-01')
        self.assertEqual(self.get(endpoint,{'as_of':'2021-12-31'})['total'],0)
        response=self.client.get(endpoint,params={'as_of':'not-a-date'},headers=self.headers)
        self.assertEqual(response.status_code,422)

    def test_registry_observation_day_uses_utc_plus_five_independent_of_host_timezone(self):
        for timestamp in ('2022-02-01T19:00:00+00:00','2022-02-01T19:00:00'):
            with db.connect() as conn:
                conn.execute('UPDATE imports SET imported_at=? WHERE id=?',(timestamp,self.iid))
            before=self.get('/api/animals',{'search':'3000','as_of':'2022-02-01'})['items'][0]
            after=self.get('/api/animals',{'search':'3000','as_of':'2022-02-02'})['items'][0]
            self.assertEqual(before['statusCategory'],'unknown')
            self.assertEqual(after['statusCategory'],'active')
            self.assertEqual(after['currentGroup'],'Группа 10')

    def test_legacy_unknown_import_timestamp_does_not_crash_or_prove_past_status(self):
        with db.connect() as conn:
            conn.execute('UPDATE imports SET imported_at=? WHERE id=?',('unknown',self.iid))
        animal=self.get('/api/animals',{'search':'3000','as_of':'2022-02-01','import_id':self.iid})['items'][0]
        self.assertEqual(animal['statusCategory'],'unknown')


if __name__ == '__main__':
    unittest.main()
