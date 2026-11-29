@echo off
if not exist "%~dp0castcade-probe.ps1" (
  echo castcade-probe.ps1 is not in the same folder as this file.
  echo This happens when the file is run from inside the zip: only this one file comes out.
  echo.
  echo Close this window, unzip the whole zip first, then double-click
  echo "Castcade Probe.cmd" in the folder you unzipped it to.
  echo   Windows Explorer: right-click the zip, Extract All..., then Extract.
  echo   7-Zip:            right-click the zip, 7-Zip, Extract to "castcade-probe\".
  echo   WinRAR:           right-click the zip, Extract to "castcade-probe\".
  echo.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0castcade-probe.ps1"
echo.
pause
