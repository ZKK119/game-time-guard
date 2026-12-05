@echo off
setlocal
cd /d "%~dp0"

net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

taskkill /f /im SoftwareGuard.exe >nul 2>&1
timeout /t 1 >nul

set DEST=%ProgramFiles%\SoftwareGuard
echo.
echo Installing to: %DEST%
if not exist "%DEST%" mkdir "%DEST%"

copy /y "SoftwareGuard.exe" "%DEST%\" >nul
copy /y "guard.ico" "%DEST%\" >nul
copy /y *.txt "%DEST%\" >nul
for %%f in (config.json guard.auth usage.json usage.log) do if exist "%%f" copy /y "%%f" "%DEST%\" >nul

echo Creating auto-start task (logon, highest privileges)...
schtasks /create /tn "SoftwareGuard" /tr "\"%DEST%\SoftwareGuard.exe\"" /sc onlogon /rl highest /f
if errorlevel 1 goto fail

reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v SoftwareGuard /f >nul 2>&1

echo Starting guard...
schtasks /run /tn "SoftwareGuard" >nul

rem ---- 顺带准备浏览器插件 ----
if exist "extension\manifest.json" (
  echo.
  echo Preparing browser extension...
  set EXTDIR=%DEST%\browser-extension
  if not exist "%EXTDIR%" mkdir "%EXTDIR%"
  xcopy "extension\*" "%EXTDIR%\" /E /I /Y /Q >nul
  echo %EXTDIR%| clip
  echo   Extension copied to: %EXTDIR%
  echo   The folder path was copied to your clipboard.
  echo.
  echo   To finish, in Edge do this once:
  echo     1^) open  edge://extensions
  echo     2^) turn on  Developer mode
  echo     3^) click  Load unpacked
  echo     4^) press Ctrl+V in the folder box, then OK
)

echo.
echo Done. The guard now runs elevated at every logon.
echo   - Settings / pause / quit require the parent password.
echo   - A normal user cannot kill it; elevated game clients can be managed.
echo   - Uninstall: run the uninstall script (settings and logs will be removed).
echo.
pause
exit /b 0

:fail
echo.
echo [ERROR] Failed to create the scheduled task.
pause
exit /b 1
