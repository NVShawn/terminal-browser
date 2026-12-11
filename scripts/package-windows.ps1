[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Version,
    [Parameter(Mandatory)][string] $ElectronZip,
    [Parameter(Mandatory)][string] $PixelAddon,
    [Parameter(Mandatory)][string] $AgentBrowser,
    [Parameter(Mandatory)][string] $OutDir,
    [string] $Channel = 'dev'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot
$OutDir = [IO.Path]::GetFullPath($OutDir)
$ElectronZip = [IO.Path]::GetFullPath($ElectronZip)
$electronAsset = Split-Path $ElectronZip -Leaf
$electronManifest = Join-Path (Split-Path $ElectronZip) 'SHASUMS256.txt'
$electronHash = Get-Content -LiteralPath $electronManifest | Where-Object { $_.EndsWith("*$electronAsset") -or $_.EndsWith(" $electronAsset") }
if (!$electronHash -or (Get-FileHash -Algorithm SHA256 -LiteralPath $ElectronZip).Hash -ne ($electronHash -split '\s+')[0]) {
    throw 'Patched Electron archive does not match its build checksum'
}
$AgentSha256 = (Get-Content -Raw -LiteralPath "$AgentBrowser.sha256").Trim()
if ($AgentSha256 -notmatch '^[0-9a-fA-F]{64}$' -or (Get-FileHash -Algorithm SHA256 -LiteralPath $AgentBrowser).Hash -ne $AgentSha256) {
    throw 'Expected a checksummed agent-browser executable built by build-agent-browser-windows.ps1'
}
$agent = & ([IO.Path]::GetFullPath($AgentBrowser)) --private-control-version
if ($LASTEXITCODE -ne 0 -or $agent.Trim() -ne 'agent-browser-private-control-v2') {
    throw 'The Windows agent-browser build must support private control'
}
New-Item -ItemType Directory -Force $OutDir | Out-Null
$work = Join-Path $OutDir ('.stage-' + [Guid]::NewGuid().ToString('N'))
$stage = Join-Path $work 'terminal-browser'
try {
    foreach ($dir in @('bin', 'cli', 'browser', 'browser/node_modules/@zenbu-labs/pixel-native-win32-x64', 'agent-browser/bin')) {
        New-Item -ItemType Directory -Force (Join-Path $stage $dir) | Out-Null
    }
    Expand-Archive -LiteralPath $ElectronZip -DestinationPath (Join-Path $stage 'electron')
    $pixel = Join-Path $stage 'electron/pixel.exe'
    $smoke = Join-Path $Root 'pixel/electron/scripts/smoke-offscreen.cjs'
    $result = Start-Process -FilePath $pixel -ArgumentList "`"$smoke`" --addon=`"$([IO.Path]::GetFullPath($PixelAddon))`"" -NoNewWindow -Wait -PassThru
    if ($result.ExitCode -ne 0) { throw "Patched Electron and Pixel smoke test failed: $($result.ExitCode)" }
    $env:NO_COLOR = '1'
    & npx.cmd --yes --package=@electron/fuses@2.1.3 electron-fuses write --app $pixel EnableCookieEncryption=on
    if ($LASTEXITCODE -ne 0) { throw 'Unable to enable Electron cookie encryption' }
    $fuses = & npx.cmd --yes --package=@electron/fuses@2.1.3 electron-fuses read --app $pixel
    if ($LASTEXITCODE -ne 0 -or ($fuses -join "`n") -notmatch 'RunAsNode is Enabled' -or ($fuses -join "`n") -notmatch 'EnableCookieEncryption is Enabled') {
        throw 'Electron launcher and cookie encryption fuses do not match the release configuration'
    }
    foreach ($part in @('cli', 'browser')) {
        $dist = Join-Path $Root "$part/dist"
        if (!(Test-Path -LiteralPath (Join-Path $dist 'main.js') -PathType Leaf)) { throw "Build $part before packaging" }
        Copy-Item -Recurse -LiteralPath $dist -Destination (Join-Path $stage $part)
    }
    Copy-Item -Recurse -LiteralPath (Join-Path $Root 'assets') -Destination $stage
    $skills = Join-Path $Root 'skill/build'
    if (!(Test-Path -LiteralPath (Join-Path $skills 'manifest') -PathType Leaf)) { throw 'Run scripts/generate-skill.sh before packaging' }
    Copy-Item -Recurse -LiteralPath $skills -Destination (Join-Path $stage 'skills')
    $native = Join-Path $stage 'browser/node_modules/@zenbu-labs/pixel-native-win32-x64'
    Copy-Item -LiteralPath $PixelAddon -Destination (Join-Path $native 'pixel.node')
    '{"name":"@zenbu-labs/pixel-native-win32-x64","os":["win32"],"cpu":["x64"],"files":["pixel.node"]}' |
        Set-Content -Encoding ASCII (Join-Path $native 'package.json')
    Copy-Item -LiteralPath $AgentBrowser -Destination (Join-Path $stage 'agent-browser/bin/agent-browser.exe')
    & rustc.exe --edition 2024 -O (Join-Path $PSScriptRoot 'windows-launcher.rs') -o (Join-Path $stage 'bin/terminal-browser.exe')
    if ($LASTEXITCODE -ne 0) { throw 'Windows launcher build failed' }
    $Version | Set-Content -Encoding ASCII (Join-Path $stage 'VERSION')
    $Channel | Set-Content -Encoding ASCII (Join-Path $stage 'CHANNEL')
    $exe = Join-Path $stage 'bin/terminal-browser.exe'
    & $exe --version
    if ($LASTEXITCODE -ne 0) { throw 'Packaged CLI smoke test failed' }
    $asset = 'terminal-browser-win32-x64.zip'
    $zip = Join-Path $OutDir $asset
    Compress-Archive -LiteralPath $stage -DestinationPath $zip -Force
    [ordered]@{
        version = $Version
        channel = $Channel
        platform = 'win32-x64'
        file = $asset
        sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
        size = (Get-Item -LiteralPath $zip).Length
        published = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    } | ConvertTo-Json | Set-Content -Encoding ASCII (Join-Path $OutDir 'manifest-win32-x64.json')
} finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -Recurse -Force -LiteralPath $work }
}
