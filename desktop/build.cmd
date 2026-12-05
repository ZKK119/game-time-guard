@echo off
chcp 65001 >nul
setlocal
rem 编译「软件时长守护」为单个 exe（依赖系统自带 .NET Framework 4.8）
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo [错误] 找不到 C# 编译器: %CSC%
  pause & exit /b 1
)
"%CSC%" /nologo /target:winexe /out:SoftwareGuard.exe /win32icon:guard.ico ^
  /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll ^
  /r:System.Management.dll /r:System.Web.Extensions.dll Guard.cs
if errorlevel 1 ( echo [失败] 编译出错 & pause & exit /b 1 )
echo [完成] SoftwareGuard.exe 已生成
pause
