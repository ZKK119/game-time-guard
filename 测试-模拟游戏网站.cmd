@echo off
chcp 65001 >nul
cd /d "%~dp0"
python tools\fake_game_site.py
pause
