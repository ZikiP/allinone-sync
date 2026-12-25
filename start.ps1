$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'logs') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'data') | Out-Null

$env:PORT = if ($env:PORT) { $env:PORT } else { '8790' }
$env:HOST = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$env:ALLINONE_CONFIG = Join-Path $PSScriptRoot 'services.json'
$env:ALLINONE_LOCAL_CONFIG = Join-Path $PSScriptRoot 'services.local.json'

$node = if ($env:NODE_EXE) {
    $env:NODE_EXE
} elseif (Test-Path 'C:\nvm4w\nodejs\node.exe') {
    'C:\nvm4w\nodejs\node.exe'
} else {
    'node'
}

& $node (Join-Path $PSScriptRoot 'server.mjs') 2>&1 |
    Out-File -FilePath (Join-Path $PSScriptRoot 'logs\platform.boot.log') -Append -Encoding utf8
