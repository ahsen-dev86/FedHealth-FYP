@echo off
REM Start this lab's FedHealth node (Windows). Needs Docker Desktop and a .env (see README.md).
cd /d "%~dp0"
if not exist .env (
  echo Missing .env. Copy .env.example to .env and paste the two lines from FedHealth's Lab Node page.
  pause
  exit /b 1
)
if not exist keys mkdir keys
if not exist data mkdir data
REM A lab kit ships the image as fedhealth-lab-node.tar: load it once.
if exist fedhealth-lab-node.tar (
  docker image inspect fedhealth-lab-node:local >nul 2>&1 || docker load -i fedhealth-lab-node.tar
)
docker compose up -d --build
if errorlevel 1 (
  echo.
  echo Could not start the node. Is Docker Desktop running? See README.md.
  pause
  exit /b 1
)
echo.
echo Waiting for the node to reach FedHealth...
for /f %%i in ('docker compose ps -q node') do set CID=%%i
powershell -NoProfile -Command "$end=(Get-Date).AddSeconds(90); do { $s = docker inspect --format '{{.State.Health.Status}}' $env:CID; if ($s -eq 'healthy') { break }; Start-Sleep 3 } while ((Get-Date) -lt $end); $s"
docker compose logs --tail 5 node
echo.
echo If it says "healthy", open FedHealth's Lab Node page: it now shows this node live.
pause
