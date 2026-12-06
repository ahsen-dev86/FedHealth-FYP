@echo off
REM One click: stop the FedHealth Docker stack (data is kept).
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File tools\docker-stack.ps1 -Stop
echo.
pause
