"""
Offline NDJSON contract tests for the shipped Python stdio bridge:
packages/mcp-server/backend-python/soundboard_bridge/__main__.py.

All tests mock kokoro_onnx and model downloads so CI stays 100% offline.
"""

from __future__ import annotations

import base64
import importlib.util
import io
import json
import queue
import sys
import threading
import types
import wave
from pathlib import Path

import numpy as np
import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
BRIDGE_MAIN = (
    REPO_ROOT
    / "packages"
    / "mcp-server"
    / "backend-python"
    / "soundboard_bridge"
    / "__main__.py"
)


@pytest.mark.parametrize("flag", ["-h", "--help", "--unknown"])
def test_cli_exits_before_bridge_setup(flag, monkeypatch, capsys):
    bridge = _load_bridge_module()
    monkeypatch.setattr(sys, "argv", ["soundboard_bridge", flag])
    monkeypatch.setattr(bridge, "ensure_deps", lambda: pytest.fail("unexpected dependency setup"))
    monkeypatch.setattr(bridge, "download_model", lambda: pytest.fail("unexpected model setup"))
    with pytest.raises(SystemExit) as exit_info:
        bridge.main()

    captured = capsys.readouterr()
    if flag == "--unknown":
        assert exit_info.value.code == 2
        assert captured.out == ""
        assert "--unknown" in captured.err
    else:
        assert exit_info.value.code == 0
        assert "soundboard_bridge" in captured.out
        assert "stdin" in captured.out and "stdout" in captured.out
        assert captured.err == ""


def _load_bridge_module():
    spec = importlib.util.spec_from_file_location("soundboard_bridge_main", BRIDGE_MAIN)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _FakeKokoro:
    """Deterministic offline stand-in for kokoro_onnx.Kokoro."""

    def __init__(self, model_path: str, voices_path: str):
        self.model_path = model_path
        self.voices_path = voices_path
        self.calls: list[tuple[str, str, float]] = []
        self._voices = ["af_bella", "bm_george", "jf_nezumi", "zf_xiaobei"]

    def get_voices(self) -> list[str]:
        return list(self._voices)

    def create(self, text: str, voice: str = "af_bella", speed: float = 1.0):
        self.calls.append((text, voice, speed))
        if text == "__TRIGGER_ERROR__":
            raise RuntimeError("mock synthesis failure")
        sr = 24000
        samples = np.linspace(-0.5, 0.5, 2400, dtype=np.float32)
        return samples, sr


def test_orphaned_bridge_copy_is_removed():
    """Only packages/mcp-server/backend-python exists; legacy duplicate is deleted."""
    assert BRIDGE_MAIN.exists()
    assert not (REPO_ROOT / "packages" / "backend-python").exists()


def test_ensure_deps_respects_disable_auto_pip(monkeypatch):
    """ensure_deps fails closed when kokoro_onnx is absent and auto-pip is disabled."""
    bridge = _load_bridge_module()
    monkeypatch.setenv("VOICE_SOUNDBOARD_DISABLE_AUTO_PIP", "1")
    monkeypatch.setitem(sys.modules, "kokoro_onnx", None)

    with pytest.raises(RuntimeError, match="VOICE_SOUNDBOARD_DISABLE_AUTO_PIP=1"):
        bridge.ensure_deps()


def test_download_model_respects_disable_auto_download(monkeypatch, tmp_path: Path):
    """download_model fails closed when model files are missing and auto-download is off."""
    bridge = _load_bridge_module()
    monkeypatch.setenv("VOICE_SOUNDBOARD_CACHE_DIR", str(tmp_path))
    monkeypatch.setenv("VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD", "1")

    with pytest.raises(RuntimeError, match="VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD=1"):
        bridge.download_model()


def test_download_model_uses_existing_cache_files(monkeypatch, tmp_path: Path):
    """download_model returns cached paths without network access when files exist."""
    bridge = _load_bridge_module()
    model_file = tmp_path / bridge.MODEL_FILE
    voices_file = tmp_path / bridge.VOICES_FILE
    model_file.write_bytes(b"model")
    voices_file.write_bytes(b"voices")

    monkeypatch.setenv("VOICE_SOUNDBOARD_CACHE_DIR", str(tmp_path))
    monkeypatch.setenv("VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD", "1")

    got_model, got_voices = bridge.download_model()
    assert got_model == str(model_file)
    assert got_voices == str(voices_file)


def test_pcm_to_wav_produces_valid_clamped_wav():
    """pcm_to_wav writes a valid 16-bit mono RIFF/WAVE header and clamps samples."""
    bridge = _load_bridge_module()
    samples = np.array([-2.0, -0.5, 0.0, 0.5, 2.0], dtype=np.float32)

    wav_bytes = bridge.pcm_to_wav(samples, 24000)

    assert wav_bytes[:4] == b"RIFF"
    assert wav_bytes[8:12] == b"WAVE"
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 24000
        assert wf.getnframes() == len(samples)
        pcm = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16)

    assert pcm[0] == -32767
    assert pcm[-1] == 32767


def _run_bridge_session(monkeypatch, tmp_path: Path, lines: list[str]):
    """Run bridge.main() over synthetic NDJSON lines with a fake Kokoro backend."""
    bridge = _load_bridge_module()

    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    (cache_dir / bridge.MODEL_FILE).write_bytes(b"model")
    (cache_dir / bridge.VOICES_FILE).write_bytes(b"voices")

    created_instances: list[_FakeKokoro] = []

    def _kokoro_factory(model_path: str, voices_path: str) -> _FakeKokoro:
        inst = _FakeKokoro(model_path, voices_path)
        created_instances.append(inst)
        return inst

    fake_mod = types.ModuleType("kokoro_onnx")
    fake_mod.Kokoro = _kokoro_factory  # type: ignore[attr-defined]

    monkeypatch.setenv("VOICE_SOUNDBOARD_CACHE_DIR", str(cache_dir))
    monkeypatch.setenv("VOICE_SOUNDBOARD_DISABLE_AUTO_PIP", "1")
    monkeypatch.setenv("VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD", "1")
    monkeypatch.setitem(sys.modules, "kokoro_onnx", fake_mod)

    fake_stdin = io.StringIO("\n".join(lines) + "\n")
    fake_stdout = io.StringIO()
    fake_stderr = io.StringIO()

    monkeypatch.setattr(sys, "stdin", fake_stdin)
    monkeypatch.setattr(sys, "stdout", fake_stdout)
    monkeypatch.setattr(sys, "stderr", fake_stderr)
    monkeypatch.setattr(sys, "argv", ["soundboard_bridge"])

    bridge.main()

    responses = [
        json.loads(line)
        for line in fake_stdout.getvalue().splitlines()
        if line.strip()
    ]
    assert len(created_instances) == 1
    return responses, created_instances[0]


def test_bridge_ndjson_protocol_contract(monkeypatch, tmp_path: Path):
    """End-to-end offline contract test for health, synthesize, prosody, errors, and interrupt."""
    out_dir = tmp_path / "audio_out"

    requests = [
        "",
        "{not valid json",
        json.dumps({"id": "h1", "op": "health"}),
        json.dumps({"id": "i1", "op": "interrupt"}),
        json.dumps(
            {
                "id": "s_b64",
                "op": "synthesize",
                "text": "Hello bridge",
                "voice": "af_bella",
                "speed": 1.1,
                "artifact_mode": "base64",
            }
        ),
        json.dumps(
            {
                "id": "s_path",
                "op": "synthesize",
                "text": "Save to disk",
                "voice": "jf_nezuko",
                "artifact_mode": "path",
                "output_dir": str(out_dir),
            }
        ),
        json.dumps(
            {
                "id": "s_pitch_en",
                "op": "synthesize",
                "text": "Pitch shift English",
                "voice": "af_bella",
                "artifact_mode": "base64",
                "prosody": {"pitchShiftSemitones": 2.0},
            }
        ),
        json.dumps(
            {
                "id": "s_pitch_zh",
                "op": "synthesize",
                "text": "Tonal Chinese voice skips pitch shift",
                "voice": "zf_xiaobei",
                "artifact_mode": "base64",
                "prosody": {"pitchShiftSemitones": 2.0},
            }
        ),
        json.dumps(
            {
                "id": "s_fallback",
                "op": "synthesize",
                "text": "Unknown voice falls back",
                "voice": "nonexistent_voice",
                "artifact_mode": "base64",
            }
        ),
        json.dumps(
            {
                "id": "s_err",
                "op": "synthesize",
                "text": "__TRIGGER_ERROR__",
                "voice": "af_bella",
                "artifact_mode": "base64",
            }
        ),
    ]

    responses, fake_kokoro = _run_bridge_session(monkeypatch, tmp_path, requests)
    by_id = {resp["id"]: resp for resp in responses}

    # health
    assert by_id["h1"] == {
        "id": "h1",
        "ok": True,
        "model": "kokoro-v1.1-onnx",
        "voices": 4,
    }

    # base64 synthesis
    r_b64 = by_id["s_b64"]
    assert r_b64["ok"] is True
    assert r_b64["sample_rate"] == 24000
    assert r_b64["format"] == "wav"
    assert r_b64["duration_ms"] == 100
    wav_data = base64.b64decode(r_b64["audio_bytes_base64"])
    assert wav_data[:4] == b"RIFF"

    # path synthesis + jf_nezuko -> jf_nezumi alias remapping reported transparently
    r_path = by_id["s_path"]
    assert r_path["ok"] is True
    assert r_path["voice_used"] == "jf_nezumi"
    assert r_path["voice_substituted"] is True
    assert r_path["requested_voice"] == "jf_nezuko"
    saved = Path(r_path["audio_path"])
    assert saved.exists()
    assert saved.parent == out_dir
    assert saved.read_bytes()[:4] == b"RIFF"
    assert ("Save to disk", "jf_nezumi", 1.0) in fake_kokoro.calls

    # pitch shift applied to non-tonal English (changes duration), skipped for tonal Chinese
    r_pitch_en = by_id["s_pitch_en"]
    r_pitch_zh = by_id["s_pitch_zh"]
    assert r_pitch_en["ok"] is True
    assert r_pitch_zh["ok"] is True
    assert r_pitch_en["duration_ms"] < 100  # resampled upward in pitch -> shorter duration
    assert r_pitch_zh["duration_ms"] == 100  # tonal voice untouched
    assert "prosody.pitchShiftSemitones" in r_pitch_zh["ignored_controls"]

    # unknown voice fallback -> first available voice, reported transparently
    r_fallback = by_id["s_fallback"]
    assert r_fallback["ok"] is True
    assert r_fallback["voice_used"] == "af_bella"
    assert r_fallback["voice_substituted"] is True
    assert r_fallback["requested_voice"] == "nonexistent_voice"
    assert ("Unknown voice falls back", "af_bella", 1.0) in fake_kokoro.calls

    # synthesis failure returns structured SYNTHESIS_FAILED error
    r_err = by_id["s_err"]
    assert r_err["ok"] is False
    assert r_err["error"]["code"] == "SYNTHESIS_FAILED"
    assert "mock synthesis failure" in r_err["error"]["message"]

    # idle interrupt honestly reports interrupted=False
    assert by_id["i1"] == {"id": "i1", "ok": True, "interrupted": False}


def test_bridge_formats_raw_and_rejects_unsupported(monkeypatch, tmp_path: Path):
    """Bridge honors raw PCM format and fails closed on unsupported non-WAV formats (mp3/ogg)."""
    out_dir = tmp_path / "raw_out"
    requests = [
        json.dumps(
            {
                "id": "raw_b64",
                "op": "synthesize",
                "text": "Raw inline",
                "voice": "af_bella",
                "format": "raw",
                "artifact_mode": "base64",
            }
        ),
        json.dumps(
            {
                "id": "raw_path",
                "op": "synthesize",
                "text": "Raw disk",
                "voice": "af_bella",
                "format": "raw",
                "artifact_mode": "path",
                "output_dir": str(out_dir),
            }
        ),
        json.dumps(
            {
                "id": "mp3_err",
                "op": "synthesize",
                "text": "MP3 requested",
                "voice": "af_bella",
                "format": "mp3",
                "artifact_mode": "base64",
            }
        ),
        json.dumps(
            {
                "id": "ogg_err",
                "op": "synthesize",
                "text": "OGG requested",
                "voice": "af_bella",
                "format": "ogg",
                "artifact_mode": "base64",
            }
        ),
    ]

    responses, _ = _run_bridge_session(monkeypatch, tmp_path, requests)
    by_id = {resp["id"]: resp for resp in responses}

    r_raw_b64 = by_id["raw_b64"]
    assert r_raw_b64["ok"] is True
    assert r_raw_b64["format"] == "raw"
    raw_bytes = base64.b64decode(r_raw_b64["audio_bytes_base64"])
    assert raw_bytes[:4] != b"RIFF"
    assert len(raw_bytes) == 2400 * 2  # 2400 16-bit PCM samples

    r_raw_path = by_id["raw_path"]
    assert r_raw_path["ok"] is True
    assert r_raw_path["format"] == "raw"
    saved = Path(r_raw_path["audio_path"])
    assert saved.suffix == ".raw"
    assert saved.read_bytes() == raw_bytes

    for err_id, fmt in (("mp3_err", "mp3"), ("ogg_err", "ogg")):
        r_err = by_id[err_id]
        assert r_err["ok"] is False
        assert r_err["error"]["code"] == "SYNTHESIS_FAILED"
        assert fmt in r_err["error"]["message"]


def test_bridge_mood_archetype_and_prosody_controls(monkeypatch, tmp_path: Path):
    """Bridge honors mood, archetype, kokoro engineHints, rateMultiplier, energy slider, and reports ignored controls."""
    requests = [
        json.dumps(
            {
                "id": "mood_dry",
                "op": "synthesize",
                "text": "Dry delivery",
                "voice": "af_bella",
                "mood": "dry",
                "artifact_mode": "base64",
            }
        ),
        json.dumps(
            {
                "id": "arch_crooner",
                "op": "synthesize",
                "text": "Smooth crooner",
                "voice": "bm_george",
                "archetype": "crooner",
                "artifact_mode": "base64",
            }
        ),
        json.dumps(
            {
                "id": "hints_and_energy",
                "op": "synthesize",
                "text": "Hinted voice and speed",
                "artifact_mode": "base64",
                "prosody": {
                    "engineHints": {"kokoro": {"voice": "af_bella", "speed": 1.25}},
                    "sliders": {"energy": 1.5, "sarcasm": 1.4, "chaos": 1.3},
                    "contourVariance": 0.8,
                    "punchlineRateMultiplier": 0.85,
                    "prePunchBeatMs": 300,
                },
            }
        ),
        json.dumps(
            {
                "id": "rate_and_unknown",
                "op": "synthesize",
                "text": "Unknown mood and archetype",
                "voice": "af_bella",
                "mood": "alien",
                "archetype": "operatic",
                "artifact_mode": "base64",
                "prosody": {"rateMultiplier": 1.3},
            }
        ),
    ]

    responses, fake_kokoro = _run_bridge_session(monkeypatch, tmp_path, requests)
    by_id = {resp["id"]: resp for resp in responses}

    assert by_id["mood_dry"]["ok"] is True
    assert ("Dry delivery", "af_bella", 0.94) in fake_kokoro.calls
    assert by_id["mood_dry"]["duration_ms"] > 100  # negative pitch shift lengthens resampled buffer

    assert by_id["arch_crooner"]["ok"] is True
    assert ("Smooth crooner", "bm_george", 0.88) in fake_kokoro.calls

    r_hints = by_id["hints_and_energy"]
    assert r_hints["ok"] is True
    assert r_hints["voice_used"] == "af_bella"
    assert ("Hinted voice and speed", "af_bella", 1.25) in fake_kokoro.calls
    assert set(r_hints["ignored_controls"]) >= {
        "prosody.sliders.sarcasm",
        "prosody.sliders.chaos",
        "prosody.contourVariance",
        "prosody.punchlineRateMultiplier",
        "prosody.prePunchBeatMs",
    }

    r_unknown = by_id["rate_and_unknown"]
    assert r_unknown["ok"] is True
    assert ("Unknown mood and archetype", "af_bella", 1.3) in fake_kokoro.calls
    assert "mood:alien" in r_unknown["ignored_controls"]
    assert "archetype:operatic" in r_unknown["ignored_controls"]


def test_bridge_interrupt_cancels_active_synthesis(monkeypatch, tmp_path: Path):
    """Main stdin loop stays responsive during synthesis and interrupt cancels active + queued work."""
    bridge = _load_bridge_module()

    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    (cache_dir / bridge.MODEL_FILE).write_bytes(b"model")
    (cache_dir / bridge.VOICES_FILE).write_bytes(b"voices")

    started = threading.Event()
    release = threading.Event()

    class _BlockingKokoro(_FakeKokoro):
        def create(self, text: str, voice: str = "af_bella", speed: float = 1.0):
            if text == "__BLOCK__":
                started.set()
                release.wait(timeout=5.0)
            return super().create(text, voice=voice, speed=speed)

    fake_mod = types.ModuleType("kokoro_onnx")
    fake_mod.Kokoro = _BlockingKokoro  # type: ignore[attr-defined]

    monkeypatch.setenv("VOICE_SOUNDBOARD_CACHE_DIR", str(cache_dir))
    monkeypatch.setenv("VOICE_SOUNDBOARD_DISABLE_AUTO_PIP", "1")
    monkeypatch.setenv("VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD", "1")
    monkeypatch.setitem(sys.modules, "kokoro_onnx", fake_mod)

    in_q: queue.Queue[str | None] = queue.Queue()
    out_q: queue.Queue[dict] = queue.Queue()

    class _QueueStdin:
        def __iter__(self):
            return self

        def __next__(self):
            item = in_q.get()
            if item is None:
                raise StopIteration
            return item

    class _QueueStdout:
        def write(self, data: str):
            for line in data.splitlines():
                if line.strip():
                    out_q.put(json.loads(line))
            return len(data)

        def flush(self):
            pass

    monkeypatch.setattr(sys, "stdin", _QueueStdin())
    monkeypatch.setattr(sys, "stdout", _QueueStdout())
    monkeypatch.setattr(sys, "stderr", io.StringIO())
    monkeypatch.setattr(sys, "argv", ["soundboard_bridge"])

    runner = threading.Thread(target=bridge.main, daemon=True)
    runner.start()

    # 1. Start blocking synthesis + queue a second synthesis behind it
    in_q.put(json.dumps({"id": "s_block", "op": "synthesize", "text": "__BLOCK__", "voice": "af_bella"}) + "\n")
    assert started.wait(timeout=3.0), "blocking synthesis did not start"
    in_q.put(json.dumps({"id": "s_queued", "op": "synthesize", "text": "queued", "voice": "af_bella"}) + "\n")

    # 2. Send interrupt while s_block is STILL blocked inside kokoro.create
    in_q.put(json.dumps({"id": "i_active", "op": "interrupt"}) + "\n")
    interrupt_resp = out_q.get(timeout=3.0)
    assert interrupt_resp == {"id": "i_active", "ok": True, "interrupted": True}

    # 3. Release blocking create and close stdin -> both s_block and s_queued fail as interrupted
    release.set()
    in_q.put(None)
    runner.join(timeout=5.0)
    assert not runner.is_alive()

    remaining = {}
    while not out_q.empty():
        msg = out_q.get_nowait()
        remaining[msg["id"]] = msg

    assert remaining["s_block"]["ok"] is False
    assert remaining["s_block"]["error"]["code"] == "SYNTHESIS_FAILED"
    assert "interrupted" in remaining["s_block"]["error"]["message"].lower()

    assert remaining["s_queued"]["ok"] is False
    assert remaining["s_queued"]["error"]["code"] == "SYNTHESIS_FAILED"
    assert "interrupted" in remaining["s_queued"]["error"]["message"].lower()
