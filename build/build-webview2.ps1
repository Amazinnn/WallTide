param(
    [Parameter(Mandatory = $true)][string]$MakeNsis,
    [Parameter(Mandatory = $true)][string]$NodeLicense,
    [string]$OfflineWebViewInstaller,
    [string]$OfflineDesktopInstaller,
    [switch]$LegacyUpgrade
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$offline = [bool]($OfflineWebViewInstaller -or $OfflineDesktopInstaller)
if ($offline -and (!$OfflineWebViewInstaller -or !$OfflineDesktopInstaller)) {
    throw 'Supply both offline runtime installers.'
}
$makeNsisPath = (Resolve-Path -LiteralPath $MakeNsis).Path
$nodeLicensePath = (Resolve-Path -LiteralPath $NodeLicense).Path
if ($offline) {
    $OfflineWebViewInstaller = (Resolve-Path -LiteralPath $OfflineWebViewInstaller).Path
    $OfflineDesktopInstaller = (Resolve-Path -LiteralPath $OfflineDesktopInstaller).Path
    foreach ($installer in @($OfflineWebViewInstaller, $OfflineDesktopInstaller)) {
        $signature = Get-AuthenticodeSignature -LiteralPath $installer
        if ($signature.Status -ne 'Valid' -or
            $signature.SignerCertificate.Subject -notmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
            throw "Could not verify the Microsoft signature for $installer."
        }
    }
    $webVersion = (Get-Item -LiteralPath $OfflineWebViewInstaller).VersionInfo
    if ($webVersion.OriginalFilename -ne 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe' -and
        (Get-Item -LiteralPath $OfflineWebViewInstaller).Length -lt 20MB) {
        throw 'Use the x64 WebView2 standalone runtime installer.'
    }
}

function Invoke-Build($Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Executable returned $LASTEXITCODE." }
}

Push-Location $repo
try {
    $node = (Get-Command node.exe).Source
    Invoke-Build $node @('-e', 'if (process.arch !== "x64") process.exit(1); new (require("better-sqlite3"))(":memory:").close(); require("koffi");')
    $nodeVersion = & $node --version
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v\d+\.\d+\.\d+$') { throw 'Use an official Node.js release.' }
    $nodeSignature = Get-AuthenticodeSignature -LiteralPath $node
    if ($nodeSignature.Status -ne 'Valid' -or $nodeSignature.SignerCertificate.Subject -notmatch '(?:^|, )O=OpenJS Foundation(?:,|$)') {
        throw 'The Node executable must be an official OpenJS Foundation build.'
    }
    $nodeManifest = Invoke-RestMethod -Uri "https://nodejs.org/dist/$nodeVersion/SHASUMS256.txt" -TimeoutSec 30
    $nodeHashes = @{}
    foreach ($line in $nodeManifest -split '\r?\n') {
        if ($line -match '^(?<Hash>[a-fA-F0-9]{64})\s+(?<File>\S+)$') { $nodeHashes[$Matches.File] = $Matches.Hash }
    }
    $nodeHash = (Get-FileHash -LiteralPath $node).Hash
    $nodeArchive = "node-$nodeVersion-win-x64"
    if ($nodeHashes['win-x64/node.exe'] -ne $nodeHash -or !$nodeHashes["$nodeArchive.7z"] -or !$nodeHashes["$nodeArchive.zip"]) {
        throw "Could not match the packaged executable and archives to the official Node.js $nodeVersion inventory."
    }
    Invoke-Build 'npm.cmd' @('run', 'build')
    $output = Join-Path $repo 'release\webview2'
    $payload = Join-Path $output ('payload-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $payload -Force | Out-Null
    $publish = @('publish', 'native/WallTideWebView2Probe/WallTideWebView2Probe.csproj',
        '-c', 'Release', '-r', 'win-x64', '--self-contained', 'false', '-o', $payload)
    if ($LegacyUpgrade) { $publish += '-p:LegacyUpgrade=true' }
    Invoke-Build 'dotnet.exe' $publish
    if ($LegacyUpgrade) {
        Rename-Item -LiteralPath (Join-Path $payload 'WallTideWebView2Probe.exe') -NewName 'Wallpaper App.exe'
    }
    $motion = Join-Path $payload 'wallpaper-motion'
    Invoke-Build 'dotnet.exe' @('publish', 'native/WallpaperMotion/WallpaperMotion.csproj',
        '-c', 'Release', '-r', 'win-x64', '--self-contained', 'false', '-o', $motion)
    foreach ($name in @('LICENSE-Dyn.txt', 'THIRD-PARTY-NOTICES.txt', 'visualizer-licenses')) {
        Copy-Item -LiteralPath (Join-Path 'native/WallpaperMotion' $name) -Destination $motion -Recurse
    }
    Copy-Item -LiteralPath $node -Destination (Join-Path $payload 'node.exe')
    Copy-Item -LiteralPath $nodeLicensePath -Destination (Join-Path $payload 'LICENSE-Node.txt')
    Copy-Item -LiteralPath 'LICENSE' -Destination (Join-Path $payload 'LICENSE-WallTide.txt')
    Copy-Item -LiteralPath 'dist' -Destination (Join-Path $payload 'web') -Recurse
    $app = Join-Path $payload 'app'
    $modules = Join-Path $app 'node_modules'
    New-Item -ItemType Directory -Path (Join-Path $modules '@koromix') -Force | Out-Null
    Copy-Item -LiteralPath 'electron', 'plugins' -Destination $app -Recurse
    foreach ($name in @('better-sqlite3', 'koffi', '@koromix/koffi-win32-x64')) {
        Copy-Item -LiteralPath (Join-Path 'node_modules' $name) -Destination (Join-Path $modules $name) -Recurse
    }
    Get-ChildItem -Path (Join-Path $modules 'better-sqlite3/prebuilds') -Filter '*.node' |
        Where-Object Name -ne 'win32-x64.node' | Remove-Item
    $nsi = Join-Path $PSScriptRoot 'walltide-webview2.nsi'
    $common = @('/INPUTCHARSET', 'UTF8', "/DPAYLOAD=$payload", "/DPREREQUISITES=$PSScriptRoot\webview2-prerequisites.ps1",
        "/DINSTALLATION=$PSScriptRoot\webview2-installation.ps1")
    $edition = 'Preview'
    if ($LegacyUpgrade) {
        $common += @('/DLEGACY_UPGRADE', "/DLEGACY_INVENTORY=$PSScriptRoot\walltide-electron-0.1.0.json")
        $edition = 'Upgrade-Candidate'
    }
    Invoke-Build $makeNsisPath ($common + @("/DNODE_VERSION=$nodeVersion", "/DNODE_HASH=$nodeHash",
        "/DNODE_7Z_HASH=$($nodeHashes["$nodeArchive.7z"])", "/DNODE_ZIP_HASH=$($nodeHashes["$nodeArchive.zip"])",
        "/DOUTPUT=$output\WallTide-WebView2-$edition-Setup.exe", $nsi))
    if ($offline) {
        Invoke-Build $makeNsisPath ($common + @('/DOFFLINE', "/DWEBVIEW_INSTALLER=$OfflineWebViewInstaller",
            "/DDESKTOP_INSTALLER=$OfflineDesktopInstaller", "/DOUTPUT=$output\WallTide-WebView2-$edition-Offline-Setup.exe", $nsi))
    }
} finally {
    Pop-Location
}
