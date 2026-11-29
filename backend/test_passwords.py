"""Safe defaults, legacy migration and password verification on disposable DBs."""
import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from fastapi.testclient import TestClient
import db
import main
from passwords import hash_password,verify_password


class PasswordTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.old=db.DB_PATH
        db.DB_PATH=Path(self.temp.name)/'auth.db'
        self.env=patch.dict(os.environ,{'BOVID_SEED_USERS':'0'});self.env.start()
        db.init_db();self.client=TestClient(main.app)

    def tearDown(self):
        self.client.close();db.DB_PATH=self.old;self.env.stop();self.temp.cleanup()

    def add(self,username,encoded):
        with db.connect() as conn:conn.execute('INSERT INTO users VALUES(?,?,?,?,?)',('user-1',username,encoded,'veterinarian','2026-01-01'))

    def login(self,password,username='worker'):
        return self.client.post('/api/auth/login',json={'username':username,'password':password})

    def test_default_startup_prepares_documented_role_accounts(self):
        with patch.dict(os.environ):
            os.environ.pop('BOVID_SEED_USERS',None)
            db.init_db()
        with db.connect() as conn:self.assertEqual(conn.execute('SELECT COUNT(*) FROM users').fetchone()[0],4)
        for username,password in {'zootechnician':'zootech123','veterinarian':'vet123','operator':'operator123','manager':'manager123'}.items():
            self.assertEqual(self.login(password,username).status_code,200)

    def test_legacy_password_migrates_only_after_correct_login(self):
        old=hashlib.sha256(b'private-test-password').hexdigest();self.add('worker',old)
        self.assertEqual(self.login('wrong').status_code,401)
        with db.connect() as conn:self.assertEqual(conn.execute('SELECT password_hash FROM users').fetchone()[0],old)
        result=self.login('private-test-password');self.assertEqual(result.status_code,200,result.text)
        with db.connect() as conn:current=conn.execute('SELECT password_hash FROM users').fetchone()[0]
        self.assertTrue(current.startswith('$argon2id$'));self.assertTrue(verify_password(current,'private-test-password'))
        self.assertEqual(self.login('private-test-password').status_code,200)
        with db.connect() as conn:self.assertEqual(conn.execute('SELECT password_hash FROM users').fetchone()[0],current)

    def test_documented_credentials_work_even_when_creation_is_disabled(self):
        self.add('manager',hashlib.sha256(b'manager123').hexdigest())
        with db.connect() as conn:conn.execute("INSERT INTO auth_tokens VALUES('old','user-1','2099-01-01')")
        db.init_db()
        self.assertEqual(self.login('manager123','manager').status_code,200)
        with db.connect() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM users').fetchone()[0],1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM auth_tokens WHERE token='old'").fetchone()[0],1)
            conn.execute('UPDATE users SET password_hash=?',(hash_password('changed-private-password'),))
        self.assertEqual(self.login('changed-private-password','manager').status_code,200)

    def test_salts_invalid_hashes_and_malformed_credentials(self):
        first=hash_password('test-password');second=hash_password('test-password')
        self.assertNotEqual(first,second)
        self.assertTrue(verify_password(first,'test-password'));self.assertFalse(verify_password(first,'wrong'))
        self.assertFalse(verify_password('broken','test-password'))
        self.assertEqual(self.client.post('/api/auth/login',json={'username':{},'password':[]}).status_code,401)


if __name__=='__main__':unittest.main()
