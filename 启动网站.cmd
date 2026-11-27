@echo off
setlocal
where python >nul 2>nul
if errorlevel 1 (
  echo Python 3.10+ is required. Install Python and try again.
  pause
  exit /b 1
)
python "%~dp0scripts\launch.py"
if not errorlevel 1 exit /b 0
pause
exit /b 1
