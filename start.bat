@echo off
setlocal
cd /d "%~dp0"
set "PYTHONIOENCODING=utf-8"
python --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Install Python 3.11+.
    exit /b 1
)
call npm --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Install Node.js 22.13+ with npm.
    exit /b 1
)
python -m pip install -r backend\requirements.txt
if errorlevel 1 exit /b 1
cd /d "%~dp0frontend"
call npm ci
if errorlevel 1 exit /b 1
call npm run build
if errorlevel 1 exit /b 1
cd /d "%~dp0backend"
python manage_users.py setup
if errorlevel 1 exit /b 1
echo [INFO] Open http://localhost:8000
echo [INFO] Role logins: README.md. Passwords are provided separately.
echo [INFO] Other devices must use this server's IP address.
python -m uvicorn main:app --host 0.0.0.0 --port 8000 --workers 1
