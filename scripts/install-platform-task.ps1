param(
    [string]$TaskName = 'AllInOneSync',
    [int]$Port = 0,
    [switch]$SkipRestart
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host '需要管理员权限：请右键开始菜单的 PowerShell →「以管理员身份运行」，然后执行：' -ForegroundColor Yellow
    Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" -ForegroundColor Gray
    exit 1
}

if (-not $Port) {
    $Port = 8790
    try {
        $cfg = Get-Content (Join-Path $root 'services.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.platform -and $cfg.platform.port) { $Port = [int]$cfg.platform.port }
    } catch { }
}

$startScript = Join-Path $root 'start.ps1'
if (-not (Test-Path $startScript)) {
    Write-Host "找不到启动脚本：$startScript" -ForegroundColor Red
    exit 1
}

$account = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startScript`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$trigger.Delay = 'PT15S'
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType S4U -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal -Force `
    -Description 'AllInOne Sync - 多设备同步服务平台（S4U 开机自启）' | Out-Null
Write-Host "已注册 S4U 开机自启平台任务 $TaskName（无需登录）" -ForegroundColor Green

if (-not $SkipRestart) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listener) {
        & taskkill.exe /PID $listener.OwningProcess /T /F 2>&1 | Out-Null
    }
    Start-Sleep -Seconds 2
    Start-ScheduledTask -TaskName $TaskName
    $healthy = $false
    for ($i = 0; $i -lt 20; $i++) {
        $code = & curl.exe -s --noproxy '*' -o NUL -w '%{http_code}' --max-time 3 "http://127.0.0.1:$Port/api/health" 2>$null
        if ($code -eq '200') { $healthy = $true; break }
        Start-Sleep -Seconds 1
    }
    if ($healthy) {
        Write-Host "平台已启动，健康检查通过 http://127.0.0.1:$Port" -ForegroundColor Green
    } else {
        Write-Host "平台健康检查未通过，请查看 $root\logs\allinone-sync.log 与 $root\logs\platform.boot.log" -ForegroundColor Yellow
    }
}
