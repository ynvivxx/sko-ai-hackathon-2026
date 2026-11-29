"""Argon2id password storage with login-time migration from legacy SHA-256."""
import hashlib
import hmac
import re

from argon2 import PasswordHasher, Type
from argon2.exceptions import InvalidHashError, VerificationError

# OWASP minimum Argon2id profile; tune upward after measuring pilot capacity.
_hasher = PasswordHasher(time_cost=2, memory_cost=19456, parallelism=1, type=Type.ID)


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(encoded: str, password: str) -> bool:
    if not isinstance(password, str) or not isinstance(encoded, str):
        return False
    if re.fullmatch(r'[a-f0-9]{64}', encoded):
        return hmac.compare_digest(encoded, hashlib.sha256(password.encode()).hexdigest())
    try:
        return _hasher.verify(encoded, password)
    except (VerificationError, InvalidHashError, ValueError):
        return False


def needs_upgrade(encoded: str) -> bool:
    if not encoded.startswith('$argon2id$'):
        return True
    return _hasher.check_needs_rehash(encoded)
