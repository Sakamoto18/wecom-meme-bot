"""Transcribe one audio file with faster-whisper and print JSON segments.

Usage: python asr_transcribe.py AUDIO_PATH (16 kHz mono 16-bit WAV captured from browser audio)
Env: ASR_MODEL (model size or local model directory, default "small").
Output: [{"start": seconds, "end": seconds, "text": "..."}]
"""
import json
import os
import sys
import wave
import time

import numpy as np


started = time.monotonic()


def progress(stage, **values):
    print(json.dumps({'stage': stage, 'elapsedSeconds': round(time.monotonic() - started, 2), **values}), file=sys.stderr, flush=True)


def load_model():
    progress('import')
    from faster_whisper import WhisperModel
    progress('model_loading')

    model = WhisperModel(
        os.environ.get("ASR_MODEL", "small"),
        device="cpu",
        compute_type="int8",
        # Leave a core for QQ, browser playback and media delivery on the VPS.
        cpu_threads=max(1, min(2, (os.cpu_count() or 2) - 1)),
        num_workers=1,
    )
    progress('model_loaded')
    return model


def transcribe(model, audio_path, progress_path=None):
    # Decode the WAV here: faster-whisper's own decoder depends on PyAV, whose
    # newer releases dropped an argument it passes.
    with wave.open(audio_path, "rb") as audio_file:
        if audio_file.getframerate() != 16000 or audio_file.getnchannels() != 1 or audio_file.getsampwidth() != 2:
            raise ValueError('ASR expects 16 kHz mono PCM16 WAV')
        frames = audio_file.readframes(audio_file.getnframes())
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    progress('transcribing', audioSeconds=round(len(audio) / 16000, 2))
    segments, _info = model.transcribe(
        audio,
        language="zh",
        vad_filter=True,
        beam_size=1,
        # The default temperature fallback retries difficult/silent tails six
        # times; on CPU this can cost more than the whole spoken passage.
        temperature=0,
        condition_on_previous_text=False,
        initial_prompt="以下是普通话的视频语音。",
    )
    rows = []
    for segment in segments:
        if not segment.text.strip() or segment.start >= len(audio) / 16000:
            continue
        row = {'start': round(segment.start, 2), 'end': round(min(segment.end, len(audio) / 16000), 2), 'text': segment.text.strip()}
        rows.append(row)
        if progress_path:
            with open(progress_path, 'a', encoding='utf-8') as output:
                output.write(json.dumps(row, ensure_ascii=False) + '\n')
        progress('segment', end=row['end'])
    progress('complete', segments=len(rows))
    return rows


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: asr_transcribe.py AUDIO_PATH|--worker", file=sys.stderr)
        return 2
    if os.name != 'nt':
        os.nice(5)
    model = load_model()
    if sys.argv[1] == '--worker':
        print('{"ready":true}', flush=True)
        for line in sys.stdin.buffer:
            try:
                request = json.loads(line)
                rows = transcribe(model, request['audio'], request.get('progress'))
                result = {'rows': rows}
            except Exception as error:
                result = {'error': type(error).__name__ + ': ' + str(error)[:160]}
            sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + '\n').encode('utf8'))
            sys.stdout.buffer.flush()
        return 0
    rows = transcribe(model, sys.argv[1], os.environ.get('ASR_PROGRESS_PATH'))
    # The Windows console code page is not UTF-8; write bytes so Node reads UTF-8.
    sys.stdout.buffer.write(json.dumps(rows, ensure_ascii=False).encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
