param([string]$Root='C:\longtu-commandcode', [string]$BotRoot='C:\longtu-qq-bot')
$ErrorActionPreference='Stop'
$taskName='Longtu-CommandCode-HTTP'
$name='LongtuCmd'
if(!(Test-Path "$Root\http\app\server.mjs")){throw 'Stage HTTP adapter files first'}
if(!(Get-LocalUser $name -ErrorAction SilentlyContinue) -or !(Test-Path "$Root\admin\task-password.machine-dpapi")){throw 'The isolated service account must already be provisioned'}
foreach($folder in @('config','data','work','logs','admin')){if(!(Test-Path "$Root\$folder")){throw 'Existing isolated adapter layout required'}}
$utf8=[Text.UTF8Encoding]::new($false)
$settingsPath="$Root\config\http-adapter.json"
if(!(Test-Path $settingsPath)) {
 function New-Token { $bytes=New-Object byte[] 32;[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes);return [Convert]::ToBase64String($bytes) }
 $settings=@{port=8796;token=(New-Token);evalToken=(New-Token);maxRequests=0;productionMaxRequestsPerDay=0;maxInflight=2;timeoutMs=25000;idleMs=12000;
  workDir="$Root\work";ledger="$Root\data\http-usage.jsonl";
  credentialFile="$Root\config\commandcode-http.key";evalCredentialFile="$Root\config\commandcode-eval.key"}
 [IO.File]::WriteAllText($settingsPath,($settings|ConvertTo-Json),$utf8)
 if(!(Test-Path $settings.credentialFile)){[IO.File]::WriteAllText($settings.credentialFile,'',$utf8)}
}
$settings=Get-Content $settingsPath -Raw|ConvertFrom-Json
$launcher=@'
$ErrorActionPreference='Stop'
$root=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$node=Join-Path $env:ProgramFiles 'nodejs\node.exe'
$child=Start-Process -FilePath $node -ArgumentList @(('"'+$root+'\http\app\server.mjs"'),('"'+$root+'\config\http-adapter.json"')) -WorkingDirectory "$root\work" -NoNewWindow -PassThru -RedirectStandardOutput "$root\logs\http-adapter.out.log" -RedirectStandardError "$root\logs\http-adapter.err.log"
$null=$child.Handle;$child.WaitForExit();exit $child.ExitCode
'@
[IO.File]::WriteAllText("$Root\http\app\start.ps1",$launcher,$utf8)
Add-Type -AssemblyName System.Security
$decrypted=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes("$Root\admin\task-password.machine-dpapi"),$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)
$plain=[Text.Encoding]::UTF8.GetString($decrypted)
$action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -File `"$Root\http\app\start.ps1`"" -WorkingDirectory "$Root\work"
$trigger=New-ScheduledTaskTrigger -AtStartup
$taskSettings=New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $taskSettings -User "$env:COMPUTERNAME\$name" -Password $plain -RunLevel Limited -Force|Out-Null
$plain=$null;$decrypted=$null
$evaluation=@("LLM_EVAL_API_KEY=$($settings.evalToken)",'LLM_EVAL_BASE_URL=http://127.0.0.1:8796/v1','LLM_EVAL_MODEL=commandcode-http/deepseek-v4.1-flash','LLM_EVAL_MAX_REQUESTS=3') -join "`r`n"
[IO.File]::WriteAllText("$Root\admin\http-evaluation.env",$evaluation+"`r`n",$utf8)
Start-ScheduledTask -TaskName $taskName
Write-Output 'HTTP_ADAPTER_INSTALLED loopback=8796 account=LongtuCmd initial_request_cap=0'
