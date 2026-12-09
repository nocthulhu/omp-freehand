# Run only with OMP closed. Explicitly backs up a known standalone extension,
# then delegates installation to the native plugin manager. No global config edits.
[CmdletBinding(SupportsShouldProcess=$true)]
param(
  [string]$LegacyExtension = "$HOME\.omp\agent\extensions\omp-freehand.ts",
  [string]$AgentDir = "$HOME\.omp\agent"
)
$ErrorActionPreference = 'Stop'
$pluginRoot = $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $pluginRoot 'package.json'))) { throw 'Plugin manifest not found.' }
$omp = Get-Command omp -ErrorAction Stop
# Refuse other obvious standalone copies before moving anything. Explicit or
# unusually named external extension paths still need operator inspection.
$legacyFull = [IO.Path]::GetFullPath($LegacyExtension)
$roots = @((Join-Path $AgentDir "extensions"), (Join-Path (Get-Location).Path ".omp\extensions"))
foreach ($root in $roots) {
    if (Test-Path -LiteralPath $root -PathType Container) {
        $others = @(Get-ChildItem -LiteralPath $root -File | Where-Object { $_.Name -like "*freehand*" -and $_.Extension -in @(".ts", ".js") -and $_.FullName -ne $legacyFull })
        if ($others.Count -gt 0) { throw "Other Freehand standalone candidates exist in $root. Review/remove or specify the exact -LegacyExtension before linking." }
    }
}
$backup = $null
if (Test-Path -LiteralPath $LegacyExtension -PathType Leaf) {
    $source = Get-Content -LiteralPath $LegacyExtension -Raw
    if (-not ($source.Contains('freehand_context') -and $source.Contains('local.omp-freehand.context-edit.v1'))) { throw 'The specified legacy file does not look like Freehand; refusing to move it.' }
    $dir = Join-Path $AgentDir 'freehand-backups'
    $backup = Join-Path $dir ('standalone-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmssfff') + '.ts.backup')
    if ($PSCmdlet.ShouldProcess($LegacyExtension, "Move to $backup")) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        Move-Item -LiteralPath $LegacyExtension -Destination $backup
        Write-Host "Legacy backup: $backup"
    } elseif (-not $WhatIfPreference) { throw "Legacy backup declined; link not attempted." }
}
if ($PSCmdlet.ShouldProcess($pluginRoot,'omp plugin link')) {
    & omp plugin link $pluginRoot
    if ($LASTEXITCODE -ne 0) {
        Write-Warning 'Link failed or partially completed. Inspect omp plugin list before restoring a standalone extension. A backup, if created, remains outside auto-discovery.'
        throw 'Native plugin link failed.'
    }
    & omp plugin list
    Write-Host 'Restart OMP. Run /freehand doctor. Never load the plugin and another Freehand extension at the same time.'
}
