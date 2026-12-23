param(
    [Parameter(Mandatory)][string]$Install,
    [string]$Stage,
    [ValidateSet('WallTideWebView2Probe.exe', 'Wallpaper App.exe')]
    [string]$AppExecutable = 'WallTideWebView2Probe.exe',
    [string]$LegacyInventory,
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

function Get-LegacyDigest([string]$Relative, [bool]$Directory) {
    $path = $Install
    foreach ($part in $Relative.Split('/')) {
        if ($part -notmatch '^[\w .()-]+$' -or $part -in @('.', '..')) { return }
        $path = Join-Path $path $part
        $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        if (!$item -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
    }
    if ($item.PSIsContainer -ne $Directory) { return }

    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        if (!$Directory) {
            $stream = [IO.File]::OpenRead($path)
            try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
            finally { $stream.Dispose() }
        }

        # Include directory names as well as file contents so custom and empty folders keep the tree.
        $pendingDirectories = [Collections.Generic.Stack[string]]::new()
        $entries = [Collections.Generic.List[string]]::new()
        $pendingDirectories.Push($path)
        while ($pendingDirectories.Count) {
            foreach ($child in Get-ChildItem -LiteralPath ($pendingDirectories.Pop()) -Force) {
                if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
                $name = $child.FullName.Substring($path.Length + 1).Replace('\', '/')
                if ($child.PSIsContainer) {
                    $entries.Add("D $name")
                    $pendingDirectories.Push($child.FullName)
                } else {
                    $stream = [IO.File]::OpenRead($child.FullName)
                    try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
                    finally { $stream.Dispose() }
                    $entries.Add("F $name $hash")
                }
            }
        }
        $entries.Sort([StringComparer]::Ordinal)
        $bytes = [Text.Encoding]::UTF8.GetBytes([string]::Join("`n", $entries))
        return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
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
        $copyOptions = @('/E', '/XC', '/XN', '/XO', '/SL', '/SJ', '/R:0', '/W:0')
        $omitted = @()
        if ($LegacyInventory -and $AppExecutable -eq 'Wallpaper App.exe') {
            $stock = Get-Content -LiteralPath $LegacyInventory -Raw | ConvertFrom-Json
            $omitted = @(foreach ($group in @('files', 'directories')) {
                $directory = $group -eq 'directories'
                foreach ($entry in $stock.$group.PSObject.Properties) {
                    if ($entry.Value -match '^[a-f0-9]{64}$' -and (Get-LegacyDigest $entry.Name $directory) -ceq $entry.Value) {
                        [PSCustomObject]@{ Relative = $entry.Name; Directory = $directory; Hash = $entry.Value }
                    }
                }
            })
        }
        # Keep custom files and leave verified legacy components in the rollback copy.
        $skipFiles = @($omitted | Where-Object { !$_.Directory } | ForEach-Object { Join-Path $Install $_.Relative })
        $skipDirectories = @($omitted | Where-Object Directory | ForEach-Object { Join-Path $Install $_.Relative })
        $copyOptions += @('/XF', $record) + $skipFiles
        if ($skipDirectories.Count) { $copyOptions += @('/XD') + $skipDirectories }
        & "$env:WINDIR\System32\robocopy.exe" $Install $Stage @copyOptions
        if ($LASTEXITCODE -ge 8) { throw 'Could not preserve files from the existing installation.' }
        foreach ($entry in $omitted) {
            if ((Get-LegacyDigest $entry.Relative $entry.Directory) -cne $entry.Hash) {
                throw "The previous installation changed during staging: $($entry.Relative)"
            }
        }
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
