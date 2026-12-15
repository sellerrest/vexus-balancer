param([switch]$Demo, [switch]$Dev, [switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$stateDir = Join-Path $projectRoot 'data'
New-Item -ItemType Directory -Force $stateDir | Out-Null
$pidFile = Join-Path $stateDir 'processes.json'
if (Test-Path -LiteralPath $pidFile) {
    $running = @(Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json | Where-Object {
        $candidate = Get-Process -Id $_.pid -ErrorAction SilentlyContinue
        $candidate -and $candidate.StartTime -and $candidate.StartTime.ToUniversalTime().ToString('o') -eq $_.started
    })
    if ($running.Count -gt 0) { throw 'Vexus processes are already running. Use stop.ps1 first.' }
}
if (-not $SkipBuild) {
    Push-Location (Join-Path $projectRoot 'node')
    try { go build -o vexus-node.exe .; if ($LASTEXITCODE -ne 0) { throw 'Go build failed' } } finally { Pop-Location }
    Push-Location (Join-Path $projectRoot 'frontend')
    try {
        if (-not (Test-Path 'node_modules')) { npm.cmd ci; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' } }
        npm.cmd run build; if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed' }
    } finally { Pop-Location }
}
$processes = [System.Collections.Generic.List[object]]::new()
function Start-VexusProcess([string]$name, [string]$exe, [string]$arguments, [string]$directory) {
    $process = Start-Process -FilePath $exe -ArgumentList $arguments -WorkingDirectory $directory -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $stateDir "$name.log") -RedirectStandardError (Join-Path $stateDir "$name.error.log")
    $processes.Add(@{name=$name;pid=$process.Id;started=$process.StartTime.ToUniversalTime().ToString('o')})
    ConvertTo-Json -InputObject @($processes.ToArray()) | Set-Content -LiteralPath $pidFile
}
function Wait-Vexus([string]$url) {
    for ($attempt=0;$attempt -lt 50;$attempt++) {
        try { $null = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2; return } catch { Start-Sleep -Milliseconds 200 }
    }
    throw "Service failed to start: $url. See data/*.error.log"
}
try {
    Start-VexusProcess 'panel' (Get-Command python).Source '-m uvicorn backend.main:app --host 0.0.0.0 --port 8000' $projectRoot
    Wait-Vexus 'http://127.0.0.1:8000/api/health'
    if ($Demo) {
        Start-VexusProcess 'node' (Join-Path $projectRoot 'node/vexus-node.exe') '--ip 127.0.0.1 --listen 0.0.0.0:9443 --data data' (Join-Path $projectRoot 'node')
        for ($attempt=0;$attempt -lt 50;$attempt++) { if (Test-Path (Join-Path $projectRoot 'node/data/connection.json')) { break }; Start-Sleep -Milliseconds 200 }
        Start-VexusProcess 'demo-http-udp' (Get-Command python).Source 'scripts/demo_servers.py' $projectRoot
        Start-VexusProcess 'demo-tls' (Get-Command python).Source 'scripts/demo_tls.py' $projectRoot
        & python (Join-Path $projectRoot 'scripts/bootstrap_demo.py')
        if ($LASTEXITCODE -ne 0) { throw 'Demo bootstrap failed' }
    }
    if ($Dev) {
        Start-VexusProcess 'vite' (Get-Command node).Source 'node_modules/vite/bin/vite.js --host 0.0.0.0 --port 5173 --strictPort' (Join-Path $projectRoot 'frontend')
        Wait-Vexus 'http://127.0.0.1:5173'
    }
    Write-Host 'Panel: http://localhost:8000 (0.0.0.0:8000)'
    if ($Dev) { Write-Host 'Vite: http://localhost:5173 (0.0.0.0:5173)' }
    Write-Host "Login: admin. Password: $stateDir/admin-password.txt"
} catch {
    & (Join-Path $projectRoot 'stop.ps1')
    throw
}
