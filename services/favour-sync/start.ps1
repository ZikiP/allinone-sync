$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$env:PORT = if ($env:PORT) { $env:PORT } else { '8789' }
$env:HOST = if ($env:HOST) { $env:HOST } else { '0.0.0.0' }
$env:FAVOUR_SYNC_DIR = if ($env:FAVOUR_SYNC_DIR) { $env:FAVOUR_SYNC_DIR } else { Join-Path $PSScriptRoot 'data' }

$node = if ($env:NODE_EXE) {
    $env:NODE_EXE
} elseif (Test-Path 'C:\nvm4w\nodejs\node.exe') {
    'C:\nvm4w\nodejs\node.exe'
} else {
    'node'
}

& $node (Join-Path $PSScriptRoot 'server.mjs') 2>&1 |
    Out-File -FilePath (Join-Path $PSScriptRoot 'favour-sync.log') -Append -Encoding utf8
