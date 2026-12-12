"""Entry point: python -m soundboard_bridge

NDJSON protocol over stdin/stdout.

Requests (from Node server):
    {"id": "...", "op": "health"}
    {"id": "...", "op": "synthesize", "text": "...", "voice": "...", ...}
    {"id": "...", "op": "interrupt"}

Responses (to Node server):
    {"id": "...", "ok": true, ...}
    {"id": "...", "ok": false, "error": {"code": "...", "message": "..."}}

All logging goes to stderr; stdout is reserved for protocol messages.
"""

import json
import sys
import os
import traceback
from pathlib import Path


def _log(msg: str) -> None:
    """Log to stderr (never stdout — that's the protocol channel)."""
    print(f"[soundboard-bridge] {msg}", file=sys.stderr, flush=True)


def _respond(id: str, payload: dict) -> None:
    """Send a JSON response to stdout."""
    payload["id"] = id
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def _ok(id: str, **kwargs) -> None:
    _respond(id, {"ok": True, **kwargs})


def _err(id: str, code: str, message: str) -> None:
    _respond(id, {"ok": False, "error": {"code": code, "message": message}})


# ── Engine loading ──

_engine = None
_engine_error = None


def _load_engine(output_dir: str | None = None):
    """Lazy-load the voice soundboard engine."""
    global _engine, _engine_error
    if _engine is not None or _engine_error is not None:
        return

    try:
        from voice_soundboard import VoiceEngine, Config

        # Determine output directory: explicit arg > env var > default (cwd/output)
        out = output_dir or os.environ.get("VOICE_SOUNDBOARD_OUTPUT_DIR")
        kwargs = {}
        if out:
            out_path = Path(out)
            out_path.mkdir(parents=True, exist_ok=True)
            kwargs["output_dir"] = out_path
            _log(f"Output dir: {out_path}")

        _engine = VoiceEngine(Config(**kwargs))
        _log(f"Engine loaded: {type(_engine).__name__}")
    except Exception as e:
        _engine_error = str(e)
        _log(f"Engine load failed: {e}")


# ── Operation handlers ──


def handle_health(id: str, _msg: dict) -> None:
    _load_engine()
    if _engine_error:
        _err(id, "BACKEND_UNAVAILABLE", f"Engine failed to load: {_engine_error}")
    else:
        _ok(id, model="voice-soundboard-python", sample_rate=24000)


def handle_synthesize(id: str, msg: dict) -> None:
    text = msg.get("text", "")
    voice = msg.get("voice", "bm_george")
    speed = msg.get("speed", 1.0)
    fmt = msg.get("format", "wav")
    output_dir = msg.get("output_dir")
    artifact_mode = msg.get("artifact_mode", "path")
    mood = msg.get("mood")
    prosody = msg.get("prosody") if isinstance(msg.get("prosody"), dict) else None

    # Map mood -> emotion hint when voice_soundboard supports emotion=
    mood_to_emotion = {
        "dry": "deadpan",
        "roast": "sarcastic",
        "chaotic": "manic",
        "cheeky": "smug",
        "cynic": "exasperated",
        "zoomer": "joy",
    }
    emotion_hint = mood_to_emotion.get(str(mood), None) if mood else None

    # Pass output_dir to engine init (only effective on first load)
    _load_engine(output_dir)
    if _engine is None:
        _err(id, "BACKEND_UNAVAILABLE", f"Engine not available: {_engine_error}")
        return

    try:
        speak_kwargs = {"voice": voice, "speed": speed}
        if emotion_hint:
            try:
                import inspect
                if "emotion" in inspect.signature(_engine.speak).parameters:
                    speak_kwargs["emotion"] = emotion_hint
            except Exception:
                pass
        result = _engine.speak(text, **speak_kwargs)

        if artifact_mode == "base64":
            import base64
            audio_bytes = result.audio_bytes if hasattr(result, "audio_bytes") else None
            if audio_bytes is None and hasattr(result, "audio_path"):
                audio_bytes = Path(result.audio_path).read_bytes()
            if audio_bytes is None:
                _err(id, "SYNTHESIS_FAILED", "No audio bytes available")
                return
            b64 = base64.b64encode(audio_bytes).decode("ascii")
            _ok(
                id,
                audio_bytes_base64=b64,
                duration_ms=getattr(result, "duration_ms", 0),
                sample_rate=getattr(result, "sample_rate", 24000),
                format=fmt,
            )
        else:
            # Path mode — move file to requested output_dir if it differs
            audio_path = Path(str(getattr(result, "audio_path", "")))
            if not audio_path or not audio_path.exists():
                _err(id, "SYNTHESIS_FAILED", "Engine did not produce an audio path")
                return

            if output_dir:
                import shutil
                dest_dir = Path(output_dir)
                dest_dir.mkdir(parents=True, exist_ok=True)
                dest = dest_dir / audio_path.name
                if audio_path.parent.resolve() != dest_dir.resolve():
                    shutil.move(str(audio_path), str(dest))
                    audio_path = dest
            try:
                os.chmod(audio_path, 0o600)
            except OSError:
                pass

            _ok(
                id,
                audio_path=str(audio_path),
                duration_ms=getattr(result, "duration_ms", 0),
                sample_rate=getattr(result, "sample_rate", 24000),
                format=fmt,
            )
    except Exception as e:
        _log(f"Synthesis error: {traceback.format_exc()}")
        _err(id, "SYNTHESIS_FAILED", str(e))


def handle_interrupt(id: str, _msg: dict) -> None:
    _ok(id, interrupted=False)


# ── Main loop ──

HANDLERS = {
    "health": handle_health,
    "synthesize": handle_synthesize,
    "interrupt": handle_interrupt,
}


def main() -> None:
    _log("Bridge started, waiting for NDJSON on stdin...")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError as e:
            _log(f"Invalid JSON: {e}")
            continue

        id = msg.get("id", "unknown")
        op = msg.get("op", "")

        handler = HANDLERS.get(op)
        if handler:
            try:
                handler(id, msg)
            except Exception as e:
                _log(f"Handler error: {traceback.format_exc()}")
                _err(id, "INTERNAL_ERROR", str(e))
        else:
            _err(id, "UNKNOWN_OP", f"Unknown operation: {op}")


if __name__ == "__main__":
    main()
