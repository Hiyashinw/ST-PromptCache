@echo off
setlocal
echo ST Prompt Cache - GPT Responses for SillyTavern
echo This installs the server plugin inside SillyTavern and enables server plugins.
echo Close SillyTavern first. Review the plugins folder before enabling it.
choice /C YN /M "Install and enable"
if errorlevel 2 exit /b 1
node "%~dp0install-server.mjs" --enable
if errorlevel 1 (
  echo Installation failed. See README.md for manual setup.
  pause
  exit /b 1
)
echo Restart SillyTavern to finish.
pause
