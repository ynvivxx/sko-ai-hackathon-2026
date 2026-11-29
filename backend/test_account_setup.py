"""Local startup must recover legacy logins without resetting private accounts."""
import argparse
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from fastapi.testclient import TestClient
import db
import main
import manage_users
from passwords import hash_password, verify_password


class AccountSetupTests(unittest.TestCase):
    def test_setup_recovers_four_roles_and_is_stable_on_restart(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(db, 'DB_PATH', Path(folder)/'test.db'), patch.dict(os.environ, {'BOVID_SEED_USERS':'0'}):
            db.init_db()
            with db.connect() as conn:
                conn.execute('INSERT INTO users VALUES(?,?,?,?,?)', ('same-manager-id','manager', hashlib.sha256(b'manager123').hexdigest(),'manager','2026-01-01'))
            args = argparse.Namespace(credentials_file=None)
            with contextlib.redirect_stdout(io.StringIO()): manage_users.cmd_setup(args)
            path = Path(folder)/'test.accounts.json'
            first = json.loads(path.read_text(encoding='utf-8'))
            self.assertEqual(len(first['accounts']),4)
            with TestClient(main.app) as client:
                for entry in first['accounts']:
                    response = client.post('/api/auth/login',json=entry)
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.json()['user']['role'],entry['role'])
                self.assertEqual(client.post('/api/auth/login',json={'username':'manager','password':'manager123'}).status_code,401)
            with contextlib.redirect_stdout(io.StringIO()): manage_users.cmd_setup(args)
            self.assertEqual(json.loads(path.read_text(encoding='utf-8')),first)
            with db.connect() as conn:
                self.assertEqual(conn.execute("SELECT id FROM users WHERE username='manager'").fetchone()[0],'same-manager-id')
                conn.execute("UPDATE users SET password_hash=? WHERE username='manager'",(hash_password('private-new-password'),))
            with contextlib.redirect_stdout(io.StringIO()): manage_users.cmd_setup(args)
            with db.connect() as conn:
                encoded=conn.execute("SELECT password_hash FROM users WHERE username='manager'").fetchone()[0]
                self.assertTrue(verify_password(encoded,'private-new-password'))
                self.assertEqual(conn.execute('SELECT COUNT(*) FROM users').fetchone()[0],4)
            remaining=json.loads(path.read_text(encoding='utf-8'))['accounts']
            self.assertNotIn('manager',[entry['username'] for entry in remaining])


if __name__ == '__main__': unittest.main()
