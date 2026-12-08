param([string]$AccountName='LongtuCmd',[string]$Root='C:\longtu-commandcode')
$ErrorActionPreference='Stop'
$sid='*'+(Get-LocalUser -Name $AccountName).SID.Value
$stamp=Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$before="$Root\admin\rights-before-$stamp.inf"
$after="$Root\admin\rights-after-$stamp.inf"
secedit.exe /export /areas USER_RIGHTS /cfg $before /quiet|Out-Null
if($LASTEXITCODE -ne 0){throw 'Cannot inspect batch-logon policy'}
function Rights($file) {
 $result=@{}
 foreach($line in Get-Content $file) {
  if($line -match '^(Se\w+)\s*=\s*(.*)$'){$result[$Matches[1]]=$Matches[2].Trim()}
 }
 return $result
}
function PrincipalSids($values) {
 foreach($value in @($values -split ','|Where-Object{$_})) {
  $entry=$value.Trim().TrimStart('*')
  if($entry -match '^S-1-'){ $entry }
  else { ([Security.Principal.NTAccount]::new($entry)).Translate([Security.Principal.SecurityIdentifier]).Value }
 }
}
$old=Rights $before
$denied=@(PrincipalSids $old['SeDenyBatchLogonRight'])
if($denied -contains $sid.TrimStart('*')){throw 'Account is explicitly denied batch logon; policy was not changed'}
$allowed=@($old['SeBatchLogonRight'] -split ','|Where-Object{$_})
if(@(PrincipalSids $old['SeBatchLogonRight']) -contains $sid.TrimStart('*')){Write-Output 'BATCH_LOGON_ALREADY_GRANTED';return}
$principals=(@($allowed)+$sid)-join ','
$template=@('[Unicode]','Unicode=yes','[Version]','signature="$CHICAGO$"','Revision=1','[Privilege Rights]',"SeBatchLogonRight = $principals")-join "`r`n"
$config="$Root\admin\batch-logon-$stamp.inf"
[IO.File]::WriteAllText($config,$template+"`r`n",[Text.Encoding]::Unicode)
secedit.exe /configure /db "$Root\admin\batch-logon-$stamp.sdb" /cfg $config /areas USER_RIGHTS /quiet|Out-Null
if($LASTEXITCODE -ne 0){throw 'Cannot grant batch logon'}
secedit.exe /export /areas USER_RIGHTS /cfg $after /quiet|Out-Null
if($LASTEXITCODE -ne 0){throw 'Cannot verify batch logon'}
$new=Rights $after
foreach($key in $old.Keys) {
 if($key -ne 'SeBatchLogonRight' -and $old[$key] -ne $new[$key]){throw "Unrelated policy changed: $key"}
}
foreach($principal in @(PrincipalSids $principals)) {
 if(@(PrincipalSids $new['SeBatchLogonRight']) -notcontains $principal){throw 'Batch logon verification failed'}
}
Write-Output 'BATCH_LOGON_GRANTED only=LongtuCmd other_rights=preserved'
