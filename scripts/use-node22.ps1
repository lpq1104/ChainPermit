# Run in the PowerShell terminal that will start the project.
param([string]$NodeDirectory)

$nodeCandidates = @()
if ($NodeDirectory) {
    $nodeCandidates += Join-Path $NodeDirectory 'node.exe'
} else {
    $nodeCandidates += @(Get-Command node.exe -All -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
    $cacheRoot = Join-Path $env:LOCALAPPDATA 'Temp/chainpermit-npm-cache/_npx'
    if (Test-Path -LiteralPath $cacheRoot) {
        $nodeCandidates += @(Get-ChildItem -LiteralPath $cacheRoot -Directory | ForEach-Object {
            Join-Path $_.FullName 'node_modules/node/bin/node.exe'
        })
    }
}

$selectedNode = $null
foreach ($candidate in ($nodeCandidates | Select-Object -Unique)) {
    if (!(Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
    $version = & $candidate --version
    if ($LASTEXITCODE -eq 0 -and $version -match '^v22\.') {
        $selectedNode = $candidate
        break
    }
}
if (!$selectedNode) { throw 'Node 22 not found. Install Node 22, then pass -NodeDirectory <directory>.' }

$selectedDirectory = Split-Path -Parent $selectedNode
$env:Path = $selectedDirectory + ';' + (($env:Path -split ';' | Where-Object { $_ -and $_ -ne $selectedDirectory }) -join ';')
Write-Host "Node 22 enabled for this terminal: $selectedNode"
node --version
