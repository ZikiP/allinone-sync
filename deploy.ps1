param(
    [int]$Port = 8790,
    [string]$Root = $PSScriptRoot,
    [string]$TaskName = 'AllInOneSync',
    [string]$BackupTaskName = 'AllInOneSyncBackup',
    [switch]$SkipTask,
    [switch]$SkipBackupTask,
    [switch]$SkipTailscale
)

$ErrorActionPreference = 'Continue'

function Step($message) { Write-Host "`n== $message ==" -ForegroundColor Cyan }
function Ok($message) { Write-Host "  [ok] $message" -ForegroundColor Green }
function Warn($message) { Write-Host "  [!] $message" -ForegroundColor Yellow }

Step '准备目录与令牌'
New-Item -ItemType Directory -Force -Path "$Root\data", "$Root\logs" | Out-Null
if (-not (Test-Path "$Root\server.mjs")) { Warn "找不到 $Root\server.mjs"; exit 1 }
if (-not (Test-Path "$Root\services.json")) { Warn '找不到 services.json'; exit 1 }

if (-not (Test-Path "$Root\data\token.txt")) {
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
    Set-Content -Path "$Root\data\token.txt" -Value $token -Encoding ascii -NoNewline
    Ok '已生成平台访问令牌'
} else {
    Ok '沿用现有平台访问令牌'
}
$token = (Get-Content "$Root\data\token.txt" -Raw).Trim()

if (-not $SkipTask) {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($isAdmin) { Step '注册 S4U 开机自启计划任务' } else { Step '注册登录自启计划任务' }
    $account = "$env:USERDOMAIN\$env:USERNAME"
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
        -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Root\start.ps1`""
    if ($isAdmin) {
        $trigger = New-ScheduledTaskTrigger -AtStartup
        $trigger.Delay = 'PT15S'
        $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType S4U -RunLevel Highest
        $taskDesc = 'AllInOne Sync - 多设备同步服务平台（S4U 开机自启）'
    } else {
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
        $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive
        $taskDesc = 'AllInOne Sync - 多设备同步服务平台'
    }
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew
    try {
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
            -Settings $settings -Principal $principal -Force `
            -Description $taskDesc | Out-Null
        if ($isAdmin) { Ok "计划任务 $TaskName 已注册（S4U 开机自启）" } else { Ok "计划任务 $TaskName 已注册（登录自启）" }
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
        $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($listener) {
            try { Stop-Process -Id $listener.OwningProcess -Force -ErrorAction SilentlyContinue } catch { }
            Start-Sleep -Seconds 1
        }
        Start-ScheduledTask -TaskName $TaskName
        Ok '平台已启动'
    } catch {
        Warn "计划任务注册失败：$($_.Exception.Message)"
        Warn "可以先手动运行：powershell -NoProfile -File `"$Root\start.ps1`""
    }
} else {
    Step '启动平台（不注册任务）'
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden `
        -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$Root\start.ps1`""
}

Start-Sleep -Seconds 3
$healthy = $false
for ($i = 0; $i -lt 15; $i++) {
    $code = & curl.exe -s --noproxy '*' -o NUL -w '%{http_code}' --max-time 3 "http://127.0.0.1:$Port/api/health" 2>$null
    if ($code -eq '200') { $healthy = $true; break }
    Start-Sleep -Seconds 1
}
if ($healthy) { Ok "本机健康检查通过 http://127.0.0.1:$Port" } else { Warn "健康检查未通过，查看 $Root\logs\allinone-sync.log 与 $Root\logs\platform.boot.log" }

if (-not $SkipBackupTask) {
    Step '注册每日云备份计划任务'
    $backupTime = '03:30'
    try {
        $cfg = Get-Content (Join-Path $Root 'services.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.backup -and $cfg.backup.scheduleTime) { $backupTime = [string]$cfg.backup.scheduleTime }
    } catch { }
    $backupScript = Join-Path $Root 'scripts\backup.ps1'
    if (-not (Test-Path $backupScript)) {
        Warn "找不到 $backupScript，跳过备份任务"
    } else {
        $bAction = New-ScheduledTaskAction -Execute 'powershell.exe' `
            -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$backupScript`""
        $bTrigger = New-ScheduledTaskTrigger -Daily -At $backupTime
        $bSettings = New-ScheduledTaskSettingsSet `
            -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries `
            -StartWhenAvailable `
            -ExecutionTimeLimit (New-TimeSpan -Hours 1) `
            -MultipleInstances IgnoreNew
        if ($isAdmin) {
            $bPrincipal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Highest
        } else {
            $bPrincipal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive
        }
        try {
            Register-ScheduledTask -TaskName $BackupTaskName -Action $bAction -Trigger $bTrigger `
                -Settings $bSettings -Principal $bPrincipal -Force `
                -Description 'AllInOne Sync - 每日云备份' | Out-Null
            if ($isAdmin) { Ok "备份计划任务 $BackupTaskName 已注册（每天 $backupTime，S4U 无人值守）" } else { Ok "备份计划任务 $BackupTaskName 已注册（每天 $backupTime）" }
        } catch {
            Warn "备份计划任务注册失败：$($_.Exception.Message)"
        }
    }
}

$publicUrl = ''
if (-not $SkipTailscale) {
    Step '配置 Tailscale Serve'
    if (-not (Get-Command tailscale -ErrorAction SilentlyContinue)) {
        Warn '未找到 tailscale，跳过'
    } else {
        & tailscale serve --bg --yes --set-path /sync $Port 2>&1 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
        & tailscale serve --bg --yes --set-path /zeno-sync 8794 2>&1 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
        & tailscale serve --bg --yes --set-path /relay 8795 2>&1 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
        $status = (& tailscale serve status 2>&1) -join "`n"
        if ($status -match 'https://([A-Za-z0-9._-]+\.ts\.net)') {
            $tsHost = $Matches[1]
            $publicUrl = "https://$tsHost/sync/"
            Ok "平台地址：$publicUrl"
            $code = & curl.exe -s --noproxy '*' -o NUL -w '%{http_code}' --max-time 15 "$publicUrl" 2>$null
            if ($code -eq '200') { Ok 'HTTPS 直连验证通过' } else { Warn "HTTPS 直连返回 $code（证书/代理问题）" }
        } else {
            Warn '没解析到 ts.net 地址，检查 tailscale serve status'
        }
        Write-Host $status -ForegroundColor DarkGray
    }
}

Write-Host ''
Write-Host '────────────────────────────────────────' -ForegroundColor DarkGray
Write-Host ' AllInOne Sync 平台' -ForegroundColor White
Write-Host "   本机地址   http://127.0.0.1:$Port" -ForegroundColor Gray
Write-Host "   远程地址   $publicUrl" -ForegroundColor Gray
Write-Host "   平台令牌   $token" -ForegroundColor Gray
Write-Host '────────────────────────────────────────' -ForegroundColor DarkGray
Write-Host ' 三个 sync 服务由平台统一拉起、探活、记录日志。' -ForegroundColor Gray
Write-Host ' 在 Ops 面板中把本平台作为服务接入后即可统一启停与看日志。' -ForegroundColor Gray
Write-Host " 平台日志：$Root\logs\allinone-sync.log" -ForegroundColor DarkGray
Write-Host " 服务日志：$Root\logs\<服务id>.log" -ForegroundColor DarkGray
Write-Host " 备份日志：$Root\logs\backup.log" -ForegroundColor DarkGray
Write-Host " 手动备份：node scripts\backup.mjs   恢复：node scripts\restore.mjs --list" -ForegroundColor DarkGray
