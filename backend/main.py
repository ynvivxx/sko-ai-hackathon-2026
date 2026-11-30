"""
main.py вЂ” BoviD FastAPI backend (v2).

Authentication
--------------
Server-side session tokens stored in the DB.  The client passes
`Authorization: Bearer <token>` or the legacy `X-Token: <token>` header.

The old X-Role header is NO longer accepted as authorization вЂ” it was
removed to close the security hole where any client could claim any role.

Default demo credentials (seeded in db.py init):
  operator / operator123
  zootechnician / zootech123
  veterinarian  / vet123
  manager       / manager123
"""

import hashlib
import json
import secrets
import sqlite3
import import_preview
import tempfile
import traceback
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zipfile import BadZipFile
from openpyxl.utils.exceptions import InvalidFileException
from typing import Annotated

from fastapi import (
    Body,
    Depends,
    FastAPI,
    File,
    Header,
    HTTPException,
    Query,
    UploadFile,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from db import connect, init_db
from farm_time import cutoff_date
from operator_health import health_trend
from idempotency import operation_identity
from event_rules import validate_manual_fact, validate_treatment_timing, EventRuleError
from milk_restrictions import (
    reference_time, restriction_period, animal_restrictions, animal_restrictions_in_period,
    STATUSES as MILK_RESTRICTION_STATUSES,
)
from manual_resolutions import resolution_history, save_resolution
from importer import import_workbook, classify_status, compute_payload_hash, normalize_key, IMPORTER_VERSION
from schemas import validate_event_data
from state import compute_animal_state
from passwords import hash_password, verify_password, needs_upgrade
from passport_fields import corrected_snapshot, FIELDS as CORRECTION_FIELDS
from passport_fields import field_version
from animal_domain import parent_references, sex_category
from legacy_identity import canonical_id
import db as database_module
import os
import env_loader  # Automatically loads .env if present

# ---------------------------------------------------------------------------
# Thread pool for running blocking Excel imports off the async event loop.
# Single worker: serialises concurrent uploads (SQLite single-writer), returns
# a clear 409 when a second import arrives while the first is in progress.
# ---------------------------------------------------------------------------
import asyncio
import threading

_import_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="bovid-import")
_import_lock = threading.Lock()

# ---------------------------------------------------------------------------
# DB path: override via BOVID_DB environment variable
# Example: set BOVID_DB=C:\data\bovid.db
# ---------------------------------------------------------------------------
_db_env = os.environ.get("BOVID_DB")
if _db_env:
    database_module.DB_PATH = Path(_db_env)

# ---------------------------------------------------------------------------
# CORS origins: allow all in dev, restrict in production via BOVID_ALLOWED_ORIGINS
# Example: set BOVID_ALLOWED_ORIGINS=http://localhost:8000,https://my.domain.com
# ---------------------------------------------------------------------------
_raw_origins = os.environ.get("BOVID_ALLOWED_ORIGINS", "")
_cors_origins: list[str] = [o.strip() for o in _raw_origins.split(",") if o.strip()] or ["*"]

# ---------------------------------------------------------------------------
app = FastAPI(
    title="BoviD Digital Passport API",
    version="2.0.0",
    description="Digital cattle passport backend for BoviD pilot.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Idempotency-Replayed"],
)


@app.middleware("http")
async def block_mutations_during_recovery(request, call_next):
    marker = Path(database_module.DB_PATH).with_name(Path(database_module.DB_PATH).name + ".maintenance")
    if request.method not in ("GET", "HEAD", "OPTIONS") and request.url.path.startswith("/api/") and marker.exists():
        return JSONResponse(status_code=503, content={"detail": {
            "error": "DATABASE_RECOVERY", "message": "Выполняется восстановление связей данных. Повторите действие через минуту."}})
    return await call_next(request)

# ---------------------------------------------------------------------------
# Role permission matrix
# ---------------------------------------------------------------------------
ROLE_PERMISSIONS: dict[str, set[str]] = {
    "operator":      {"read", "milk_test"},
    "zootechnician": {"read", "milk_test", "insemination", "calving",
                      "movement", "exit", "import", "resolve"},
    "veterinarian":  {"read", "treatment", "vet_activity"},
    "manager":       {"read"},
}

# Which event types require which permission
EVENT_PERMISSION: dict[str, str] = {
    "milk_test":    "milk_test",
    "insemination": "insemination",
    "calving":      "calving",
    "movement":     "movement",
    "exit":         "exit",
    "treatment":    "treatment",
    "vet_activity": "vet_activity",
}

# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------

@app.on_event("startup")
def _startup():
    init_db()


# ---------------------------------------------------------------------------
# Error handler вЂ” never expose tracebacks or file paths
# ---------------------------------------------------------------------------

@app.exception_handler(Exception)
async def _unhandled(request, exc):
    return JSONResponse(
        status_code=500,
        content={"error": "INTERNAL_ERROR", "message": "Р’РЅСѓС‚СЂРµРЅРЅСЏСЏ РѕС€РёР±РєР° СЃРµСЂРІРµСЂР°"},
    )


def _error(status: int, code: str, message: str, details: dict | None = None):
    raise HTTPException(
        status_code=status,
        detail={"error": code, "message": message, **({"details": details} if details else {})},
    )


# ---------------------------------------------------------------------------
# Auth helpers
# ---------------------------------------------------------------------------

def _hash_pw(pw: str) -> str:
    return hash_password(pw)


def _create_token(db, user_id: str) -> str:
    token = secrets.token_hex(32)
    expires = datetime.now(timezone.utc).replace(
        hour=23, minute=59, second=59
    ).isoformat()
    db.execute(
        "INSERT INTO auth_tokens (token, user_id, expires_at) VALUES (?, ?, ?)",
        (token, user_id, expires),
    )
    return token


def _get_current_user(
    authorization: Annotated[str | None, Header()] = None,
    x_token: Annotated[str | None, Header(alias="X-Token")] = None,
) -> dict | None:
    """
    Validate token from Authorization: Bearer <token> or X-Token header.
    Returns user dict or None.
    """
    raw = None
    if authorization and authorization.lower().startswith("bearer "):
        raw = authorization[7:].strip()
    elif x_token:
        raw = x_token.strip()
    if not raw:
        return None
    with connect() as db:
        row = db.execute(
            """SELECT u.id, u.username, u.role
               FROM auth_tokens t JOIN users u ON t.user_id=u.id
               WHERE t.token=? AND t.expires_at > ?""",
            (raw, datetime.now(timezone.utc).isoformat()),
        ).fetchone()
    if row is None:
        return None
    return dict(row)


def require_permission(permission: str):
    """FastAPI dependency: validates token and checks role permission."""
    def _dep(user: dict | None = Depends(_get_current_user)):
        if user is None:
            _error(401, "UNAUTHORIZED", "РўСЂРµР±СѓРµС‚СЃСЏ Р°РІС‚РѕСЂРёР·Р°С†РёСЏ")
        allowed = ROLE_PERMISSIONS.get(user["role"], set())
        if permission not in allowed:
            _error(403, "FORBIDDEN",
                   f"Р РѕР»СЊ В«{user['role']}В» РЅРµ РёРјРµРµС‚ РїСЂР°РІР° В«{permission}В»")
        return user
    return _dep


def require_read(user: dict | None = Depends(_get_current_user)):
    """Allow read for any authenticated user."""
    if user is None:
        _error(401, "UNAUTHORIZED", "РўСЂРµР±СѓРµС‚СЃСЏ Р°РІС‚РѕСЂРёР·Р°С†РёСЏ")
    return user


# ---------------------------------------------------------------------------
# Utility
# ---------------------------------------------------------------------------

def _paginate(sql: str, params: list, limit: int, offset: int, db):
    """Execute sql and a COUNT variant, return (items, total)."""
    rows = db.execute(sql + f" LIMIT {limit} OFFSET {offset}", params).fetchall()
    total = db.execute(
        f"SELECT COUNT(*) FROM ({sql}) _c", params
    ).fetchone()[0]
    return rows, total


def _current_import_id(db) -> str | None:
    try:
        selected = db.execute('SELECT import_id FROM active_dataset WHERE singleton_id=1').fetchone()
        if selected is not None:
            return selected[0]
    except sqlite3.OperationalError:
        pass
    try:
        pointer = db.execute(
            "SELECT import_id FROM active_import_pointer WHERE singleton_id = 1"
        ).fetchone()
        if pointer and pointer[0]:
            imp = db.execute("SELECT 1 FROM imports WHERE id=? AND status='completed'", (pointer[0],)).fetchone()
            if imp:
                return pointer[0]
    except (sqlite3.OperationalError, sqlite3.DatabaseError):
        pass
    row = db.execute(
        "SELECT id FROM imports WHERE status='completed' ORDER BY julianday(imported_at) DESC LIMIT 1"
    ).fetchone()
    return row["id"] if row else None


def _select_active_import(db, import_id):
    now = datetime.now(timezone.utc).isoformat()
    db.execute('INSERT INTO active_dataset(singleton_id,import_id,activated_at) VALUES(1,?,?) '
               'ON CONFLICT(singleton_id) DO UPDATE SET import_id=excluded.import_id,activated_at=excluded.activated_at',
               (import_id,now))


def _snapshot_for_import(db, animal_id: str, import_id: str, as_of=None) -> dict | None:
    row = db.execute(
        "SELECT * FROM animal_snapshots WHERE animal_id=? AND import_id=?",
        (animal_id, import_id),
    ).fetchone()
    if row is None:
        # Fall back to most recent snapshot
        row = db.execute(
            """SELECT s.* FROM animal_snapshots s
               JOIN imports i ON s.import_id=i.id
               WHERE s.animal_id=? AND i.status='completed'
               ORDER BY julianday(i.imported_at) DESC LIMIT 1""",
            (animal_id,),
        ).fetchone()
    return corrected_snapshot(db, animal_id, row, as_of=as_of) if row else None


def _audit(db, user: dict | None, action: str, entity: str | None = None,
           entity_id: str | None = None, details: dict | None = None):
    db.execute(
        """INSERT INTO audit_log (user_id, username, action, entity, entity_id,
           details_json, created_at) VALUES (?,?,?,?,?,?,?)""",
        (
            user["id"] if user else None,
            user["username"] if user else None,
            action, entity, str(entity_id) if entity_id else None,
            json.dumps(details or {}, ensure_ascii=False, default=str),
            datetime.now(timezone.utc).isoformat(),
        ),
    )


# ---------------------------------------------------------------------------
# Auth endpoints
# ---------------------------------------------------------------------------

@app.post("/api/auth/login")
def login(payload: dict = Body(...)):
    username = payload.get("username", "")
    password = payload.get("password", "")
    if not isinstance(username,str) or not isinstance(password,str) or len(username)>200 or len(password)>1024:
        _error(401,'INVALID_CREDENTIALS','Неверный логин или пароль')
    with connect() as db:
        # Ensure auth_tokens table exists
        db.execute(
            """CREATE TABLE IF NOT EXISTS auth_tokens (
               token       TEXT PRIMARY KEY,
               user_id     TEXT NOT NULL,
               expires_at  TEXT NOT NULL,
               FOREIGN KEY(user_id) REFERENCES users(id)
            )"""
        )
        user = db.execute(
            "SELECT * FROM users WHERE username=?",
            (username,),
        ).fetchone()
        if user is None or not verify_password(user['password_hash'],password):
            _error(401, "INVALID_CREDENTIALS", "Неверный логин или пароль")
        _begin_event_write(db)
        current = db.execute('SELECT password_hash FROM users WHERE id=?',(user['id'],)).fetchone()
        if not current or current['password_hash'] != user['password_hash']:
            _error(401,'CREDENTIALS_CHANGED','Учётные данные изменились. Повторите вход.')
        if needs_upgrade(user['password_hash']):
            db.execute('UPDATE users SET password_hash=? WHERE id=?',(hash_password(password),user['id']))
        token = _create_token(db, user["id"])
        return {
            "token": token,
            "user": {"id": user["id"], "username": user["username"], "role": user["role"]},
        }


@app.post("/api/auth/logout")
def logout(authorization: str | None = Header(default=None),
           x_token: str | None = Header(default=None, alias="X-Token")):
    raw = None
    if authorization and authorization.lower().startswith("bearer "):
        raw = authorization[7:].strip()
    elif x_token:
        raw = x_token.strip()
    if raw:
        with connect() as db:
            db.execute("DELETE FROM auth_tokens WHERE token=?", (raw,))
    return {"ok": True}


@app.get("/api/auth/me")
def me(user: dict = Depends(require_read)):
    return {"id": user["id"], "username": user["username"], "role": user["role"]}


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------

@app.get("/api/health")
def health():
    with connect() as db:
        db.execute("SELECT 1")
    return {"status": "ok", "version": "2.0.0"}


# ---------------------------------------------------------------------------
# Imports
# ---------------------------------------------------------------------------

@app.post("/api/imports", deprecated=True, description='Совместимый прямой импорт для существующих клиентов. Интерфейс использует /api/import-previews с отдельным подтверждением активации.')
async def upload_import(
    file: UploadFile = File(...),
    allow_partial: bool = Query(False, description="Разрешить частичный импорт при отсутствии обязательных листов"),
    reprocess: bool = Query(False, description="Принудительно обработать файл заново даже при совпадении хэша"),
    user: dict = Depends(require_permission("import")),
):
    if not file.filename or not file.filename.lower().endswith(".xlsx"):
        _error(400, "INVALID_FILE", "Принимаются только .xlsx файлы")

    content = await file.read()
    if len(content) == 0:
        _error(400, "EMPTY_FILE", "Файл пуст")
    if len(content) > 200 * 1024 * 1024:
        _error(413, "FILE_TOO_LARGE", "Файл превышает допустимый размер 200 МБ")

    file_hash = hashlib.sha256(content).hexdigest()
    db = connect()
    try:
        known_ids = {row[0] for row in db.execute(
            "SELECT id FROM imports WHERE file_hash=? AND importer_ver=? AND status IN ('completed','partial')",
            (file_hash, IMPORTER_VERSION))}
    finally:
        db.close()

    # Write to temp file; run the blocking import in a thread pool so the
    # HTTP event loop stays free for health-checks and reads during processing.
    if not _import_lock.acquire(blocking=False):
        _error(409, "IMPORT_IN_PROGRESS",
               "Импорт уже выполняется. Дождитесь завершения и повторите попытку.")

    loop = asyncio.get_running_loop()
    try:
        future = loop.run_in_executor(_import_executor,
            lambda: _run_import_job(content,file.filename,allow_partial,reprocess,known_ids,user))
    except BaseException:
        _import_lock.release()
        raise
    try:
        return await asyncio.shield(future)
    except asyncio.CancelledError:
        # The worker owns both the lock and temporary file until completion.
        # Observe a detached error without cancelling that worker.
        future.add_done_callback(lambda done: done.exception() if not done.cancelled() else None)
        raise
    except ValueError as exc:
        msg = str(exc)
        if 'NO_USABLE_REGISTRY' in msg:
            _error(400,'NO_USABLE_REGISTRY',msg)
        if "INVALID_REGISTRY_HEADERS" in msg or "не содержит обязательных столбцов" in msg:
            _error(400,"INVALID_REGISTRY_HEADERS",msg)
        if "EMPTY_REGISTRY" in msg or "не содержит ни одной строки" in msg or "не содержит строки заголовков" in msg:
            _error(400,"EMPTY_REGISTRY",msg)
        _error(400,"MISSING_SHEETS",msg)
    except (BadZipFile,InvalidFileException,EOFError):
        _error(400,"INVALID_WORKBOOK","Не удалось прочитать XLSX. Файл повреждён или не является книгой Excel.")


def _run_import_job(content, filename, allow_partial, reprocess, known_ids, user, preview_id=None):
    try:
        with connect() as db:
            # Pin the old dataset, including the empty state. A newly completed
            # import cannot become active via the legacy "latest import" fallback.
            if db.execute('SELECT 1 FROM active_dataset WHERE singleton_id=1').fetchone() is None:
                _select_active_import(db,_current_import_id(db))
        with tempfile.TemporaryDirectory() as tmpdir:
            safe_path = Path(tmpdir)/'upload.xlsx'
            safe_path.write_bytes(content)
            import_id = import_workbook(safe_path,allow_partial=allow_partial,reprocess=reprocess)
            reused = import_id in known_ids
            with connect() as db:
                if not reused:
                    db.execute('UPDATE imports SET file_name=? WHERE id=?',(filename,import_id))
                row = db.execute('SELECT * FROM imports WHERE id=?',(import_id,)).fetchone()
                if row['status']=='completed':
                    _select_active_import(db,import_id)
                    db.execute('''CREATE TABLE IF NOT EXISTS active_import_pointer (
                        singleton_id INTEGER PRIMARY KEY CHECK(singleton_id=1),
                        import_id TEXT NOT NULL REFERENCES imports(id), activated_at TEXT NOT NULL)''')
                    db.execute('''INSERT INTO active_import_pointer(singleton_id,import_id,activated_at) VALUES(1,?,?)
                        ON CONFLICT(singleton_id) DO UPDATE SET import_id=excluded.import_id,activated_at=excluded.activated_at''',
                        (import_id,datetime.now(timezone.utc).isoformat()))
                _audit(db,user,'import_reused' if reused else 'import','import',import_id)
                result = {**_format_import(row),'reused':reused,'submittedFileName':filename}
                if preview_id:
                    db.execute('INSERT INTO import_preview_activations VALUES(?,?,?,?,?)',
                        (preview_id,import_id,user['id'],json.dumps(result,ensure_ascii=False),datetime.now(timezone.utc).isoformat()))
                return result
    finally:
        _import_lock.release()


@app.post("/api/imports/{import_id}/activate")
def activate_import(import_id: str, payload: dict | None = Body(None), user: dict = Depends(require_permission("import"))):
    if not _import_lock.acquire(blocking=False):
        _error(409,'IMPORT_IN_PROGRESS','Дождитесь завершения обработки книги')
    try:
        return _activate_completed_import(import_id,payload,user)
    finally:
        _import_lock.release()


def _activate_completed_import(import_id,payload,user):
    with connect() as db:
        _begin_event_write(db)
        if payload is not None and 'expectedActiveImportId' in payload and payload['expectedActiveImportId'] != _current_import_id(db):
            _error(409,'ACTIVE_IMPORT_CHANGED','Действующий набор изменился. Обновите историю импортов.')
        row = db.execute("SELECT * FROM imports WHERE id=?", (import_id,)).fetchone()
        if row is None:
            _error(404, "NOT_FOUND", "Импорт не найден")
        if row["status"] != "completed":
            _error(409, "IMPORT_NOT_COMPLETED", "Активировать можно только успешно завершённый импорт")
        db.execute("""
            CREATE TABLE IF NOT EXISTS active_import_pointer (
                singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
                import_id TEXT NOT NULL REFERENCES imports(id),
                activated_at TEXT NOT NULL
            )
        """)
        now = datetime.now(timezone.utc).isoformat()
        _select_active_import(db,import_id)
        db.execute("""
            INSERT INTO active_import_pointer (singleton_id, import_id, activated_at)
            VALUES (1, ?, ?)
            ON CONFLICT(singleton_id) DO UPDATE SET import_id=excluded.import_id, activated_at=excluded.activated_at
        """, (import_id, now))
        _audit(db, user, "activate_import", "import", import_id, {"newActive": import_id})
        return {"importId": import_id, "status": "activated", "activatedAt": now}


def _preview_exception(exc):
    if isinstance(exc,import_preview.PreviewError):
        _error(exc.status,exc.code,str(exc))
    if isinstance(exc,(BadZipFile,InvalidFileException,EOFError)):
        _error(400,'INVALID_WORKBOOK','Не удалось прочитать XLSX. Проверьте файл.')
    if isinstance(exc,ValueError):
        message = str(exc)
        code = 'NO_USABLE_REGISTRY' if 'NO_USABLE_REGISTRY' in message else 'EMPTY_REGISTRY' if 'не содержит ни одной строки' in message or 'не содержит строки заголовков' in message else 'INVALID_REGISTRY_HEADERS' if 'не содержит обязательных столбцов' in message else 'INVALID_IMPORT'
        _error(400,code,message)
    raise exc


async def _wait_preview(future):
    try:
        return await asyncio.shield(future)
    except asyncio.CancelledError:
        future.add_done_callback(lambda done: done.exception() if not done.cancelled() else None)
        raise
    except Exception as exc:
        _preview_exception(exc)


def _run_preview_job(content,filename,reprocess,user):
    try:
        with connect() as db:
            base = _current_import_id(db)
            _select_active_import(db,base)
        manifest = import_preview.create(database_module.DB_PATH,content,filename,reprocess,user['id'],base,_format_import)
        return import_preview.public(manifest)
    finally:
        _import_lock.release()


@app.post('/api/import-previews')
async def preview_import(file: UploadFile = File(...), reprocess: bool = Query(False), user: dict = Depends(require_permission('import'))):
    if not file.filename or not file.filename.lower().endswith('.xlsx'):
        _error(400,'INVALID_FILE','Принимаются только .xlsx файлы')
    content = await file.read()
    if not content: _error(400,'EMPTY_FILE','Файл пуст')
    if len(content)>200*1024*1024: _error(413,'FILE_TOO_LARGE','Файл превышает 200 МБ')
    if not _import_lock.acquire(blocking=False):
        _error(409,'IMPORT_IN_PROGRESS','Обработка книги уже выполняется')
    try:
        future = asyncio.get_running_loop().run_in_executor(_import_executor,lambda: _run_preview_job(content,file.filename,reprocess,user))
    except BaseException:
        _import_lock.release()
        raise
    return await _wait_preview(future)


@app.get('/api/import-previews/{preview_id}')
def get_import_preview(preview_id: str,user: dict = Depends(require_permission('import'))):
    try: manifest = import_preview.load(database_module.DB_PATH,preview_id,user['id'])
    except import_preview.PreviewError as exc: _preview_exception(exc)
    with connect() as db:
        receipt = db.execute('SELECT response_json FROM import_preview_activations WHERE preview_id=? AND user_id=?',(preview_id,user['id'])).fetchone()
        current = _current_import_id(db)
    result = import_preview.public(manifest)
    if receipt: result.update(status='activated',result=json.loads(receipt[0]))
    return {**result,'activeImportId':current}


def _run_confirm_preview(preview_id,user):
    handed_to_import = False
    try:
        with connect() as db:
            receipt = db.execute('SELECT response_json,user_id FROM import_preview_activations WHERE preview_id=?',(preview_id,)).fetchone()
            if receipt:
                if receipt['user_id'] != user['id']: _error(404,'PREVIEW_NOT_FOUND','Предпросмотр не найден')
                return json.loads(receipt['response_json'])
        manifest = import_preview.load(database_module.DB_PATH,preview_id,user['id'])
        with connect() as db:
            if _current_import_id(db) != manifest['baseImportId']:
                _error(409,'ACTIVE_IMPORT_CHANGED','После проверки выбран другой реестр. Проверьте книгу заново перед активацией.')
            known_ids = {r[0] for r in db.execute("SELECT id FROM imports WHERE file_hash=? AND importer_ver=? AND status IN ('completed','partial')",(manifest['fileHash'],IMPORTER_VERSION))}
        _, path = import_preview.paths(database_module.DB_PATH,preview_id)
        content = path.read_bytes()
        if hashlib.sha256(content).hexdigest() != manifest['fileHash']:
            _error(409,'PREVIEW_FILE_CHANGED','Файл предпросмотра изменён. Загрузите книгу заново.')
        handed_to_import = True
        return _run_import_job(content,manifest['fileName'],False,manifest['reprocess'],known_ids,user,preview_id=preview_id)
    finally:
        if not handed_to_import: _import_lock.release()


@app.post('/api/import-previews/{preview_id}/activate')
async def confirm_import_preview(preview_id: str,user: dict = Depends(require_permission('import'))):
    if not _import_lock.acquire(blocking=False):
        _error(409,'IMPORT_IN_PROGRESS','Обработка книги уже выполняется')
    try:
        future = asyncio.get_running_loop().run_in_executor(_import_executor,lambda: _run_confirm_preview(preview_id,user))
    except BaseException:
        _import_lock.release()
        raise
    return await _wait_preview(future)


@app.get("/api/imports/{import_id}")
def get_import(import_id: str, user: dict = Depends(require_read)):
    with connect() as db:
        row = db.execute("SELECT * FROM imports WHERE id=?", (import_id,)).fetchone()
        if row is None:
            _error(404, "NOT_FOUND", "РРјРїРѕСЂС‚ РЅРµ РЅР°Р№РґРµРЅ")
        return _format_import(row)


@app.get("/api/imports")
def list_imports(
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_read),
):
    with connect() as db:
        rows, total = _paginate(
            "SELECT * FROM imports ORDER BY julianday(imported_at) DESC",
            [], limit, offset, db,
        )
        current_active = _current_import_id(db)
        return {
            "items": [{**_format_import(r), "isActive": r["id"] == current_active} for r in rows],
            "total": total,
            "limit": limit,
            "offset": offset,
        }


def _format_import(row) -> dict:
    raw_counts = json.loads(row["counts_json"] or "{}")
    per_sheet = raw_counts.get("perSheet", {}) if isinstance(raw_counts, dict) else {}
    return {
        "importId": row["id"],
        "id": row["id"],
        "status": row["status"],
        "fileName": row["file_name"],
        "filename": row["file_name"],
        "fileHash": row["file_hash"],
        "importerVersion": row["importer_ver"],
        "requiresReprocessing": row["importer_ver"] != IMPORTER_VERSION,
        "importedAt": row["imported_at"],
        "counts": raw_counts,
        "perSheet": per_sheet,
        "missingSheets": json.loads(row["problems_json"] or "{}"),
    }


# ---------------------------------------------------------------------------
# Herd summary
# ---------------------------------------------------------------------------

def _cutoff(as_of):
    try:
        return cutoff_date(as_of)
    except (ValueError, TypeError):
        _error(422, "INVALID_AS_OF", "Укажите действительную дату среза в формате YYYY-MM-DD")


def _herd_items(db, iid, cutoff, search=None):
    """Shared computed rows for counts and filtering, before pagination."""
    sql = "SELECT *, (SELECT imported_at FROM imports WHERE id=animal_snapshots.import_id) AS _registry_observed_at FROM animal_snapshots WHERE import_id=?"
    params = [iid]
    if search:
        pattern = f"%{search}%"
        sql += """ AND (unicode_casefold(inventory_number) LIKE unicode_casefold(?) OR unicode_casefold(inj) LIKE unicode_casefold(?) OR
            unicode_casefold(COALESCE((SELECT value FROM animal_field_corrections c WHERE c.animal_id=animal_snapshots.animal_id AND field='name'),name)) LIKE unicode_casefold(?)
            OR animal_id IN (SELECT animal_id FROM animal_identifiers WHERE id_type IN ('inj','inventory','name') AND unicode_casefold(value) LIKE unicode_casefold(?)))"""
        params.extend([pattern] * 4)
    sql += " ORDER BY inventory_number, id"
    rows = db.execute(sql, params).fetchall()
    open_ids = {r[0] for r in db.execute("SELECT DISTINCT animal_id FROM problems WHERE import_id=? AND resolved_at IS NULL AND animal_id IS NOT NULL", (iid,))}
    history_ids = set()
    if rows and len(rows) <= 100:
        placeholders = ','.join('?' for _ in rows)
        history_ids = {r[0] for r in db.execute(f"""SELECT DISTINCT animal_id FROM events
            WHERE animal_id IN ({placeholders}) AND (import_id=? OR source='manual')
            AND resolution_status='resolved' AND record_status='active' AND event_date IS NOT NULL AND event_date!='' AND event_date<=?""",
            [row['animal_id'] for row in rows] + [iid, cutoff])}
    items = []
    event_map, correction_map = {}, {}
    bulk = len(rows) > 100
    if bulk:
        for event in db.execute("""SELECT id,animal_id,type,event_date,
            CASE WHEN type IN ('movement','exit') THEN data_json ELSE '{}' END AS data_json,
            source,import_id,created_at FROM events
            WHERE (import_id=? OR source='manual') AND resolution_status='resolved' AND record_status='active' AND animal_id IS NOT NULL""", (iid,)):
            event_map.setdefault(event['animal_id'], []).append(event)
            if event['event_date'] and event['event_date'] <= cutoff:
                history_ids.add(event['animal_id'])
        for correction in db.execute('SELECT * FROM animal_field_corrections'):
            correction_map.setdefault(correction['animal_id'], []).append(correction)
    for row in rows:
        if bulk:
            corrected = corrected_snapshot(db, row['animal_id'], row, as_of=cutoff, correction_rows=correction_map.get(row['animal_id'], []))
            state = compute_animal_state(db, row['animal_id'], corrected, as_of=cutoff, import_id=iid,
                event_rows=event_map.get(row['animal_id'], []), correction_rows=correction_map.get(row['animal_id'], []))
            item = _format_animal_summary(corrected, precomputed_state=state)
        else:
            item = _format_animal_summary(row, db, as_of=cutoff, import_id=iid)
        item['incomplete'] = bool(item['missing'])
        item['needsReview'] = item['id'] in open_ids
        item['withoutHistory'] = item['id'] not in history_ids
        items.append(item)
    if search:
        items.sort(key=lambda item: 0 if item['inventoryNumber'] == search.strip() else 1 if item['inj'] == search.strip() else 2)
    return items


def _filter_herd(items, status=None, group=None, incomplete=None, needs_review=None, without_history=None, include_unborn=False):
    return [item for item in items
        if (include_unborn or not item.get('excludedByBirthDate'))
        and (not status or (item['statusCategory'] == status if status in ('active','exited','unknown') else status.casefold() in str(item['status']).casefold()))
        and (group is None or item['currentGroup'] == group)
        and (incomplete is None or item['incomplete'] == incomplete)
        and (needs_review is None or item['needsReview'] == needs_review)
        and (without_history is None or item['withoutHistory'] == without_history)]


@app.get("/api/herd/summary")
def herd_summary(import_id: str | None = Query(None), as_of: str | None = Query(None), user: dict = Depends(require_read)):
    cutoff = _cutoff(as_of)
    with connect() as db:
        iid = import_id or _current_import_id(db)
        items = _herd_items(db, iid, cutoff) if iid else []
        born_items = [it for it in items if not it.get('excludedByBirthDate')]
        groups = sorted({item['currentGroup'] for item in born_items if item['currentGroup'] is not None})
        missing = {}
        for item in born_items:
            for field in item['missing']:
                missing[field] = missing.get(field, 0) + 1
        attention = {r['code']: r['cnt'] for r in db.execute('SELECT code,COUNT(*) AS cnt FROM problems WHERE import_id=? AND resolved_at IS NULL GROUP BY code', (iid,))}
        attention.update(missing)
        imp = db.execute('SELECT imported_at FROM imports WHERE id=?', (iid,)).fetchone()
        return {
            'importId': iid, 'dataAsOf': imp['imported_at'] if imp else None,
            'asOfDate': cutoff, 'timezone': 'UTC+5',
            'animals': {'total': len(born_items), **{status: len(_filter_herd(born_items, status=status)) for status in ('active','exited','unknown')},
                'incomplete': len(_filter_herd(born_items, incomplete=True)),
                'needsReview': len(_filter_herd(born_items, needs_review=True)),
                'withoutHistory': len(_filter_herd(born_items, without_history=True))},
            'groups': [{'name': group, 'count': len(_filter_herd(born_items, group=group))} for group in groups],
            'attention': attention,
            'unassignedEvents': db.execute("SELECT COUNT(*) FROM events WHERE import_id=? AND animal_id IS NULL AND record_status='active'", (iid,)).fetchone()[0],
        }


@app.get("/api/animals")
def list_animals(
    search: str | None = Query(None), status: str | None = Query(None),
    group: str | None = Query(None), problem: str | None = Query(None),
    import_id: str | None = Query(None), as_of: str | None = Query(None),
    incomplete: bool | None = Query(None), needs_review: bool | None = Query(None),
    without_history: bool | None = Query(None),
    limit: int = Query(100, ge=1, le=500), offset: int = Query(0, ge=0),
    user: dict = Depends(require_read),
):
    cutoff = _cutoff(as_of)
    with connect() as db:
        iid = import_id or _current_import_id(db)
        items = _herd_items(db, iid, cutoff, search) if iid else []
        items = _filter_herd(items, status, group, incomplete, needs_review, without_history)
        if problem:
            ids = {r[0] for r in db.execute('SELECT DISTINCT animal_id FROM problems WHERE import_id=? AND code=?', (iid, problem))}
            items = [item for item in items if item['id'] in ids]
        return {'items': items[offset:offset+limit], 'total': len(items), 'limit': limit, 'offset': offset,
                'asOfDate': cutoff, 'importId': iid}


def _format_animal_summary(row, db=None, as_of=None, import_id=None, precomputed_state=None) -> dict:
    if db is not None:
        row = corrected_snapshot(db, row["animal_id"], row, as_of=as_of)
    if db is not None or precomputed_state is not None:
        state = precomputed_state if precomputed_state is not None else compute_animal_state(db, row["animal_id"], dict(row), as_of=as_of, import_id=import_id)
        status = state["status"]
        status_category = state["statusCategory"]
        current_group = state["currentGroup"]
        excluded_by_birth_date = state.get("excludedByBirthDate", False)
    else:
        status = row["status"]
        status_category = classify_status(row["status"])
        current_group = row["current_group"]
        excluded_by_birth_date = False

    return {
        "id": row["animal_id"],
        "inventoryNumber": row["inventory_number"],
        "inj": row["inj"],
        "name": row["name"],
        "sex": row["sex"],
        "status": status,
        "statusCategory": status_category,
        "currentGroup": current_group,
        "missing": json.loads(row["missing_json"] or "[]"),
        "excludedByBirthDate": excluded_by_birth_date,
    }


# ---------------------------------------------------------------------------
# Animal detail / passport
# ---------------------------------------------------------------------------

@app.get("/api/animals/{animal_id}")
def animal_detail(
    animal_id: str,
    import_id: str | None = Query(None),
    as_of: str | None = Query(None, description="Р”Р°С‚Р° СЃСЂРµР·Р° YYYY-MM-DD РґР»СЏ СЂР°СЃС‡С‘С‚Р° СЃРѕСЃС‚РѕСЏРЅРёСЏ"),
    user: dict = Depends(require_read),
):
    as_of = _cutoff(as_of)
    with connect() as db:
        if import_id is None:
            animal_id = canonical_id(db, animal_id)
        animal = db.execute("SELECT * FROM animals WHERE id=?", (animal_id,)).fetchone()
        if animal is None:
            _error(404, "NOT_FOUND", "Р–РёРІРѕС‚РЅРѕРµ РЅРµ РЅР°Р№РґРµРЅРѕ")

        iid = import_id or _current_import_id(db)
        snapshot = _snapshot_for_import(db, animal_id, iid, as_of=as_of) if iid else None

        if iid:
            events = db.execute(
                """SELECT e.* FROM events e
                   WHERE e.animal_id=? AND e.record_status='active' AND (e.import_id=? OR e.source='manual')
                   ORDER BY e.event_date IS NULL, e.event_date, e.id""",
                (animal_id, iid),
            ).fetchall()
            problems = db.execute(
                """SELECT * FROM problems
                   WHERE animal_id=? AND (import_id=? OR import_id IS NULL)
                   ORDER BY severity DESC""",
                (animal_id, iid),
            ).fetchall()
        else:
            events = db.execute(
                """SELECT e.* FROM events e
                   WHERE e.animal_id=? AND e.record_status='active'
                   ORDER BY e.event_date IS NULL, e.event_date, e.id""",
                (animal_id,),
            ).fetchall()
            problems = db.execute(
                "SELECT * FROM problems WHERE animal_id=? ORDER BY severity DESC",
                (animal_id,),
            ).fetchall()

        identifiers = db.execute(
            "SELECT id_type, value, import_id FROM animal_identifiers WHERE animal_id=?",
            (animal_id,),
        ).fetchall()

        computed_state = compute_animal_state(db, animal_id, snapshot, as_of=as_of, import_id=iid)
        source_records = {r['id']:dict(r) for r in db.execute('''SELECT DISTINCT s.id,s.sheet_name sheet,s.source_row row
            FROM source_rows s JOIN animal_identifiers a ON a.source_row_id=s.id
            WHERE a.animal_id=? AND s.import_id=? AND s.sheet_name='Реестр' ''',(animal_id,iid))}
        for problem in problems:
            details = json.loads(problem['details_json'] or '{}')
            for row_number in details.get('rows',[]) if isinstance(details,dict) else []:
                r = db.execute("SELECT id,sheet_name sheet,source_row row FROM source_rows WHERE import_id=? AND sheet_name='Реестр' AND source_row=?",(iid,row_number)).fetchone()
                if r: source_records[r['id']] = dict(r)

        return {
            "id": animal_id,
            "inSelectedRegistry": bool(snapshot and snapshot.get("import_id") == iid),
            "fieldVersion": field_version(snapshot),
            "parentReferences": parent_references(db,snapshot,iid),
            "registrySources": list(source_records.values()),
            "createdAt": animal["created_at"],
            "updatedAt": animal["updated_at"],
            "identity": _format_snapshot(snapshot),
            "computedState": computed_state,
            "identifiers": [
                {"type": r["id_type"], "value": r["value"]} for r in identifiers
            ],
            "completeness": {
                "status": "complete"
                if snapshot and not json.loads(snapshot["missing_json"] or "[]")
                else "incomplete",
                "missing": json.loads(snapshot["missing_json"] or "[]") if snapshot else [],
            },
            "events": [_format_event(e, db) for e in events],
            "problems": [_format_problem(p) for p in problems],
        }


def _format_snapshot(s: dict | None) -> dict:
    if s is None:
        return {}
    keys = s.keys() if hasattr(s, "keys") else []
    conflicts_val = json.loads(s["conflicts_json"] or "{}") if "conflicts_json" in keys and s["conflicts_json"] else {}
    return {
        "inventoryNumber": s["inventory_number"],
        "inj": s["inj"],
        "name": s["name"],
        "sex": s["sex"],
        "sexCategory": sex_category(s['sex']),
        "breed": s["breed"],
        "birthDate": s["birth_date"],
        "mother": s["mother"],
        "father": s["father"],
        "origin": s["origin"],
        "status": s["status"],
        "statusCategory": classify_status(s["status"]),
        "currentGroup": s["current_group"],
        "conflicts": conflicts_val,
        "corrections": s.get("corrections", []) if isinstance(s, dict) else [],
    }


@app.patch("/api/animals/{animal_id}/fields")
def correct_animal_fields(animal_id: str, payload: dict = Body(...),
                          user: dict = Depends(require_permission("resolve"))):
    fields = payload.get("fields")
    note = str(payload.get("note") or "").strip()
    if not isinstance(fields, dict) or not fields or set(fields) - CORRECTION_FIELDS:
        _error(422, "INVALID_FIELDS", "Допустимы кличка, пол, порода, дата рождения, мать, отец, группа и инвентарный номер")
    if not note:
        _error(422, "NOTE_REQUIRED", "Укажите основание исправления")
    cleaned = {}
    for field, value in fields.items():
        if value is not None and not isinstance(value, str):
            _error(422, "INVALID_FIELD_VALUE", "Значение поля должно быть текстом")
        value = value.strip() if value is not None else None
        if field == 'sex' and value and sex_category(value) == 'unknown':
            _error(422,'INVALID_SEX','Укажите самец/самка или оставьте поле пустым, если пол не подтверждён')
        if field == 'inventory_number' and not value:
            _error(422,'INVALID_INVENTORY_NUMBER','Укажите подтверждённый номер; очистка номера не разрешает конфликт')
        if field == "birth_date" and value:
            try:
                parsed = datetime.strptime(value, "%Y-%m-%d").date()
                if parsed.isoformat() > cutoff_date():
                    raise ValueError()
            except ValueError:
                _error(422, "INVALID_DATE", "Дата рождения должна быть действительной датой не в будущем")
        cleaned[field] = value or None
    with connect() as db:
        _begin_event_write(db)
        animal_id = canonical_id(db, animal_id)
        iid = _current_import_id(db)
        before = _snapshot_for_import(db, animal_id, iid) if iid else None
        if before is None:
            _error(404, "NOT_FOUND", "Паспорт животного не найден")
        if not isinstance(payload.get('fieldVersion'),str):
            _error(422,'FIELD_VERSION_REQUIRED','Обновите паспорт перед исправлением и передайте fieldVersion')
        if payload['fieldVersion'] != field_version(before):
            _error(409,'PASSPORT_VERSION_CONFLICT','Паспорт изменился. Перечитайте актуальные сведения перед исправлением')

        # Check uniqueness when correcting inventory_number
        if "inventory_number" in cleaned and cleaned["inventory_number"]:
            new_inv = normalize_key(cleaned["inventory_number"])
            cleaned['inventory_number'] = new_inv
            existing = db.execute("""
                SELECT animal_id FROM animal_identifiers
                WHERE id_type='inventory' AND value=? AND animal_id != ?
            """, (new_inv, animal_id)).fetchone()
            if not existing and iid:
                existing = db.execute("""
                    SELECT animal_id FROM animal_snapshots
                    WHERE import_id=? AND inventory_number=? AND animal_id != ?
                """, (iid, new_inv, animal_id)).fetchone()
            if existing:
                _error(409, "IDENTITY_CONFLICT", f"Инвентарный номер «{new_inv}» уже занят другим животным. Слияние карточек запрещено.")

        now = datetime.now(timezone.utc).isoformat()
        for field, value in cleaned.items():
            db.execute("""INSERT INTO animal_field_corrections
                (animal_id,field,value,updated_at,updated_by,note) VALUES (?,?,?,?,?,?)
                ON CONFLICT(animal_id,field) DO UPDATE SET value=excluded.value,
                updated_at=excluded.updated_at,updated_by=excluded.updated_by,note=excluded.note""",
                (animal_id, field, value, now, user["username"], note))
            if field == "inventory_number" and value:
                db.execute("INSERT OR IGNORE INTO animal_identifiers (animal_id, id_type, value, import_id) VALUES (?, 'inventory', ?, ?)", (animal_id, value, iid))
                # A display correction never confirms event identity or rewrites a source snapshot.
        _audit(db, user, "correct_passport_fields", "animal", animal_id,
               {"before": {f: before.get(f) for f in cleaned}, "after": cleaned, "note": note})
        after = _snapshot_for_import(db, animal_id, iid)
        if not json.loads(after.get('conflicts_json') or '{}'):
            db.execute('''UPDATE problems SET resolved_at=?,resolved_by=?,resolution_note=?
                WHERE animal_id=? AND import_id=? AND code='CONTRADICTING_REGISTRY_DATA' AND resolved_at IS NULL''',
                (now,user['username'],note,animal_id,iid))
    return {"animalId": animal_id, "fields": cleaned, "updatedAt": now, "updatedBy": user["username"]}


# ---------------------------------------------------------------------------
# Animal events
# ---------------------------------------------------------------------------

@app.get("/api/animals/{animal_id}/events")
def animal_events(
    animal_id: str,
    import_id: str | None = Query(None),
    event_type: str | None = Query(None),
    event_types: str | None = Query(None, description="Типы событий через запятую; нельзя сочетать с event_type"),
    newest_first: bool = Query(False),
    include_cancelled: bool = Query(False),
    as_of: str | None = Query(None, description='Только события с известной датой не позже среза; без параметра — вся история'),
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_read),
):
    cutoff = _cutoff(as_of) if as_of is not None else None
    if event_type is not None and event_types is not None:
        _error(422, "CONFLICTING_FILTERS", "Используйте event_type или event_types, но не оба параметра")
    selected_types = None
    if event_types is not None:
        selected_types = list(dict.fromkeys(value.strip() for value in event_types.split(',')))
        if not selected_types or any(value not in EVENT_PERMISSION for value in selected_types):
            _error(422, "INVALID_EVENT_TYPES", "Укажите поддерживаемые типы событий через запятую без пустых значений")
    with connect() as db:
        if import_id is None:
            animal_id = canonical_id(db, animal_id)
        if db.execute("SELECT 1 FROM animals WHERE id=?", (animal_id,)).fetchone() is None:
            _error(404, "NOT_FOUND", "Животное не найдено")

        iid = import_id or _current_import_id(db)
        if iid:
            sql = "SELECT * FROM events WHERE animal_id=? AND (import_id=? OR source='manual')"
            params: list = [animal_id, iid]
        else:
            sql = "SELECT * FROM events WHERE animal_id=?"
            params = [animal_id]

        if not include_cancelled:
            sql += " AND record_status='active'"
        if cutoff is not None:
            sql += " AND event_date IS NOT NULL AND event_date!='' AND event_date<=?"
            params.append(cutoff)
        if event_type:
            sql += " AND type=?"
            params.append(event_type)
        if selected_types:
            sql += " AND type IN (" + ','.join('?' for _ in selected_types) + ")"
            params.extend(selected_types)
        sql += " ORDER BY event_date IS NULL, event_date DESC, id DESC" if newest_first else " ORDER BY event_date IS NULL, event_date, id"
        rows, total = _paginate(sql, params, limit, offset, db)
        return {
            "items": [_format_event(r, db) for r in rows],
            "total": total,
            "limit": limit,
            "offset": offset,
        }


def _format_event(e, db=None) -> dict:
    result = {
        "id": e["id"],
        "animalId": e["animal_id"],
        "type": e["type"],
        "date": e["event_date"],
        "rawDate": e["raw_date"],
        "data": json.loads(e["data_json"] or "{}"),
        "source": {
            "sheet": e["source_sheet"],
            "row": e["source_row"],
            "sourceRowId": e["source_row_id"],
            "kind": e["source"],
        },
        "resolutionStatus": e["resolution_status"],
        "resolutionMethod": e["resolution_method"],
        "createdBy": e["created_by"],
        "createdAt": e["created_at"],
        "recordStatus": e["record_status"] if 'record_status' in e.keys() else 'active',
        "version": e["version"] if 'version' in e.keys() else 1,
        "updatedBy": e["updated_by"] if 'updated_by' in e.keys() else None,
        "updatedAt": e["updated_at"] if 'updated_at' in e.keys() else None,
        "cancellationNote": e["cancellation_note"] if 'cancellation_note' in e.keys() else None,
        "resolvedBy": e["resolved_by"] if "resolved_by" in e.keys() else None,
        "resolvedAt": e["resolved_at"] if "resolved_at" in e.keys() else None,
    }
    # Enrich with resolutionOrigin if available
    if db is not None and e["source_row_id"] is not None:
        app_row = db.execute(
            """SELECT mera.decision_id, mera.application_method, mera.applied_at,
                      mer.resolved_by, mer.resolved_at, mer.resolution_note
               FROM manual_event_resolution_applications mera
               JOIN manual_event_resolutions mer ON mera.decision_id = mer.id
               WHERE mera.target_source_row_id = ?""",
            (e["source_row_id"],),
        ).fetchone()
        if app_row:
            result["resolutionOrigin"] = {
                "decisionId": app_row["decision_id"],
                "applicationMethod": app_row["application_method"],
                "appliedAt": app_row["applied_at"],
                "resolvedBy": app_row["resolved_by"],
                "resolvedAt": app_row["resolved_at"],
                "resolutionNote": app_row["resolution_note"],
            }
    return result


# ---------------------------------------------------------------------------
# Manual event creation
# ---------------------------------------------------------------------------

@app.post("/api/events")
def create_event(
    payload: dict = Body(...),
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
    user: dict = Depends(_get_current_user),
):
    if user is None:
        _error(401, "UNAUTHORIZED", "РўСЂРµР±СѓРµС‚СЃСЏ Р°РІС‚РѕСЂРёР·Р°С†РёСЏ")

    event_type = payload.get("type")
    if not event_type:
        _error(400, "MISSING_FIELD", "РџРѕР»Рµ 'type' РѕР±СЏР·Р°С‚РµР»СЊРЅРѕ")

    # Permission check
    if not isinstance(event_type, str):
        _error(422, "INVALID_EVENT_TYPE", "Тип события должен быть строкой")
    perm = EVENT_PERMISSION.get(event_type)
    if perm is None:
        _error(400, "UNSUPPORTED_TYPE", f"РўРёРї СЃРѕР±С‹С‚РёСЏ В«{event_type}В» РЅРµ РїРѕРґРґРµСЂР¶РёРІР°РµС‚СЃСЏ")
    allowed = ROLE_PERMISSIONS.get(user["role"], set())
    if perm not in allowed:
        _error(403, "FORBIDDEN",
               f"Р РѕР»СЊ В«{user['role']}В» РЅРµ РјРѕР¶РµС‚ РІРЅРѕСЃРёС‚СЊ СЃРѕР±С‹С‚РёСЏ С‚РёРїР° В«{event_type}В»")

    try:
        operation_key, payload_hash = operation_identity(idempotency_key, payload)
    except ValueError as exc:
        _error(422, "INVALID_IDEMPOTENCY_REQUEST", str(exc))

    with connect() as db:
        if operation_key:
            # Serialize writers before looking up the key: a racing request sees
            # the winner's committed response instead of creating another event.
            try:
                db.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as exc:
                if 'locked' not in str(exc).lower() and 'busy' not in str(exc).lower():
                    raise
                raise HTTPException(status_code=503, detail={"error":"DATABASE_BUSY", "message":"База занята. Повторите запрос с тем же ключом операции."}, headers={"Retry-After":"1"}) from exc
            saved = db.execute("""SELECT payload_hash,status_code,response_json FROM idempotency_results
                WHERE user_id=? AND route=? AND operation_key=?""",
                (user['id'], 'POST /api/events', operation_key)).fetchone()
            if saved:
                if saved['payload_hash'] != payload_hash:
                    _error(409, "IDEMPOTENCY_KEY_CONFLICT", "Этот ключ уже использован для другого события. Для новой операции нужен новый ключ.")
                return JSONResponse(status_code=saved['status_code'], content=json.loads(saved['response_json']),
                    headers={"Idempotency-Replayed":"true"})
        # Date validation
        raw_date = payload.get("date")
        if raw_date is not None:
            date_iso, _, date_status = _validate_manual_date(raw_date)
            if date_status == "invalid":
                _error(422, "INVALID_DATE",
                       f"Дата «{raw_date}» не распознана. Используйте формат ГГГГ-ММ-ДД.")
        else:
            date_iso = None

        iid = _current_import_id(db)
        if iid is None:
            _error(409, "NO_DATA", "РЎРЅР°С‡Р°Р»Р° РІС‹РїРѕР»РЅРёС‚Рµ РёРјРїРѕСЂС‚ РґР°РЅРЅС‹С…")

        # Resolve animal
        supplied_animal = payload.get('animalId')
        if supplied_animal is not None and (not isinstance(supplied_animal, str) or not supplied_animal.strip()):
            _error(422, 'INVALID_ANIMAL_ID', 'animalId должен быть непустой строкой')
        animal_id = canonical_id(db, supplied_animal)
        if animal_id is None:
            # Try by inventory number
            inv = payload.get("inventoryNumber")
            inj = payload.get("inj")
            if inv or inj:
                from importer import normalize_key, resolve_animal
                animal_id, res, _ = resolve_animal(
                    db, iid, text_or_none(inv or inj),
                    inventory_hint=normalize_key(inv),
                    inj_hint=normalize_key(inj),
                )
                if animal_id is None:
                    _error(404, "ANIMAL_NOT_FOUND",
                           "Р–РёРІРѕС‚РЅРѕРµ РЅРµ РЅР°Р№РґРµРЅРѕ РїРѕ СѓРєР°Р·Р°РЅРЅС‹Рј РёРґРµРЅС‚РёС„РёРєР°С‚РѕСЂР°Рј")

        if animal_id is None:
            _error(400, "MISSING_FIELD",
                   "РЈРєР°Р¶РёС‚Рµ animalId, inventoryNumber РёР»Рё inj")

        if db.execute("SELECT 1 FROM animals WHERE id=?", (animal_id,)).fetchone() is None:
            _error(404, "ANIMAL_NOT_FOUND", "Р–РёРІРѕС‚РЅРѕРµ РЅРµ РЅР°Р№РґРµРЅРѕ")

        try:
            date_iso, record_warnings = validate_manual_fact(db, iid, animal_id, raw_date, event_type)
        except EventRuleError as exc:
            _error(exc.status, exc.code, str(exc), exc.details)

        data = {k: v for k, v in payload.items()
                if k not in ("type", "animalId", "inventoryNumber", "inj", "date")}
        try:
            validated_data = validate_event_data(event_type, data)
        except Exception as exc:
            _error(422, "INVALID_EVENT_DATA", str(exc))

        if event_type == 'treatment':
            try:
                validate_treatment_timing(validated_data, date_iso)
            except EventRuleError as exc:
                _error(exc.status, exc.code, str(exc), exc.details)
        if record_warnings:
            validated_data['recordWarnings'] = record_warnings
        now = datetime.now(timezone.utc).isoformat()

        cur = db.execute(
            """INSERT INTO events
               (import_id, animal_id, type, event_date, raw_date, data_json,
                source_sheet, source_row, source, resolution_status, resolution_method,
                created_by, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 'manual', 0, 'manual', 'resolved', 'manual', ?, ?)""",
            (
                iid, animal_id, event_type, date_iso, raw_date,
                json.dumps(validated_data, ensure_ascii=False),
                user["username"], now,
            ),
        )
        _audit(db, user, f"create_event_{event_type}", "event", cur.lastrowid,
               {"animalId": animal_id})

        result = {
            "id": cur.lastrowid,
            "animalId": animal_id,
            "type": event_type,
            "date": date_iso,
            "source": {"sheet": "manual", "row": 0, "kind": "manual"},
            "version": 1, "recordStatus": "active", "warnings": record_warnings,
            "createdBy": user["username"],
            "createdAt": now,
        }

        if operation_key:
            db.execute("""INSERT INTO idempotency_results
                (user_id,route,operation_key,payload_hash,status_code,response_json,event_id,created_at)
                VALUES (?,?,?,?,?,?,?,?)""",
                (user['id'], 'POST /api/events', operation_key, payload_hash, 200,
                 json.dumps(result, ensure_ascii=False), cur.lastrowid, now))
            return JSONResponse(status_code=200, content=result, headers={"Idempotency-Replayed":"false"})
        return result


def _begin_event_write(db):
    try:
        db.execute('BEGIN IMMEDIATE')
    except sqlite3.OperationalError as exc:
        if 'locked' not in str(exc).lower() and 'busy' not in str(exc).lower():
            raise
        raise HTTPException(status_code=503, detail={'error':'DATABASE_BUSY','message':'База занята. Повторите действие после обновления записи.'}, headers={'Retry-After':'1'}) from exc


def _event_for_change(db, event_id, user, payload):
    if user is None:
        _error(401, "UNAUTHORIZED", "Требуется авторизация")
    ev = db.execute('SELECT * FROM events WHERE id=?', (event_id,)).fetchone()
    if ev is None:
        _error(404, "EVENT_NOT_FOUND", "Событие не найдено")
    if EVENT_PERMISSION.get(ev['type']) not in ROLE_PERMISSIONS.get(user['role'], set()):
        _error(403, "FORBIDDEN", "Ваша роль не может исправлять события этого типа")
    if ev['source'] != 'manual':
        _error(409, "SOURCE_EVENT_READ_ONLY", "Запись Excel сохраняется как первоисточник; исправьте файл и выполните импорт")
    if ev['record_status'] != 'active':
        _error(409, "EVENT_CANCELLED", "Событие уже отменено; история изменений сохранена")
    version = payload.get('version')
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        _error(422, "VERSION_REQUIRED", "Передайте текущую целочисленную version события")
    if version != ev['version']:
        _error(409, "EVENT_VERSION_CONFLICT", "Событие уже изменено. Обновите запись перед исправлением", {'currentVersion':ev['version']})
    note = payload.get('note')
    if not isinstance(note, str) or not note.strip() or len(note) > 2000:
        _error(422, "NOTE_REQUIRED", "Укажите основание исправления или отмены (до 2000 символов)")
    return ev, note.strip()


def _save_event_revision(db, before, event_id, action, user, note):
    after = db.execute('SELECT * FROM events WHERE id=?', (event_id,)).fetchone()
    old, new = _format_event(before, db), _format_event(after, db)
    db.execute("""INSERT INTO event_revisions(event_id,version,action,before_json,after_json,changed_by,changed_at,note)
        VALUES(?,?,?,?,?,?,?,?)""", (event_id,after['version'],action,json.dumps(old,ensure_ascii=False),
        json.dumps(new,ensure_ascii=False),user['username'],after['updated_at'],note))
    _audit(db, user, action, 'event', str(event_id), {'before':old,'after':new,'note':note})
    return new


@app.patch('/api/events/{event_id}')
def correct_event(event_id: int, payload: dict = Body(...), user: dict = Depends(require_read)):
    with connect() as db:
        _begin_event_write(db)
        ev, note = _event_for_change(db, event_id, user, payload)
        if set(payload) - {'version','note','date','animalId','data'}:
            _error(422, "INVALID_FIELDS", "Можно исправить только date, animalId и поля data; тип события неизменяем")
        target = payload.get('animalId', ev['animal_id'])
        if not isinstance(target, str) or not target.strip():
            _error(422, "INVALID_ANIMAL_ID", "Укажите animalId животного")
        target = canonical_id(db, target)
        if db.execute('SELECT 1 FROM animals WHERE id=?', (target,)).fetchone() is None:
            _error(404, 'ANIMAL_NOT_FOUND', 'Животное не найдено')
        iid = _current_import_id(db)
        try:
            day, warnings = validate_manual_fact(db, iid, target, payload.get('date',ev['event_date']), ev['type'], ev['id'])
        except EventRuleError as exc:
            _error(exc.status, exc.code, str(exc), exc.details)
        changes = payload.get('data', {})
        if not isinstance(changes, dict):
            _error(422, "INVALID_EVENT_DATA", "data должен быть объектом изменяемых полей")
        previous_data = json.loads(ev['data_json'])
        combined = {**{key:value for key,value in previous_data.items() if key != 'recordWarnings'}, **changes}
        try:
            data = validate_event_data(ev['type'], combined)
        except Exception as exc:
            _error(422, "INVALID_EVENT_DATA", str(exc))
        if ev['type'] == 'treatment':
            try:
                validate_treatment_timing(data, day)
            except EventRuleError as exc:
                _error(exc.status, exc.code, str(exc), exc.details)
        if warnings:
            data['recordWarnings'] = warnings
        if target == ev['animal_id'] and day == ev['event_date'] and data == previous_data:
            _error(422, "NO_CHANGES", "Сведения события не изменены")
        now = datetime.now(timezone.utc).isoformat()
        db.execute("""UPDATE events SET animal_id=?,event_date=?,raw_date=?,data_json=?,version=version+1,
            updated_by=?,updated_at=? WHERE id=? AND version=?""",
            (target,day,payload.get('date',ev['raw_date']),json.dumps(data,ensure_ascii=False),user['username'],now,event_id,ev['version']))
        result = _save_event_revision(db, ev, event_id, 'correct_event', user, note)
        result['warnings'] = warnings
        return result


@app.post('/api/events/{event_id}/cancel')
def cancel_event(event_id: int, payload: dict = Body(...), user: dict = Depends(require_read)):
    with connect() as db:
        _begin_event_write(db)
        ev, note = _event_for_change(db, event_id, user, payload)
        if set(payload) - {'version','note'}:
            _error(422, "INVALID_FIELDS", "Для отмены передайте только version и note")
        now = datetime.now(timezone.utc).isoformat()
        db.execute("""UPDATE events SET record_status='cancelled',version=version+1,updated_by=?,updated_at=?,cancellation_note=?
            WHERE id=? AND version=?""", (user['username'],now,note,event_id,ev['version']))
        return _save_event_revision(db, ev, event_id, 'cancel_event', user, note)


@app.get('/api/events/{event_id}/history')
def event_change_history(event_id: int, user: dict = Depends(require_read)):
    with connect() as db:
        ev = db.execute('SELECT * FROM events WHERE id=?', (event_id,)).fetchone()
        if ev is None:
            _error(404, "EVENT_NOT_FOUND", "Событие не найдено")
        rows = db.execute('SELECT * FROM event_revisions WHERE event_id=? ORDER BY version', (event_id,)).fetchall()
        return {'event':_format_event(ev,db), 'revisions':[
            {'version':row['version'],'action':row['action'],'before':json.loads(row['before_json']),
             'after':json.loads(row['after_json']),'changedBy':row['changed_by'], 'changedAt':row['changed_at'],'note':row['note']}
            for row in rows]}


def _validate_manual_date(raw: str):
    from importer import normalize_date
    return normalize_date(raw)


def text_or_none(v) -> str | None:
    if v is None:
        return None
    s = str(v).strip()
    return s or None


# ---------------------------------------------------------------------------
# Problems
# ---------------------------------------------------------------------------

@app.get("/api/problems")
def list_problems(
    code: str | None = Query(None),
    codes: str | None = Query(None, description="Коды проблем через запятую"),
    severity: str | None = Query(None),
    import_id: str | None = Query(None),
    animal_id: str | None = Query(None),
    sheet: str | None = Query(None),
    status: str | None = Query(None, pattern="^(open|resolved)$"),
    reason: str | None = Query(None),
    unassigned_treatments: bool = Query(False),
    as_of: str | None = Query(None),
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_read),
):
    with connect() as db:
        iid = import_id or _current_import_id(db)
        if iid is None:
            return {"items": [], "total": 0, "limit": limit, "offset": offset}

        sql = "SELECT * FROM problems WHERE import_id=?"
        params: list = [iid]
        cutoff = _cutoff(as_of)
        if unassigned_treatments:
            sql += """ AND source_row_id IN (SELECT source_row_id FROM events WHERE import_id=? AND type='treatment'
                AND record_status='active' AND (resolution_status!='resolved' OR animal_id IS NULL)
                AND (event_date<=? OR event_date IS NULL OR event_date=''))"""
            params.extend([iid,cutoff])
        if code:
            sql += " AND code=?"
            params.append(code)
        elif codes:
            selected_codes = [value.strip() for value in codes.split(",") if value.strip()][:20]
            if selected_codes:
                sql += " AND code IN (" + ",".join("?" for _ in selected_codes) + ")"
                params.extend(selected_codes)
        if severity:
            sql += " AND severity=?"
            params.append(severity)
        if animal_id:
            sql += " AND animal_id=?"
            params.append(animal_id)
        if status:
            sql += " AND resolved_at IS " + ("NULL" if status == "open" else "NOT NULL")
        groups = db.execute("""SELECT code, source_sheet, json_extract(details_json, '$.reason') AS reason, COUNT(*) AS count,
            COUNT(DISTINCT COALESCE(json_extract(details_json, '$.injKey'),
                json_extract(details_json, '$.invKey'), json_extract(details_json, '$.rawRef'))) AS reference_count
            FROM (""" + sql + ") GROUP BY code, source_sheet, reason ORDER BY count DESC", params).fetchall()
        if reason:
            sql += " AND json_extract(details_json, '$.reason')=?"
            params.append(reason)
        if sheet:
            sql += " AND source_sheet=?"
            params.append(sheet)
        sql += " ORDER BY CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, id"

        rows, total = _paginate(sql, params, limit, offset, db)
        related = db.execute("""SELECT COUNT(DISTINCT e.id) FROM events e JOIN (""" + sql + """) p ON p.source_row_id=e.source_row_id
            WHERE e.import_id=? AND e.type='treatment' AND e.record_status='active'
              AND (e.resolution_status!='resolved' OR e.animal_id IS NULL)""", params + [iid]).fetchone()[0] if unassigned_treatments else None
        return {
            "items": [_format_problem(r) for r in rows],
            "total": total,
            "limit": limit,
            "offset": offset,
            'relatedTreatmentCount': related,
            "groups": [{"code": r["code"], "sheet": r["source_sheet"], "count": r["count"],
                        "referenceCount": r["reference_count"], "reason": r["reason"]} for r in groups],
        }


@app.get("/api/problems/{problem_id}/resolution-history")
def problem_resolution_history(problem_id: str, user: dict = Depends(require_read)):
    with connect() as db:
        problem = db.execute(
            "SELECT import_id,source_sheet,source_row,source_row_id FROM problems WHERE id=?",
            (problem_id,),
        ).fetchone()
        if problem is None:
            _error(404, "NOT_FOUND", "Проблема не найдена")
        return {"items": [{
            "id": row["id"],
            "animal": {
                "id": row["target_animal_id"], "inventoryNumber": row["inventory_number"],
                "inj": row["inj"], "name": row["name"],
            },
            "resolvedBy": row["resolved_by"],
            "resolvedAt": row["resolved_at"],
            "resolutionNote": row["resolution_note"],
        } for row in resolution_history(db, problem)]}


@app.post("/api/events/{event_id}/rebind")
def rebind_event(
    event_id: int,
    payload: dict = Body(...),
    user: dict = Depends(require_permission("resolve")),
):
    target_animal_id = payload.get("animalId")
    if not target_animal_id:
        _error(400, "MISSING_FIELD", "Укажите animalId для привязки события")

    note = payload.get("note", "")
    now = datetime.now(timezone.utc).isoformat()

    with connect() as db:
        _begin_event_write(db)
        target_animal_id = canonical_id(db, target_animal_id)
        if db.execute("SELECT 1 FROM animals WHERE id=?", (target_animal_id,)).fetchone() is None:
            _error(404, "ANIMAL_NOT_FOUND", "Целевое животное не найдено")

        ev = db.execute("SELECT * FROM events WHERE id=?", (event_id,)).fetchone()
        if ev is None:
            _error(404, "EVENT_NOT_FOUND", "Событие не найдено")

        if ev['record_status'] != 'active':
            _error(409, 'EVENT_CANCELLED', 'Событие отменено')
        if ev['source'] == 'manual':
            _error(409, 'USE_EVENT_CORRECTION', 'Для ручного события используйте PATCH с version и основанием')
        old_animal_id = ev["animal_id"]
        # Preserve original created_by; record resolver in resolved_by and resolved_at
        db.execute(
            """UPDATE events
               SET animal_id=?, resolution_status='resolved', resolution_method='manual',
                   resolved_by=?, resolved_at=?
               WHERE id=?""",
            (target_animal_id, user["username"], now, event_id),
        )

        # Mark ONLY identification-related problems as resolved (do NOT resolve INVALID_DATE or other row issues)
        db.execute(
            """UPDATE problems
               SET resolved_at=?, resolved_by=?, resolution_note=?, animal_id=?
               WHERE import_id=? AND source_sheet=? AND source_row=?
                 AND resolved_at IS NULL
                 AND code IN ('UNRESOLVED_REFERENCE', 'AMBIGUOUS_REFERENCE', 'AMBIGUOUS_NAME', 'IDENTITY_CONFLICT', 'INJ_INVENTORY_MISMATCH', 'SHARED_INVENTORY_NUMBER')""",
            (now, user["username"], f"Привязано вручную к {target_animal_id}: {note}",
             target_animal_id, ev["import_id"], ev["source_sheet"], ev["source_row"]),
        )

        # Persist into manual_event_resolutions for reprocess and modified workbook survival
        imp = db.execute("SELECT file_hash FROM imports WHERE id=?", (ev["import_id"],)).fetchone()
        file_hash = imp["file_hash"] if imp else None

        sr = db.execute(
            "SELECT values_json FROM source_rows WHERE import_id=? AND sheet_name=? AND source_row=?",
            (ev["import_id"], ev["source_sheet"], ev["source_row"]),
        ).fetchone()
        row_vals = json.loads(sr["values_json"]) if sr and sr["values_json"] else json.loads(ev["data_json"] or "{}")
        payload_h = compute_payload_hash(row_vals)
        raw_ref = str(row_vals.get("Инв. №") or row_vals.get("ИНЖ") or row_vals.get("Животное") or row_vals.get("Animal ID") or "")

        save_resolution(db, ev, file_hash, payload_h, raw_ref, target_animal_id, user, note, now)

        _audit(
            db, user, "rebind_event", "event", str(event_id),
            {"oldAnimalId": old_animal_id, "newAnimalId": target_animal_id, "note": note},
        )

        return {
            "eventId": event_id,
            "animalId": target_animal_id,
            "resolutionStatus": "resolved",
            "resolutionMethod": "manual",
            "createdBy": ev["created_by"],
            "resolvedBy": user["username"],
            "resolvedAt": now,
        }


@app.post("/api/problems/{problem_id}/resolution")
def resolve_problem(
    problem_id: str,
    payload: dict = Body(...),
    user: dict = Depends(require_permission("resolve")),
):
    note = payload.get("note", "")
    target_animal_id = payload.get("animalId")
    now = datetime.now(timezone.utc).isoformat()

    with connect() as db:
        _begin_event_write(db)
        target_animal_id = canonical_id(db, target_animal_id)
        prob = db.execute("SELECT * FROM problems WHERE id=?", (problem_id,)).fetchone()
        if prob is None:
            _error(404, "NOT_FOUND", "Проблема не найдена")

        rebound_event_id = None
        if target_animal_id:
            if db.execute("SELECT 1 FROM animals WHERE id=?", (target_animal_id,)).fetchone() is None:
                _error(404, "ANIMAL_NOT_FOUND", "Целевое животное не найдено")

            # If this problem refers to a source row of an event, rebind that event
            ev = db.execute(
                """SELECT *
                   FROM events
                   WHERE import_id=? AND source_sheet=? AND source_row=?
                   LIMIT 1""",
                (prob["import_id"], prob["source_sheet"], prob["source_row"]),
            ).fetchone()
            if ev:
                if ev['record_status'] != 'active':
                    _error(409, 'EVENT_CANCELLED', 'Событие отменено')
                if ev['source'] == 'manual':
                    _error(409, 'USE_EVENT_CORRECTION', 'Для ручного события используйте PATCH с version и основанием')
                rebound_event_id = ev["id"]
                db.execute(
                    """UPDATE events
                       SET animal_id=?, resolution_status='resolved', resolution_method='manual',
                           resolved_by=?, resolved_at=?
                       WHERE id=?""",
                    (target_animal_id, user["username"], now, rebound_event_id),
                )
                imp = db.execute("SELECT file_hash FROM imports WHERE id=?", (ev["import_id"],)).fetchone()
                file_hash = imp["file_hash"] if imp else None
                sr = db.execute(
                    "SELECT values_json FROM source_rows WHERE import_id=? AND sheet_name=? AND source_row=?",
                    (ev["import_id"], ev["source_sheet"], ev["source_row"]),
                ).fetchone()
                row_vals = json.loads(sr["values_json"]) if sr and sr["values_json"] else json.loads(ev["data_json"] or "{}")
                payload_h = compute_payload_hash(row_vals)
                raw_ref = str(row_vals.get("Инв. №") or row_vals.get("ИНЖ") or row_vals.get("Животное") or row_vals.get("Animal ID") or "")

                save_resolution(db, ev, file_hash, payload_h, raw_ref, target_animal_id, user, note, now)

        final_animal_id = target_animal_id or prob["animal_id"]
        db.execute(
            """UPDATE problems
               SET resolved_at=?, resolved_by=?, resolution_note=?, animal_id=?
               WHERE id=?""",
            (now, user["username"], note, final_animal_id, problem_id),
        )
        _audit(db, user, "resolve_problem", "problem", problem_id,
               {"note": note, "animalId": final_animal_id, "reboundEventId": rebound_event_id})

        return {
            "problemId": problem_id,
            "resolvedAt": now,
            "resolvedBy": user["username"],
            "animalId": final_animal_id,
            "reboundEventId": rebound_event_id,
        }


@app.post("/api/animals/{animal_id}/assign-inj")
def assign_inj(
    animal_id: str,
    payload: dict = Body(...),
    user: dict = Depends(require_permission("resolve")),
):
    new_inj = payload.get("inj")
    if not new_inj or not str(new_inj).strip():
        _error(400, "MISSING_FIELD", "Укажите ИНЖ для назначения")
    new_inj_key = normalize_key(new_inj)
    note = payload.get("note", "")
    now = datetime.now(timezone.utc).isoformat()

    with connect() as db:
        animal_id = canonical_id(db, animal_id)
        if db.execute("SELECT 1 FROM animals WHERE id=?", (animal_id,)).fetchone() is None:
            _error(404, "ANIMAL_NOT_FOUND", "Животное не найдено")

        # Conflict check: ensure this INJ does not belong to another animal
        existing = db.execute(
            "SELECT animal_id FROM animal_identifiers WHERE id_type='inj' AND value=?",
            (new_inj_key,),
        ).fetchall()
        other_animals = [r["animal_id"] for r in existing if r["animal_id"] != animal_id]
        if other_animals:
            _error(409, "IDENTITY_CONFLICT", f"ИНЖ «{new_inj_key}» уже зарегистрирован за другим животным")

        # Get active or associated import_id
        snap = db.execute(
            "SELECT import_id FROM animal_snapshots WHERE animal_id=? ORDER BY id DESC LIMIT 1",
            (animal_id,),
        ).fetchone()
        iid = snap["import_id"] if snap and snap["import_id"] else (_current_import_id(db) or "manual")

        # Register identifier
        db.execute(
            """INSERT OR REPLACE INTO animal_identifiers
               (animal_id, import_id, id_type, value, source_sheet, source_row)
               VALUES (?, ?, 'inj', ?, 'manual', NULL)""",
            (animal_id, iid, new_inj_key),
        )

        # Update animal snapshots
        db.execute(
            "UPDATE animal_snapshots SET inj=? WHERE animal_id=?",
            (new_inj_key, animal_id),
        )

        # Resolve missing INJ problems
        db.execute(
            """UPDATE problems
               SET resolved_at=?, resolved_by=?, resolution_note=?
               WHERE animal_id=? AND code='INJ' AND resolved_at IS NULL""",
            (now, user["username"], f"Назначен ИНЖ {new_inj_key}: {note}".strip(), animal_id),
        )

        _audit(
            db, user, "assign_inj", "animal", animal_id,
            {"inj": new_inj_key, "note": note},
        )

        return {
            "animalId": animal_id,
            "inj": new_inj_key,
            "assignedBy": user["username"],
            "assignedAt": now,
        }


def _format_problem(p) -> dict:
    return {
        "id": p["id"],
        "animalId": p["animal_id"],
        "code": p["code"],
        "severity": p["severity"],
        "title": p["title"],
        "message": p["message"],
        "source": {
            "sheet": p["source_sheet"],
            "row": p["source_row"],
            "sourceRowId": p["source_row_id"],
        },
        "details": json.loads(p["details_json"] or "{}"),
        "resolvedAt": p["resolved_at"],
        "resolvedBy": p["resolved_by"],
        "resolutionNote": p["resolution_note"],
    }


# ---------------------------------------------------------------------------
# Source rows
# ---------------------------------------------------------------------------

@app.get("/api/source-rows/{row_id}")
def get_source_row(row_id: int, user: dict = Depends(require_read)):
    with connect() as db:
        row = db.execute("SELECT * FROM source_rows WHERE id=?", (row_id,)).fetchone()
        if row is None:
            _error(404, "NOT_FOUND", "РСЃС…РѕРґРЅР°СЏ СЃС‚СЂРѕРєР° РЅРµ РЅР°Р№РґРµРЅР°")
        return {
            "id": row["id"],
            "importId": row["import_id"],
            "sheet": row["sheet_name"],
            "physicalRow": row["source_row"],
            "values": json.loads(row["values_json"] or "{}"),
        }


@app.get("/api/source-rows")
def list_source_rows(
    import_id: str | None = Query(None),
    sheet: str | None = Query(None),
    limit: int = Query(100, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_read),
):
    with connect() as db:
        iid = import_id or _current_import_id(db)
        if iid is None:
            return {"items": [], "total": 0, "limit": limit, "offset": offset}

        sql = "SELECT * FROM source_rows WHERE import_id=?"
        params: list = [iid]
        if sheet:
            sql += " AND sheet_name=?"
            params.append(sheet)
        sql += " ORDER BY sheet_name, source_row"
        rows, total = _paginate(sql, params, limit, offset, db)
        return {
            "items": [
                {
                    "id": r["id"],
                    "sheet": r["sheet_name"],
                    "physicalRow": r["source_row"],
                    "values": json.loads(r["values_json"] or "{}"),
                }
                for r in rows
            ],
            "total": total,
            "limit": limit,
            "offset": offset,
        }


# Recorded milk restrictions: an operational warning, never milk certification.
def _milk_at(value):
    try:
        return reference_time(value)
    except (ValueError, TypeError, OverflowError):
        _error(422,'INVALID_REFERENCE_TIME','at должен быть датой и временем ISO 8601 с часовым поясом')


def _milk_treatment_rows(db, iid, at, animal_id=None):
    sql = """SELECT * FROM events WHERE (import_id=? OR source='manual') AND type='treatment'
        AND record_status='active' AND resolution_status='resolved' AND animal_id IS NOT NULL
        AND (event_date<=? OR event_date IS NULL OR event_date='')"""
    params = [iid, at.date().isoformat()]
    if animal_id is not None:
        sql += ' AND animal_id=?'
        params.append(animal_id)
    sql += ' ORDER BY event_date DESC,id DESC'
    events = [dict(row) for row in db.execute(sql,params).fetchall()]
    reviews = {row['event_id']:row for row in db.execute('''SELECT r.*, a.decision_id current_decision_id FROM milk_treatment_reviews r
        JOIN (SELECT event_id, MAX(revision) revision FROM milk_treatment_reviews GROUP BY event_id) latest
        ON latest.event_id=r.event_id AND latest.revision=r.revision
        JOIN events e ON e.id=r.event_id
        LEFT JOIN manual_event_resolution_applications a ON a.target_source_row_id=e.source_row_id
        WHERE e.import_id=?''',(iid,))}
    for event in events:
        review = reviews.get(event['id'])
        event['_milk_review_version'] = review['revision'] if review else 0
        if review and review['event_version']==event['version'] and review['animal_id']==event['animal_id'] and review['binding_decision_id']==review['current_decision_id']:
            data = json.loads(event['data_json'])
            for key in ('milk_withhold_days','last_administration_at','treatment_completed','milk_restriction_until','withdrawal_note'):
                data.pop(key,None)
            data.update(json.loads(review['data_json']))
            event['data_json'] = json.dumps(data,ensure_ascii=False)
            event['_milk_review'] = {'id':review['id'],'revision':review['revision'],
                'reviewedBy':review['reviewed_by'],'reviewedAt':review['reviewed_at']}
    return events


@app.get('/api/operator/health-trend')
def operator_health_trend(
    days: int = Query(7), as_of: str | None = Query(None), import_id: str | None = Query(None),
    metric: str | None = Query(None, pattern='^(treatments|restrictions)$'), day: str | None = Query(None),
    limit: int = Query(20, ge=1, le=100), offset: int = Query(0, ge=0), user: dict = Depends(require_read),
):
    if user['role'] != 'operator':
        _error(403, 'FORBIDDEN', 'Эта статистика доступна оператору')
    if days not in (7, 14, 21, 30):
        _error(422, 'INVALID_TREND_PERIOD', 'Выберите период 7, 14, 21 или 30 дней')
    now = reference_time()
    try:
        last = date.fromisoformat(cutoff_date(as_of, now=now))
        first = last - timedelta(days=days - 1)
        start, end = restriction_period(first.isoformat(), last.isoformat(), now=now)
        selected = date.fromisoformat(day) if day is not None else None
        if selected and (not metric or selected.isoformat() != day or not first <= selected <= last):
            raise ValueError('Selected day is outside the trend period')
    except (ValueError, TypeError, OverflowError):
        _error(422, 'INVALID_TREND_DATE', 'Укажите дату среза не позже сегодняшнего дня и день внутри периода')

    with connect() as db:
        db.execute('BEGIN')
        iid = import_id or _current_import_id(db)
        if import_id and not db.execute('SELECT 1 FROM imports WHERE id=?', (import_id,)).fetchone():
            _error(404, 'IMPORT_NOT_FOUND', 'Выбранный реестр не найден')
        members = []
        for animal in _herd_items(db, iid, last.isoformat()) if iid else []:
            if not animal.get('excludedByBirthDate'):
                members.append({
                    **{key: animal[key] for key in ('id', 'inventoryNumber', 'inj', 'name', 'currentGroup')},
                    'milkEligible': sex_category(animal.get('sex')) != 'male',
                    'currentlyInScope': animal['statusCategory'] != 'exited',
                })
        events = _milk_treatment_rows(db, iid, end) if iid else []
        result = health_trend(members, events, start, end, metric, selected, limit, offset)
        if 'details' in result:
            details = result['details']
            details['unassignedTreatments'] = db.execute("""SELECT COUNT(*) FROM events
                WHERE (import_id=? OR source='manual') AND type='treatment' AND record_status='active'
                AND (resolution_status!='resolved' OR animal_id IS NULL) AND event_date BETWEEN ? AND ?""",
                (iid, details['from'], details['to'])).fetchone()[0] if iid else 0
        return {**result, 'importId': iid, 'from': first.isoformat(), 'to': last.isoformat(), 'at': end.isoformat()}


@app.get('/api/milk-restrictions')
def milk_restriction_list(
    at: str | None = Query(None), import_id: str | None = Query(None),
    date_from: str | None = Query(None), date_to: str | None = Query(None),
    status: str | None = Query(None), search: str | None = Query(None), group: str | None = Query(None),
    attention_only: bool = Query(False),
    include_exited: bool = Query(False), limit: int = Query(50,ge=1,le=500), offset: int = Query(0,ge=0),
    user: dict = Depends(require_read),
):
    if status is not None and status not in MILK_RESTRICTION_STATUSES:
        _error(422,'INVALID_MILK_STATUS','Допустимы restricted, needs_review, no_recorded_restriction')
    period_start = None
    if date_from is not None or date_to is not None:
        if at is not None or status == 'no_recorded_restriction':
            _error(422, 'INVALID_MILK_PERIOD_FILTER', 'Укажите диапазон вместо даты среза. За период доступны ограничения и лечения, требующие уточнения.')
        try:
            period_start, moment = restriction_period(date_from, date_to)
        except (TypeError, ValueError, OverflowError):
            _error(422, 'INVALID_MILK_PERIOD', 'Укажите начало и конец периода в формате ГГГГ-ММ-ДД. Конец не может быть раньше начала или позже сегодняшнего дня.')
    else:
        moment = _milk_at(at)
    with connect() as db:
        iid = import_id or _current_import_id(db)
        patients = _herd_items(db,iid,moment.date().isoformat(),search) if iid else []
        patients = [a for a in patients if sex_category(a.get('sex')) != 'male']
        if not include_exited:
            patients = [a for a in patients if a['statusCategory']!='exited']
        if group is not None:
            patients = [a for a in patients if a['currentGroup']==group]
        treatments = {}
        for ev in _milk_treatment_rows(db,iid,moment) if iid else []:
            treatments.setdefault(ev['animal_id'],[]).append(ev)
        items = []
        for animal in patients:
            events = treatments.get(animal['id'], [])
            if period_start is not None:
                restriction = animal_restrictions_in_period(events, period_start, moment)
                if restriction is None:
                    continue
            else:
                restriction = animal_restrictions(events, moment)
            items.append({**animal, 'animalStatus': animal['status'], **restriction})
        # Status is a milk restriction state; keep the herd's state separately.
        counts = {key:sum(a['status']==key for a in items) for key in MILK_RESTRICTION_STATUSES}
        if attention_only:
            items = [a for a in items if a['status'] != 'no_recorded_restriction']
            items.sort(key=lambda a: a['status'] != 'restricted')
        if status:
            items = [a for a in items if a['status']==status]
        elif period_start is not None and not attention_only:
            items = [a for a in items if a['status']=='restricted']
        unassigned = db.execute("""SELECT COUNT(*) FROM events WHERE import_id=? AND type='treatment'
            AND record_status='active' AND (resolution_status!='resolved' OR animal_id IS NULL)
            AND (event_date<=? OR event_date IS NULL OR event_date='')""",(iid,moment.date().isoformat())).fetchone()[0]
        return {'items':items[offset:offset+limit], 'total':len(items), 'limit':limit, 'offset':offset,
            'counts':counts, 'importId':iid, 'at':moment.isoformat(), 'timezone':'UTC+5',
            'unassignedTreatments':unassigned, 'isSafetyCertification':False}


@app.post('/api/events/{event_id}/milk-review')
def review_milk_treatment(event_id: int, payload: dict = Body(...), user: dict = Depends(require_permission('treatment'))):
    """Append a vet's clarification; never rewrite an imported treatment."""
    fields = {'milk_withhold_days','last_administration_at','treatment_completed','milk_restriction_until','withdrawal_note'}
    if set(payload) - fields - {'eventVersion','reviewVersion'}:
        _error(422,'INVALID_FIELDS','Допустимы только реквизиты проверки ограничения и версии')
    for key,minimum in [('eventVersion',1),('reviewVersion',0)]:
        value = payload.get(key)
        if isinstance(value,bool) or not isinstance(value,int) or value < minimum:
            _error(422,'VERSION_REQUIRED','Передайте eventVersion и reviewVersion (0 для первой проверки)')
    with connect() as db:
        _begin_event_write(db)
        event = db.execute('SELECT * FROM events WHERE id=?',(event_id,)).fetchone()
        if event is None:
            _error(404,'EVENT_NOT_FOUND','Событие не найдено')
        if event['type']!='treatment' or event['source']=='manual':
            _error(409,'USE_EVENT_CORRECTION','Для ручного лечения используйте исправление события; проверка предназначена для ветжурнала Excel')
        if event['record_status']!='active' or event['resolution_status']!='resolved' or not event['animal_id']:
            _error(409,'TREATMENT_NOT_RESOLVED','Сначала подтвердите привязку активного лечения к животному')
        if event['import_id']!=_current_import_id(db):
            _error(409,'STALE_IMPORT','Проверять можно запись текущего импорта')
        previous = db.execute('SELECT * FROM milk_treatment_reviews WHERE event_id=? ORDER BY revision DESC LIMIT 1',(event_id,)).fetchone()
        revision = previous['revision'] if previous else 0
        if event['version']!=payload['eventVersion'] or revision!=payload['reviewVersion']:
            _error(409,'MILK_REVIEW_VERSION_CONFLICT','Запись изменилась; обновите данные',{'eventVersion':event['version'],'reviewVersion':revision})
        if not event['event_date']:
            _error(409,'TREATMENT_DATE_UNKNOWN','Сначала уточните дату лечения в первоисточнике')
        from milk_restrictions import waiting_days
        original = json.loads(event['data_json'])
        facts = {key:payload[key] for key in fields if key in payload}
        if 'milk_withhold_days' not in facts:
            facts['milk_withhold_days'] = waiting_days(original)
        try:
            validated = validate_event_data('treatment',{'diagnosis':'Проверка ограничения',**facts})
            if not validated.get('withdrawal_note','').strip() or 'treatment_completed' not in validated:
                _error(422,'CONFIRMATION_REQUIRED','Укажите основание и завершено ли лечение')
            validate_treatment_timing(validated,event['event_date'])
        except EventRuleError as exc:
            _error(exc.status,exc.code,str(exc),exc.details)
        except ValueError as exc:
            _error(422,'INVALID_EVENT_DATA',str(exc))
        confirmed = {key:validated[key] for key in fields if key in validated}
        binding = db.execute('SELECT decision_id FROM manual_event_resolution_applications WHERE target_source_row_id=?',(event['source_row_id'],)).fetchone()
        now = datetime.now(timezone.utc).isoformat()
        cur = db.execute('''INSERT INTO milk_treatment_reviews
            (event_id,revision,event_version,animal_id,binding_decision_id,data_json,reviewed_by,reviewed_at)
            VALUES(?,?,?,?,?,?,?,?)''',(event_id,revision+1,event['version'],event['animal_id'],binding[0] if binding else None,
                json.dumps(confirmed,ensure_ascii=False),user['username'],now))
        result = {'id':cur.lastrowid,'eventId':event_id,'eventVersion':event['version'],
            'reviewVersion':revision+1,'animalId':event['animal_id'],'data':confirmed,'reviewedBy':user['username'],'reviewedAt':now}
        _audit(db,user,'milk_treatment_review','event',str(event_id),result)
        return result


@app.get('/api/animals/{animal_id}/milk-restrictions')
def animal_milk_restrictions(animal_id: str, at: str | None = Query(None), import_id: str | None = Query(None), user: dict = Depends(require_read)):
    moment = _milk_at(at)
    with connect() as db:
        if import_id is None:
            animal_id = canonical_id(db,animal_id)
        iid = import_id or _current_import_id(db)
        if db.execute('SELECT 1 FROM animal_snapshots WHERE animal_id=? AND import_id=?',(animal_id,iid)).fetchone() is None:
            _error(404,'ANIMAL_NOT_FOUND','Животное отсутствует в выбранном реестре')
        return {'animalId':animal_id, 'importId':iid, 'at':moment.isoformat(),'timezone':'UTC+5',
            'isSafetyCertification':False, **animal_restrictions(_milk_treatment_rows(db,iid,moment,animal_id),moment)}


# ---------------------------------------------------------------------------
@app.get('/api/animals/{animal_id}/lactations')
def animal_lactations(animal_id: str, import_id: str | None = Query(None), as_of: str | None = Query(None),
                      period_id: str | None = Query(None), limit: int = Query(30,ge=1,le=200),
                      offset: int = Query(0,ge=0), user: dict = Depends(require_read)):
    from lactations import summarize
    cutoff = _cutoff(as_of)
    with connect() as db:
        if import_id is None: animal_id = canonical_id(db,animal_id)
        iid = import_id or _current_import_id(db)
        snapshot = _snapshot_for_import(db,animal_id,iid,as_of=cutoff) if iid else None
        if snapshot is None: _error(404,'ANIMAL_NOT_FOUND','Животное отсутствует в выбранном реестре')
        events = db.execute('''SELECT * FROM events WHERE animal_id=? AND (import_id=? OR source='manual')
            AND type IN ('calving','milk_test') AND record_status='active' AND resolution_status='resolved' ''',(animal_id,iid)).fetchall()
        result = summarize(events,cutoff)
        periods = result['periods']
        chosen = period_id or (periods[0]['id'] if periods else 'unassigned')
        selected = next((p for p in periods if p['id']==chosen),None)
        if chosen!='unassigned' and selected is None:
            _error(422,'INVALID_LACTATION_PERIOD','Период отсутствует в выбранном срезе; обновите выбор')
        tests = result['unassigned'] if chosen=='unassigned' else selected['tests']
        return {'animalId':animal_id,'importId':iid,'asOfDate':cutoff,'selectedPeriodId':chosen,
            'applicability':'not_applicable' if sex_category(snapshot.get('sex'))=='male' else 'unknown' if sex_category(snapshot.get('sex'))=='unknown' else 'applicable',
            'periods':[{**{k:v for k,v in p.items() if k not in ('tests','calvingEvents')},
                'calvingEvents':[_format_event(e,db) for e in p['calvingEvents']]} for p in periods],
            'items':[{**item,'event':_format_event(item['event'],db)} for item in tests[offset:offset+limit]],
            'total':len(tests),'limit':limit,'offset':offset,
            'testCount':result['testCount'],'assignedCount':result['assignedCount'],'unassignedCount':result['unassignedCount'],
            'undatedCalvingCount':len(result['undatedCalvings']),
            'unassignedReasons':{reason:sum(t['reason']==reason for t in result['unassigned']) for reason in {t['reason'] for t in result['unassigned']}}}


# Static file serving + SPA fallback (production mode only)
# Activated when the frontend build exists at ../frontend/dist
# In dev, run the Vite dev server separately on :5173
# ---------------------------------------------------------------------------
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

_DIST = Path(__file__).parent.parent / "frontend" / "dist"

if _DIST.is_dir():
    # Serve assets (JS, CSS, images) from /assets/
    app.mount("/assets", StaticFiles(directory=str(_DIST / "assets")), name="assets")

    # SPA fallback: any path that is NOT under /api/ and NOT an asset returns index.html
    # Unknown /api/ paths hit FastAPI's own 404 handler (returns JSON), not this route.
    @app.get("/{full_path:path}", include_in_schema=False)
    async def _spa_fallback(full_path: str):
        # API routes must never reach here (they are registered before this catch-all)
        if full_path.startswith("api/") or full_path == "api":
            return JSONResponse(
                status_code=404,
                content={"error": "NOT_FOUND", "message": f"API route /{full_path} not found"},
            )

        # Strictly prevent directory traversal: candidate must resolve within _DIST
        dist_resolved = _DIST.resolve()
        try:
            candidate = (_DIST / full_path).resolve()
        except (ValueError, RuntimeError):
            return FileResponse(str(dist_resolved / "index.html"))

        # Check if the resolved candidate path is strictly within the dist directory
        try:
            candidate.relative_to(dist_resolved)
        except ValueError:
            # Attempt to escape dist directory (e.g. ../backend/main.py)
            return JSONResponse(
                status_code=403,
                content={"error": "FORBIDDEN", "message": "Access denied"},
            )

        if candidate.is_file():
            return FileResponse(str(candidate))

        # Fall back to SPA index for all client-side routes
        return FileResponse(str(dist_resolved / "index.html"))

