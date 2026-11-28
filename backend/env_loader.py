"""
env_loader.py — Shared environment loader for BoviD.

Reads .env files from the backend directory and the project root
without overriding already-set environment variables.
Works automatically regardless of whether the app is started via
uvicorn, python -m, pytest, start.bat or manage_users.py.
"""
import os
from pathlib import Path


def load_env():
    """Load key-value pairs from .env files into os.environ if not already present."""
    backend_dir = Path(__file__).resolve().parent
    root_dir = backend_dir.parent

    candidates = [backend_dir / ".env", root_dir / ".env"]

    for env_path in candidates:
        if not env_path.is_file():
            continue
        try:
            with open(env_path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line or line.startswith("#"):
                        continue
                    if "=" not in line:
                        continue
                    key, val = line.split("=", 1)
                    key = key.strip()
                    val = val.strip()
                    # Strip surrounding quotes if present
                    if len(val) >= 2 and (
                        (val[0] == '"' and val[-1] == '"') or
                        (val[0] == "'" and val[-1] == "'")
                    ):
                        val = val[1:-1]
                    # Do not overwrite variables already explicitly passed in environment
                    if key and key not in os.environ:
                        os.environ[key] = val
        except Exception:
            pass


# Execute on import
load_env()
