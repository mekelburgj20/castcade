@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0nudge-probe.ps1" %*
echo.
pause
