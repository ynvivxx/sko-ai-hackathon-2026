"""Backed-up, in-place recovery of old per-import animal identities.

Old imports remain as evidence. Recovery and new active import commit together.
The API refuses mutations while the maintenance marker exists.
"""
import argparse
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

import db
from backup import backup_database
from importer import import_workbook
from legacy_identity import canonical_id


def maintenance_marker(path):
    path = Path(path).resolve()
    return path.with_name(path.name + ".maintenance")


def recover(path, workbook):
    path, workbook = Path(path).resolve(), Path(workbook).resolve()
    if not path.is_file() or not workbook.is_file():
        raise FileNotFoundError("Database and source workbook must exist")
    marker = maintenance_marker(path)
    # Exclusive marker prevents overlapping recovery jobs; never remove another job's lock.
    with marker.open("x", encoding="utf-8") as stream:
        stream.write(datetime.now(timezone.utc).isoformat())
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S_%f")
    backup = path.with_name(f"{path.stem}_before_recovery_{stamp}.db")
    try:
        backup_database(path, backup)
        db.init_db(path)
        connection = db.connect(path)
        before_manual = [dict(row) for row in connection.execute("SELECT * FROM events WHERE source='manual'")]
        before_source_rows = connection.execute("SELECT COUNT(*) FROM source_rows").fetchone()[0]
        connection.close()
        import_id = import_workbook(workbook, path, reprocess=True)
        connection = db.connect(path)
        try:
            for original in before_manual:
                current = connection.execute("SELECT * FROM events WHERE id=?", (original["id"],)).fetchone()
                assert current is not None, "Manual event disappeared"
                for field, value in original.items():
                    expected = canonical_id(connection, value) if field == "animal_id" else value
                    assert current[field] == expected, f"Manual event {original['id']} changed field {field}"
            assert connection.execute("SELECT COUNT(*) FROM events WHERE source='manual'").fetchone()[0] == len(before_manual)
            assert connection.execute("SELECT COUNT(*) FROM source_rows").fetchone()[0] >= before_source_rows
            integrity = connection.execute("PRAGMA integrity_check").fetchone()[0]
            assert integrity == "ok", integrity
            assert not connection.execute("PRAGMA foreign_key_check").fetchmany(1), "Foreign key violation"
            row = connection.execute("SELECT status,counts_json FROM imports WHERE id=?", (import_id,)).fetchone()
            assert row["status"] == "completed"
            report = {"database": str(path), "backup": str(backup), "importId": import_id,
                      "manualEventsPreserved": len(before_manual), "integrity": integrity,
                      "counts": json.loads(row["counts_json"])}
        finally:
            connection.close()
        report_path = backup.with_suffix(".json")
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return report
    finally:
        marker.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=db.DB_PATH)
    parser.add_argument("--workbook", type=Path, required=True)
    args = parser.parse_args()
    result = recover(args.db, args.workbook)
    print(json.dumps({key: value for key, value in result.items() if key != "counts"}, ensure_ascii=False, indent=2))
    print(json.dumps(result["counts"]["legacyIdentityRepair"], ensure_ascii=False))
