param([string]$ProjectRoot = 'C:\longtu-qq-bot',
      [string]$Python = 'C:\AstrBot\.venv\Scripts\python.exe')
$ErrorActionPreference = 'Stop'
$script = Join-Path $ProjectRoot 'scripts\windows\monitor-runtime.py'
if (!(Test-Path $script) -or !(Test-Path $Python)) { throw 'Monitor or AstrBot Python missing' }
& $Python -c 'import psutil, aiohttp'
if ($LASTEXITCODE -ne 0) { throw 'Use AstrBot Python with its existing dependencies' }
$action = New-ScheduledTaskAction -Execute $Python -Argument ('-X utf8 "' + $script + '" --root "' + $ProjectRoot + '"') -WorkingDirectory $ProjectRoot
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
# This independent read-only recorder never stops/restarts QQ or bot services.
Register-ScheduledTask -TaskName 'Longtu-RuntimeMonitor' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName 'Longtu-RuntimeMonitor'
Get-ScheduledTask -TaskName 'Longtu-RuntimeMonitor' | Select-Object TaskName, State
