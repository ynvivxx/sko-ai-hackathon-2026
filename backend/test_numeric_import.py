"""Malformed metrics must remain traceable without aborting or looking valid."""
import gc
import json
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient
from openpyxl import load_workbook

import db
import main
from importer import import_workbook, compute_payload_hash
from numeric_metrics import normalize_number, validate_numeric_metrics
from test_passport_ui import fixture


class NumericParsing(unittest.TestCase):
    def test_decimal_comma_spaces_zero_and_missing(self):
        for raw, expected in [("24,3", 24.3), ("1\u202f234,5", 1234.5), (0, 0), ("0", 0)]:
            with self.subTest(raw=raw):
                number, _, status = normalize_number(raw)
                self.assertEqual(status, "normalized")
                self.assertEqual(number, expected)
        for value in (None, "", "   "):
            self.assertEqual(normalize_number(value), (None, None, "missing"))

    def test_invalid_nonfinite_boolean_and_overflow(self):
        for raw in ("не число", "NaN", float("inf"), False, "24 3", "9" * 400, 10 ** 400):
            with self.subTest(kind=type(raw).__name__):
                value, _, status = normalize_number(raw)
                self.assertEqual(status, "invalid")
                self.assertIsNone(value)

    def test_identifiers_and_unit_doses_are_not_metrics(self):
        values = {"Инв. №": "001001", "ИНЖ": "KZ_TEST", "Доза": "10 мл"}
        self.assertEqual(validate_numeric_metrics("Ветжурнал", values), ({}, []))
        self.assertEqual(compute_payload_hash(values), compute_payload_hash({**values,
            "normalizedNumbers": {"DIM": None}, "numericIssues": [{"field": "DIM"}]}))


class NumericImport(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bovid_metrics_")
        self.original = db.DB_PATH
        db.DB_PATH = Path(self.temp.name) / "test.db"
        db.init_db()
        self.path = Path(self.temp.name) / "metrics.xlsx"
        fixture(self.path)
        workbook = load_workbook(self.path)
        tables = {
            "Контрольные дойки": [
                ["Animal ID", "Test date", "Milk (kg)", "Fat (%)", "Protein (%)", "SCC (x1000/ml)", "DIM"],
                ["1001", "2026-01-01", "24,3", 3.8, 3.2, 100, 10],
                ["1001", "2026-01-02", 0, None, None, None, 0],
                ["1001", "2026-01-03", "не число", 101, "NaN", -5, 2.5],
                ["1001", "2026-01-04", "9" * 400, " ", None, None, True],
            ],
            "Отёлы": [["Дата отёла", "Инв. № коровы", "№ лактации", "Вес телёнка, кг"],
                       ["2026-01-01", "1001", 0, -1]],
            "Ветжурнал": [["Дата", "Животное", "Доза", "Курс, дн.", "Ожидание по молоку, дн."],
                          ["2026-01-01", "1001", "10 мл", -2, "1,5"],
                          ["2026-01-02", "1001", "10 мл", "2,5", -1]],
            "Выбытие": [["Дата", "Инв. №", "ИНЖ", "Живой вес, кг"],
                        ["2026-01-01", "1001", "KZ1001", -1]],
        }
        for name, rows in tables.items():
            sheet = workbook[name]
            sheet.delete_rows(1, sheet.max_row)
            for row in rows:
                sheet.append(row)
        workbook.save(self.path)
        workbook.close()
        self.iid = import_workbook(self.path)

    def tearDown(self):
        db.DB_PATH = self.original
        gc.collect()
        self.temp.cleanup()

    def test_bad_cells_are_counted_and_raw_rows_unchanged(self):
        connection = db.connect()
        row = connection.execute("SELECT status,counts_json FROM imports WHERE id=?", (self.iid,)).fetchone()
        counts = json.loads(row["counts_json"])
        self.assertEqual(row["status"], "completed")
        self.assertEqual(counts["invalidNumbers"], 13)
        self.assertEqual(counts["eventsWithInvalidNumbers"], 6)
        issues = connection.execute("SELECT * FROM problems WHERE import_id=? AND code='INVALID_NUMBER'", (self.iid,)).fetchall()
        self.assertEqual(len(issues), 13)
        for issue in issues:
            details = json.loads(issue["details_json"])
            source = connection.execute("SELECT sheet_name,source_row,values_json FROM source_rows WHERE id=?", (issue["source_row_id"],)).fetchone()
            self.assertEqual(source["source_row"], issue["source_row"])
            self.assertEqual(source["sheet_name"], issue["source_sheet"])
            self.assertIn(details["field"], json.loads(source["values_json"]))
            self.assertIn(details["reason"], ("not_finite_number", "out_of_range", "not_integer"))
        event = connection.execute("SELECT * FROM events WHERE import_id=? AND source_sheet='Контрольные дойки' AND source_row=4", (self.iid,)).fetchone()
        self.assertEqual(event["resolution_status"], "resolved")
        data = json.loads(event["data_json"])
        self.assertEqual(data["Milk (kg)"], "не число")
        self.assertIsNone(data["normalizedNumbers"]["Milk (kg)"])
        self.assertEqual(len(data["numericIssues"]), 5)
        source = json.loads(connection.execute("SELECT values_json FROM source_rows WHERE id=?", (event["source_row_id"],)).fetchone()[0])
        self.assertEqual(source["Milk (kg)"], "не число")
        self.assertNotIn("normalizedNumbers", source)
        self.assertEqual(sum(sheet.get("invalidNumbers", 0) for sheet in counts["perSheet"].values()), 13)
        self.assertTrue(all(sheet["balanceOk"] for name, sheet in counts["perSheet"].items() if name != "Быки"))
        connection.close()

    def test_valid_numbers_and_http_trace(self):
        connection = db.connect()
        events = connection.execute("SELECT * FROM events WHERE import_id=? AND source_sheet='Контрольные дойки' ORDER BY source_row", (self.iid,)).fetchall()
        self.assertEqual(json.loads(events[0]["data_json"])["normalizedNumbers"]["Milk (kg)"], 24.3)
        zero = json.loads(events[1]["data_json"])["normalizedNumbers"]
        self.assertEqual(zero["Milk (kg)"], 0)
        self.assertIsNone(zero["Fat (%)"])
        animal_id = events[0]["animal_id"]
        connection.close()
        with TestClient(main.app) as client:
            token = client.post("/api/auth/login", json={"username": "zootechnician", "password": "zootech123"}).json()["token"]
            headers = {"Authorization": "Bearer " + token}
            passport = client.get(f"/api/animals/{animal_id}", headers=headers).json()
            problem = next(p for p in passport["problems"] if p["code"] == "INVALID_NUMBER")
            source = client.get(f"/api/source-rows/{problem['source']['sourceRowId']}", headers=headers)
            self.assertEqual(source.status_code, 200)
            history = client.get(f"/api/animals/{animal_id}/events", headers=headers).json()
            bad = next(e for e in history["items"] if e["source"]["sheet"] == "Контрольные дойки" and e["source"]["row"] == 4)
            self.assertEqual(len(bad["data"]["numericIssues"]), 5)
        second = import_workbook(self.path, reprocess=True)
        connection = db.connect()
        self.assertEqual(json.loads(connection.execute("SELECT counts_json FROM imports WHERE id=?", (second,)).fetchone()[0])["invalidNumbers"], 13)
        connection.close()


if __name__ == "__main__":
    unittest.main()
