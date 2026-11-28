"""
backup.py — Online database backup using SQLite Backup API.

Uses sqlite3.Connection.backup() to produce a consistent, non-blocking
snapshot of the active database even under concurrent WAL writes.
"""

import argparse
import os
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

# Respect BOVID_DB environment variable (same as db.py and main.py)
_env_db = os.environ.get("BOVID_DB")
DEFAULT_DB_PATH = Path(_env_db) if _env_db else Path(__file__).with_name("bovid.db")


def backup_database(src_path: Path, dst_path: Path, pages: int = 100) -> None:
    """Perform online backup from src_path to dst_path using SQLite Backup API."""
    if not src_path.exists():
        raise FileNotFoundError(f"Source database not found: {src_path}")

    dst_path.parent.mkdir(parents=True, exist_ok=True)

    src_conn = sqlite3.connect(str(src_path))
    dst_conn = sqlite3.connect(str(dst_path))

    try:
        # sqlite3.Connection.backup copies pages in chunks (step) safely
        def _progress(status, remaining, total):
            pass

        src_conn.backup(dst_conn, pages=pages, progress=_progress)
    finally:
        dst_conn.close()
        src_conn.close()


def main():
    parser = argparse.ArgumentParser(description="SQLite Online Backup for BoviD")
    parser.add_argument("--src", type=Path, default=DEFAULT_DB_PATH, help="Path to source bovid.db")
    parser.add_argument("--dst", type=Path, default=None, help="Path to destination .db file")
    args = parser.parse_args()

    src = args.src
    if not src.exists():
        print(f"[WARN] Исходная база {src} не найдена.", file=sys.stderr)
        sys.exit(0)

    if args.dst:
        dst = args.dst
    else:
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        dst = src.parent / f"bovid_backup_{ts}.db"

    print(f"[INFO] Создание согласованной резервной копии через SQLite Backup API...")
    backup_database(src, dst)
    print(f"[OK] Резервная копия успешно создана: {dst}")


if __name__ == "__main__":
    main()
