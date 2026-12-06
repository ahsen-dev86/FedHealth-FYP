<#
.SYNOPSIS
  Download the newest FedHealth database backup from the Oracle server to this
  laptop, so a copy survives even if Oracle reclaims the server.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\pull-server-backup.ps1            # pull now
  powershell -ExecutionPolicy Bypass -File tools\pull-server-backup.ps1 -Install   # also run daily + at sign-in
  powershell -ExecutionPolicy Bypass -File tools\pull-server-backup.ps1 -Uninstall

  The server makes a backup every day at 02:00 Pakistan time
  (deploy/oracle/install-backups.sh). This copies the newest one into
  run-results\db-backups\server\ (git-ignored), skips it if already here, and
  keeps the newest 30. The scheduled task runs daily at 10:00 and at sign-in;
  if the laptop was off, the next run catches up.

  Restore onto a new server: copy the file to /tmp/fedhealth.dump there and run
  deploy/oracle/setup.sh (see the header of that script).
#>
param([switch]$Install, [switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Server = 'ubuntu@130.210.106.228'
$Key = Join-Path $env:USERPROFILE '.ssh\fedhealth_oracle'
$Dest = Join-Path $Root 'run-results\db-backups\server'
$Log = Join-Path $Dest 'pull.log'
$TaskName = 'FedHealth server backup pull'

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Removed scheduled task '$TaskName'."
  return
}
if ($Install) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $triggers = @((New-ScheduledTaskTrigger -Daily -At 10am), (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME))
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings `
    -Description 'Copies the newest FedHealth database backup from the Oracle server (tools\pull-server-backup.ps1).' -Force | Out-Null
  Write-Host "Scheduled task '$TaskName' installed (daily 10:00 and at sign-in)."
}

New-Item -ItemType Directory -Force $Dest | Out-Null
function Write-Log([string]$Text) { "$(Get-Date -Format 's')  $Text" | Add-Content -Encoding utf8 $Log; Write-Host $Text }

$ssh = @('-i', $Key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20')
$name = (& ssh @ssh $Server 'readlink /var/backups/fedhealth/latest.dump' 2>$null | Out-String).Trim()
if ($LASTEXITCODE -or $name -notmatch '^fedhealth-\d{8}-\d{4}\.dump$') {
  Write-Log "FAILED: server not reachable or no backup found ($name)"
  exit 1
}
$target = Join-Path $Dest $name
if (Test-Path $target) { Write-Log "already have $name"; return }

& scp @ssh "${Server}:/var/backups/fedhealth/$name" "$target.part" 2>$null
if ($LASTEXITCODE -or -not (Test-Path "$target.part") -or (Get-Item "$target.part").Length -lt 1024) {
  Remove-Item "$target.part" -ErrorAction SilentlyContinue
  Write-Log "FAILED: could not copy $name"
  exit 1
}
Move-Item "$target.part" $target
Get-ChildItem $Dest -Filter 'fedhealth-*.dump' | Sort-Object Name -Descending | Select-Object -Skip 30 | Remove-Item
Write-Log ("pulled {0} ({1:N0} KB)" -f $name, ((Get-Item $target).Length / 1KB))
