param([string]$Root='C:\longtu-commandcode', [string]$BotRoot='C:\longtu-qq-bot')
$ErrorActionPreference='Stop'
$name='LongtuCmd'
$taskName='Longtu-CommandCode'
$node=Join-Path $env:ProgramFiles 'nodejs\node.exe'
if(!(Test-Path "$Root\app\server.mjs") -or !(Test-Path "$Root\cli\node_modules\command-code\dist\index.mjs")){throw 'Install adapter files and pinned CLI first'}
Add-Type -AssemblyName System.Security
$passwordFile="$Root\admin\task-password.machine-dpapi"
$existing=Get-LocalUser -Name $name -ErrorAction SilentlyContinue
if(!$existing -or !(Test-Path $passwordFile)) {
 if($existing -and $existing.Description -ne 'Isolated Command Code text adapter'){throw 'Existing account is not managed by this installer'}
 $bytes=New-Object byte[] 32
 [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
 $plain=[Convert]::ToBase64String($bytes)+'aA1!'
 $secure=ConvertTo-SecureString $plain -AsPlainText -Force
 if($existing){Set-LocalUser -Name $name -Password $secure}
 else {New-LocalUser -Name $name -Password $secure -AccountNeverExpires -PasswordNeverExpires -UserMayNotChangePassword -Description 'Isolated Command Code text adapter'|Out-Null}
 # Machine-scoped DPAPI survives separate public-key SSH logons; the encrypted
 # blob is accessible only to Administrators and SYSTEM through the ACL below.
 New-Item -ItemType Directory "$Root\admin" -Force|Out-Null
 $encrypted=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($plain),$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)
 [IO.File]::WriteAllBytes($passwordFile,$encrypted)
} else {
 $decrypted=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($passwordFile),$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)
 $plain=[Text.Encoding]::UTF8.GetString($decrypted)
 $secure=ConvertTo-SecureString $plain -AsPlainText -Force
}
$sid=(Get-LocalUser -Name $name).SID.Value
$users=Get-LocalGroup -SID 'S-1-5-32-545'
if(!(Get-LocalGroupMember -Group $users.Name|Where-Object{$_.SID.Value -eq $sid})) {
 Add-LocalGroupMember -Group $users.Name -Member $name
}
& (Join-Path $PSScriptRoot 'grant-commandcode-batch-logon.ps1') -AccountName $name -Root $Root
if(!$?){throw 'Batch logon setup failed'}
foreach($folder in @('config','data','work','logs')){New-Item -ItemType Directory "$Root\$folder" -Force|Out-Null}
# Preserve existing ACL entries outside this new adapter. Only add an explicit
# deny for the new service account on production data roots.
foreach($protected in @($BotRoot,'C:\AstrBot','C:\NapCatSetup','C:\migration-backup','C:\sqlite-restore-temp')) {
 if(Test-Path $protected){
  $alreadyDenied=(Get-Acl $protected).Access|Where-Object{
   $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid -and $_.AccessControlType -eq 'Deny' -and $_.FileSystemRights -eq 'FullControl'
  }
  if($alreadyDenied){continue}
  & icacls.exe $protected /deny "*$($sid):(OI)(CI)(F)"|Out-Null
  if($LASTEXITCODE -ne 0){throw 'Could not isolate production root'}
 }
}
& icacls.exe $Root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "*$($sid):(OI)(CI)(RX)"|Out-Null
if($LASTEXITCODE -ne 0){throw 'Adapter ACL failed'}
& icacls.exe "$Root\admin" /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)'|Out-Null
if($LASTEXITCODE -ne 0){throw 'Admin ACL failed'}
foreach($folder in @('data','logs')) {
 & icacls.exe "$Root\$folder" /grant:r "*$($sid):(OI)(CI)(M)"|Out-Null
 if($LASTEXITCODE -ne 0){throw 'Data ACL failed'}
}
$utf8=[Text.UTF8Encoding]::new($false)
$settingsPath="$Root\config\adapter.json"
if(!(Test-Path $settingsPath)) {
 function New-Token { $bytes=New-Object byte[] 32;[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes);return [Convert]::ToBase64String($bytes) }
 $settings=@{port=8795;token=(New-Token);evalToken=(New-Token);maxRequests=0;timeoutMs=45000;
  cliEntry="$Root\cli\node_modules\command-code\dist\index.mjs";workDir="$Root\work";ledger="$Root\data\usage.jsonl";
  credentialFile="$Root\config\commandcode.key";evalCredentialFile="$Root\config\commandcode-eval.key"}
 [IO.File]::WriteAllText($settingsPath,($settings|ConvertTo-Json),$utf8)
 foreach($file in @($settings.credentialFile,$settings.evalCredentialFile)){[IO.File]::WriteAllText($file,'',$utf8)}
}
$settings=Get-Content $settingsPath -Raw|ConvertFrom-Json
New-Item -ItemType Directory "$Root\work\.commandcode" -Force|Out-Null
$rules=@{permissions=@{deny=@('*');allow=@();defaultMode='dont-ask';disableBypass=$true};disableSkillShellExecution=$true;disableScratchpad=$true;subagentMaxTurns=1;mods=@{disableAll=$true};mcp=@{servers=@()};hooks=@{}}
[IO.File]::WriteAllText("$Root\work\.commandcode\settings.json",($rules|ConvertTo-Json -Depth 6),$utf8)
# The launcher runs as LongtuCmd and writes global deny rules into that user's
# actual Windows profile. It never loads the bot's .env or Administrator login.
$launcher=@'
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$userSettings=Join-Path $env:USERPROFILE '.commandcode'
New-Item -ItemType Directory $userSettings -Force|Out-Null
Copy-Item "$root\work\.commandcode\settings.json" "$userSettings\settings.json" -Force
$node=Join-Path $env:ProgramFiles 'nodejs\node.exe'
$out="$root\logs\adapter.out.log";$err="$root\logs\adapter.err.log"
$child=Start-Process -FilePath $node -ArgumentList @(('"'+$root+'\app\server.mjs"'),('"'+$root+'\config\adapter.json"')) -WorkingDirectory "$root\work" -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
$null=$child.Handle;$child.WaitForExit();exit $child.ExitCode
'@
[IO.File]::WriteAllText("$Root\app\start.ps1",$launcher,$utf8)
$action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -File `"$Root\app\start.ps1`"" -WorkingDirectory "$Root\work"
$trigger=New-ScheduledTaskTrigger -AtStartup
$taskSettings=New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $taskSettings -User "$env:COMPUTERNAME\$name" -Password $plain -RunLevel Limited -Force|Out-Null
$plain=$null;$secure=$null
# Separate local evaluation credentials; no upstream key is stored yet.
$evaluation=@("LLM_EVAL_API_KEY=$($settings.evalToken)",'LLM_EVAL_BASE_URL=http://127.0.0.1:8795/v1','LLM_EVAL_MODEL=commandcode-cli/deepseek-v4.1-flash','LLM_EVAL_MAX_REQUESTS=3') -join "`r`n"
[IO.File]::WriteAllText("$Root\admin\evaluation.env",$evaluation+"`r`n",$utf8)
Start-ScheduledTask -TaskName $taskName
Write-Output 'ADAPTER_INSTALLED loopback=8795 account=LongtuCmd paid_requests=disabled'
