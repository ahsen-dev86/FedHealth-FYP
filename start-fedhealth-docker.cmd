@echo off
REM One click: start Docker (if needed) and the FedHealth Docker stack, then open http://localhost:8080 .
REM The local non-Docker version is start-fedhealth.cmd.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File tools\docker-stack.ps1 -Start
if errorlevel 1 (
  echo.
  echo Start failed. See "Module 9 Docker Compose\README.md".
)
echo.
pause
