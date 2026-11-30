@echo off
setlocal
cd /d "%~dp0"

echo.
echo ==========================================
echo       Assembly - Local Web Launcher
echo ==========================================
echo.

set "PYTHON="

where py >nul 2>nul
if not errorlevel 1 (
    py -3 --version >nul 2>nul
    if not errorlevel 1 set "PYTHON=py -3"
)

if not defined PYTHON (
    where python >nul 2>nul
    if not errorlevel 1 set "PYTHON=python"
)

if not defined PYTHON (
    echo ERROR: Python 3.11 or newer was not found.
    echo Install Python and reopen this launcher.
    pause
    exit /b 1
)

echo [1/2] Preparing local workspace...
%PYTHON% scripts\bootstrap_local.py

if errorlevel 1 (
    echo.
    echo ERROR: Assembly setup failed. See the message above.
    pause
    exit /b 1
)

echo.
echo [2/2] Starting Assembly...
".venv\Scripts\python.exe" scripts\dev_web.py

set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo Assembly stopped with exit code %EXIT_CODE%.
    pause
)

exit /b %EXIT_CODE%