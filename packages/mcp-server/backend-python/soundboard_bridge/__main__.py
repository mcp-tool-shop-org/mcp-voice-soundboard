"""
Voice Soundboard Python Bridge — NDJSON stdio protocol.

Auto-downloads Kokoro ONNX model + voices on first run.
Communicates with the Node.js MCP server via newline-delimited JSON on stdin/stdout.

Protocol:
  IN:  {"id": "...", "op": "health"}
  OUT: {"id": "...", "ok": true, "model": "kokoro-v0.19"}

  IN:  {"id": "...", "op": "synthesize", "text": "Hello", "voice": "af_bella", "speed": 1.0,
        "format": "wav", "artifact_mode": "base64"}
  OUT: {"id": "...", "ok": true, "audio_bytes_base64": "...", "duration_ms": 1234,
        "sample_rate": 24000, "format": "wav"}

  IN:  {"id": "...", "op": "interrupt"}
  OUT: {"id": "...", "ok": true}
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import sys
import io
import base64
import struct
import os
import threading
import uuid


GITHUB_RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
MODEL_FILE = "kokoro-v1.0.onnx"
VOICES_FILE = "voices-v1.0.bin"
SUPPORTED_FORMATS = ("wav", "raw")

MOOD_DEFAULTS: dict[str, dict[str, float]] = {
    "dry": {"speed": 0.94, "pitch_st": -0.5},
    "roast": {"speed": 1.05, "pitch_st": -0.3},
    "chaotic": {"speed": 1.15, "pitch_st": 0.6},
    "cheeky": {"speed": 1.06, "pitch_st": 0.4},
    "cynic": {"speed": 0.92, "pitch_st": -0.6},
    "zoomer": {"speed": 1.12, "pitch_st": 0.3},
}

ARCHETYPE_DEFAULTS: dict[str, dict[str, float]] = {
    "narrator": {"speed": 0.98, "pitch_st": 0.0},
    "crooner": {"speed": 0.88, "pitch_st": -0.8},
    "chanteuse": {"speed": 0.90, "pitch_st": 0.5},
    "scatting": {"speed": 1.14, "pitch_st": 0.4},
}


def ensure_deps():
    """Install kokoro-onnx if missing (unless VOICE_SOUNDBOARD_DISABLE_AUTO_PIP=1)."""
    try:
        import kokoro_onnx  # noqa: F401
    except ImportError as exc:
        if os.environ.get("VOICE_SOUNDBOARD_DISABLE_AUTO_PIP") == "1":
            raise RuntimeError(
                "kokoro-onnx is not installed and VOICE_SOUNDBOARD_DISABLE_AUTO_PIP=1 is set. "
                "Install manually with: pip install kokoro-onnx"
            ) from exc
        import subprocess
        print("[bridge] Installing kokoro-onnx...", file=sys.stderr)
        subprocess.check_call(
            [sys.executable, "-m", "pip", "install", "--user", "-q", "kokoro-onnx"],
            stdout=sys.stderr,
            stderr=sys.stderr,
        )


def download_file(url: str, dest: str):
    """Atomically download a file via a PID-scoped temp file so concurrent startups never see partial files."""
    import urllib.request
    filename = os.path.basename(dest)
    tmp_dest = f"{dest}.{os.getpid()}.part"
    print(f"[bridge] Downloading {filename}...", file=sys.stderr)
    try:
        urllib.request.urlretrieve(url, tmp_dest)
        os.replace(tmp_dest, dest)
    finally:
        if os.path.exists(tmp_dest):
            try:
                os.remove(tmp_dest)
            except OSError:
                pass
    size_mb = os.path.getsize(dest) / (1024 * 1024)
    print(f"[bridge] Downloaded {filename} ({size_mb:.0f} MB)", file=sys.stderr)


def download_model():
    """Download Kokoro ONNX model + voices from GitHub releases. Returns (model_path, voices_path)."""
    cache_dir = os.environ.get(
        "VOICE_SOUNDBOARD_CACHE_DIR",
        os.path.join(os.path.expanduser("~"), ".cache", "voice-soundboard"),
    )
    os.makedirs(cache_dir, mode=0o700, exist_ok=True)

    model_path = os.path.join(cache_dir, MODEL_FILE)
    voices_path = os.path.join(cache_dir, VOICES_FILE)
    disable_dl = os.environ.get("VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD") == "1"

    if not os.path.exists(model_path):
        if disable_dl:
            raise RuntimeError(f"Missing {model_path} and VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD=1")
        download_file(f"{GITHUB_RELEASE}/{MODEL_FILE}", model_path)

    if not os.path.exists(voices_path):
        if disable_dl:
            raise RuntimeError(f"Missing {voices_path} and VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD=1")
        download_file(f"{GITHUB_RELEASE}/{VOICES_FILE}", voices_path)

    print(f"[bridge] Model ready: {model_path}", file=sys.stderr)
    return model_path, voices_path


def pcm_to_raw(samples) -> bytes:
    """Convert float32 numpy array to clamped 16-bit signed little-endian PCM bytes."""
    import numpy as np

    pcm = np.clip(samples, -1.0, 1.0)
    pcm = (pcm * 32767).astype(np.int16)
    return pcm.tobytes()


def pcm_to_wav(samples, sample_rate: int) -> bytes:
    """Convert float32 numpy array to WAV bytes."""
    raw = pcm_to_raw(samples)

    # Build WAV header
    buf = io.BytesIO()
    num_channels = 1
    bits_per_sample = 16
    byte_rate = sample_rate * num_channels * bits_per_sample // 8
    block_align = num_channels * bits_per_sample // 8
    data_size = len(raw)

    buf.write(b"RIFF")
    buf.write(struct.pack("<I", 36 + data_size))
    buf.write(b"WAVE")
    buf.write(b"fmt ")
    buf.write(struct.pack("<I", 16))
    buf.write(struct.pack("<H", 1))  # PCM
    buf.write(struct.pack("<H", num_channels))
    buf.write(struct.pack("<I", sample_rate))
    buf.write(struct.pack("<I", byte_rate))
    buf.write(struct.pack("<H", block_align))
    buf.write(struct.pack("<H", bits_per_sample))
    buf.write(b"data")
    buf.write(struct.pack("<I", data_size))
    buf.write(raw)

    return buf.getvalue()


def _resolve_synthesis_controls(msg: dict, available_voices: list[str]) -> tuple[str, str, bool, float, float, float, list[str]]:
    """Resolve voice, speed, pitch, energy gain, and unsupported controls from a synthesize request."""
    prosody = msg.get("prosody") if isinstance(msg.get("prosody"), dict) else None
    engine_hints = prosody.get("engineHints") if prosody and isinstance(prosody.get("engineHints"), dict) else None
    kokoro_hint = engine_hints.get("kokoro") if engine_hints and isinstance(engine_hints.get("kokoro"), dict) else None

    mood = msg.get("mood") if isinstance(msg.get("mood"), str) else None
    archetype = msg.get("archetype") if isinstance(msg.get("archetype"), str) else None
    ignored_controls: list[str] = []

    if mood and mood not in MOOD_DEFAULTS:
        ignored_controls.append(f"mood:{mood}")
    if archetype and archetype not in ARCHETYPE_DEFAULTS:
        ignored_controls.append(f"archetype:{archetype}")

    if "voice" in msg and msg.get("voice"):
        requested_voice = str(msg["voice"])
    elif kokoro_hint and isinstance(kokoro_hint.get("voice"), str) and kokoro_hint["voice"]:
        requested_voice = kokoro_hint["voice"]
    else:
        requested_voice = "bm_george"

    voice = "jf_nezumi" if requested_voice == "jf_nezuko" else requested_voice
    if voice not in available_voices:
        matches = [v for v in available_voices if v.startswith(voice)]
        voice = matches[0] if matches else available_voices[0]
    voice_substituted = voice != requested_voice

    if "speed" in msg and msg.get("speed") is not None:
        raw_speed = float(msg["speed"])
    elif kokoro_hint and kokoro_hint.get("speed") is not None:
        raw_speed = float(kokoro_hint["speed"])
    elif prosody and prosody.get("rateMultiplier") is not None:
        raw_speed = float(prosody["rateMultiplier"])
    elif archetype in ARCHETYPE_DEFAULTS:
        raw_speed = ARCHETYPE_DEFAULTS[archetype]["speed"]
    elif mood in MOOD_DEFAULTS:
        raw_speed = MOOD_DEFAULTS[mood]["speed"]
    else:
        raw_speed = 1.0
    speed = max(0.5, min(2.0, raw_speed))

    if prosody and prosody.get("pitchShiftSemitones") is not None:
        pitch_st = float(prosody["pitchShiftSemitones"])
    elif archetype in ARCHETYPE_DEFAULTS:
        pitch_st = ARCHETYPE_DEFAULTS[archetype]["pitch_st"]
    elif mood in MOOD_DEFAULTS:
        pitch_st = MOOD_DEFAULTS[mood]["pitch_st"]
    else:
        pitch_st = 0.0

    is_tonal_zh = voice.startswith("zf_") or voice.startswith("zm_")
    if is_tonal_zh and abs(pitch_st) >= 0.15:
        ignored_controls.append("prosody.pitchShiftSemitones")

    energy = 1.0
    if prosody:
        sliders = prosody.get("sliders") if isinstance(prosody.get("sliders"), dict) else None
        if sliders:
            if sliders.get("energy") is not None:
                energy = max(0.5, min(1.5, float(sliders["energy"])))
            for slider_key in ("sarcasm", "chaos"):
                if sliders.get(slider_key) is not None and abs(float(sliders[slider_key]) - 1.0) >= 0.05:
                    ignored_controls.append(f"prosody.sliders.{slider_key}")
        for unsupported_key in ("contourVariance", "punchlineRateMultiplier", "prePunchBeatMs"):
            if prosody.get(unsupported_key) is not None:
                ignored_controls.append(f"prosody.{unsupported_key}")

    return requested_voice, voice, voice_substituted, speed, pitch_st, energy, ignored_controls


def main():
    parser = argparse.ArgumentParser(
        prog="soundboard_bridge",
        description="Read newline-delimited JSON requests from stdin and write responses to stdout.",
        epilog="Running without arguments starts the bridge and may install dependencies and download model files.",
        allow_abbrev=False,
    )
    parser.parse_args()
    ensure_deps()

    from kokoro_onnx import Kokoro

    model_path, voices_path = download_model()
    kokoro = Kokoro(model_path, voices_path)
    available_voices = kokoro.get_voices()

    print(f"[bridge] Ready — {len(available_voices)} voices available", file=sys.stderr)

    stdout_lock = threading.Lock()
    jobs_lock = threading.Lock()
    active_jobs: set[threading.Event] = set()

    def write_response(resp: dict) -> None:
        with stdout_lock:
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()

    def run_synthesize(req_id, msg: dict, cancel_event: threading.Event) -> None:
        try:
            if cancel_event.is_set():
                write_response(
                    {
                        "id": req_id,
                        "ok": False,
                        "error": {"code": "SYNTHESIS_FAILED", "message": "Synthesis interrupted"},
                    }
                )
                return

            requested_format = str(msg.get("format") or "wav").lower()
            if requested_format not in SUPPORTED_FORMATS:
                write_response(
                    {
                        "id": req_id,
                        "ok": False,
                        "error": {
                            "code": "SYNTHESIS_FAILED",
                            "message": f"Unsupported output format '{requested_format}': Python bridge supports 'wav' and 'raw'",
                        },
                    }
                )
                return

            text = msg.get("text", "")
            artifact_mode = msg.get("artifact_mode", "base64")
            (
                requested_voice,
                voice,
                voice_substituted,
                speed,
                pitch_st,
                energy,
                ignored_controls,
            ) = _resolve_synthesis_controls(msg, available_voices)

            if voice_substituted:
                print(
                    f"[bridge] Voice '{requested_voice}' substituted with '{voice}'",
                    file=sys.stderr,
                )

            samples, sample_rate = kokoro.create(text, voice=voice, speed=speed)

            if cancel_event.is_set():
                write_response(
                    {
                        "id": req_id,
                        "ok": False,
                        "error": {"code": "SYNTHESIS_FAILED", "message": "Synthesis interrupted"},
                    }
                )
                return

            # Apply subtle F0 / playback pitch shift ONLY for non-tonal voices (never zf_*/zm_*)
            is_tonal_zh = voice.startswith("zf_") or voice.startswith("zm_")
            if not is_tonal_zh and abs(pitch_st) >= 0.15 and len(samples) > 16:
                import numpy as np
                # Clamp to +/-2.5 semitones so formant shift stays natural
                clamped_st = max(-2.5, min(2.5, pitch_st))
                pitch_factor = 2.0 ** (clamped_st / 12.0)
                idx = np.arange(0, len(samples), pitch_factor)
                idx = idx[idx < len(samples) - 1]
                if len(idx) > 8:
                    samples = np.interp(idx, np.arange(len(samples)), samples).astype(samples.dtype)

            if abs(energy - 1.0) >= 0.05 and len(samples) > 0:
                import numpy as np
                gain = max(0.5, min(1.5, 0.7 + 0.3 * energy))
                samples = np.clip(samples * gain, -1.0, 1.0).astype(samples.dtype)

            audio_bytes = (
                pcm_to_wav(samples, sample_rate)
                if requested_format == "wav"
                else pcm_to_raw(samples)
            )
            duration_ms = int(len(samples) / sample_rate * 1000)

            resp: dict = {
                "id": req_id,
                "ok": True,
                "duration_ms": duration_ms,
                "sample_rate": sample_rate,
                "format": requested_format,
                "voice_used": voice,
            }
            if voice_substituted:
                resp["voice_substituted"] = True
                resp["requested_voice"] = requested_voice
            if ignored_controls:
                resp["ignored_controls"] = ignored_controls

            if artifact_mode == "base64":
                resp["audio_bytes_base64"] = base64.b64encode(audio_bytes).decode()
            else:
                output_dir = msg.get("output_dir", os.path.join(os.path.expanduser("~"), ".voice-soundboard"))
                os.makedirs(output_dir, mode=0o700, exist_ok=True)
                audio_path = os.path.join(output_dir, f"vsmcp_{uuid.uuid4().hex[:8]}.{requested_format}")
                with open(audio_path, "wb") as f:
                    f.write(audio_bytes)
                try:
                    os.chmod(audio_path, 0o600)
                except OSError:
                    pass
                resp["audio_path"] = audio_path

            write_response(resp)

        except Exception as e:
            write_response(
                {
                    "id": req_id,
                    "ok": False,
                    "error": {"code": "SYNTHESIS_FAILED", "message": str(e)},
                }
            )
        finally:
            with jobs_lock:
                active_jobs.discard(cancel_event)

    with ThreadPoolExecutor(max_workers=1) as executor:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue

            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue

            req_id = msg.get("id")
            op = msg.get("op")

            if op == "health":
                write_response(
                    {"id": req_id, "ok": True, "model": "kokoro-v1.1-onnx", "voices": len(available_voices)}
                )

            elif op == "synthesize":
                cancel_event = threading.Event()
                with jobs_lock:
                    active_jobs.add(cancel_event)
                executor.submit(run_synthesize, req_id, msg, cancel_event)

            elif op == "interrupt":
                with jobs_lock:
                    had_active = bool(active_jobs)
                    for ev in active_jobs:
                        ev.set()
                write_response({"id": req_id, "ok": True, "interrupted": had_active})


if __name__ == "__main__":
    main()
