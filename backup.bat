@echo off
REM backup.bat — создать согласованную резервную копию базы данных BoviD через SQLite Backup API
REM Запускать из корня проекта: backup.bat

cd /d "%~dp0backend"

python --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python не найден.
    exit /b 1
)

python backup.py
