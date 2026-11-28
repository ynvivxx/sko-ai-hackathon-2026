"""Operation identity is independent of animal resolution or validated payload."""
import hashlib
import json
import re


def operation_identity(key, payload):
    if key is None:
        return None, None
    key = key.strip()
    if not re.fullmatch(r'[A-Za-z0-9._:-]{1,200}', key):
        raise ValueError('Idempotency-Key: от 1 до 200 символов: буквы A-Z, цифры, точка, дефис, подчёркивание или двоеточие')
    try:
        serialized = json.dumps(payload, sort_keys=True, separators=(',', ':'), ensure_ascii=True, allow_nan=False)
    except (ValueError, TypeError) as exc:
        raise ValueError('Тело запроса должно содержать корректные JSON-значения без NaN и Infinity') from exc
    return key, hashlib.sha256(serialized.encode('utf-8')).hexdigest()
