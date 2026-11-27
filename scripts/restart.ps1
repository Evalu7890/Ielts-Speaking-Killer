param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$practiceRoot = Split-Path -Parent $PSScriptRoot
$practiceServerPath = Join-Path $practiceRoot 'server.py'
$practiceListener = netstat -ano -p tcp | Select-String '^\s*TCP\s+127\.0\.0\.1:8765\s+\S+\s+LISTENING\s+(\d+)\s*$' | Select-Object -First 1
if ($practiceListener) {
    $practiceServerId = [int]$practiceListener.Matches[0].Groups[1].Value
    $practiceProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$practiceServerId"
    if ($practiceProcess.Name -notlike 'python*' -or -not $practiceProcess.CommandLine.ToLowerInvariant().Contains($practiceServerPath.ToLowerInvariant())) {
        throw 'Port 8765 belongs to another process. Nothing was stopped.'
    }
    Write-Host 'Restarting this local website. Active rounds and private API settings in memory will reset.'
    Stop-Process -Id $practiceServerId
    for ($practiceAttempt = 0; $practiceAttempt -lt 20; $practiceAttempt++) {
        if (-not (Get-Process -Id $practiceServerId -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 100
    }
}
$practiceArgs = @((Join-Path $PSScriptRoot 'launch.py'))
if ($NoBrowser) { $practiceArgs += '--no-browser' }
& python @practiceArgs
exit $LASTEXITCODE
