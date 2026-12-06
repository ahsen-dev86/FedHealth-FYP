<#
.SYNOPSIS
  Build one ready-to-run kit per partner lab (Citi Lab, IDC, Chughtai Lab): the
  node image, a .env with that lab's address and node key, and that lab's slice
  of test CBC data. Each lab unzips it on its laptop and double-clicks start-node.

.DESCRIPTION
  Needs run-results\lab-sites.json, written by
  "Module 1-2 Merged Backend\scripts\create-lab-sites.js" on the FedHealth server
  (it holds each lab's node key). Never commit or e-mail that file or the zips:
  every zip contains its lab's node key. Hand each lab only its own zip.

.EXAMPLE
  # Against the live server (Let's Encrypt certificate, so no CA file):
  powershell -ExecutionPolicy Bypass -File tools\make-lab-kits.ps1
  # Against a local test stack with its own CA, and encrypted runs enabled:
  powershell -ExecutionPolicy Bypass -File tools\make-lab-kits.ps1 -SitesFile run-results\lab-sites.json `
    -ApiUrl https://host.docker.internal:8443/api -CaCert "Module 9 Docker Compose\certs\ca.crt" `
    -PaillierKey "Module 9 Docker Compose\federation-keys\private.json"

  Output: dist\lab-kits\fedhealth-<lab>-node.zip (one per lab)
#>
param(
  [string]$SitesFile,
  [string]$ApiUrl,
  [string]$CaCert,
  [string]$PaillierKey,
  [string]$DataRoot,
  [string]$Image = 'fedhealth-lab-node:local',
  [switch]$NoImageFile,
  [string]$OutDir
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
if (-not $SitesFile) { $SitesFile = Join-Path $Root 'run-results\lab-sites.json' }
if (-not $DataRoot) { $DataRoot = Join-Path $Root 'dist\lab-data' }
if (-not $OutDir) { $OutDir = Join-Path $Root 'dist' }
if (-not (Test-Path $SitesFile)) { throw "No $SitesFile. Run scripts/create-lab-sites.js on the FedHealth server first (see Module 11 Lab Node\README.md)." }
$sites = Get-Content -Raw $SitesFile | ConvertFrom-Json
if (-not $ApiUrl) { $ApiUrl = $sites._api_url }
if (-not $ApiUrl) { throw 'No server address: pass -ApiUrl' }
$ApiUrl = $ApiUrl.TrimEnd('/')
foreach ($f in @($CaCert, $PaillierKey)) { if ($f -and -not (Test-Path $f)) { throw "File not found: $f" } }

# The labs' data slices (public dataset rows, non-overlapping).
if (-not (Test-Path (Join-Path $DataRoot 'citi-lab'))) {
  python (Join-Path $PSScriptRoot 'make-lab-data.py') --out $DataRoot
  if ($LASTEXITCODE) { throw 'make-lab-data.py failed' }
}

# The generic kit (image + compose + scripts), built once and copied per lab.
$kitArgs = @{ Image = $Image; OutDir = $OutDir; NoZip = $true }
if ($NoImageFile) { $kitArgs.NoImageFile = $true }
& (Join-Path $PSScriptRoot 'make-lab-kit.ps1') @kitArgs
$Generic = Join-Path $OutDir 'fedhealth-lab-node-kit'
$Out = Join-Path $OutDir 'lab-kits'
New-Item -ItemType Directory -Force $Out | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)   # .env without a BOM

foreach ($slug in 'citi-lab', 'idc', 'chughtai-lab') {
  $site = $sites.$slug
  if (-not $site) { throw "$slug is not in $SitesFile" }
  $dir = Join-Path $Out "fedhealth-$slug-node"
  if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
  Copy-Item -Recurse $Generic $dir
  Remove-Item (Join-Path $dir '.env.example') -ErrorAction SilentlyContinue
  Copy-Item (Join-Path $Root 'Module 11 Lab Node\.env.example') $dir

  $envLines = @(
    "# FedHealth lab node for $($site.lab_name). Keep this file private: it holds the lab's node key.",
    "COMPOSE_PROJECT_NAME=fedhealth-$slug",
    "FEDHEALTH_URL=$ApiUrl",
    "FEDHEALTH_NODE_KEY=$($site.node_key)")
  if ($CaCert) { Copy-Item $CaCert (Join-Path $dir 'keys\ca.crt'); $envLines += 'FEDHEALTH_CA_CERT=/keys/ca.crt' }
  if ($PaillierKey) { Copy-Item $PaillierKey (Join-Path $dir 'keys\private.json') }
  [IO.File]::WriteAllText((Join-Path $dir '.env'), (($envLines -join "`n") + "`n"), $utf8)

  # This lab's data (replaces the generic example folder content).
  Get-ChildItem (Join-Path $dir 'data') -Force | Remove-Item -Recurse -Force
  Copy-Item (Join-Path $DataRoot "$slug\*") (Join-Path $dir 'data')

  $note = @(
    "FedHealth lab node: $($site.lab_name)",
    '',
    '1. Install Docker Desktop (Windows/Mac) or Docker Engine (Linux) and start it.',
    '2. Double-click start-node.cmd (Windows) or run ./start-node.sh (Linux/Mac).',
    '   The first start loads the bundled node image; it takes a minute.',
    '3. The node reads every CSV and Excel (.xlsx) file in the "data" folder next to this file,',
    '   and picks up new or changed files by itself (within a few minutes; restart to be instant).',
    '   Your files stay on this computer: only counts and model updates go to FedHealth.',
    '4. Sign in to the FedHealth portal with this lab''s technician login (given to you separately)',
    '   and open "Lab Node": it shows this node live.',
    '',
    'Stop the node: open a terminal here and run: docker compose down',
    'Do not share this folder or its .env file: .env holds this lab''s node key.',
    '')
  [IO.File]::WriteAllText((Join-Path $dir 'START-HERE.txt'), ($note -join "`r`n"), $utf8)

  $zip = "$dir.zip"
  if (Test-Path $zip) { Remove-Item -Force $zip }
  Compress-Archive -Path (Join-Path $dir '*') -DestinationPath $zip
  Write-Host ("{0,-14} {1}  ({2:N0} MB)" -f $slug, $zip, ((Get-Item $zip).Length / 1MB))
}
Write-Host ''
Write-Host "Server address in the kits: $ApiUrl"
Write-Host 'Each zip contains its lab''s node key: give each lab only its own, privately.'
