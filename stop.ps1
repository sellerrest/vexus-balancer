$ErrorActionPreference = 'Stop'
$pidFile = Join-Path $PSScriptRoot 'data/processes.json'
if (-not (Test-Path -LiteralPath $pidFile)) { Write-Host 'No managed processes.'; exit }
$processes = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
foreach ($entry in $processes) {
    $process = Get-Process -Id $entry.pid -ErrorAction SilentlyContinue
    if ($process -and $process.StartTime -and $process.StartTime.ToUniversalTime().ToString('o') -eq $entry.started) {
        Stop-Process -Id $entry.pid
        Wait-Process -Id $entry.pid -Timeout 10 -ErrorAction SilentlyContinue
        Write-Host "Stopped $($entry.name) ($($entry.pid))"
    }
}
Remove-Item -LiteralPath $pidFile
