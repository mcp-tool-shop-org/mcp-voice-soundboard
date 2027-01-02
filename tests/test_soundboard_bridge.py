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
import sys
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
        json.dumps({"id": "i1", "op": "interrupt"}),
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

    # path synthesis + jf_nezuko -> jf_nezumi alias remapping
    r_path = by_id["s_path"]
    assert r_path["ok"] is True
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

    # unknown voice fallback -> first available voice
    assert by_id["s_fallback"]["ok"] is True
    assert ("Unknown voice falls back", "af_bella", 1.0) in fake_kokoro.calls

    # synthesis failure returns structured SYNTHESIS_FAILED error
    r_err = by_id["s_err"]
    assert r_err["ok"] is False
    assert r_err["error"]["code"] == "SYNTHESIS_FAILED"
    assert "mock synthesis failure" in r_err["error"]["message"]

    # interrupt
    assert by_id["i1"] == {"id": "i1", "ok": True}
