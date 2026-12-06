<#
.SYNOPSIS
  Start Docker Desktop on Windows builds where it fails with
  "listening on unix://...\dockerInference (or engine.sock): remove ...:
   The file cannot be accessed by the system."

  Docker Desktop leaves AF_UNIX socket files behind when it exits. On some
  Windows builds those files cannot be opened or deleted afterwards, so the next
  start fails. This script stops Docker Desktop, moves the two socket folders
  aside (renaming works where deleting does not; Docker recreates them), starts
  Docker Desktop and waits until the engine answers.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\start-docker.ps1
#>
$ErrorActionPreference = 'Stop'
Get-Process 'Docker Desktop', 'com.docker.backend' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 3
$stamp = Get-Date -Format yyyyMMddHHmmss
foreach ($dir in "$env:LOCALAPPDATA\Docker\run", "$env:LOCALAPPDATA\docker-secrets-engine") {
  if (Test-Path $dir) { Rename-Item $dir "$dir.stale-$stamp"; Write-Host "moved aside: $dir" }
}
# Old moved-aside folders can be removed once nothing holds them; ignore the ones that cannot.
Get-ChildItem $env:LOCALAPPDATA, "$env:LOCALAPPDATA\Docker" -Directory -Filter '*.stale-*' -ErrorAction SilentlyContinue |
  Where-Object Name -ne "run.stale-$stamp" | Where-Object Name -ne "docker-secrets-engine.stale-$stamp" |
  ForEach-Object { try { Remove-Item $_.FullName -Recurse -Force -ErrorAction Stop } catch { } }

Start-Process "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe"
$deadline = (Get-Date).AddMinutes(4)
while ((Get-Date) -lt $deadline) {
  $job = Start-Job { docker info --format '{{.ServerVersion}}' 2>$null }
  if ((Wait-Job $job -Timeout 15) -and ("$(Receive-Job $job)" -match '^\d')) {
    Remove-Job $job -Force
    Write-Host 'Docker engine is running.' -ForegroundColor Green
    exit 0
  }
  Remove-Job $job -Force
  Start-Sleep -Seconds 5
}
Write-Host 'Docker engine did not start; see %LOCALAPPDATA%\Docker\backend.error.json' -ForegroundColor Red
exit 1
