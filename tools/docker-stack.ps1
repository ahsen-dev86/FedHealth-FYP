<#
.SYNOPSIS
  One-click start/stop for the FedHealth Docker stack (Module 9 Docker Compose).
  Used by start-fedhealth-docker.cmd and stop-fedhealth-docker.cmd.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\docker-stack.ps1 -Start
  powershell -ExecutionPolicy Bypass -File tools\docker-stack.ps1 -Stop

  -Start: starts Docker Desktop if it is not running (tools\start-docker.ps1),
  runs `docker compose up -d` (builds images the first time), waits until the
  website and API answer, opens the browser and prints the demo sign-in codes.
#>
param([switch]$Start, [switch]$Stop, [switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Compose = Join-Path $Root 'Module 9 Docker Compose'
$EnvFile = Join-Path $Compose '.env'

function Test-Engine {
  $job = Start-Job { docker info --format '{{.ServerVersion}}' 2>$null }
  $ok = (Wait-Job $job -Timeout 15) -and ("$(Receive-Job $job)" -match '^\d')
  Remove-Job $job -Force
  return [bool]$ok
}

function Test-Url([string]$Url) {
  try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 $Url).StatusCode -eq 200 } catch { $false }
}

function Read-EnvValue([string]$Name, [string]$Default) {
  if (Test-Path $EnvFile) {
    foreach ($line in Get-Content $EnvFile) { if ($line -match "^$Name=(.+)$") { return $Matches[1].Trim() } }
  }
  return $Default
}

if (-not (Test-Path $EnvFile)) {
  throw "Missing $EnvFile. Copy .env.example to .env and replace every change_me value (see Module 9 Docker Compose\README.md)."
}

if (-not (Test-Engine)) {
  if ($Stop) { Write-Host 'Docker is not running, so FedHealth is already stopped.'; exit 0 }
  Write-Host 'Starting Docker Desktop (about a minute)...'
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-docker.ps1')
  if ($LASTEXITCODE) { throw 'Docker did not start.' }
}

Push-Location $Compose
try {
  if ($Stop) {
    docker compose down
    if ($LASTEXITCODE) { throw 'docker compose down failed' }
    Write-Host 'FedHealth stopped. Your data is kept for next time.' -ForegroundColor Green
    exit 0
  }

  if ($Start) {
    Write-Host 'Starting FedHealth containers (the very first run builds images: 10-15 minutes)...'
    docker compose up -d
    if ($LASTEXITCODE) { throw 'docker compose up failed; run "docker compose logs" in Module 9 Docker Compose' }

    $web = "http://localhost:$(Read-EnvValue 'WEB_PORT' '8080')"
    $deadline = (Get-Date).AddMinutes(3)
    while ((Get-Date) -lt $deadline -and -not (Test-Url "$web/api/health")) { Start-Sleep -Seconds 3 }
    if (-not (Test-Url "$web/api/health")) {
      docker compose ps
      throw "The website did not answer at $web; see: docker compose logs backend"
    }

    Write-Host ''
    Write-Host "FedHealth is running at $web" -ForegroundColor Green
    Write-Host ''
    Write-Host 'Demo accounts and passwords: run-results\demo-accounts.txt'
    Write-Host 'Current sign-in codes (new codes: run start-fedhealth-docker.cmd again, or demo-code.js):'
    docker compose exec -T backend node scripts/demo-code.js
    if (-not $NoBrowser) { Start-Process $web }
  }
} finally {
  Pop-Location
}
