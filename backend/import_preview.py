"""Preview imports on an isolated SQLite backup; private files expire after a day."""
import hashlib
import json
import re
import sqlite3
import tempfile
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from db import connect
from importer import import_workbook


class PreviewError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code = status, code


def directory(database):
    root = Path(database).resolve().parent / '.bovid-import-previews'
    root.mkdir(exist_ok=True)
    return root


def paths(database, preview_id):
    if not re.fullmatch('[a-f0-9]{32}',preview_id):
        raise PreviewError(404,'PREVIEW_NOT_FOUND','Предпросмотр не найден')
    root = directory(database)
    return root / (preview_id+'.json'), root / (preview_id+'.xlsx')


def save(database, manifest):
    metadata, _ = paths(database,manifest['previewId'])
    temporary = metadata.with_suffix('.tmp')
    temporary.write_text(json.dumps(manifest,ensure_ascii=False),encoding='utf-8')
    temporary.replace(metadata)


def load(database, preview_id, user_id):
    metadata, _ = paths(database,preview_id)
    try:
        manifest = json.loads(metadata.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        raise PreviewError(404,'PREVIEW_NOT_FOUND','Предпросмотр не найден. Загрузите книгу заново.')
    if manifest['userId'] != user_id:
        raise PreviewError(404,'PREVIEW_NOT_FOUND','Предпросмотр не найден')
    if datetime.fromisoformat(manifest['expiresAt']) <= datetime.now(timezone.utc):
        raise PreviewError(410,'PREVIEW_EXPIRED','Предпросмотр истёк. Загрузите книгу заново.')
    return manifest


def _cleanup(database):
    root = directory(database).resolve()
    for metadata in root.glob('*.json'):
        if not re.fullmatch('[a-f0-9]{32}',metadata.stem):
            continue
        try:
            expired = datetime.fromisoformat(json.loads(metadata.read_text(encoding='utf-8'))['expiresAt']) <= datetime.now(timezone.utc)
            if expired:
                for candidate in (metadata,metadata.with_suffix('.xlsx')):
                    if candidate.resolve().parent == root:
                        candidate.unlink(missing_ok=True)
        except (OSError,ValueError,KeyError):
            continue


def create(database, content, filename, reprocess, user_id, base_import_id, format_import):
    _cleanup(database)
    preview_id = uuid.uuid4().hex
    _, workbook = paths(database,preview_id)
    workbook.write_bytes(content)
    try:
        with tempfile.TemporaryDirectory(prefix='bovid-preview-copy-') as temporary:
            copied = Path(temporary)/'preview.db'
            with connect(database) as source:
                target = sqlite3.connect(copied)
                try: source.backup(target)
                finally: target.close()
            with connect(copied) as conn:
                before = {r[0] for r in conn.execute('SELECT animal_id FROM animal_snapshots WHERE import_id=?',(base_import_id,))}
            iid = import_workbook(workbook,db_path=copied,reprocess=reprocess)
            with connect(copied) as conn:
                summary = format_import(conn.execute('SELECT * FROM imports WHERE id=?',(iid,)).fetchone())
                after = {r[0] for r in conn.execute('SELECT animal_id FROM animal_snapshots WHERE import_id=?',(iid,))}
            if summary['status'] != 'completed' or not after:
                raise PreviewError(400,'PREVIEW_NOT_COMPLETED','Книга не образует пригодный завершённый реестр')
            now = datetime.now(timezone.utc)
            manifest = {'previewId':preview_id,'userId':user_id,'baseImportId':base_import_id,
                'fileName':filename,'fileHash':hashlib.sha256(content).hexdigest(),'reprocess':reprocess,
                'createdAt':now.isoformat(),'expiresAt':(now+timedelta(hours=24)).isoformat(),
                'status':'ready','summary':summary,
                'delta':{'before':len(before),'after':len(after),'added':len(after-before),'removed':len(before-after)}}
            save(database,manifest)
            return manifest
    except BaseException:
        workbook.unlink(missing_ok=True)
        raise


def public(manifest):
    return {key:value for key,value in manifest.items() if key not in ('userId','fileHash')}
