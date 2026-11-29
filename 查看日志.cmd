@echo off
cd /d "%~dp0"
if not exist "logs" mkdir "logs"
explorer "%~dp0logs"
