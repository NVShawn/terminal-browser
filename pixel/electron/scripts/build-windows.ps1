# Use VS C++ Build Tools with ATL/MFC and the SDK pinned by Chromium.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string] $Version,
    [Parameter(Mandatory)][string] $WorkDir,
    [Parameter(Mandatory)][string] $OutDir,
    [ValidateRange(1, 64)][int] $Jobs = 8,
    [switch] $SyncOnly,
    [switch] $SkipSync,
    [switch] $Resume
)

if ($Resume -and $SyncOnly) { throw "Resume and SyncOnly cannot be combined." }

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Invoke-Tool([string] $File, [string[]] $Arguments) {
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$File exited with status $LASTEXITCODE" }
}

$WorkDir = [IO.Path]::GetFullPath($WorkDir)
$OutDir = [IO.Path]::GetFullPath($OutDir)
$patches = Join-Path (Split-Path $PSScriptRoot) 'patches'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 Microsoft.VisualStudio.Component.VC.ATLMFC -property installationPath
if (!$vs) { throw 'Install Visual Studio C++ Build Tools with ATL/MFC and the SDK pinned by Chromium.' }
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
$env:GYP_MSVS_VERSION = '2022'
$env:vs2022_install = $vs
$env:GIT_CONFIG_COUNT = '2'
$env:GIT_CONFIG_KEY_0 = 'core.longpaths'
$env:GIT_CONFIG_VALUE_0 = 'true'
$env:GIT_CONFIG_KEY_1 = 'core.autocrlf'
$env:GIT_CONFIG_VALUE_1 = 'false'
$depot = Join-Path $WorkDir 'depot_tools'
$checkout = Join-Path $WorkDir 'electron'
New-Item -ItemType Directory -Force $WorkDir, $checkout, $OutDir | Out-Null
if (!(Test-Path (Join-Path $depot '.git'))) {
    Invoke-Tool git.exe @('clone', '--depth', '1', 'https://chromium.googlesource.com/chromium/tools/depot_tools.git', $depot)
}
$env:PATH = "$depot;$env:PATH"
$gclient = Join-Path $depot 'gclient.bat'
Push-Location $checkout
try {
    $build = 'out/win32-x64'
    if ($Resume) {
        Set-Location (Join-Path $checkout 'src')
        $argsFile = Join-Path $build 'args.gn'
        if (!(Test-Path (Join-Path $build 'build.ninja')) -or !(Test-Path (Join-Path $OutDir 'electron.d.ts')) -or
            !(Select-String -Quiet -SimpleMatch -Pattern "override_electron_version=`"$Version`"" -LiteralPath $argsFile)) {
            throw 'Cannot resume: the prepared Windows build or matching version is missing.'
        }
    } else {
        if (!(Test-Path '.gclient')) {
            Invoke-Tool $gclient @('config', '--name', 'src/electron', '--unmanaged', 'https://github.com/electron/electron')
        }
        if (!$SkipSync) {
            Write-Host "== gclient sync v$Version =="
            Invoke-Tool $gclient @('sync', '--force', '--with_branch_heads', '--with_tags', '--no-history', "-j$Jobs", '--revision', "src/electron@v$Version")
        }
        if ($SyncOnly) { return }

        Push-Location (Join-Path $checkout 'src\electron')
        try {
            Invoke-Tool git.exe @('restore', '--source=HEAD', '--worktree', '--', '.')
            foreach ($patch in (Get-ChildItem -LiteralPath $patches -Filter '*.patch' | Sort-Object Name)) {
                $normalized = Join-Path $WorkDir $patch.Name
                $contents = [IO.File]::ReadAllText($patch.FullName).Replace("`r`n", "`n")
                foreach ($added in [regex]::Matches($contents, '(?m)^--- /dev/null\n\+\+\+ b/([^\n]+)$')) {
                    Invoke-Tool git.exe @('clean', '-f', '--', $added.Groups[1].Value)
                }
                [IO.File]::WriteAllText($normalized, $contents)
                try { Invoke-Tool git.exe @('apply', '--ignore-space-change', $normalized) }
                finally { Remove-Item -LiteralPath $normalized }
            }
            foreach ($patch in (git.exe ls-files --others --exclude-standard -- patches/chromium)) {
                if ($patch.EndsWith('.patch')) {
                    $ErrorActionPreference = 'Continue'
                    try { git.exe -C .. apply --reverse --check --ignore-space-change "electron/$patch" 2>$null }
                    finally { $ErrorActionPreference = 'Stop' }
                    if ($LASTEXITCODE -ne 0) { Invoke-Tool git.exe @('-C', '..', 'apply', '--ignore-space-change', "electron/$patch") }
                }
            }
            Invoke-Tool node.exe @('script/create-api-json.mjs')
            Invoke-Tool '.\node_modules\.bin\electron-typescript-definitions.cmd' @('--api=electron-api.json', '--outDir=.')
            Copy-Item electron.d.ts $OutDir -Force
            Invoke-Tool git.exe @('pack-refs', '--all')
        } finally { Pop-Location }

        Set-Location (Join-Path $checkout 'src')
        if (!(Test-Path 'electron\.git\packed-refs')) {
            New-Item -ItemType File 'electron\.git\packed-refs' | Out-Null
        }
        $argsFile = Join-Path $build 'args.gn'
        New-Item -ItemType Directory -Force $build | Out-Null
        @(
            'import("//electron/build/args/release.gn")'
            'use_remoteexec=false'
            "override_electron_version=`"$Version`""
            'symbol_level=0'
            'target_cpu="x64"'
        ) | Set-Content -Encoding ASCII -LiteralPath $argsFile
        Write-Host '== gn gen =='
        Invoke-Tool '.\buildtools\win\gn.exe' @('gen', $build)
    }
    Write-Host '== ninja =='
    Invoke-Tool '.\third_party\ninja\ninja.exe' @('-C', $build, '-j', "$Jobs", 'electron', 'electron:electron_dist_zip')
    $stage = Join-Path $WorkDir ('stage-' + [Guid]::NewGuid().ToString('N'))
    $asset = "electron-v$Version-win32-x64.zip"
    $zip = Join-Path $OutDir $asset
    try {
        Expand-Archive -LiteralPath (Join-Path $build 'dist.zip') -DestinationPath $stage
        Rename-Item -LiteralPath (Join-Path $stage 'electron.exe') -NewName 'pixel.exe'
        $pixel = Join-Path $stage 'pixel.exe'
        $smoke = Join-Path $PSScriptRoot 'smoke-offscreen.cjs'
        $result = Start-Process -FilePath $pixel -ArgumentList "`"$smoke`"" -NoNewWindow -Wait -PassThru
        if ($result.ExitCode -ne 0) { throw "Windows offscreen smoke test failed: $($result.ExitCode)" }
        Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -Force
    } finally {
        if (Test-Path -LiteralPath $stage) { Remove-Item -Recurse -Force -LiteralPath $stage }
    }
    @($asset, 'electron.d.ts') | ForEach-Object {
        $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $OutDir $_)).Hash.ToLowerInvariant()
        "$hash *$_"
    } | Set-Content -Encoding ASCII (Join-Path $OutDir 'SHASUMS256.txt')
} finally { Pop-Location }
