<#
.SYNOPSIS
  Build the FedHealth lab kit: the folder (and zip) you give a lab so it can run
  its node with Docker alone. No source code, no FedHealth backend, no data.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\make-lab-kit.ps1
  powershell -ExecutionPolicy Bypass -File tools\make-lab-kit.ps1 -Image ghcr.io/ahsen-dev86/fedhealth-lab-node:1.1.0 -NoImageFile

  The kit contains docker-compose.yml (image only, no build), .env.example, the
  start scripts, README.md, the example data, an empty keys folder and, unless
  -NoImageFile, the node image itself (fedhealth-lab-node.tar, loaded by the start
  script on first run), so a lab needs no registry and no internet access to
  FedHealth's code. With a published image (-Image <registry/name:tag>, see
  .github/workflows/lab-node-image.yml) use -NoImageFile: Docker pulls it.

  Output: dist\fedhealth-lab-node-kit\ and dist\fedhealth-lab-node-kit.zip
#>
param(
  [string]$Image = 'fedhealth-lab-node:local',
  [switch]$NoImageFile,
  [string]$OutDir,
  [switch]$NoZip
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Node = Join-Path $Root 'Module 11 Lab Node'
if (-not $OutDir) { $OutDir = Join-Path $Root 'dist' }
$Kit = Join-Path $OutDir 'fedhealth-lab-node-kit'

if ($Image -eq 'fedhealth-lab-node:local') {
  Write-Host 'Building the node image...'
  docker compose -f (Join-Path $Node 'docker-compose.yml') build
  if ($LASTEXITCODE) { throw 'Image build failed' }
}

if (Test-Path $Kit) { Remove-Item -Recurse -Force $Kit }
New-Item -ItemType Directory -Force (Join-Path $Kit 'data'), (Join-Path $Kit 'keys'), (Join-Path $Kit 'example-data') | Out-Null

# docker-compose.yml without the build section: the kit runs the image only.
$compose = Get-Content -Raw (Join-Path $Node 'docker-compose.yml')
$compose = $compose -replace '(?m)^    build:\r?\n(      .*\r?\n)+', ''
$compose = $compose -replace '\$\{NODE_IMAGE:-fedhealth-lab-node:local\}', "`${NODE_IMAGE:-$Image}"
if ($compose -match 'build:') { throw 'Could not remove the build section from docker-compose.yml' }
Set-Content -NoNewline -Encoding utf8 (Join-Path $Kit 'docker-compose.yml') $compose

Copy-Item (Join-Path $Node '.env.example'), (Join-Path $Node 'start-node.cmd'), (Join-Path $Node 'README.md') $Kit
# (keys\ is git-ignored everywhere, so the kit writes its own note instead of copying one.)
Set-Content -Encoding utf8 (Join-Path $Kit 'keys\README.txt') @(
  'Optional node files (never share or commit them):',
  '  private.json  Paillier private key for encrypted federated runs (FEDHEALTH_PAILLIER_KEY=/keys/private.json)',
  '  ca.crt        CA certificate of a FedHealth server with its own certificate authority (FEDHEALTH_CA_CERT=/keys/ca.crt)')
Copy-Item (Join-Path $Node 'example-data\*') (Join-Path $Kit 'example-data')
# The Linux script must keep LF line endings.
$sh = (Get-Content -Raw (Join-Path $Node 'start-node.sh')) -replace "`r`n", "`n"
[IO.File]::WriteAllText((Join-Path $Kit 'start-node.sh'), $sh)

if (-not $NoImageFile) {
  Write-Host "Saving image $Image..."
  docker save -o (Join-Path $Kit 'fedhealth-lab-node.tar') $Image
  if ($LASTEXITCODE) { throw 'docker save failed' }
}

if ($NoZip) { Write-Host "Lab kit: $Kit"; return }
$zip = "$Kit.zip"
if (Test-Path $zip) { Remove-Item -Force $zip }
Compress-Archive -Path (Join-Path $Kit '*') -DestinationPath $zip
$size = '{0:N0} MB' -f ((Get-Item $zip).Length / 1MB)
Write-Host "Lab kit: $Kit"
Write-Host "Zip:     $zip ($size)"
Write-Host 'Give the lab the zip. They unzip it, copy .env.example to .env, paste the two lines from the Lab Node page, put their CSV files in data\ and run start-node.'
