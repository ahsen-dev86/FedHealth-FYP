<#
.SYNOPSIS
  Check that Docker on this machine is ready for FedHealth, and pull the base
  images the FedHealth containers are built on.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\docker-check.ps1
  powershell -ExecutionPolicy Bypass -File tools\docker-check.ps1 -SkipPull

  Checks: the Docker engine answers, Linux containers, compose and buildx,
  memory/CPU given to Docker, free disk where Docker stores images, a test
  container, container-to-container networking on a user network, a named
  volume that survives a container, and that each base image starts:
    postgis/postgis (database), python:3.12-slim (model, speech, lab clients),
    node:22-slim (backend), nginx:alpine (website).
  Prints PASS/FAIL per check and exits 1 if any check fails.
#>
param([switch]$SkipPull)
$ErrorActionPreference = 'Continue'
$results = New-Object System.Collections.Generic.List[object]

function Check([string]$Name, [scriptblock]$Test) {
  try {
    $detail = & $Test
    $results.Add([pscustomobject]@{ Check = $Name; Result = 'PASS'; Detail = "$detail" })
  } catch {
    $results.Add([pscustomobject]@{ Check = $Name; Result = 'FAIL'; Detail = $_.Exception.Message })
  }
}
function Docker { $out = & docker @args 2>&1; if ($LASTEXITCODE) { throw ($out | Out-String).Trim() }; return $out }

# Docker commands wait indefinitely when the engine is down, so first ask it
# once with a time limit and stop with a clear explanation if it does not answer.
$probe = Start-Job { docker version --format '{{.Server.Version}}' 2>&1 }
if (-not (Wait-Job $probe -Timeout 25) -or $probe.State -ne 'Completed' -or "$(Receive-Job $probe)" -notmatch '^\d+\.\d+') {
  Stop-Job $probe -ErrorAction SilentlyContinue; Remove-Job $probe -Force -ErrorAction SilentlyContinue
  Write-Host 'FAIL  The Docker engine is not answering.' -ForegroundColor Red
  Write-Host '      Open Docker Desktop and wait until it says "Engine running", then run this again.'
  Write-Host '      If Docker Desktop reports that WSL is missing: run "wsl --install --no-distribution" as administrator and restart Windows.'
  exit 1
}
Remove-Job $probe -Force -ErrorAction SilentlyContinue

$Images = [ordered]@{
  'postgis/postgis:16-3.4'  = 'database'
  'python:3.12-slim'        = 'model services, speech, lab clients'
  'node:22-slim'            = 'backend'
  'nginx:1.27-alpine'       = 'website'
}

Check 'Docker engine answers' { (Docker version --format '{{.Server.Version}} ({{.Server.Os}}/{{.Server.Arch}})') }
Check 'Linux containers' { $os = Docker info --format '{{.OSType}}'; if ("$os".Trim() -ne 'linux') { throw "engine is in $os mode" }; 'linux' }
Check 'Compose and buildx' { "compose $((Docker compose version --short)) / buildx $(((Docker buildx version) -split ' ')[1])" }
Check 'Memory and CPUs for Docker' {
  $mem = [int64](Docker info --format '{{.MemTotal}}'); $cpu = Docker info --format '{{.NCPU}}'
  $gb = [math]::Round($mem / 1GB, 1)
  if ($gb -lt 3.5) { throw "only $gb GB; the full stack needs about 4-5 GB (raise memory in %USERPROFILE%\.wslconfig)" }
  "$gb GB, $cpu CPUs"
}
Check 'Free disk where images are stored' {
  $root = Docker info --format '{{.DockerRootDir}}'
  $vhd = Get-ChildItem "$env:LOCALAPPDATA\Docker\wsl" -Recurse -Filter *.vhdx -ErrorAction SilentlyContinue | Select-Object -First 1
  $drive = if ($vhd) { $vhd.FullName.Substring(0, 1) } else { 'C' }
  $free = [math]::Round((Get-PSDrive $drive).Free / 1GB, 1)
  if ($free -lt 10) { throw "only $free GB free on ${drive}: (FedHealth images need about 8 GB)" }
  "$free GB free on ${drive}: (engine root $root)"
}
Check 'Test container runs' { (Docker run --rm hello-world | Select-String 'Hello from Docker').ToString().Trim() }

if (-not $SkipPull) {
  foreach ($image in $Images.Keys) {
    Check "Base image $image ($($Images[$image]))" {
      Docker pull --quiet $image | Out-Null
      $size = Docker image inspect $image --format '{{.Size}}'
      "{0:N0} MB" -f ([int64]$size / 1MB)
    }
  }
  Check 'python:3.12-slim starts' { (Docker run --rm python:3.12-slim python -c "import sys; print(sys.version.split()[0])") }
  Check 'node:22-slim starts' { "node $((Docker run --rm node:22-slim node -v))" }
}

Check 'Containers reach each other by name' {
  Docker network create fedhealth-check-net | Out-Null
  try {
    Docker run -d --rm --name fh-check-web --network fedhealth-check-net nginx:1.27-alpine | Out-Null
    Start-Sleep -Seconds 2
    $page = Docker run --rm --network fedhealth-check-net alpine:3.20 wget -qO- http://fh-check-web
    if ("$page" -notmatch 'nginx') { throw 'no answer from the other container' }
    'web container reached by name on a private network'
  } finally {
    docker rm -f fh-check-web 2>$null | Out-Null
    docker network rm fedhealth-check-net 2>$null | Out-Null
  }
}
Check 'Named volume keeps data' {
  Docker volume create fedhealth-check-vol | Out-Null
  try {
    Docker run --rm -v fedhealth-check-vol:/data alpine:3.20 sh -c 'echo kept > /data/f' | Out-Null
    $v = Docker run --rm -v fedhealth-check-vol:/data alpine:3.20 cat /data/f
    if ("$v".Trim() -ne 'kept') { throw 'data did not survive' }
    'data survived between containers'
  } finally { docker volume rm fedhealth-check-vol 2>$null | Out-Null }
}
Check 'Project folder can be mounted' {
  $root = Split-Path -Parent $PSScriptRoot
  $n = Docker run --rm -v "${root}:/repo:ro" alpine:3.20 sh -c 'ls /repo | wc -l'
  "$("$n".Trim()) entries visible at /repo"
}

$results | Format-Table -AutoSize -Wrap | Out-String -Width 160 | Write-Host
$failed = @($results | Where-Object Result -eq 'FAIL').Count
if ($failed) { Write-Host "$failed check(s) failed." -ForegroundColor Red; exit 1 }
Write-Host 'Docker is ready for FedHealth.' -ForegroundColor Green
