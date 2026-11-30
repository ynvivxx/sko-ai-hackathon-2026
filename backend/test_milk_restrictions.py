"""Milk withdrawal contracts against an isolated database; never clinical inference."""
import gc
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from openpyxl import load_workbook
import db
import main
from importer import import_workbook
from test_passport_ui import fixture


class MilkRestrictions(unittest.TestCase):
    def test_unassigned_queue_matches_treatment_counter_and_excludes_other_events(self):
        at='2022-01-07T10:00:00+05:00'
        summary=self.client.get('/api/milk-restrictions',params={'at':at},headers=self.vet).json()
        queue=self.client.get('/api/problems',params={'unassigned_treatments':'true','as_of':at[:10],'import_id':self.iid},headers=self.vet)
        self.assertEqual(queue.status_code,200,queue.text)
        self.assertEqual(queue.json()['relatedTreatmentCount'],summary['unassignedTreatments'])
        self.assertEqual(queue.json()['relatedTreatmentCount'],1)
        self.assertTrue(all(problem['source']['sheet']=='Ветжурнал' for problem in queue.json()['items']))
        with db.connect() as conn:
            pending=conn.execute("SELECT id FROM events WHERE type='treatment' AND animal_id IS NULL").fetchone()[0]
        response=self.client.post(f'/api/events/{pending}/rebind',headers=self.roles['zootechnician'],json={'animalId':self.animal,'note':'Учебное подтверждение'})
        self.assertEqual(response.status_code,200,response.text)
        queue=self.client.get('/api/problems',params={'unassigned_treatments':'true','as_of':at[:10]},headers=self.vet).json()
        self.assertEqual(queue['relatedTreatmentCount'],0)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='bovid_milk_')
        self.original = db.DB_PATH
        db.DB_PATH = Path(self.temp.name)/'test.db'
        db.init_db()
        self.path = Path(self.temp.name)/'animals.xlsx'
        fixture(self.path)
        book = load_workbook(self.path)
        sheet = book['Ветжурнал']
        sheet.delete_rows(1,sheet.max_row)
        sheet.append(['Дата','Животное','Диагноз','Препарат','Курс, дн.','Ожидание по молоку, дн.'])
        sheet.append(['2022-01-01','1001','Осмотр','Записанный препарат',3,5])
        sheet.append(['2022-01-01','9999','Осмотр','Препарат',3,5])
        book.save(self.path);book.close()
        self.iid = import_workbook(self.path)
        self.client = TestClient(main.app)
        self.roles = {}
        for name,password in [('veterinarian','vet123'),('operator','operator123'),('zootechnician','zootech123'),('manager','manager123')]:
            response = self.client.post('/api/auth/login',json={'username':name,'password':password})
            self.roles[name] = {'Authorization':'Bearer '+response.json()['token']}
        self.vet = self.roles['veterinarian']
        self.animal = self.client.get('/api/animals?search=1001',headers=self.vet).json()['items'][0]['id']
        with db.connect() as conn:
            self.legacy = conn.execute("SELECT id FROM events WHERE import_id=? AND type='treatment' AND animal_id=?",(self.iid,self.animal)).fetchone()[0]

    def tearDown(self):
        self.client.close();db.DB_PATH=self.original;gc.collect();self.temp.cleanup()

    def facts(self,**changes):
        return {'treatment_completed':True,'last_administration_at':'2022-01-03T10:00:00+05:00',
            'milk_withhold_days':5,'withdrawal_note':'Проверена запись фактического введения',**changes}

    def review(self,**changes):
        return self.client.post(f'/api/events/{self.legacy}/milk-review',headers=self.vet,
            json={'eventVersion':1,'reviewVersion':0,**self.facts(),**changes})

    def state(self,at='2022-01-07T10:00:00+05:00'):
        response = self.client.get(f'/api/animals/{self.animal}/milk-restrictions',headers=self.vet,params={'at':at})
        self.assertEqual(response.status_code,200,response.text)
        return response.json()

    def create(self,**changes):
        return self.client.post('/api/events',headers=self.vet,json={'type':'treatment','animalId':self.animal,
            'date':'2022-01-02','diagnosis':'Лечение',**self.facts(),**changes})

    def test_legacy_never_infers_last_dose_from_course(self):
        result=self.state('2026-01-01T00:00:00+05:00')
        self.assertEqual(result['status'],'needs_review')
        self.assertEqual(result['treatments'][0]['reason'],'LEGACY_TREATMENT_REQUIRES_REVIEW')
        self.assertFalse(result['isSafetyCertification'])

    def test_review_boundary_timezone_and_source_unchanged(self):
        with db.connect() as conn:
            before=dict(conn.execute('SELECT * FROM events WHERE id=?',(self.legacy,)).fetchone())
        response=self.review();self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.state()['status'],'restricted')
        # Jan 8, 10:00 UTC+5 == 05:00 UTC: exact end is no longer restricted.
        result=self.state('2022-01-08T05:00:00Z')
        self.assertEqual(result['status'],'no_recorded_restriction')
        self.assertEqual(result['treatments'][0]['review']['reviewedBy'],'veterinarian')
        with db.connect() as conn:
            self.assertEqual(before,dict(conn.execute('SELECT * FROM events WHERE id=?',(self.legacy,)).fetchone()))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM audit_log WHERE action='milk_treatment_review'").fetchone()[0],1)

    def test_review_history_concurrency_and_persistence(self):
        self.assertEqual(self.review().status_code,200)
        self.assertEqual(self.review().status_code,409)
        response=self.review(reviewVersion=1,milk_withhold_days=7)
        self.assertEqual(response.status_code,200,response.text)
        self.client.close();self.client=TestClient(main.app)
        self.assertEqual(self.state('2022-01-09T00:00:00+05:00')['status'],'restricted')
        with db.connect() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM milk_treatment_reviews').fetchone()[0],2)

    def test_unfinished_treatment_never_expires_automatically(self):
        response=self.review(treatment_completed=False,last_administration_at=None)
        self.assertEqual(response.status_code,200,response.text)
        result=self.state('2026-01-01T00:00:00+05:00')
        self.assertEqual(result['status'],'restricted');self.assertIsNone(result['until'])

    def test_period_includes_a_restriction_that_ended_before_the_last_day(self):
        self.assertEqual(self.review().status_code, 200)
        operator = self.roles['operator']
        endpoint = '/api/milk-restrictions'
        period = {'date_from': '2022-01-07', 'date_to': '2022-02-01', 'status': 'restricted', 'search': '1001'}
        response = self.client.get(endpoint, headers=operator, params={**period, 'limit': 1})
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertEqual(result['total'], 1)
        self.assertEqual(result['counts']['restricted'], 1)
        row, = result['items']
        self.assertEqual(row['id'], self.animal)
        self.assertEqual(row['until'], '2022-01-08T10:00:00+05:00')
        self.assertEqual(row['restrictionAt'], '2022-01-07T00:00:00+05:00')
        self.assertEqual(self.state(row['restrictionAt'])['status'], 'restricted')
        self.assertEqual(self.state(result['at'])['status'], 'no_recorded_restriction')
        second = self.client.get(endpoint, headers=operator, params={**period, 'limit': 1, 'offset': 1}).json()
        self.assertEqual((second['total'], second['items']), (1, []))
        wrong_search = self.client.get(endpoint, headers=operator, params={**period, 'search': 'no-match'}).json()
        self.assertEqual(wrong_search['total'], 0)

    def test_operator_trend_deduplicates_daily_cases_and_preserves_milk_overlap(self):
        self.assertEqual(self.review().status_code, 200)
        for end in ('2022-01-08T00:00:00+05:00', '2022-01-02T10:00:00+05:00'):
            created = self.create(last_administration_at=None, milk_withhold_days=None, milk_restriction_until=end)
            self.assertEqual(created.status_code, 200, created.text)
        with db.connect() as conn:
            another = conn.execute('SELECT animal_id FROM animal_snapshots WHERE import_id=? AND animal_id<>?',
                                   (self.iid, self.animal)).fetchone()[0]
            conn.execute("""INSERT INTO events(import_id,animal_id,type,event_date,data_json,source,source_sheet,resolution_status)
                VALUES (?,?,'treatment','2022-01-02',?,'manual','manual','resolved')""",
                (self.iid, another, json.dumps({'diagnosis':'Сверка журнала'})))

        url = '/api/operator/health-trend'
        headers = self.roles['operator']
        for period in (7, 14, 21, 30):
            response = self.client.get(url, headers=headers, params={'days':period, 'as_of':'2022-01-08'})
            self.assertEqual(response.status_code, 200, response.text)
            payload = response.json()
            self.assertEqual(len(payload['points']), period)
            by_date = {row['date']: row for row in payload['points']}
            self.assertEqual(by_date['2022-01-02']['treatments'], 2)
            self.assertEqual(by_date['2022-01-08']['treatments'], 0)
            self.assertEqual(by_date['2022-01-08']['restrictions'], 1)
            self.assertEqual(payload['activeAtCutoff'], 0)
            self.assertEqual(payload['totals']['restrictions'], 1)
            self.assertEqual(payload['totals']['treatments'], 2)
        day = self.client.get(url, headers=headers, params={'as_of':'2022-01-08','day':'2022-01-08',
                              'metric':'restrictions'}).json()['details']
        self.assertEqual(day['total'], 1)
        record, = day['items'][0]['records']
        self.assertEqual(record['eventId'], self.legacy)
        self.assertEqual(day['reasons'], [{'code':'confirmed_last_administration_plus_recorded_period','count':1}])
        self.assertEqual(self.state(record['restrictionAt'])['status'], 'restricted')
        args = {'as_of':'2022-01-08','days':14,'day':'2022-01-02','metric':'treatments','limit':1}
        page_one, page_two = [self.client.get(url, headers=headers, params={**args, 'offset':off}).json()['details']
                              for off in (0,1)]
        self.assertEqual((page_one['total'], page_two['total']), (2, 2))
        self.assertNotEqual(page_one['items'][0]['animal']['id'], page_two['items'][0]['animal']['id'])
        period_details = self.client.get(url, headers=headers, params={'as_of':'2022-01-08','days':14,
                                         'metric':'restrictions'}).json()['details']
        self.assertEqual(period_details['unassignedTreatments'], 1)
        self.assertEqual(len(period_details['reasons']), 2)
        self.assertTrue(all(group['count'] == 1 for group in period_details['reasons']))

        cancelled = self.client.post(f"/api/events/{created.json()['id']}/cancel", headers=self.vet,
                                     json={'version':1,'note':'Контроль отмены'})
        self.assertEqual(cancelled.status_code, 200, cancelled.text)
        refreshed = self.client.get(url, headers=headers, params={**args, 'limit':20}).json()['details']
        self.assertEqual(refreshed['total'], 2)
        animal = next(row for row in refreshed['items'] if row['animal']['id'] == self.animal)
        self.assertEqual(len(animal['records']), 1)
        self.assertEqual(self.client.get(url, headers=headers, params={'days':31}).status_code, 422)
        self.assertEqual(self.client.get(url, headers=headers, params={'as_of':'2022-01-08','day':'2022-01-01',
                             'metric':'treatments'}).status_code, 422)
        for role in ('manager', 'zootechnician', 'veterinarian'):
            self.assertEqual(self.client.get(url, headers=self.roles[role]).status_code, 403)
        self.assertEqual(self.client.get(url).status_code, 401)

    def test_operator_trend_uses_confirmed_end_even_if_treatment_is_open(self):
        created = self.create(treatment_completed=False, last_administration_at=None, milk_withhold_days=None,
                              milk_restriction_until='2022-01-04T00:00:00+05:00')
        self.assertEqual(created.status_code, 200, created.text)
        response = self.client.get('/api/operator/health-trend', headers=self.roles['operator'],
                                   params={'as_of':'2022-01-04','metric':'restrictions','day':'2022-01-03'})
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual([point['restrictions'] for point in payload['points'][-3:]], [1,1,0])
        self.assertEqual(payload['details']['reasons'], [{'code':'TREATMENT_ONGOING','count':1}])
        self.assertEqual(payload['activeAtCutoff'], 0)

    def test_period_boundary_excludes_exact_end_and_treatment_after_the_period(self):
        created = self.create(milk_withhold_days=None, milk_restriction_until='2022-01-08T00:00:00+05:00')
        self.assertEqual(created.status_code, 200, created.text)
        for first, last, expected in [
            ('2021-12-30', '2022-01-01', 0),
            ('2022-01-07', '2022-01-07', 1),
            ('2022-01-08', '2022-01-08', 0),
        ]:
            response = self.client.get('/api/milk-restrictions', headers=self.roles['operator'],
                params={'date_from': first, 'date_to': last, 'search': '1001'})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()['total'], expected)

    def test_period_includes_open_restrictions_and_rejects_invalid_filters(self):
        self.assertEqual(self.review(treatment_completed=False, last_administration_at=None).status_code, 200)
        endpoint = '/api/milk-restrictions'
        dates = {'date_from': '2025-01-01', 'date_to': '2025-01-31'}
        result = self.client.get(endpoint, headers=self.roles['operator'], params=dates).json()
        row, = result['items']
        self.assertEqual(row['status'], 'restricted')
        self.assertIsNone(row['until'])
        for params in [{'date_to': '2022-02-01'}, {'date_from': '20220101', 'date_to': '2022-02-01'},
            {'date_from': '2022-02-01', 'date_to': '2022-01-01'}, {**dates, 'date_to': '2099-01-01'},
            {**dates, 'at': '2025-01-05T10:00:00+05:00'}, {**dates, 'status': 'no_recorded_restriction'}]:
            self.assertEqual(self.client.get(endpoint, headers=self.roles['operator'], params=params).status_code, 422)

    def test_attention_list_surfaces_uncertain_treatments_without_counting_confirmed_restrictions(self):
        endpoint = '/api/milk-restrictions'
        operator = self.roles['operator']
        dates = {'date_from': '2022-01-01', 'date_to': '2022-01-15'}
        for scope in (dates, {'at': '2022-01-15T09:00:00+05:00'}):
            combined = self.client.get(endpoint, headers=operator, params={**scope, 'attention_only': 'true'})
            self.assertEqual(combined.status_code, 200, combined.text)
            result = combined.json()
            self.assertEqual(result['total'], 1)
            self.assertEqual(result['counts']['restricted'], 0)
            self.assertEqual(result['counts']['needs_review'], 1)
            row, = result['items']
            self.assertEqual(row['status'], 'needs_review')
            self.assertIsNone(row['until'])
        review = self.client.get(endpoint, headers=operator, params={**dates, 'status': 'needs_review'}).json()
        self.assertEqual(review['total'], 1)
        self.assertEqual(self.state(review['items'][0]['restrictionAt'])['status'], 'needs_review')
        confirmed = self.client.get(endpoint, headers=operator, params=dates).json()
        self.assertEqual((confirmed['total'], confirmed['counts']['needs_review']), (0, 1))
        outside = self.client.get(endpoint, headers=operator,
            params={'date_from':'2022-02-01','date_to':'2022-02-02','attention_only':'true'}).json()
        self.assertEqual(outside['total'], 0)

    def test_zero_is_known_but_absent_period_is_not_zero(self):
        self.assertEqual(self.review(milk_withhold_days=0).status_code,200)
        self.assertEqual(self.state()['status'],'no_recorded_restriction')
        result=self.create(milk_withhold_days=None)
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(self.state()['status'],'needs_review')

    def test_multiple_treatments_unknown_and_cancelled(self):
        first=self.create();self.assertEqual(first.status_code,200,first.text)
        result=self.state();self.assertEqual(result['status'],'restricted');self.assertTrue(result['hasUncertainty'])
        self.assertEqual(self.review(milk_withhold_days=0).status_code,200)
        second=self.create(milk_withhold_days=7).json()
        self.assertEqual(self.state()['until'],'2022-01-10T10:00:00+05:00')
        response=self.client.post(f"/api/events/{second['id']}/cancel",headers=self.vet,json={'version':1,'note':'Ошибочное лечение'})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.state()['until'],'2022-01-08T10:00:00+05:00')
        response=self.client.patch(f"/api/events/{first.json()['id']}",headers=self.vet,
            json={'version':1,'note':'Уточнён срок','data':{'milk_withhold_days':6}})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.state()['until'],'2022-01-09T10:00:00+05:00')

    def test_server_rejects_unsafe_or_ambiguous_confirmation(self):
        for changes in [{'last_administration_at':'2022-01-03T10:00:00'},
            {'last_administration_at':'2099-01-01T10:00:00+05:00'},
            {'last_administration_at':'2021-01-01T10:00:00+05:00'},
            {'milk_restriction_until':'2022-01-04T10:00:00+05:00'},
            {'withdrawal_note':''},{'milk_withhold_days':-1}]:
            response=self.review(**changes)
            self.assertEqual(response.status_code,422,response.text)
        self.assertEqual(self.client.get('/api/milk-restrictions',headers=self.vet,params={'at':'2022-01-07'}).status_code,422)
        self.assertEqual(self.client.get('/api/milk-restrictions',headers=self.vet,params={'status':'safe'}).status_code,422)

    def test_roles_read_and_write(self):
        for role,headers in self.roles.items():
            self.assertEqual(self.client.get('/api/milk-restrictions',headers=headers).status_code,200)
            if role!='veterinarian':
                response=self.client.post(f'/api/events/{self.legacy}/milk-review',headers=headers,json={'eventVersion':1,'reviewVersion':0,**self.facts()})
                self.assertEqual(response.status_code,403,response.text)
        self.assertEqual(self.client.get('/api/milk-restrictions').status_code,401)

    def test_list_counts_scope_and_unassigned_warning(self):
        response=self.client.get('/api/milk-restrictions',headers=self.vet,params={'at':'2022-01-07T10:00:00+05:00','limit':1})
        self.assertEqual(response.status_code,200,response.text)
        result=response.json()
        # The other animal's undated registry exit cannot exclude it in 2022.
        self.assertEqual(result['total'],2);self.assertEqual(result['counts']['needs_review'],1)
        self.assertEqual(result['unassignedTreatments'],1)
        self.assertIn('animalStatus',result['items'][0])
        response=self.client.get('/api/milk-restrictions',headers=self.vet,params={'include_exited':'true','status':'no_recorded_restriction'})
        self.assertEqual(response.json()['total'],1)
        self.assertEqual(sum(response.json()['counts'].values()),2)

    def test_future_treatments_do_not_affect_prior_date(self):
        self.assertEqual(self.state('2021-12-31T23:59:59+05:00')['treatmentCount'],0)

    def test_review_audit_failure_rolls_back(self):
        with patch('main._audit',side_effect=RuntimeError('audit unavailable')):
            with self.assertRaises(RuntimeError):self.review()
        with db.connect() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM milk_treatment_reviews').fetchone()[0],0)

    def test_reimport_does_not_silently_transfer_medical_confirmation(self):
        self.assertEqual(self.review(milk_withhold_days=0).status_code,200)
        import_workbook(self.path,reprocess=True)
        self.assertEqual(self.state()['status'],'needs_review')
        self.assertEqual(self.review(reviewVersion=1).status_code,409)

    def test_rebind_invalidates_previous_review_even_when_returning_to_same_animal(self):
        self.assertEqual(self.review(milk_withhold_days=0).status_code,200)
        other=self.client.get('/api/animals?search=2003',headers=self.vet).json()['items'][0]['id']
        for target in (other,self.animal):
            response=self.client.post(f'/api/events/{self.legacy}/rebind',headers=self.roles['zootechnician'],
                json={'animalId':target,'note':'Уточнена идентификация'})
            self.assertEqual(response.status_code,200,response.text)
        result=self.state()
        self.assertEqual(result['status'],'needs_review')
        self.assertEqual(result['treatments'][0]['reviewVersion'],1)
        self.assertEqual(self.review(reviewVersion=1,milk_withhold_days=0).status_code,200)
        self.assertEqual(self.state()['status'],'no_recorded_restriction')


if __name__=='__main__':unittest.main()
