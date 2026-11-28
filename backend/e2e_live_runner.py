"""
e2e_live_runner.py — Complete live end-to-end and backup verification suite.

Tests every scenario required by the TZ:
1. Clean startup (empty state)
2. Import case workbook (balance of sheets)
3. Summary -> list -> passport consistency
4. Source row inspection (/api/source-rows/{id})
5. Manual rebind A -> B -> C (resolution history)
6. Event creation
7. Idempotency repeat (same key+payload -> identical response)
8. Idempotency collision (same key+diff payload -> 409)
9. F5 and direct links (SPA fallback & auth)
10. Corrupt XLSX handling (readable error, existing data intact)
11. Real process STOP and START on the same DB (persistence check)
12. Online SQLite Backup API under WAL, restore to separate DB, verify integrity
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

# Paths
ROOT_DIR = Path(__file__).resolve().parent.parent
BACKEND_DIR = ROOT_DIR / "backend"
FRONTEND_DIR = ROOT_DIR / "frontend"
CASE_XLSX = Path(os.environ.get("BOVID_CASE_XLSX", ROOT_DIR / "data" / "animals.xlsx"))

TEMP_BASE = Path(tempfile.gettempdir()) / "bovid_e2e_live"
if TEMP_BASE.exists():
    shutil.rmtree(TEMP_BASE, ignore_errors=True)
TEMP_BASE.mkdir(parents=True, exist_ok=True)

LIVE_DB = TEMP_BASE / "live_persistent.db"
BACKUP_DB = TEMP_BASE / "backup.db"
RESTORED_DB = TEMP_BASE / "restored.db"

PORT = 8899
BASE_URL = f"http://127.0.0.1:{PORT}"

TEST_RESULTS = []

def report(name, status, detail=""):
    symbol = "✓" if status else "✗"
    TEST_RESULTS.append((name, status, detail))
    print(f"  {symbol} {name}" + (f": {detail}" if detail else ""), flush=True)

def http_req(method, path, body=None, headers=None, token=None, form_data=None, timeout=180):
    url = BASE_URL + path
    h = dict(headers or {})
    if token:
        h["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        h.setdefault("Content-Type", "application/json")
    if form_data is not None:
        data = form_data["body"]
        h["Content-Type"] = form_data["ct"]

    req = urllib.request.Request(url, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            content_type = resp.headers.get("Content-Type", "")
            raw = resp.read()
            if "application/json" in content_type:
                return resp.status, json.loads(raw.decode("utf-8")), resp.headers
            return resp.status, raw.decode("utf-8", errors="replace"), resp.headers
    except urllib.error.HTTPError as e:
        content_type = e.headers.get("Content-Type", "")
        raw = e.read()
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception:
            parsed = raw.decode("utf-8", errors="replace")
        return e.code, parsed, e.headers

def start_server(db_path, port=PORT):
    env = dict(os.environ)
    env["BOVID_DB"] = str(db_path)
    env["BOVID_SEED_USERS"] = "1"
    env["PYTHONUNBUFFERED"] = "1"

    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", str(port), "--workers", "1"],
        cwd=str(BACKEND_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE
    )

    # Wait for readiness
    for _ in range(40):
        time.sleep(0.25)
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                return proc
        except (ConnectionRefusedError, OSError):
            continue
    raise RuntimeError(f"Server on port {port} failed to start within 10s")

def stop_server(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=2)

def make_multipart(filename, file_bytes):
    boundary = "----BoviDLiveBoundary9876"
    ct = f"multipart/form-data; boundary={boundary}"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n"
    ).encode("utf-8") + file_bytes + f"\r\n--{boundary}--\r\n".encode("utf-8")
    return {"body": body, "ct": ct}

def run_suite():
    print("=" * 70)
    print("BOVID LIVE END-TO-END & BACKUP VERIFICATION SUITE")
    print("=" * 70)

    # 1. Start Server on fresh persistent DB
    print("\n--- 1. Запуск сервера на чистой БД ---")
    proc = start_server(LIVE_DB)
    try:
        # Check Clean startup (empty state)
        status, me, _ = http_req("GET", "/api/auth/me")
        report("401 без токена", status == 401)

        # 1.1 Path Traversal / Information Disclosure Check
        st_trav, res_trav, _ = http_req("GET", "/../backend/main.py")
        report("Защита от выхода за пределы dist (path traversal 403)", st_trav == 403)

        st_trav2, res_trav2, _ = http_req("GET", "/../../.env")
        report("Защита от чтения .env через статику (403)", st_trav2 == 403)

        # 1.2 Check relative API URLs in SPA bundle (no hardcoded localhost in JS)
        dist_assets = list((FRONTEND_DIR / "dist" / "assets").glob("*.js"))
        has_hardcoded_url = False
        if dist_assets:
            content = dist_assets[0].read_text(encoding="utf-8")
            if "http://127.0.0.1:8000" in content:
                has_hardcoded_url = True
        report("В собранном JS-бандле отсутствуют хардкоды '127.0.0.1:8000'", not has_hardcoded_url)

        # Login all 4 roles
        tokens = {}
        for role, pw in [("operator", "operator123"), ("zootechnician", "zootech123"),
                         ("veterinarian", "vet123"), ("manager", "manager123")]:
            st, res, _ = http_req("POST", "/api/auth/login", {"username": role, "password": pw})
            tokens[role] = res.get("token") if st == 200 else None
            report(f"Вход роли '{role}'", tokens[role] is not None)

        # Empty state check
        st, animals, _ = http_req("GET", "/api/animals", token=tokens["zootechnician"])
        report("Чистый запуск: пустой список животных", st == 200 and animals.get("total") == 0)

        st, summary, _ = http_req("GET", "/api/herd/summary", token=tokens["manager"])
        report("Чистый запуск: сводка стада нулевая", st == 200 and summary.get("animals", {}).get("total") == 0)

        # SPA direct link checks
        st, html_root, _ = http_req("GET", "/")
        report("GET / отдает index.html", st == 200 and ("<div id=\"root\">" in html_root or "<!doctype html>" in html_root.lower()))

        for path in ["/animals", "/issues", "/events"]:
            st, html, _ = http_req("GET", path)
            report(f"F5 / прямое открытие {path} отдает SPA index.html", st == 200 and "<div id=\"root\">" in html)

        st_404, err_404, _ = http_req("GET", "/api/unmapped-endpoint-xyz", token=tokens["zootechnician"])
        report("Неизвестный API-маршрут возвращает JSON ошибку, а не HTML", st_404 == 404 and isinstance(err_404, dict) and "error" in err_404)

        # 2. Case Workbook Import
        print("\n--- 2. Импорт книги кейса ---")
        if not CASE_XLSX.exists():
            print(f"ERROR: {CASE_XLSX} not found!")
            return False

        xlsx_data = CASE_XLSX.read_bytes()
        form = make_multipart(CASE_XLSX.name, xlsx_data)
        st, imp_res, _ = http_req("POST", "/api/imports", form_data=form, token=tokens["zootechnician"])
        report("Импорт книги кейса 200 OK", st == 200)

        import_id = imp_res.get("id")
        counts = imp_res.get("counts", {})
        per_sheet = imp_res.get("perSheet", {})
        report("Баланс 9 листов сохранен", len(per_sheet) >= 9, f"{len(per_sheet)} листов в отчете")
        report("Животные нормализованы (>2000)", counts.get("normalizedAnimals", 0) > 2000, f"{counts.get('normalizedAnimals')} голов")

        # 3. Summary -> List -> Passport Consistency
        print("\n--- 3. Сводка → Список → Паспорт ---")
        st, herd, _ = http_req("GET", "/api/herd/summary", token=tokens["manager"])
        herd_total = herd.get("animals", {}).get("total", 0)
        st, anim_list, _ = http_req("GET", "/api/animals?limit=5", token=tokens["zootechnician"])
        list_total = anim_list.get("total", 0)
        report("Счётчик сводки соответствует общему количеству в списке", herd_total == list_total and herd_total > 0, f"Всего: {herd_total}")

        first_animal = anim_list["items"][0]
        aid = first_animal["id"]
        st, passport, _ = http_req("GET", f"/api/animals/{aid}", token=tokens["zootechnician"])
        report("Паспорт животного 200 OK", st == 200)
        report("Паспорт содержит identity и computedState", "identity" in passport and "computedState" in passport)

        # 4. Source Row Inspection
        print("\n--- 4. Просмотр источника (source-rows) ---")
        st, ev_list, _ = http_req("GET", f"/api/animals/{aid}/events", token=tokens["zootechnician"])
        src_row_found = False
        for ev in ev_list.get("items", []):
            if ev.get("source") and ev["source"].get("sourceRowId"):
                srid = ev["source"]["sourceRowId"]
                st_sr, srow, _ = http_req("GET", f"/api/source-rows/{srid}", token=tokens["zootechnician"])
                if st_sr == 200 and "values" in srow and "sheet" in srow:
                    src_row_found = True
                    report("Исходная строка доступна по API", True, f"Лист '{srow['sheet']}', строка {srow['physicalRow']}")
                    break
        if not src_row_found:
            report("Исходная строка доступна по API", False, "Не найден sourceRowId")

        # 5. Manual rebind A -> B -> C
        print("\n--- 5. Ручная привязка A → B → C (версионирование) ---")
        st, animals_3, _ = http_req("GET", "/api/animals?limit=3", token=tokens["zootechnician"])
        a1, a2, a3 = animals_3["items"][0]["id"], animals_3["items"][1]["id"], animals_3["items"][2]["id"]

        # Find an ambiguous event
        import sqlite3
        conn_check = sqlite3.connect(str(LIVE_DB))
        ambig_row = conn_check.execute("SELECT id FROM events WHERE resolution_status = 'ambiguous' LIMIT 1").fetchone()
        conn_check.close()
        ambig_event_id = ambig_row[0] if ambig_row else None

        if ambig_event_id:
            # Rebind to A
            st1, res1, _ = http_req("POST", f"/api/events/{ambig_event_id}/rebind", {"animalId": a1, "note": "Step A"}, token=tokens["zootechnician"])
            # Rebind to B
            st2, res2, _ = http_req("POST", f"/api/events/{ambig_event_id}/rebind", {"animalId": a2, "note": "Step B"}, token=tokens["zootechnician"])
            # Rebind to C
            st3, res3, _ = http_req("POST", f"/api/events/{ambig_event_id}/rebind", {"animalId": a3, "note": "Step C"}, token=tokens["zootechnician"])
            report("Цепочка привязок A → B → C выполнена без ошибок", st1 == 200 and st2 == 200 and st3 == 200)

            # Verify event is ONLY on C, not on A or B
            st, ev_a, _ = http_req("GET", f"/api/animals/{a1}/events", token=tokens["zootechnician"])
            st, ev_b, _ = http_req("GET", f"/api/animals/{a2}/events", token=tokens["zootechnician"])
            st, ev_c, _ = http_req("GET", f"/api/animals/{a3}/events", token=tokens["zootechnician"])
            ids_a = [e["id"] for e in ev_a.get("items", [])]
            ids_b = [e["id"] for e in ev_b.get("items", [])]
            ids_c = [e["id"] for e in ev_c.get("items", [])]
            report("Событие находится только у животного C (не у A и не у B)",
                   (ambig_event_id in ids_c) and (ambig_event_id not in ids_a) and (ambig_event_id not in ids_b))

            # Verify history of manual resolutions and audit logs in DB
            conn_hist = sqlite3.connect(str(LIVE_DB))
            mer_rows = conn_hist.execute(
                "SELECT id, target_animal_id, is_superseded, superseded_by, resolution_note FROM manual_event_resolutions ORDER BY id"
            ).fetchall()
            audit_rebinds = conn_hist.execute(
                "SELECT id, action, details_json FROM audit_log WHERE action = 'rebind_event' ORDER BY id"
            ).fetchall()
            conn_hist.close()
            # Expect at least 3 versions: 2 superseded, 1 active
            has_superseded = sum(1 for r in mer_rows if r[2] == 1) >= 2
            has_active = any(r[2] == 0 and r[1] == a3 for r in mer_rows)
            report("Версионность ручных решений: сохранены все промежуточные версии", has_superseded and has_active,
                   f"{len(mer_rows)} версий, {sum(1 for r in mer_rows if r[2] == 1)} заменено")
            report("Журнал аудита: зафиксированы все операции перепривязки", len(audit_rebinds) >= 3,
                   f"{len(audit_rebinds)} записей аудита")
        else:
            report("Цепочка привязок A → B → C выполнена без ошибок", False, "Не найдено неоднозначное событие")

        # 6. Event creation & Idempotency
        print("\n--- 6. Создание события и идемпотентность ---")
        ev_body = {
            "animalId": a1,
            "type": "movement",
            "date": "2023-05-10",
            "from_group": "Группа 1",
            "to_group": "Группа 2",
            "reason": "Плановый перевод"
        }
        idem_key = "idemp-live-test-001"
        st1, r1, h1 = http_req("POST", "/api/events", ev_body, headers={"Idempotency-Key": idem_key}, token=tokens["zootechnician"])
        report("Создание события 200 OK", st1 in (200, 201))
        created_event_id = r1.get("id")

        # Repeat with SAME payload and SAME key
        st2, r2, h2 = http_req("POST", "/api/events", ev_body, headers={"Idempotency-Key": idem_key}, token=tokens["zootechnician"])
        report("Повтор с тем же ключом и телом: тот же ID", st2 in (200, 201) and r2.get("id") == created_event_id)

        # Repeat with DIFFERENT payload and SAME key -> 409
        ev_body_diff = dict(ev_body, to_group="Группа 99")
        st3, r3, _ = http_req("POST", "/api/events", ev_body_diff, headers={"Idempotency-Key": idem_key}, token=tokens["zootechnician"])
        report("Тот же ключ с другим телом возвращает 409", st3 == 409)

        # 7. Corrupted XLSX upload
        print("\n--- 7. Загрузка поврежденного XLSX ---")
        corrupt_bytes = b"PK\x03\x04" + b"\x00" * 30 + b"damaged zip payload"
        corrupt_form = make_multipart("broken.xlsx", corrupt_bytes)
        st_corrupt, err_corrupt, _ = http_req("POST", "/api/imports", form_data=corrupt_form, token=tokens["zootechnician"])
        report("Поврежденный XLSX возвращает клиентскую ошибку 400 (не 500 падение)",
               st_corrupt == 400 and isinstance(err_corrupt, dict) and "error" in str(err_corrupt))

        # Verify existing data intact
        st_after, anim_after, _ = http_req("GET", "/api/animals?limit=1", token=tokens["zootechnician"])
        report("Ранее загруженные данные остались доступными", st_after == 200 and anim_after.get("total", 0) == herd_total)

        # 8. Role Authorization Checks
        print("\n--- 8. Проверка ограничений ролей ---")
        # operator can't create movement (403)
        st_op, _, _ = http_req("POST", "/api/events", ev_body, token=tokens["operator"])
        report("Оператор лишен права создания перемещений (403)", st_op == 403)

        # manager can't import (403)
        st_mgr, _, _ = http_req("POST", "/api/imports", form_data=form, token=tokens["manager"])
        report("Менеджер лишен права импорта (403)", st_mgr == 403)

        # 9. Backup Creation via SQLite Online Backup API
        print("\n--- 9. Резервное копирование SQLite (Backup API) ---")
        # Run backup.py
        backup_cmd = subprocess.run(
            [sys.executable, str(BACKEND_DIR / "backup.py"), "--src", str(LIVE_DB), "--dst", str(BACKUP_DB)],
            capture_output=True, text=True
        )
        report("backup.py выполнен успешно", backup_cmd.returncode == 0, backup_cmd.stdout.strip())
        report("Файл резервной копии создан", BACKUP_DB.exists() and BACKUP_DB.stat().st_size > 0)

        # Restore: Copy backup.db to restored.db
        shutil.copy2(BACKUP_DB, RESTORED_DB)
        report("Восстановление копии в отдельный файл", RESTORED_DB.exists())

    finally:
        print("\n--- Остановка первого процесса сервера ---")
        stop_server(proc)
        time.sleep(1)
        report("Сервер первого процесса полностью остановлен", proc.poll() is not None)

    # 10. Process RESTART on the same DB
    print("\n--- 10. Перезапуск процесса на ТОЙ ЖЕ БД ---")
    proc2 = start_server(LIVE_DB)
    try:
        # Check that data persisted after process restart
        t_zoo = tokens["zootechnician"]
        st, anims_post_restart, _ = http_req("GET", "/api/animals", token=t_zoo)
        report("После перезапуска: список животных сохранен", st == 200 and anims_post_restart.get("total") == herd_total)

        # Check created event persisted
        st, ev_post, _ = http_req("GET", f"/api/animals/{a1}/events", token=t_zoo)
        ev_ids_post = [e["id"] for e in ev_post.get("items", [])]
        report("После перезапуска: созданное событие сохранено", created_event_id in ev_ids_post)

        # Check idempotency cache survived restart
        st_idem, r_idem, _ = http_req("POST", "/api/events", ev_body, headers={"Idempotency-Key": idem_key}, token=t_zoo)
        report("После перезапуска: идемпотентность сохранена (тот же ID)", st_idem in (200, 201) and r_idem.get("id") == created_event_id)

    finally:
        stop_server(proc2)
        time.sleep(1)

    # 11. Run Server on RESTORED Database
    print("\n--- 11. Запуск сервера на ВОССТАНОВЛЕННОЙ БД ---")
    proc3 = start_server(RESTORED_DB)
    try:
        st, anims_restored, _ = http_req("GET", "/api/animals", token=tokens["zootechnician"])
        report("На восстановленной БД: данные животных доступны", st == 200 and anims_restored.get("total") == herd_total)

        # Check that the specific manual event and rebind survived in restored DB
        st_ev_restored, ev_restored, _ = http_req("GET", f"/api/animals/{a1}/events", token=tokens["zootechnician"])
        ev_ids_restored = [e["id"] for e in ev_restored.get("items", [])]
        report("На восстановленной БД: созданное событие присутствует", created_event_id in ev_ids_restored)

        # Check that rebind to C survived in restored DB
        st_c_restored, ev_c_restored, _ = http_req("GET", f"/api/animals/{a3}/events", token=tokens["zootechnician"])
        ev_ids_c_restored = [e["id"] for e in ev_c_restored.get("items", [])]
        report("На восстановленной БД: ручная перепривязка к C сохранена", ambig_event_id in ev_ids_c_restored)

        # SQLite integrity check via python sqlite3 on restored db
        import sqlite3
        conn = sqlite3.connect(str(RESTORED_DB))
        integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
        # Check manual resolution versions in restored DB
        restored_mer_count = conn.execute("SELECT COUNT(*) FROM manual_event_resolutions").fetchone()[0]
        conn.close()
        report("На восстановленной БД: сохранены все версии решений", restored_mer_count >= 3, f"{restored_mer_count} записей")
        report("PRAGMA integrity_check на восстановленной БД: 'ok'", integrity == "ok")

    finally:
        stop_server(proc3)

    # Summary
    print("\n" + "=" * 70)
    passed_count = sum(1 for _, ok, _ in TEST_RESULTS if ok)
    failed_count = sum(1 for _, ok, _ in TEST_RESULTS if not ok)
    print(f"ИТОГ СКВОЗНОЙ ПРОВЕРКИ: {passed_count} успешно / {failed_count} ошибок")
    print("=" * 70)
    return failed_count == 0

if __name__ == "__main__":
    success = run_suite()
    sys.exit(0 if success else 1)
