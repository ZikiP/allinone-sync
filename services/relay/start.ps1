$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$env:PORT = if ($env:PORT) { $env:PORT } else { '8795' }
$env:HOST = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$env:BASE_PATH = if ($env:BASE_PATH) { $env:BASE_PATH } else { '/relay' }
$env:RELAY_DATA_DIR = if ($env:RELAY_DATA_DIR) { $env:RELAY_DATA_DIR } else { Join-Path $PSScriptRoot 'data' }
$env:RELAY_AUTH = if ($env:RELAY_AUTH) { $env:RELAY_AUTH } else { 'off' }

$node = if ($env:NODE_EXE) {
    $env:NODE_EXE
} elseif (Test-Path 'C:\nvm4w\nodejs\node.exe') {
    'C:\nvm4w\nodejs\node.exe'
} else {
    'node'
}

& $node (Join-Path $PSScriptRoot 'server.mjs') 2>&1 |
    Out-File -FilePath (Join-Path $PSScriptRoot 'relay.log') -Append -Encoding utf8
