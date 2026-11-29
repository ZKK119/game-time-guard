@echo off
chcp 65001 >nul
cd /d "%~dp0"
python tools\install.py
echo.
echo Exit code: %ERRORLEVEL%
pause
