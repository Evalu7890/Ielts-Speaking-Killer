param([switch]$Elevated)

$ErrorActionPreference = 'Stop'
$practiceAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $practiceAdmin) {
    if ($Elevated) { throw 'Administrator permission is required to install Windows voice features.' }
    $practiceArgs = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Elevated'
    try {
        $practiceProcess = Start-Process powershell.exe -Verb RunAs -ArgumentList $practiceArgs -Wait -PassThru
        exit $practiceProcess.ExitCode
    } catch {
        Write-Host 'Installation was not started. Administrator permission is required.'
        exit 1
    }
}

try {
    # Use official Windows Update features. Do not change the Windows display language.
    foreach ($practiceFeature in @('Language.Basic~~~en-US~0.0.1.0', 'Language.TextToSpeech~~~en-US~0.0.1.0')) {
        $practiceCapability = Get-WindowsCapability -Online -Name $practiceFeature
        if ($practiceCapability.State -ne 'Installed') {
            Write-Host ('Downloading from Windows Update: ' + $practiceFeature)
            $practiceInstall = Add-WindowsCapability -Online -Name $practiceFeature
            if ($practiceInstall.RestartNeeded) { Write-Host 'Windows requests a restart after installation.' }
        }
        $practiceInstalled = Get-WindowsCapability -Online -Name $practiceFeature
        if ($practiceInstalled.State -ne 'Installed') { throw ('Feature is not installed: ' + $practiceFeature) }
    }
    Add-Type -AssemblyName System.Speech
    $practiceSynth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try {
        $practiceMale = @($practiceSynth.GetInstalledVoices() | Where-Object {
            $_.Enabled -and $_.VoiceInfo.Culture.Name -eq 'en-US' -and $_.VoiceInfo.Gender.ToString() -eq 'Male'
        } | ForEach-Object { $_.VoiceInfo.Name })
    } finally { $practiceSynth.Dispose() }
    try {
        [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime] | Out-Null
        $practiceMale += @([Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices | Where-Object {
            $_.Language -eq 'en-US' -and $_.Gender.ToString() -eq 'Male'
        } | ForEach-Object { $_.DisplayName })
    } catch { }
    if (-not $practiceMale.Count) {
        throw 'The language feature is installed, but no US English male voice was detected. Add English (United States) under Manage voices, then restart Windows.'
    }
    Write-Host ('Available US English male voices: ' + ($practiceMale -join ', '))
    Write-Host 'Refresh the IELTS website to detect voices.'
    Write-Host 'If voices are still missing, restart Windows and refresh the website.'
    $practiceExit = 0
} catch {
    Write-Host ('Installation failed: ' + $_.Exception.Message)
    Write-Host 'Alternative: Windows Settings > Time & language > Speech > Manage voices > Add voices > English (United States).'
    $practiceExit = 1
}
Read-Host 'Press Enter to close' | Out-Null
exit $practiceExit
