#!/usr/bin/env python3
"""
Media helpers for NanoClawbster's Discord channel.

Run with the media venv (default /opt/nanoclaw-media/bin/python), which has
faster-whisper and Pillow installed. Every subcommand prints exactly one JSON
object on stdout; errors are reported as {"ok": false, "error": "..."} with a
non-zero exit code.

  transcribe <audio-or-video-file> [--model small] [--max-seconds 600]
      Local speech-to-text (no API key, nothing leaves the server).
      -> {"ok": true, "text": "...", "language": "en", "duration": 12.3, "truncated": false,
          "low_confidence": false}

  preview <image-file> <out.png> [--frames 4]
      Turns an animated GIF/WebP/APNG into one PNG contact sheet of evenly
      spaced frames so a vision model can "see" the motion. Static images are
      converted to PNG as-is.
      -> {"ok": true, "frames": 4, "animated": true, "width": 760, "height": 380}
"""

import argparse
import json
import os
import sys


def emit(obj, code=0):
    sys.stdout.write(json.dumps(obj))
    sys.stdout.flush()
    sys.exit(code)


def decode_audio(path, sample_rate):
    """Decode any audio/video file to mono float32 PCM at sample_rate.

    faster-whisper ships its own decode_audio, but it passes an argument that
    newer PyAV releases removed, so decode with the current PyAV API here.
    """
    import av
    import numpy as np

    chunks = []
    with av.open(path) as container:
        if not container.streams.audio:
            return np.zeros(0, dtype=np.float32)
        stream = container.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="mono", rate=sample_rate)
        for frame in container.decode(stream):
            for out in resampler.resample(frame):
                chunks.append(out.to_ndarray().reshape(-1))
        for out in resampler.resample(None):
            chunks.append(out.to_ndarray().reshape(-1))
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32) / 32768.0


def keep_segment(seg, audio_seconds):
    """Drop Whisper hallucinations.

    On short or quiet clips Whisper pads to a 30 s window and can invent
    text ("Yeah. Yeah. Yeah.", "Thanks for watching!") in the silence after
    the speech. Those segments start after the audio ends, are flagged as
    probably-no-speech, or are low-confidence and highly repetitive.
    """
    if seg.start >= audio_seconds - 0.05:
        return False
    if seg.no_speech_prob > 0.6 and seg.avg_logprob < -0.5:
        return False
    if seg.compression_ratio > 2.4 and seg.avg_logprob < -0.7:
        return False
    return True


def cmd_transcribe(args):
    from faster_whisper import WhisperModel

    sample_rate = 16000
    audio = decode_audio(args.file, sample_rate)
    duration = len(audio) / sample_rate
    truncated = False
    max_samples = int(args.max_seconds * sample_rate)
    if len(audio) > max_samples:
        audio = audio[:max_samples]
        truncated = True

    if duration < 0.3:
        emit({"ok": True, "text": "", "language": None, "duration": duration, "truncated": False})

    model = WhisperModel(
        args.model,
        device="cpu",
        compute_type="int8",
        cpu_threads=args.threads,
        download_root=args.model_dir,
    )
    segments, info = model.transcribe(
        audio,
        beam_size=1,
        vad_filter=True,
        condition_on_previous_text=False,
        # One greedy pass. The default temperature-fallback ladder re-decodes
        # uncertain audio up to 6 times (30 s+ on this CPU); keep_segment()
        # already discards the low-confidence output that fallback targets.
        temperature=0.0,
    )
    kept = [s for s in segments if keep_segment(s, len(audio) / sample_rate)]
    text = " ".join(s.text.strip() for s in kept).strip()
    # Duration-weighted mean log-prob; clear speech is around -0.2..-0.5,
    # mumbles and noise fall below -1.0.
    total = sum(max(s.end - s.start, 0.01) for s in kept)
    avg_logprob = (
        sum(s.avg_logprob * max(s.end - s.start, 0.01) for s in kept) / total if kept else 0.0
    )
    emit({
        "ok": True,
        "text": text,
        "language": info.language,
        "duration": round(duration, 2),
        "truncated": truncated,
        "low_confidence": bool(kept) and avg_logprob < -1.0,
    })


def cmd_preview(args):
    from PIL import Image, ImageSequence

    img = Image.open(args.file)
    n_frames = getattr(img, "n_frames", 1)

    def to_rgb(frame):
        frame = frame.convert("RGBA")
        bg = Image.new("RGBA", frame.size, (255, 255, 255, 255))
        bg.alpha_composite(frame)
        return bg.convert("RGB")

    if n_frames <= 1:
        out = to_rgb(img)
        out.thumbnail((1024, 1024))
        out.save(args.out, "PNG")
        emit({"ok": True, "frames": 1, "animated": False, "width": out.width, "height": out.height})

    want = max(1, min(args.frames, n_frames))
    # Evenly spaced frame indices, always including first and last.
    if want == 1:
        indices = [0]
    else:
        indices = sorted({round(i * (n_frames - 1) / (want - 1)) for i in range(want)})

    frames = []
    for idx, frame in enumerate(ImageSequence.Iterator(img)):
        if idx in indices:
            frames.append(to_rgb(frame.copy()))
        if len(frames) == len(indices):
            break

    # Scale each frame so the sheet stays a reasonable size.
    cell_w = min(frames[0].width, 400)
    scale = cell_w / frames[0].width
    cell_h = max(1, int(frames[0].height * scale))
    frames = [f.resize((cell_w, cell_h)) for f in frames]

    cols = 2 if len(frames) == 4 else min(len(frames), 3)
    rows = (len(frames) + cols - 1) // cols
    gap = 6
    sheet = Image.new(
        "RGB",
        (cols * cell_w + (cols - 1) * gap, rows * cell_h + (rows - 1) * gap),
        (255, 255, 255),
    )
    for i, f in enumerate(frames):
        r, c = divmod(i, cols)
        sheet.paste(f, (c * (cell_w + gap), r * (cell_h + gap)))
    sheet.save(args.out, "PNG")
    emit({
        "ok": True,
        "frames": len(frames),
        "animated": True,
        "width": sheet.width,
        "height": sheet.height,
    })


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    t = sub.add_parser("transcribe")
    t.add_argument("file")
    t.add_argument("--model", default=os.environ.get("WHISPER_MODEL", "base.en"))
    t.add_argument("--model-dir", default=os.environ.get("WHISPER_MODEL_DIR") or None)
    t.add_argument("--max-seconds", type=float, default=600)
    t.add_argument("--threads", type=int, default=os.cpu_count() or 2)

    v = sub.add_parser("preview")
    v.add_argument("file")
    v.add_argument("out")
    v.add_argument("--frames", type=int, default=4)

    args = p.parse_args()
    try:
        if args.cmd == "transcribe":
            cmd_transcribe(args)
        else:
            cmd_preview(args)
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001 — report any failure as JSON
        emit({"ok": False, "error": f"{type(e).__name__}: {e}"}, 1)


if __name__ == "__main__":
    main()
