# Run with OMP closed. Provide the exact backup path printed by the installer.
[CmdletBinding(SupportsShouldProcess=$true)]
param([Parameter(Mandatory=$true)][string]$Backup,[string]$Destination="$HOME\.omp\agent\extensions\omp-freehand.ts")
$ErrorActionPreference='Stop'
if (-not (Test-Path -LiteralPath $Backup -PathType Leaf)) { throw 'Backup not found.' }
if (Test-Path -LiteralPath $Destination) { throw 'Destination already exists; refusing to overwrite.' }
$source=Get-Content -LiteralPath $Backup -Raw
if (-not ($source.Contains('freehand_context') -and $source.Contains('local.omp-freehand.context-edit.v1'))) { throw 'Backup is not recognized as Freehand.' }
$omp=Get-Command omp -ErrorAction Stop
if ($PSCmdlet.ShouldProcess('omp-freehand','Disable plugin, then restore legacy extension')) {
    & omp plugin disable omp-freehand
    if ($LASTEXITCODE -ne 0) { throw 'Could not confirm native plugin disable; standalone was not restored.' }
    New-Item -ItemType Directory -Path (Split-Path -Parent $Destination) -Force | Out-Null
    Copy-Item -LiteralPath $Backup -Destination $Destination
    Write-Host 'Legacy standalone restored. Saved profile and journal were not modified. Restart OMP.'
}
