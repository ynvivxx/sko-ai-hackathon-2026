@echo off
REM start.bat — Production startup script for BoviD
REM Usage:  start.bat                           (dev mode, default DB)
REM         start.bat --prod                    (production mode, reads .env)
REM
REM Environment variables (set before running, or define in backend\.env):
REM   BOVID_DB               Absolute path to SQLite file  (default: backend\bovid.db)
REM   BOVID_SEED_USERS       1 = seed demo users (default), 0 = skip seeding
REM   BOVID_ALLOWED_ORIGINS  Comma-separated allowed CORS origins (default: *)

setlocal enabledelayedexpansion

REM Move to backend directory
cd /d "%~dp0backend"

REM Load .env if it exists
if exist ".env" (
    echo [INFO] Loading configuration from backend\.env
    for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
        set "line=%%A"
        if not "!line:~0,1!"=="#" (
            if not "%%A"=="" (
                set "%%A=%%B"
            )
        )
    )
)

REM Check Python
python --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python not found. Install Python 3.11+
    exit /b 1
)

REM Install dependencies (quiet)
pip install -r requirements.txt --quiet

REM Build frontend if requested
if "%1"=="--with-build" (
    echo [INFO] Building frontend...
    cd /d "%~dp0frontend"
    call npm run build
    if errorlevel 1 (
        echo [ERROR] Frontend build failed
        exit /b 1
    )
    cd /d "%~dp0backend"
)

REM Set default DB path if not provided
if "%BOVID_DB%"=="" (
    set "BOVID_DB=%~dp0backend\bovid.db"
)

echo [INFO] Database path: %BOVID_DB%
echo [INFO] Starting BoviD API on http://127.0.0.1:8000

REM Production: single worker, no auto-reload
uvicorn main:app --host 0.0.0.0 --port 8000 --workers 1
