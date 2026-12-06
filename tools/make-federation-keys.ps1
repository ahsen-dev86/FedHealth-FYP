<#
.SYNOPSIS
  Create the Paillier keypair for encrypted federated runs (Module 5 keygen.py),
  run inside the FedHealth ML image so no local Python is needed.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\make-federation-keys.ps1
  powershell -ExecutionPolicy Bypass -File tools\make-federation-keys.ps1 -Bits 1024 -OutDir D:\keys

  Writes public.json and private.json to "Module 9 Docker Compose\federation-keys"
  (git-ignored). Who gets what:
    public.json   FedHealth: paste or upload it when starting an encrypted run on
                  AI Model Health > "Federated training (lab nodes)".
    private.json  every lab in the run: put it in the node's keys\ folder and
                  restart the node. NEVER give it to the FedHealth server: the
                  server only adds ciphertexts and must not be able to decrypt.
  In a real deployment a key authority that is not the FedHealth operator makes
  the keys and hands private.json to the labs directly.
#>
param([ValidateSet(1024, 2048, 3072)][int]$Bits = 2048, [string]$OutDir)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $Root 'Module 9 Docker Compose\federation-keys' }
New-Item -ItemType Directory -Force $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
if (Test-Path (Join-Path $OutDir 'private.json')) {
  throw "Keys already exist in $OutDir. Move them away first (labs holding the old private key could no longer take part)."
}
docker image inspect fedhealth-ml:local *> $null
if ($LASTEXITCODE) { throw 'Build the FedHealth images first (start-fedhealth-docker.cmd).' }
Write-Host "Generating a $Bits-bit Paillier keypair..."
docker run --rm -v "${OutDir}:/out" fedhealth-ml:local python "Module 5 Encryption/keygen.py" --out /out --bits $Bits
if ($LASTEXITCODE) { throw 'Key generation failed' }
$n = (Get-Content -Raw (Join-Path $OutDir 'public.json') | ConvertFrom-Json).n
$sha = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($n))
$keyId = (-join ($sha | ForEach-Object { $_.ToString('x2') })).Substring(0, 16)
Write-Host ''
Write-Host "Key id: $keyId ($Bits bits)"
Write-Host "  public.json  -> FedHealth (start an encrypted run with it)"
Write-Host "  private.json -> each lab's node keys\ folder, then restart the node. Not to FedHealth."
Write-Host "Folder: $OutDir"
