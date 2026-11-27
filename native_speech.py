"""Free local Windows speech, including voices not exposed by the browser."""
import base64
import hashlib
import json
import os
import subprocess
import threading
from collections import OrderedDict

from agent import PracticeError


SCRIPT = r'''
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$request = ConvertFrom-Json ([Console]::In.ReadToEnd())
function Get-ModernVoices {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  return [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]::AllVoices
}
if ($request.action -eq 'voices') {
  $available = @()
  $legacy = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try {
    $available += @($legacy.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object {
      [PSCustomObject]@{name=$_.VoiceInfo.Name;lang=$_.VoiceInfo.Culture.Name;gender=$_.VoiceInfo.Gender.ToString().ToLowerInvariant();provider='sapi'}
    })
  } finally { $legacy.Dispose() }
  try {
    $available += @(Get-ModernVoices | ForEach-Object {
      [PSCustomObject]@{name=$_.DisplayName;lang=$_.Language;gender=$_.Gender.ToString().ToLowerInvariant();provider='winrt';native_id=$_.Id}
    })
  } catch { } # Legacy voices remain usable on systems without the newer API.
  ConvertTo-Json -InputObject $available -Compress
  exit
}
if ($request.provider -eq 'winrt') {
  $voice = Get-ModernVoices | Where-Object { $_.Id -eq $request.native_id } | Select-Object -First 1
  if (-not $voice) { throw 'Voice is no longer installed' }
  $modern = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
  $stream = $null; $reader = $null; $buffer = New-Object System.IO.MemoryStream
  try {
    $modern.Voice = $voice
    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetGenericArguments().Count -eq 1 -and
      $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    $operation = $modern.SynthesizeTextToStreamAsync($request.text)
    $task = $asTask.MakeGenericMethod([Windows.Media.SpeechSynthesis.SpeechSynthesisStream]).Invoke($null, @($operation))
    $stream = $task.GetAwaiter().GetResult()
    $reader = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream.GetInputStreamAt(0))
    $reader.CopyTo($buffer)
    [PSCustomObject]@{audio=[Convert]::ToBase64String($buffer.ToArray());mime_type='audio/wav'} | ConvertTo-Json -Compress
  } finally {
    if ($reader) { $reader.Dispose() }
    if ($stream) { $stream.Dispose() }
    $buffer.Dispose(); $modern.Dispose()
  }
  exit
}
$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    $speaker.SelectVoice($request.name)
    $speaker.Rate = -1
    $buffer = New-Object System.IO.MemoryStream
    try {
      $speaker.SetOutputToWaveStream($buffer)
      $speaker.Speak($request.text)
      $speaker.SetOutputToNull()
      [PSCustomObject]@{audio=[Convert]::ToBase64String($buffer.ToArray());mime_type='audio/wav'} | ConvertTo-Json -Compress
    } finally { $buffer.Dispose() }
} finally { $speaker.Dispose() }
'''


class NativeSpeech:
    def __init__(self, runner=None, platform=None):
        self.runner = runner or subprocess.run
        self.platform = platform or os.name
        self.lock = threading.RLock()
        self.voices = None
        self.sources = {}
        self.cache = OrderedDict()

    def _run(self, payload):
        command = base64.b64encode(SCRIPT.encode('utf-16-le')).decode('ascii')
        try:
            result = self.runner(
                ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
                input=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
                capture_output=True, timeout=20,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            if result.returncode:
                raise ValueError('speech process failed')
            return json.loads(result.stdout.decode('utf-8-sig').strip())
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            raise PracticeError('本机语音暂时无法生成，请选择其他可用声音。', 503) from exc

    def installed_voices(self, refresh=False):
        with self.lock:
            if self.voices is None or refresh:
                raw = self._run({'action': 'voices'}) if self.platform == 'nt' else []
                raw = raw if isinstance(raw, list) else [raw]
                self.voices = []; self.sources = {}
                for voice in raw:
                    if not isinstance(voice, dict) or voice.get('lang') not in ('en-US', 'en-GB') or voice.get('gender') not in ('male', 'female'):
                        continue
                    name = voice.get('name')
                    if not isinstance(name, str) or not name:
                        continue
                    identity = json.dumps([name, voice['lang'], voice['gender']])
                    provider = voice.get('provider', 'sapi')
                    if provider not in ('sapi', 'winrt'):
                        continue
                    if provider == 'winrt':
                        if not isinstance(voice.get('native_id'), str) or not voice['native_id']:
                            continue
                        identity += voice['native_id']
                    voice_id = hashlib.sha256(identity.encode()).hexdigest()[:20]
                    if voice_id in self.sources:
                        continue
                    self.voices.append({'id': voice_id, 'name': name, 'lang': voice['lang'], 'gender': voice['gender']})
                    self.sources[voice_id] = {'provider': provider, 'native_id': voice.get('native_id')}
            return [dict(voice) for voice in self.voices]

    def synthesize(self, voice_id, text):
        if not isinstance(text, str) or not text.strip() or len(text) > 1800:
            raise PracticeError('读题文字为空或过长。')
        with self.lock:
            voice = next((voice for voice in self.installed_voices() if voice['id'] == voice_id), None)
            if not voice:
                raise PracticeError('本机未安装所选声音。', 404)
            key = (voice_id, text)
            if key not in self.cache:
                result = self._run({'action': 'speak', 'name': voice['name'], 'text': text, **self.sources[voice_id]})
                try:
                    raw = base64.b64decode(result['audio'], validate=True)
                    if raw[:4] != b'RIFF' or len(raw) < 44:
                        raise ValueError('not a WAV')
                except (KeyError, TypeError, ValueError) as exc:
                    raise PracticeError('本机语音没有生成有效录音，请重试。', 503) from exc
                self.cache[key] = {'audio': result['audio'], 'mime_type': 'audio/wav'}
                while len(self.cache) > 64:
                    self.cache.popitem(last=False)
            self.cache.move_to_end(key)
            return dict(self.cache[key])
