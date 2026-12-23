param(
    [Parameter(Mandatory)][string]$Install,
    [string]$Stage,
    [ValidateSet('WallTideWebView2Probe.exe', 'Wallpaper App.exe')]
    [string]$AppExecutable = 'WallTideWebView2Probe.exe',
    [switch]$Recover
)

$ErrorActionPreference = 'Stop'
$Install = [IO.Path]::GetFullPath($Install)
if ($Install -eq [IO.Path]::GetPathRoot($Install)) { throw 'Use a dedicated installation directory.' }
$Install = $Install.TrimEnd('\')
$parent = Split-Path -Parent $Install
$pending = "$Install.walltide-recovery"
$record = '.walltide-recovery'

function Assert-LocalDirectory([string]$directory) {
    $item = Get-Item -LiteralPath $directory -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular directory at $directory."
    }
}

function Save-Previous {
    $timestamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
    $previous = "$Install.walltide-previous-$timestamp-$([Guid]::NewGuid().ToString('N'))"
    [IO.Directory]::Move($pending, $previous)
    Write-Output "Previous installation: $previous"
}

try {
    if ($Recover) {
        if (!(Test-Path -LiteralPath $pending)) { exit 0 }
        Assert-LocalDirectory $pending
        $owner = Get-Content -LiteralPath (Join-Path $pending $record) -Raw
        if ($owner -ne $Install) { throw 'The recovery directory belongs to a different installation.' }
        if (Test-Path -LiteralPath $Install) {
            Assert-LocalDirectory $Install
            Save-Previous
        } else {
            [IO.Directory]::Move($pending, $Install)
        }
        exit 0
    }

    $Stage = [IO.Path]::GetFullPath($Stage).TrimEnd('\')
    if ((Split-Path -Parent $Stage) -ne $parent -or $Stage -in @($Install, $pending)) {
        throw 'The staging directory must be a separate directory beside the installation.'
    }
    Assert-LocalDirectory $Stage
    if (!(Test-Path -LiteralPath (Join-Path $Stage $AppExecutable) -PathType Leaf)) {
        throw 'The staged installation is missing its executable.'
    }

    if (Test-Path -LiteralPath $pending) { throw 'A previous installation still needs recovery.' }
    $movedPrevious = $false
    if (Test-Path -LiteralPath $Install) {
        Assert-LocalDirectory $Install
        # Copy only paths absent from the staged payload to preserve custom files.
        & "$env:WINDIR\System32\robocopy.exe" $Install $Stage /E /XC /XN /XO /SL /SJ /R:0 /W:0 /XF $record
        if ($LASTEXITCODE -ge 8) { throw 'Could not preserve files from the existing installation.' }
        if ($AppExecutable -eq 'Wallpaper App.exe' -and (Get-Process -Name 'Wallpaper App' -ErrorAction SilentlyContinue)) {
            throw 'Exit Wallpaper App through the system tray before upgrading.'
        }
        $marker = Join-Path $Install $record
        if (Test-Path -LiteralPath $marker) {
            $existing = Get-Item -LiteralPath $marker -Force
            if ($existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                (Get-Content -LiteralPath $marker -Raw) -ne $Install) {
                throw 'The existing recovery marker does not belong to this installation.'
            }
        } else {
            Set-Content -LiteralPath $marker -Value $Install -NoNewline -Encoding UTF8
        }
        [IO.Directory]::Move($Install, $pending)
        $movedPrevious = $true
    }

    try {
        [IO.Directory]::Move($Stage, $Install)
    } catch {
        if ($movedPrevious) { [IO.Directory]::Move($pending, $Install) }
        throw
    }
    if ($movedPrevious) {
        # The recovery name remains usable if antivirus locks the previous directory.
        try { Save-Previous } catch { Write-Warning $_ }
    }
    exit 0
} catch {
    Write-Error -ErrorAction Continue $_
    exit 1
}
