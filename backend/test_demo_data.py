"""The jury fixture stays isolated, repeatable and usable across restarts."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import db
from demo_data import prepare
from passwords import verify_password


class JuryDemoTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.previous_db = db.DB_PATH
        self.environment = patch.dict(os.environ)
        self.environment.start()

    def tearDown(self):
        db.DB_PATH = self.previous_db
        self.environment.stop()
        self.temp.cleanup()

    def test_repeat_preserves_accounts_and_import_without_duplication(self):
        manifest, credentials = prepare(self.directory)
        self.assertEqual(Path(manifest['database']), self.directory / 'demo.db')
        repeated, repeated_credentials = prepare(self.directory)
        self.assertEqual(repeated, manifest)
        self.assertEqual(repeated_credentials, credentials)
        with db.connect() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM imports').fetchone()[0], 1)
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM animal_snapshots').fetchone()[0], 6)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM events WHERE type='milk_test'").fetchone()[0], 4)
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM users').fetchone()[0], 4)
            for role, account in credentials.items():
                self.assertGreaterEqual(len(account['password']), 16)
                record = conn.execute('SELECT role,password_hash FROM users WHERE username=?', (account['username'],)).fetchone()
                self.assertEqual(record['role'], role)
                self.assertTrue(record['password_hash'].startswith('$argon2id$'))
                self.assertTrue(verify_password(record['password_hash'],account['password']))

    def test_missing_local_credentials_cannot_silently_print_wrong_passwords(self):
        prepare(self.directory)
        (self.directory / 'credentials.json').unlink()
        with self.assertRaisesRegex(RuntimeError, 'Incomplete demo directory'):
            prepare(self.directory)


if __name__ == '__main__':
    unittest.main()
