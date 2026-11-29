"""The main startup restores documented role access without replacing user IDs."""
import argparse
import contextlib
import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from fastapi.testclient import TestClient
import db
import main
import manage_users
from accounts import ROLE_ACCOUNTS
from passwords import hash_password


class AccountSetupTests(unittest.TestCase):
    def test_main_setup_restores_documented_access_and_preserves_identity(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(db,'DB_PATH',Path(folder)/'test.db'), patch.dict(os.environ,{'BOVID_SEED_USERS':'0'}):
            db.init_db()
            with db.connect() as conn:
                conn.execute('INSERT INTO users VALUES(?,?,?,?,?)',('retained-id','manager',hash_password('previous-random-password'),'manager','2026-01-01'))
                conn.execute("INSERT INTO auth_tokens VALUES ('obsolete','retained-id','2099-01-01')")
            with contextlib.redirect_stdout(io.StringIO()): manage_users.cmd_setup(argparse.Namespace())
            with db.connect() as conn:
                self.assertEqual(conn.execute("SELECT id FROM users WHERE username='manager'").fetchone()[0],'retained-id')
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM auth_tokens WHERE token='obsolete'").fetchone()[0],0)
            with TestClient(main.app) as client:
                for username,password in ROLE_ACCOUNTS.items():
                    response=client.post('/api/auth/login',json={'username':username,'password':password})
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.json()['user']['role'],username)
                token=response.json()['token']
                with contextlib.redirect_stdout(io.StringIO()): manage_users.cmd_setup(argparse.Namespace())
                self.assertEqual(client.get('/api/auth/me',headers={'Authorization':'Bearer '+token}).status_code,200)
            with db.connect() as conn:
                self.assertEqual(conn.execute('SELECT COUNT(*) FROM users').fetchone()[0],4)
            self.assertFalse(list(Path(folder).glob('*.accounts.json')))


if __name__=='__main__': unittest.main()
