$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$node = if ($env:NODE_EXE) {
    $env:NODE_EXE
} elseif (Test-Path 'C:\nvm4w\nodejs\node.exe') {
    'C:\nvm4w\nodejs\node.exe'
} else {
    'node'
}

$env:ALLINONE_ROOT = $root
$env:ALLINONE_CONFIG = Join-Path $root 'services.json'
$env:ALLINONE_LOCAL_CONFIG = Join-Path $root 'services.local.json'

& $node (Join-Path $PSScriptRoot 'backup.mjs')
exit $LASTEXITCODE
