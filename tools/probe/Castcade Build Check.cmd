@echo off
rem Start a table from PinUP Popper first and leave it running, then double-click this file.
if not exist "%~dp0castcade-build-check.ps1" (
  echo castcade-build-check.ps1 is not in the same folder as this file.
  echo This happens when the file is run from inside the zip: only this one file comes out.
  echo.
  echo Close this window, unzip the whole zip first, then double-click
  echo "Castcade Build Check.cmd" in the folder you unzipped it to.
  echo   Windows Explorer: right-click the zip, Extract All..., then Extract.
  echo   7-Zip:            right-click the zip, 7-Zip, Extract to "castcade-probe\".
  echo   WinRAR:           right-click the zip, Extract to "castcade-probe\".
  echo.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0castcade-build-check.ps1"
echo.
pause
