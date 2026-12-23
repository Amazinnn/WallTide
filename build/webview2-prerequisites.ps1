param(
    [switch]$Check,
    [switch]$Offline,
    [string]$Directory = $PSScriptRoot,
    [string]$StageNode,
    [string]$PreviousNode,
    [ValidatePattern('^v\d+\.\d+\.\d+$')][string]$NodeVersion,
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$NodeHash,
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$Node7zHash,
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$NodeZipHash
)

$ErrorActionPreference = 'Stop'
$desktopRuntimeLink = 'https://builds.dotnet.microsoft.com/dotnet/release-metadata/8.0/releases.json'
$bootstrapperLink = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703'
$edgeClient = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'

function Test-DesktopRuntime {
    $dotnet = Join-Path $env:ProgramW6432 'dotnet\dotnet.exe'
    if (!(Test-Path -LiteralPath $dotnet)) { return $false }
    return [bool]((& $dotnet --list-runtimes) -match '^Microsoft\.WindowsDesktop\.App 8\.0\.\d+ ')
}

function Test-WebViewRuntime {
    foreach ($key in @("HKLM:\Software\WOW6432Node\$edgeClient", "HKCU:\Software\$edgeClient")) {
        $runtime = Get-ItemProperty -LiteralPath $key -Name pv -ErrorAction SilentlyContinue
        $version = [version]'0.0.0.0'
        if ($runtime -and [version]::TryParse($runtime.pv, [ref]$version) -and $version.Major -gt 0) {
            return $true
        }
    }
    return $false
}

function Install-Prerequisite($Name, $Url, $Arguments) {
    $installer = Join-Path $Directory $Name
    if (!$Offline) {
        Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $installer -TimeoutSec 180
        $signature = Get-AuthenticodeSignature -LiteralPath $installer
        if ($signature.Status -ne 'Valid' -or
            $signature.SignerCertificate.Subject -notmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
            throw "Could not verify the Microsoft signature for $Name."
        }
    }
    $result = Start-Process -FilePath $installer -ArgumentList $Arguments -Wait -PassThru -WindowStyle Hidden
    if ($result.ExitCode -eq 3010 -or $result.ExitCode -eq 1641) { exit 3010 }
    if ($result.ExitCode -ne 0) { throw "Installer $Name returned $($result.ExitCode)." }
}

function Test-NodeDigest([string]$File, [string]$Expected) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($File)
        try { return ([BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '')) -eq $Expected }
        finally { $stream.Dispose() }
    } finally { $algorithm.Dispose() }
}

function Save-NodeArchive([string]$Name, [string]$Hash) {
    $archive = Join-Path $Directory $Name
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$NodeVersion/$Name" -OutFile $archive -TimeoutSec 180
    if (!(Test-NodeDigest $archive $Hash)) { throw 'Node archive checksum did not match.' }
    return $archive
}

function Install-AppNode {
    if (!$NodeVersion -or !$NodeHash -or !$Node7zHash -or !$NodeZipHash) { throw 'The Node runtime inventory is incomplete.' }
    $destination = Join-Path $StageNode 'node.exe'
    if ($PreviousNode -and (Test-Path -LiteralPath $PreviousNode -PathType Leaf) -and
        (Test-NodeDigest $PreviousNode $NodeHash)) {
        Copy-Item -LiteralPath $PreviousNode -Destination $destination
    } else {
        $name = "node-$NodeVersion-win-x64"
        $entry = "$name/node.exe"
        $tar = Join-Path $env:WINDIR 'System32\tar.exe'
        if (Test-Path -LiteralPath $tar -PathType Leaf) {
            $archive = Save-NodeArchive "$name.7z" $Node7zHash
            & $tar -xf $archive -C $Directory $entry
            if ($LASTEXITCODE -eq 0) {
                Move-Item -LiteralPath (Join-Path $Directory $entry) -Destination $destination
            }
        }
        if (!(Test-Path -LiteralPath $destination -PathType Leaf)) {
            $archive = Save-NodeArchive "$name.zip" $NodeZipHash
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $zip = [IO.Compression.ZipFile]::OpenRead($archive)
            try { [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($entry), $destination) }
            finally { $zip.Dispose() }
        }
    }
    if (!(Test-NodeDigest $destination $NodeHash)) { throw 'Node executable checksum did not match.' }
}

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    if ($StageNode) {
        Install-AppNode
        exit 0
    }
    if ($Check) {
        if ((Test-DesktopRuntime) -and (Test-WebViewRuntime)) { exit 0 }
        exit 1
    }
    if (!(Test-DesktopRuntime)) {
        $desktopUrl = $null
        if (!$Offline) {
            $metadata = Invoke-RestMethod -Uri $desktopRuntimeLink -TimeoutSec 30
            $desktopUrl = ($metadata.releases[0].windowsdesktop.files |
                Where-Object { $_.rid -eq 'win-x64' -and $_.name -like '*.exe' } | Select-Object -First 1).url
            if (!$desktopUrl) { throw 'The .NET Desktop Runtime x64 download is missing.' }
        }
        Install-Prerequisite 'desktop-runtime.exe' $desktopUrl '/install /quiet /norestart'
    }
    if (!(Test-WebViewRuntime)) {
        Install-Prerequisite 'webview2-runtime.exe' $bootstrapperLink '/silent /install'
    }
    if (!(Test-DesktopRuntime) -or !(Test-WebViewRuntime)) { throw 'A prerequisite is still unavailable.' }
    exit 0
} catch {
    Write-Error -ErrorAction Continue $_
    exit 1
}
