[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Manifest,
    [Parameter(Mandatory)][string] $Archive,
    [string] $InstallDir = (Join-Path $env:LOCALAPPDATA 'terminal-browser')
)

$ErrorActionPreference = 'Stop'
$meta = Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json
if ($meta.platform -ne 'win32-x64' -or $meta.sha256 -notmatch '^[0-9a-fA-F]{64}$') {
    throw 'Expected a Windows x64 terminal-browser release manifest'
}
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Archive).Hash -ne $meta.sha256) {
    throw 'Archive does not match the release manifest checksum'
}
$InstallDir = [IO.Path]::GetFullPath($InstallDir)
$parent = Split-Path $InstallDir
New-Item -ItemType Directory -Force $parent | Out-Null
$work = Join-Path $parent ('.terminal-browser-' + [Guid]::NewGuid().ToString('N'))
$old = Join-Path $work 'previous'
$staged = Join-Path $work 'terminal-browser'
$keepBackup = $false
try {
    Expand-Archive -LiteralPath $Archive -DestinationPath $work
    $launcher = Join-Path $staged 'bin/terminal-browser.exe'
    $version = (Get-Content -LiteralPath (Join-Path $staged 'VERSION') -Raw).Trim()
    if ($version -ne $meta.version) { throw 'Bundle version does not match the manifest' }
    & $launcher --version
    if ($LASTEXITCODE -ne 0) { throw 'The staged terminal-browser executable failed its version check' }
    if (Test-Path -LiteralPath $InstallDir) { Move-Item -LiteralPath $InstallDir -Destination $old }
    try {
        Move-Item -LiteralPath $staged -Destination $InstallDir
    } catch {
        if (Test-Path -LiteralPath $old) {
            $keepBackup = $true
            Move-Item -LiteralPath $old -Destination $InstallDir
            $keepBackup = $false
        }
        throw
    }
} finally {
    if (!$keepBackup -and (Test-Path -LiteralPath $work)) { Remove-Item -Recurse -Force -LiteralPath $work }
    if ($keepBackup) { Write-Warning "Previous installation retained at $old" }
}
Write-Output (Join-Path $InstallDir 'bin/terminal-browser.exe')
