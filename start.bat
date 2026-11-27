@echo off
REM start.bat — чистый запуск BoviD backend
REM Запускать из корня проекта: start.bat

cd /d "%~dp0backend"

REM Проверить Python
python --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python не найден. Установите Python 3.11+
    exit /b 1
)

REM Установить зависимости
pip install -r requirements.txt --quiet

REM Запустить сервер
echo [INFO] Запуск BoviD API на http://127.0.0.1:8000
uvicorn main:app --host 0.0.0.0 --port 8000 --reload
