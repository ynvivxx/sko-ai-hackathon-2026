"""Durable, atomic event operations; isolated databases, threads and real servers."""
import gc
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import db
import main
from importer import import_workbook
from test_passport_ui import fixture


class EventIdempotency(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='bovid_idempotency_')
        self.original = db.DB_PATH
        db.DB_PATH = Path(self.temp.name) / 'test.db'
        db.init_db()
        workbook = Path(self.temp.name) / 'animals.xlsx'
        fixture(workbook)
        import_workbook(workbook)
        self.client = TestClient(main.app)
        self.headers = self.login('zootechnician','zootech123')
        self.animal = self.client.get('/api/animals?search=1001',headers=self.headers).json()['items'][0]['id']
        self.payload = {'animalId':self.animal,'type':'movement','date':'2022-01-02','to_group':'Группа 2'}

    def tearDown(self):
        self.client.close()
        db.DB_PATH = self.original
        gc.collect()
        self.temp.cleanup()

    def login(self,username,password):
        token=self.client.post('/api/auth/login',json={'username':username,'password':password}).json()['token']
        return {'Authorization':'Bearer '+token}

    def post(self,key='operation-1',payload=None,headers=None):
        headers=dict(headers or self.headers)
        if key is not None:
            headers['Idempotency-Key']=key
        return self.client.post('/api/events',headers=headers,json=self.payload if payload is None else payload)

    def counts(self):
        with db.connect() as conn:
            return tuple(conn.execute(sql).fetchone()[0] for sql in (
                "SELECT COUNT(*) FROM events WHERE source='manual'",
                'SELECT COUNT(*) FROM idempotency_results',
                "SELECT COUNT(*) FROM audit_log WHERE action LIKE 'create_event_%'"))

    def test_same_payload_returns_identical_response_once(self):
        first=self.post()
        second=self.post(payload=dict(reversed(list(self.payload.items()))))
        self.assertEqual(first.status_code,200,first.text)
        self.assertEqual(second.status_code,first.status_code)
        self.assertEqual(first.json(),second.json())
        self.assertEqual(first.headers['Idempotency-Replayed'],'false')
        self.assertEqual(second.headers['Idempotency-Replayed'],'true')
        self.assertEqual(self.counts(),(1,1,1))

    def test_changed_payload_conflicts_without_modifying_original(self):
        first=self.post()
        for field,value in [('to_group','Группа 3'),('date','2022-01-03'),('animalId','missing')]:
            conflict=self.post(payload={**self.payload,field:value})
            self.assertEqual(conflict.status_code,409)
            self.assertEqual(conflict.json()['detail']['error'],'IDEMPOTENCY_KEY_CONFLICT')
        self.assertEqual(self.post().json(),first.json())
        self.assertEqual(self.counts(),(1,1,1))

    def test_new_keys_and_absent_keys_create_distinct_real_facts(self):
        results=[self.post(key=key) for key in ['a','b',None,None]]
        self.assertTrue(all(r.status_code==200 for r in results))
        self.assertEqual(len({r.json()['id'] for r in results}),4)
        self.assertEqual(self.counts(),(4,2,4))

    def test_reprocess_does_not_turn_retry_into_a_new_event(self):
        first=self.post()
        import_workbook(Path(self.temp.name)/'animals.xlsx',reprocess=True)
        retried=self.post()
        self.assertEqual(retried.json(),first.json())
        self.assertEqual(retried.headers['Idempotency-Replayed'],'true')
        self.assertEqual(self.counts(),(1,1,1))

    def test_invalid_keys_do_not_reserve_operation(self):
        for key in ['', '   ', 'x'*201, 'invalid key']:
            self.assertEqual(self.post(key=key).status_code,422)
        self.assertEqual(self.counts(),(0,0,0))
        self.assertEqual(self.post(key='  normalized-key  ').status_code,200)
        self.assertEqual(self.post(key='normalized-key').headers['Idempotency-Replayed'],'true')

    def test_business_errors_do_not_reserve_key(self):
        for body,expected in [({**self.payload,'date':'bad'},422),({**self.payload,'animalId':'missing'},404),
                              ({**self.payload,'to_group':''},422),({**self.payload,'type':'bad'},400)]:
            self.assertEqual(self.post(payload=body).status_code,expected)
            self.assertEqual(self.counts(),(0,0,0))
        self.assertEqual(self.post().status_code,200)
        self.assertEqual(self.counts(),(1,1,1))

    def test_no_import_error_does_not_reserve_key(self):
        with patch('main._current_import_id',return_value=None):
            self.assertEqual(self.post().status_code,409)
        self.assertEqual(self.counts(),(0,0,0))
        self.assertEqual(self.post().status_code,200)

    def test_busy_database_returns_retryable_error_without_reserving_key(self):
        blocker=db.connect()
        try:
            blocker.execute('BEGIN IMMEDIATE')
            result=self.post()
            self.assertEqual(result.status_code,503,result.text)
            self.assertEqual(result.headers['Retry-After'],'1')
        finally:
            blocker.rollback()
            blocker.close()
        self.assertEqual(self.counts(),(0,0,0))
        self.assertEqual(self.post().status_code,200)

    def test_role_and_user_scope_are_checked_on_every_request(self):
        payload={**self.payload,'type':'milk_test','milk_kg':20}
        zoo=self.post(payload=payload)
        operator=self.login('operator','operator123')
        other=self.post(payload=payload,headers=operator)
        self.assertNotEqual(zoo.json()['id'],other.json()['id'])
        new_session=self.login('zootechnician','zootech123')
        self.assertEqual(self.post(payload=payload,headers=new_session).json(),zoo.json())
        manager=self.login('manager','manager123')
        self.assertEqual(self.post(payload=payload,headers=manager).status_code,403)
        with db.connect() as conn:
            conn.execute("UPDATE users SET role='manager' WHERE username='zootechnician'")
        self.assertEqual(self.post(payload=payload).status_code,403)
        self.assertEqual(self.client.post('/api/events',json=payload,headers={'Idempotency-Key':'operation-1'}).status_code,401)
        self.assertEqual(self.counts(),(2,2,2))

    def test_audit_failure_rolls_back_event_and_key(self):
        with patch('main._audit',side_effect=RuntimeError('injected audit failure')):
            client=TestClient(main.app,raise_server_exceptions=False)
            try:
                result=client.post('/api/events',json=self.payload,headers={**self.headers,'Idempotency-Key':'operation-1'})
            finally:
                client.close()
        self.assertEqual(result.status_code,500)
        self.assertEqual(self.counts(),(0,0,0))
        self.assertEqual(self.post().status_code,200)
        self.assertEqual(self.counts(),(1,1,1))

    def test_result_write_failure_also_rolls_back_event_and_audit(self):
        with db.connect() as conn:
            conn.execute("CREATE TRIGGER reject_operation BEFORE INSERT ON idempotency_results BEGIN SELECT RAISE(ABORT,'injected failure'); END")
        client=TestClient(main.app,raise_server_exceptions=False)
        try:
            result=client.post('/api/events',json=self.payload,headers={**self.headers,'Idempotency-Key':'operation-1'})
        finally:
            client.close()
        self.assertEqual(result.status_code,500)
        self.assertEqual(self.counts(),(0,0,0))
        with db.connect() as conn:
            conn.execute('DROP TRIGGER reject_operation')
        self.assertEqual(self.post().status_code,200)

    def test_concurrent_identical_requests_create_one_event(self):
        barrier=threading.Barrier(8)
        def send(_):
            client=TestClient(main.app)
            try:
                barrier.wait(timeout=10)
                return client.post('/api/events',json=self.payload,headers={**self.headers,'Idempotency-Key':'race'})
            finally:
                client.close()
        with ThreadPoolExecutor(max_workers=8) as executor:
            responses=list(executor.map(send,range(8)))
        self.assertTrue(all(r.status_code==200 for r in responses),[r.status_code for r in responses])
        self.assertEqual(len({r.json()['id'] for r in responses}),1)
        self.assertEqual(sum(r.headers['Idempotency-Replayed']=='false' for r in responses),1)
        self.assertEqual(self.counts(),(1,1,1))

    def test_concurrent_different_payloads_one_winner_one_conflict(self):
        barrier=threading.Barrier(2)
        def send(group):
            client=TestClient(main.app)
            try:
                barrier.wait(timeout=10)
                return client.post('/api/events',json={**self.payload,'to_group':group},headers={**self.headers,'Idempotency-Key':'race-conflict'})
            finally:
                client.close()
        with ThreadPoolExecutor(max_workers=2) as executor:
            responses=list(executor.map(send,['Группа 2','Группа 3']))
        self.assertEqual(sorted(r.status_code for r in responses),[200,409])
        self.assertEqual(self.counts(),(1,1,1))

    def test_true_process_restart_replays_saved_response(self):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            port=sock.getsockname()[1]
        base=f'http://127.0.0.1:{port}'
        environment={**os.environ,'BOVID_IDEMPOTENCY_TEST_DB':str(db.DB_PATH),'BOVID_IDEMPOTENCY_TEST_PORT':str(port)}
        code="import os;from pathlib import Path;import db;db.DB_PATH=Path(os.environ['BOVID_IDEMPOTENCY_TEST_DB']);import main,uvicorn;uvicorn.run(main.app,host='127.0.0.1',port=int(os.environ['BOVID_IDEMPOTENCY_TEST_PORT']),log_level='error')"
        def start():
            process=subprocess.Popen([sys.executable,'-c',code],env=environment,cwd=Path(__file__).parent,
                stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
            try:
                for _ in range(100):
                    if process.poll() is not None:
                        self.fail('Temporary test server exited during startup')
                    try:
                        with urllib.request.urlopen(base+'/api/health',timeout=.25) as response:
                            if response.status==200:
                                return process
                    except OSError:
                        time.sleep(.05)
                self.fail('Temporary test server failed to start')
            except BaseException:
                process.terminate();process.wait(timeout=5)
                raise
        def send():
            request=urllib.request.Request(base+'/api/events',data=json.dumps(self.payload).encode(),headers={**self.headers,'Content-Type':'application/json','Idempotency-Key':'restart'})
            with urllib.request.urlopen(request,timeout=10) as response:
                return response.status,json.load(response),response.headers['Idempotency-Replayed']
        first_server=start()
        try:
            first=send()
        finally:
            first_server.terminate();first_server.wait(timeout=5)
        second_server=start()
        try:
            second=send()
        finally:
            second_server.terminate();second_server.wait(timeout=5)
        self.assertEqual(first[:2],second[:2])
        self.assertEqual((first[2],second[2]),('false','true'))
        self.assertEqual(self.counts(),(1,1,1))


if __name__ == '__main__':
    unittest.main()
