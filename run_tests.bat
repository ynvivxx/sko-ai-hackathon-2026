@echo off
REM run_tests.bat — запустить автоматические тесты BoviD
REM Запускать из корня проекта: run_tests.bat

cd /d "%~dp0backend"
python tests.py
