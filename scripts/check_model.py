"""User-invoked provider check. This sends one billable request; it never prints keys."""
import argparse
import base64
import getpass
import sys
from pathlib import Path

for output in (sys.stdout, sys.stderr):
    if hasattr(output, 'reconfigure'):
        output.reconfigure(encoding='utf-8')

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from server import load_env
from agent import AudioAssessor, PracticeError, decode_wav


def main():
    parser = argparse.ArgumentParser(description='验证评分模型连接，或通过 WAV 录音验证原音输入。会产生一次模型调用。')
    parser.add_argument('--audio', type=Path, help='可选：网页下载的 WAV 录音，最长 120 秒')
    args = parser.parse_args()
    try:
        load_env()
        assessor = AudioAssessor()
        if not assessor.enabled:
            assessor.configure(getpass.getpass('API Key（输入不回显，不会保存）：'), None)
        if args.audio:
            encoded = base64.b64encode(args.audio.read_bytes()).decode('ascii')
            audio, duration, _ = decode_wav(encoded, max_seconds=120)
            text, _ = assessor.transcribe({'id': 'audio-test', 'part': 1, 'question': {'text': 'Audio input check'}, 'audio': audio, 'duration': duration})
            print('音频调用成功，模型转写：')
            print(text)
        else:
            assessor.test_connection()
            print('鉴权和模型访问成功。下一步可使用 --audio 验证录音输入。')
        return 0
    except (PracticeError, OSError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
