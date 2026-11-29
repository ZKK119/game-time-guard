@echo off
chcp 65001 >nul
cd /d "%~dp0"
python -c "import webbrowser,pathlib;p=pathlib.Path('extension')/'blocked.html';print(p.resolve());webbrowser.open(p.resolve().as_uri())"
