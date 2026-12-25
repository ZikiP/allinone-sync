$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$env:PORT = if ($env:PORT) { $env:PORT } else { '8794' }
$env:HOST = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$env:ZENO_SYNC_DIR = if ($env:ZENO_SYNC_DIR) { $env:ZENO_SYNC_DIR } else { Join-Path $PSScriptRoot 'data' }
if (-not $env:DB_PATH) { $env:DB_PATH = Join-Path $env:ZENO_SYNC_DIR 'zeno.db' }

$node = if ($env:NODE_EXE) {
    $env:NODE_EXE
} elseif (Test-Path 'C:\nvm4w\nodejs\node.exe') {
    'C:\nvm4w\nodejs\node.exe'
} else {
    'node'
}

& $node (Join-Path $PSScriptRoot 'server.mjs') 2>&1 |
    Out-File -FilePath (Join-Path $PSScriptRoot 'zeno-sync.log') -Append -Encoding utf8
