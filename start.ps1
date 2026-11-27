param([switch]$NoBrowser)

$practicePython = Get-Command python -ErrorAction SilentlyContinue
if (-not $practicePython) {
    Write-Host 'Python 3.10+ is required. Install Python and run this launcher again.'
    exit 1
}
$practiceLauncherArgs = @((Join-Path $PSScriptRoot 'scripts\launch.py'))
if ($NoBrowser) { $practiceLauncherArgs += '--no-browser' }
& $practicePython.Source @practiceLauncherArgs
exit $LASTEXITCODE
