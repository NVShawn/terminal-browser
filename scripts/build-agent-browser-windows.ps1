[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $SourceDir,
    [Parameter(Mandatory)][string] $OutDir,
    [ValidateRange(1, 64)][int] $Jobs = 4,
    [switch] $DebugBuild
)

$ErrorActionPreference = 'Stop'
$SourceDir = [IO.Path]::GetFullPath($SourceDir)
$OutDir = [IO.Path]::GetFullPath($OutDir)
$ref = 'v0.38.1'
$pinned = 'aff6125c023b810ea3f2e5deec5379e9a4270bdc'
if (!(Test-Path -LiteralPath (Join-Path $SourceDir '.git'))) {
    git.exe -c core.autocrlf=false clone --depth 1 --branch $ref https://github.com/vercel-labs/agent-browser.git $SourceDir
    if ($LASTEXITCODE -ne 0) { throw 'agent-browser checkout failed' }
}
$actual = git.exe -C $SourceDir rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $actual -ne $pinned) { throw 'agent-browser checkout does not match the release pin' }
$patch = Join-Path $PSScriptRoot 'patches/agent-browser-windows-control.patch'
$ErrorActionPreference = 'Continue'
try { git.exe -C $SourceDir apply --reverse --check --ignore-space-change $patch 2>$null }
finally { $ErrorActionPreference = 'Stop' }
if ($LASTEXITCODE -ne 0) {
    git.exe -C $SourceDir apply --ignore-space-change $patch
    if ($LASTEXITCODE -ne 0) { throw 'agent-browser private control patch did not apply' }
}
$profile = if ($DebugBuild) { 'debug' } else { 'release' }
$arguments = @('build', '--locked', '-j', "$Jobs")
if (!$DebugBuild) { $arguments += '--release' }
Push-Location (Join-Path $SourceDir 'cli')
try {
    & cargo.exe @arguments
    if ($LASTEXITCODE -ne 0) { throw 'agent-browser build failed' }
    $built = Join-Path 'target' "$profile/agent-browser.exe"
    $version = & $built --private-control-version
    if ($LASTEXITCODE -ne 0 -or $version.Trim() -ne 'agent-browser-private-control-v2') {
        throw 'Built agent-browser executable does not support private Windows IPC'
    }
    New-Item -ItemType Directory -Force $OutDir | Out-Null
    $out = Join-Path $OutDir 'agent-browser.exe'
    Copy-Item -LiteralPath $built -Destination $out -Force
    (Get-FileHash -Algorithm SHA256 -LiteralPath $out).Hash.ToLowerInvariant() |
        Set-Content -Encoding ASCII (Join-Path $OutDir 'agent-browser.exe.sha256')
} finally { Pop-Location }
