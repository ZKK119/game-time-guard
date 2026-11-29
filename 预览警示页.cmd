@echo off
chcp 65001 >nul
cd /d "%~dp0"
"python" -c "import webbrowser,pathlib;p=pathlib.Path('extension')/'blocked.html';u=p.resolve().as_uri()+'?host=www.4399.com&at=1764556800000&reason=domain';print(u);webbrowser.open(u)"
