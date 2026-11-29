"""
manage_users.py — BoviD user management CLI.

Usage:
    python manage_users.py list
    python manage_users.py add --username alice --role zootechnician --password s3cur3pw
    python manage_users.py change-password --username alice --password newpass
    python manage_users.py delete --username alice

Roles: operator, zootechnician, veterinarian, manager

Environment:
    BOVID_DB — path to database (default: bovid.db next to this script)
"""

import argparse
import getpass
import json
import secrets
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

import db
from passwords import hash_password, verify_password


def _hash(pw: str) -> str:
    return hash_password(pw)


def cmd_setup(args):
    """Provision local accounts, preserving private passwords and user identities."""
    target = Path(args.credentials_file).resolve() if args.credentials_file else db.DB_PATH.resolve().with_suffix('.accounts.json')
    defaults = {'operator': 'operator123', 'zootechnician': 'zootech123',
                'veterinarian': 'vet123', 'manager': 'manager123'}
    saved = {}
    if target.exists():
        existing = json.loads(target.read_text(encoding='utf-8'))
        if existing.get('database') != str(db.DB_PATH.resolve()):
            raise ValueError('Credentials file belongs to another database; select a different --credentials-file')
        saved = {entry['username']: entry for entry in existing.get('accounts', [])}
    accounts = []
    with db.connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        for username, old_password in defaults.items():
            user = conn.execute('SELECT * FROM users WHERE username=?', (username,)).fetchone()
            if user and not verify_password(user['password_hash'], old_password):
                entry = saved.get(username)
                if entry and verify_password(user['password_hash'], entry['password']):
                    accounts.append(entry)
                else:
                    print(f'[KEEP] {username}: existing private password preserved.')
                continue
            password = secrets.token_urlsafe(18)
            if user:
                conn.execute('UPDATE users SET password_hash=? WHERE id=?', (_hash(password), user['id']))
                conn.execute('DELETE FROM auth_tokens WHERE user_id=?', (user['id'],))
            else:
                conn.execute('INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)',
                             (uuid.uuid4().hex, username, _hash(password), username, datetime.now(timezone.utc).isoformat()))
            accounts.append({'username': username, 'role': user['role'] if user else username, 'password': password})
        # Save before committing so a file failure leaves the previous accounts intact.
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(target.name + '.tmp')
        try:
            temporary.write_text(json.dumps({'database': str(db.DB_PATH.resolve()), 'accounts': accounts}, ensure_ascii=False, indent=2), encoding='utf-8')
            temporary.chmod(0o600)
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
    print(f'[OK] Database: {db.DB_PATH.resolve()}')
    print(f'[OK] Local login details: {target}')
    print('Open this private file to sign in. Do not publish it. Existing data was preserved.')


def cmd_list(args):
    conn = db.connect()
    rows = conn.execute("SELECT username, role, created_at FROM users ORDER BY role, username").fetchall()
    conn.close()
    if not rows:
        print("No users found.")
        return
    print(f"{'Username':<20} {'Role':<16} {'Created'}")
    print("-" * 60)
    for r in rows:
        print(f"{r['username']:<20} {r['role']:<16} {r['created_at'][:19]}")


def cmd_add(args):
    if args.role not in ("operator", "zootechnician", "veterinarian", "manager"):
        print(f"[ERROR] Unknown role: {args.role}. Valid: operator, zootechnician, veterinarian, manager")
        sys.exit(1)
    if len(args.password) < 8:
        print("[ERROR] Password must be at least 8 characters.")
        sys.exit(1)

    conn = db.connect()
    try:
        existing = conn.execute("SELECT id FROM users WHERE username=?", (args.username,)).fetchone()
        if existing:
            print(f"[ERROR] User '{args.username}' already exists.")
            sys.exit(1)
        uid = uuid.uuid4().hex
        now = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?,?,?,?,?)",
            (uid, args.username, _hash(args.password), args.role, now),
        )
        conn.commit()
        print(f"[OK] User '{args.username}' ({args.role}) created.")
    finally:
        conn.close()


def cmd_change_password(args):
    if len(args.password) < 8:
        print("[ERROR] Password must be at least 8 characters.")
        sys.exit(1)
    conn = db.connect()
    try:
        user_row = conn.execute("SELECT id FROM users WHERE username=?", (args.username,)).fetchone()
        if not user_row:
            print(f"[ERROR] User '{args.username}' not found.")
            sys.exit(1)
        uid = user_row["id"]
        # Update password hash
        conn.execute(
            "UPDATE users SET password_hash=? WHERE id=?",
            (_hash(args.password), uid),
        )
        # Invalidate/revoke all existing active session tokens for this user
        conn.execute("DELETE FROM auth_tokens WHERE user_id=?", (uid,))
        conn.commit()
        print(f"[OK] Password updated for '{args.username}' and active sessions revoked.")
    finally:
        conn.close()


def cmd_delete(args):
    conn = db.connect()
    try:
        user_row = conn.execute("SELECT id FROM users WHERE username=?", (args.username,)).fetchone()
        if not user_row:
            print(f"[ERROR] User '{args.username}' not found.")
            sys.exit(1)
        uid = user_row["id"]
        # Delete dependent rows first to prevent FK constraint failures
        conn.execute("DELETE FROM auth_tokens WHERE user_id=?", (uid,))
        conn.execute("DELETE FROM idempotency_results WHERE user_id=?", (uid,))
        conn.execute("DELETE FROM users WHERE id=?", (uid,))
        conn.commit()
        print(f"[OK] User '{args.username}' and their active sessions successfully deleted.")
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description="BoviD user management")
    parser.add_argument('--db', help='Explicit database path; must match the running server')
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="List all users")
    p_setup = sub.add_parser('setup', help='Prepare local role accounts and save private login details')
    p_setup.add_argument('--credentials-file', help='Private output JSON; default: beside the selected database')

    p_add = sub.add_parser("add", help="Create a new user")
    p_add.add_argument("--username", required=True)
    p_add.add_argument("--role", required=True, choices=["operator", "zootechnician", "veterinarian", "manager"])
    p_add.add_argument("--password", help='Omit to enter without exposing the password in command history')

    p_cp = sub.add_parser("change-password", help="Change user password")
    p_cp.add_argument("--username", required=True)
    p_cp.add_argument("--password", help='Omit to enter without exposing the password in command history')

    p_del = sub.add_parser("delete", help="Delete a user")
    p_del.add_argument("--username", required=True)

    args = parser.parse_args()
    if args.db:
        db.DB_PATH = Path(args.db).expanduser().resolve()
    if args.command in ('add','change-password') and args.password is None:
        args.password=getpass.getpass('Password (at least 8 characters): ')
    db.init_db()

    dispatch = {"list": cmd_list, 'setup': cmd_setup, "add": cmd_add, "change-password": cmd_change_password, "delete": cmd_delete}
    dispatch[args.command](args)


if __name__ == "__main__":
    main()
