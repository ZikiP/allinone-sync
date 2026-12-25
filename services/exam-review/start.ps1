$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$env:PORT = if ($env:PORT) { $env:PORT } else { '8793' }
$env:HOST = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$env:BASE_PATH = if ($env:BASE_PATH) { $env:BASE_PATH } else { '/exam' }
$env:EXAM_DATA_DIR = if ($env:EXAM_DATA_DIR) { $env:EXAM_DATA_DIR } else { Join-Path $PSScriptRoot 'data' }

$node = if ($env:NODE_EXE) {
    $env:NODE_EXE
} elseif (Test-Path 'C:\nvm4w\nodejs\node.exe') {
    'C:\nvm4w\nodejs\node.exe'
} else {
    'node'
}

& $node (Join-Path $PSScriptRoot 'server.mjs') 2>&1 |
    Out-File -FilePath (Join-Path $PSScriptRoot 'exam.log') -Append -Encoding utf8
