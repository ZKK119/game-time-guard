@echo off
setlocal
net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo Removing scheduled task...
schtasks /delete /tn "SoftwareGuard" /f >nul 2>&1
echo Stopping guard...
taskkill /f /im SoftwareGuard.exe >nul 2>&1
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v SoftwareGuard /f >nul 2>&1
timeout /t 1 >nul

set DEST=%ProgramFiles%\SoftwareGuard
if exist "%DEST%" (
  echo Deleting %DEST% ...
  rd /s /q "%DEST%"
)

echo.
echo Uninstalled. All settings and usage logs were deleted.
pause
