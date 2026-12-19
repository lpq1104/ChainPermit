# ChainPermit one-command setup for Windows (Docker Desktop + WSL2)
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File network\setup.ps1
#   powershell -ExecutionPolicy Bypass -File network\setup.ps1 -Distro Ubuntu
#   powershell -ExecutionPolicy Bypass -File network\setup.ps1 -InstallDocker
#
# What it does:
#   1. Checks Docker Desktop and starts it if needed.
#   2. Checks the WSL distro and that Docker works inside it.
#   3. Runs network/scripts/00-setup.sh inside WSL:
#        environment check -> pull images -> rebuild network -> identities -> channel
#        -> self-check chaincode -> identity map / connection profiles
#        -> deploy business chaincode -> record versions -> endpoint check
# No Docker Desktop TCP endpoint or daemon.json change is required (the repository's
# docker-api-proxy talks to the daemon over the mounted /var/run/docker.sock).

param(
  [string]$Distro = $(if ($env:CHAINPERMIT_WSL_DISTRO) { $env:CHAINPERMIT_WSL_DISTRO } else { 'Ubuntu' }),
  [switch]$InstallDocker,
  [switch]$Reset
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot

function Invoke-WslNative {
  # WSL can emit a harmless proxy warning on stderr under Windows PowerShell 5.
  $ErrorActionPreference = 'Continue'
  & wsl @args
  $script:wslCode = $LASTEXITCODE
}

function Test-Docker {
  try { docker info *> $null; return ($LASTEXITCODE -eq 0) } catch { return $false }
}

Write-Host '[1/4] Docker Desktop'
$dockerRoots = @("$env:LOCALAPPDATA\Programs\DockerDesktop", "$env:ProgramFiles\Docker\Docker")
foreach ($root in $dockerRoots) {
  if (Test-Path -LiteralPath "$root\resources\bin\docker.exe") {
    $env:PATH = "$root\resources\bin;$env:PATH"
    break
  }
}
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  if ($InstallDocker -and (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host '  Installing Docker Desktop via winget (may require admin/reboot)...'
    winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
    Write-Host '  Docker Desktop installed. Re-run this script after the desktop is ready.'
    exit 1
  }
  Write-Host '  Docker not found. Install Docker Desktop first:'
  Write-Host '    winget install -e --id Docker.DockerDesktop'
  Write-Host '  or re-run with -InstallDocker.'
  exit 1
}
if (-not (Test-Docker)) {
  $exe = $dockerRoots | ForEach-Object { Join-Path $_ 'Docker Desktop.exe' } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if ($exe) {
    Write-Host '  Starting Docker Desktop...'
    Start-Process -FilePath $exe -WindowStyle Hidden
    for ($i = 0; $i -lt 80; $i++) {
      Start-Sleep -Seconds 3
      if (Test-Docker) { break }
    }
  }
  if (-not (Test-Docker)) {
    Write-Host '  Docker engine is not running. Start Docker Desktop and re-run.'
    exit 1
  }
}
Write-Host '  Docker engine OK'

Write-Host "[2/4] WSL distro '$Distro'"
$names = ((Invoke-WslNative -l -q 2>$null) -join "`n") -replace "`0", '' -split "`r?`n" |
  ForEach-Object { $_.Trim() } | Where-Object { $_ }
if (-not ($names -contains $Distro)) {
  Write-Host "  WSL distro '$Distro' not found. Install it:"
  Write-Host "    wsl --install -d $Distro"
  exit 1
}
Write-Host '  WSL distro OK'

Write-Host '[3/4] Docker inside WSL'
$check = Invoke-WslNative -d $Distro -- bash -lc 'docker info >/dev/null 2>&1 && echo OK || echo NO' 2>$null
if ($wslCode -ne 0 -or -not (@($check) -contains 'OK')) {
  Write-Host "  Docker CLI is not available inside WSL. In Docker Desktop:"
  Write-Host "  Settings > Resources > WSL integration > enable '$Distro', then re-run."
  exit 1
}
Write-Host '  WSL docker OK'

Write-Host '[4/4] Deploying ChainPermit network (several minutes on first run)'
$wslRepo = Invoke-WslNative -d $Distro -- wslpath -a -u $repo.Replace([char]92, [char]47)
if ($wslCode -ne 0 -or -not $wslRepo) { throw 'Cannot resolve repository path inside WSL.' }
$wslRepo = ($wslRepo -join "`n").Trim()
$setupArgs = @('-d', $Distro, '--', 'bash', "$wslRepo/network/scripts/00-setup.sh")
if ($Reset) { $setupArgs += '--reset' }
Invoke-WslNative @setupArgs
$code = $wslCode
if ($code -ne 0) {
  Write-Host "Setup failed with exit code $code. See the log above."
  exit $code
}
Write-Host ''
Write-Host 'Setup finished.'
Write-Host "  Connection profiles : $repo\network\connections"
Write-Host "  Identity map        : $repo\network\identities\identity-map.json"
Write-Host "  Deploy record       : $repo\network\evidence\deploy-info.json"
Write-Host '  Procurement env     : SERVICE_MODE=real, ORGP_CONNECTION_PROFILE=../../network/connections/orgp.json'
