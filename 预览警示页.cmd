@echo off
chcp 65001 >nul
cd /d "%~dp0"
"python" -c "import shutil,os,pathlib,webbrowser;src=pathlib.Path('extension');dst=pathlib.Path(os.environ['TEMP'])/'SGPreview';dst.mkdir(exist_ok=True);[shutil.copy2(src/f,dst/f) for f in ('blocked.html','blocked.css','blocked.js','policy.js')];u=(dst/'blocked.html').as_uri();print(u);webbrowser.open(u)"
