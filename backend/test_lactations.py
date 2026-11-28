"""Lactation interval boundaries, honest metrics and API scope on temporary data."""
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
from lactations import summarize
from test_passport_ui import fixture


def event(eid,kind,day,**data):
    return {'id':eid,'type':kind,'event_date':day,'data_json':json.dumps(data),'record_status':'active','resolution_status':'resolved'}


class LactationRules(unittest.TestCase):
    def test_boundary_day_belongs_to_new_period_and_zero_is_kept(self):
        result=summarize([event(1,'calving','2022-01-01',lactation_number=1),event(2,'calving','2023-01-01',lactation_number=2),
            event(3,'milk_test','2022-12-31',milk_kg=20,dim=364),event(4,'milk_test','2023-01-01',milk_kg=0,dim=0)],'2023-02-01')
        latest,previous=result['periods']
        self.assertEqual((latest['number'],latest['testCount'],latest['averageMilkKg']),(2,1,0))
        self.assertEqual(previous['nextCalvingDate'],'2023-01-01')
        self.assertEqual(result['assignedCount'],2)

    def test_unknown_date_missing_calving_and_dim_mismatch_are_not_guessed(self):
        result=summarize([event(1,'calving','2022-01-02',lactation_number=1),event(2,'milk_test','2022-01-01',milk_kg=10,dim=2),
            event(3,'milk_test',None,milk_kg=10),event(4,'milk_test','2022-01-03',milk_kg=10,dim=9)],'2022-01-10')
        self.assertEqual(result['assignedCount'],0)
        self.assertEqual({t['reason'] for t in result['unassigned']},{'TEST_DATE_UNKNOWN','NO_RECORDED_CALVING','DIM_MISMATCH'})
        self.assertEqual(result['testCount'],result['assignedCount']+result['unassignedCount'])

    def test_invalid_normalized_dim_never_becomes_missing_or_valid(self):
        result=summarize([event(1,'calving','2022-01-01'),event(2,'milk_test','2022-01-02',**{'Milk (kg)':'24,3','DIM':'bad','normalizedNumbers':{'DIM':None}})],'2022-01-10')
        self.assertEqual(result['unassigned'][0]['reason'],'INVALID_DIM')
        self.assertEqual(result['unassigned'][0]['milkKg'],24.3)

    def test_missing_dim_allows_recorded_interval_but_invalid_milk_is_not_zero(self):
        result=summarize([event(1,'calving','2022-01-01',**{'№ лактации':1.0}),event(2,'milk_test','2022-01-02',**{'Milk (kg)':'bad','normalizedNumbers':{'Milk (kg)':None}}),
            event(3,'milk_test','2022-01-03',milk_kg=0)],'2022-02-01')
        period=result['periods'][0]
        self.assertEqual(period['testCount'],2);self.assertEqual(period['validMeasurementCount'],1)
        self.assertEqual(period['averageMilkKg'],0)
        self.assertEqual(period['tests'][0]['associationMethod'],'calving_interval')

    def test_duplicate_calvings_and_repeated_numbers_do_not_merge_different_periods(self):
        result=summarize([event(1,'calving','2022-01-01',lactation_number=1),event(2,'calving','2022-01-01',lactation_number=2),
            event(3,'calving','2023-01-01',lactation_number=3),event(4,'calving','2024-01-01',lactation_number=3)],'2024-02-01')
        self.assertEqual(len(result['periods']),3)
        self.assertIsNone(result['periods'][-1]['number'])
        self.assertIn('REPEATED_LACTATION_NUMBER',result['periods'][0]['warnings'])

    def test_duplicate_test_dates_excluded_from_metrics_without_losing_records(self):
        result=summarize([event(1,'calving','2022-01-01'),event(2,'milk_test','2022-01-02',milk_kg=20),event(3,'milk_test','2022-01-02',milk_kg=30)],'2022-02-01')
        period=result['periods'][0]
        self.assertEqual(period['testCount'],2);self.assertEqual(period['excludedMetricCount'],2)
        self.assertIsNone(period['averageMilkKg'])

    def test_future_cancelled_and_unresolved_facts_do_not_change_cutoff(self):
        cancelled=event(3,'calving','2022-01-01');cancelled['record_status']='cancelled'
        unresolved=event(4,'milk_test','2022-01-02',milk_kg=50);unresolved['resolution_status']='ambiguous'
        result=summarize([event(1,'calving','2022-01-01'),event(2,'calving','2023-01-01'),cancelled,unresolved,
            event(5,'milk_test','2022-01-02',milk_kg=10),event(6,'milk_test','2023-01-02',milk_kg=30)],'2022-02-01')
        self.assertEqual(len(result['periods']),1);self.assertEqual(result['testCount'],1)

    def test_dim_does_not_create_an_unrecorded_calving(self):
        result=summarize([event(1,'milk_test','2022-01-02',milk_kg=10,dim=1),event(2,'calving',None,lactation_number=1)],'2022-02-01')
        self.assertEqual(result['periods'],[]);self.assertEqual(result['unassignedCount'],1)
        self.assertEqual(len(result['undatedCalvings']),1)


class LactationAPI(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='bovid_lactations_');self.original=db.DB_PATH
        db.DB_PATH=Path(self.temp.name)/'test.db';db.init_db();self.path=Path(self.temp.name)/'fixture.xlsx';fixture(self.path)
        book=load_workbook(self.path)
        for name,headers,rows in [
            ('Отёлы',['Дата отёла','Инв. № коровы','№ лактации'],[['2022-01-01','1001',1],['2023-01-01','1001',2]]),
            ('Контрольные дойки',['Test date','Animal ID','Milk (kg)','DIM'],[['2022-01-02','1001',10,1],['2023-01-02','1001',20,1]])]:
            sheet=book[name];sheet.delete_rows(1,sheet.max_row);sheet.append(headers)
            for row in rows:sheet.append(row)
        book.save(self.path);book.close();self.iid=import_workbook(self.path)
        self.client=TestClient(main.app);self.roles={}
        for role,password in [('zootechnician','zootech123'),('operator','operator123'),('veterinarian','vet123'),('manager','manager123')]:
            self.roles[role]={'Authorization':'Bearer '+self.client.post('/api/auth/login',json={'username':role,'password':password}).json()['token']}
        self.headers=self.roles['zootechnician']
        self.animal=self.client.get('/api/animals?search=1001',headers=self.headers).json()['items'][0]['id']
        self.url=f'/api/animals/{self.animal}/lactations'

    def tearDown(self):
        self.client.close();db.DB_PATH=self.original;gc.collect();self.temp.cleanup()

    def test_all_roles_read_periods_sources_and_historical_cutoff(self):
        self.assertEqual(self.client.get(self.url).status_code,401)
        for headers in self.roles.values():
            response=self.client.get(self.url,headers=headers,params={'as_of':'2023-02-01'})
            self.assertEqual(response.status_code,200,response.text)
            result=response.json();self.assertEqual(len(result['periods']),2)
            self.assertEqual(result['periods'][0]['averageMilkKg'],20)
            self.assertIsNotNone(result['items'][0]['event']['source']['sourceRowId'])
        historical=self.client.get(self.url,headers=self.headers,params={'as_of':'2022-02-01'}).json()
        self.assertEqual(historical['testCount'],1);self.assertEqual(len(historical['periods']),1)
        self.assertEqual(self.client.get(self.url,headers=self.headers,params={'period_id':'missing'}).status_code,422)

    def test_pagination_does_not_change_period_metrics(self):
        from datetime import date,timedelta
        for index in range(35):
            day=(date(2023,1,3)+timedelta(days=index)).isoformat()
            response=self.client.post('/api/events',headers=self.roles['operator'],json={'animalId':self.animal,'type':'milk_test','date':day,'milk_kg':0})
            self.assertEqual(response.status_code,200,response.text)
        first=self.client.get(self.url,headers=self.headers,params={'as_of':'2023-03-01','limit':30}).json()
        last=self.client.get(self.url,headers=self.headers,params={'as_of':'2023-03-01','limit':30,'offset':30}).json()
        self.assertEqual((len(first['items']),len(last['items']),first['total']),(30,6,36))
        self.assertEqual(first['periods'],last['periods'])

    def test_correcting_and_cancelling_manual_facts_recomputes_period(self):
        created=self.client.post('/api/events',headers=self.headers,json={'animalId':self.animal,'type':'milk_test','date':'2023-01-03','milk_kg':40}).json()
        result=self.client.get(self.url,headers=self.headers).json();self.assertEqual(result['periods'][0]['averageMilkKg'],30)
        response=self.client.patch(f"/api/events/{created['id']}",headers=self.headers,json={'version':1,'note':'Уточнено','data':{'milk_kg':0}})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.client.get(self.url,headers=self.headers).json()['periods'][0]['averageMilkKg'],10)
        self.assertEqual(self.client.post(f"/api/events/{created['id']}/cancel",headers=self.headers,json={'version':2,'note':'Ошибочно внесено'}).status_code,200)
        self.assertEqual(self.client.get(self.url,headers=self.headers).json()['periods'][0]['averageMilkKg'],20)

    def test_reprocess_uses_selected_import_without_doubling_source_events(self):
        second=import_workbook(self.path,reprocess=True)
        for iid in (self.iid,second):
            result=self.client.get(self.url,headers=self.headers,params={'import_id':iid}).json()
            self.assertEqual(result['testCount'],2)
            self.assertEqual(result['assignedCount']+result['unassignedCount'],2)


if __name__=='__main__':unittest.main()
