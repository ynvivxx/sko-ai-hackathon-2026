@echo off
setlocal
set "PYTHONIOENCODING=utf-8"
set "BOVID_SEED_USERS=1"
set "TEST_PY=python"
if exist "%~dp0.bovid-demo\venv\Scripts\python.exe" set "TEST_PY=%~dp0.bovid-demo\venv\Scripts\python.exe"
cd /d "%~dp0backend"
"%TEST_PY%" -X utf8 tests.py
if errorlevel 1 exit /b 1
"%TEST_PY%" -X utf8 -m unittest discover -p "test_*.py"
if errorlevel 1 exit /b 1
cd /d "%~dp0frontend"
call npm test
if errorlevel 1 exit /b 1
call npm run build
if errorlevel 1 exit /b 1
echo All checks passed.
