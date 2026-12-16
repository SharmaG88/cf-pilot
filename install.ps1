$ErrorActionPreference = "Stop"
$Pkg = Get-Content (Join-Path $PSScriptRoot "package.json") -Raw | ConvertFrom-Json
$VsixPath = Join-Path $PSScriptRoot "$($Pkg.name)-$($Pkg.version).vsix"

if (-not (Test-Path $VsixPath)) {
  Write-Host "VSIX not found locally, building it first..."
  & (Join-Path $PSScriptRoot "scripts\build-vsix.ps1")
}

$installedAny = $false

$agyCmd = @(
  "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd",
  (Get-Command antigravity-ide -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
  (Get-Command antigravity -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($agyCmd) {
  Write-Host "Installing into Antigravity IDE..."
  & $agyCmd --install-extension $VsixPath --force
  $installedAny = $true
}

$codeCmd = @(
  (Get-Command code -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
  "$env:LOCALAPPDATA\Programs\Microsoft VS Code\bin\code.cmd"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($codeCmd) {
  Write-Host "Installing into VS Code..."
  & $codeCmd --install-extension $VsixPath --force
  $installedAny = $true
}

if (-not $installedAny) {
  Write-Warning "Could not find Antigravity IDE or VS Code CLI on PATH. Install manually via Extensions -> '...' -> Install from VSIX... -> $VsixPath"
  exit 1
}

Write-Host "Done! Reload your IDE window (Ctrl+Shift+P -> Developer: Reload Window)."
