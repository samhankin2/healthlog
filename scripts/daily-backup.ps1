# Copies the box's newest database snapshot to this PC once a day.
#
#   powershell -ExecutionPolicy Bypass -File scripts\daily-backup.ps1           set it up (or update it)
#   powershell -ExecutionPolicy Bypass -File scripts\daily-backup.ps1 -Remove   stop it
#
# It is a normal Task Scheduler task for the signed-in user ("HealthLog daily
# backup") that runs `scripts/hl backup daily`. If the PC was off at noon it runs
# when it is next on. Copies and log.txt are in data\backups\daily\ (30 kept).
# `scripts/hl status` warns when there is no copy from the last three days.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$name = 'HealthLog daily backup'

if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  "Removed: $name"
  exit
}

$bash = Join-Path $env:ProgramFiles 'Git\bin\bash.exe'
if (-not (Test-Path $bash)) { throw "Git Bash not found at $bash" }
$root = (Split-Path $PSScriptRoot -Parent) -replace '\\', '/'
$run = "cd '$root' && mkdir -p data/backups/daily && scripts/hl backup daily >> data/backups/daily/log.txt 2>&1"

# conhost --headless: no window flashes up.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$bash`" -lc `"$run`""
$trigger = New-ScheduledTaskTrigger -Daily -At '12:00'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RunOnlyIfNetworkAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 30) -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Description 'scripts/hl backup daily' -Force | Out-Null
"Set up: $name, every day at 12:00"
