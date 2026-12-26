param(
    [string]$TaskName = 'AllInOneSyncBackup',
    [string]$BackupTime = '',
    [switch]$RunNow
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host '需要管理员权限：请右键开始菜单的 PowerShell →「以管理员身份运行」，然后执行：' -ForegroundColor Yellow
    Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" -ForegroundColor Gray
    exit 1
}

if (-not $BackupTime) {
    $BackupTime = '03:30'
    try {
        $cfg = Get-Content (Join-Path $root 'services.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.backup -and $cfg.backup.scheduleTime) { $BackupTime = [string]$cfg.backup.scheduleTime }
    } catch { }
}

$backupScript = Join-Path $root 'scripts\backup.ps1'
if (-not (Test-Path $backupScript)) {
    Write-Host "找不到备份脚本：$backupScript" -ForegroundColor Red
    exit 1
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$backupScript`""
$trigger = New-ScheduledTaskTrigger -Daily -At $BackupTime
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Hours 1) `
    -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal -Force `
    -Description 'AllInOne Sync - 每日云备份（S4U 无人值守）' | Out-Null

Write-Host "已注册 S4U 无人值守备份任务 $TaskName（每天 $BackupTime，无需保持登录）" -ForegroundColor Green

if ($RunNow) {
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 5
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Host "当前状态：$($task.State) · 上次结果：$($info.LastTaskResult)"
}
