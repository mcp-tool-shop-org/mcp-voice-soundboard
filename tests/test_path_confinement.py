"""Regression tests for path traversal confinement (bb2ecc4e).

Verifies that VoiceEngine._save_audio, compiler._resolve_speaker, and MCP
SpeakTool/StreamTool reject path traversal, separators, drive prefixes,
null bytes, unsafe voice identifiers, and escaping symlinks before writing.
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest
import soundfile as sf

from voice_soundboard.adapters.api import Config, VoiceEngine
from voice_soundboard.compiler import compile_request, compile_stream
from voice_soundboard.compiler.compile import validate_voice_id
from voice_soundboard.mcp import SpeakTool, StreamTool, create_mcp_server


class TestVoiceIdentifierValidation:
    """Tests for strict voice ID validation across compiler and MCP tools."""

    @pytest.mark.parametrize(
        "voice_id",
        [
            "af_bella",
            "bm_george",
            "en_US_lessac_medium",
            "en-US-JennyNeural",
            "v1.0_voice",
            "speaker01",
            "A",
        ],
    )
    def test_valid_voice_ids_accepted(self, voice_id: str) -> None:
        assert validate_voice_id(voice_id) == voice_id
        graph = compile_request("Hello world", voice=voice_id)
        assert graph.speaker.value == voice_id

    @pytest.mark.parametrize(
        "bad_voice",
        [
            "../canary_mcp_voice",
            "..\\canary_mcp_voice",
            "../../etc/passwd",
            "/tmp/canary",
            "\\Windows\\System32\\canary",
            "sub/dir",
            "sub\\dir",
            "af_bella\x00.wav",
            "C:evil",
            "C:\\evil",
            ".hidden",
            "..",
            ".",
            "voice..name",
            "trailing.",
            "has space",
            "voice$bad",
            "voice;cmd",
            "",
        ],
    )
    def test_malicious_voice_ids_rejected(self, bad_voice: str) -> None:
        with pytest.raises(ValueError):
            validate_voice_id(bad_voice)
        if bad_voice:
            with pytest.raises(ValueError):
                compile_request("Hello", voice=bad_voice)
            with pytest.raises(ValueError):
                list(compile_stream(iter(["Hello."]), voice=bad_voice))


class TestVoiceEnginePathConfinement:
    """Tests that VoiceEngine.speak and _save_audio confine all writes to output_dir."""

    def test_valid_save_as_stays_inside_output_dir(self, tmp_path: Path) -> None:
        output_dir = tmp_path / "audio_out"
        engine = VoiceEngine(Config(output_dir=output_dir, backend="mock"))

        res1 = engine.speak("Hello world", save_as="greeting.wav")
        res2 = engine.speak("Second clip", save_as="greeting_no_ext")
        res3 = engine.speak("Auto named", voice="bm_george")

        resolved_base = output_dir.resolve()
        for res in (res1, res2, res3):
            assert res.audio_path.exists()
            assert res.audio_path.resolve().is_relative_to(resolved_base)
            assert res.audio_path.resolve().parent == resolved_base

        assert res1.audio_path.name == "greeting.wav"
        assert res2.audio_path.name == "greeting_no_ext.wav"
        assert res3.audio_path.name.startswith("bm_george_")
        assert list(tmp_path.glob("*.wav")) == []

    @pytest.mark.parametrize(
        "bad_save_as",
        [
            "../canary_save_as.wav",
            "../canary_save_as",
            "..\\canary_save_as.wav",
            "../../outside.wav",
            "/tmp/canary.wav",
            "\\tmp\\canary.wav",
            "C:\\Temp\\canary.wav",
            "C:canary.wav",
            "nested/dir/canary.wav",
            "nested\\dir\\canary.wav",
            "canary\x00.wav",
            "canary\n.wav",
            "..",
            ".",
            ".hidden.wav",
            "foo..bar.wav",
            "trailing.",
            " leading.wav",
            "trailing.wav ",
            "",
            "   ",
            "CON",
            "NUL.wav",
        ],
    )
    def test_malicious_save_as_rejected_before_write(
        self, tmp_path: Path, bad_save_as: str
    ) -> None:
        output_dir = tmp_path / "audio_out"
        engine = VoiceEngine(Config(output_dir=output_dir, backend="mock"))

        with patch.object(sf, "write", wraps=sf.write) as mock_write:
            with pytest.raises(ValueError):
                engine.speak("Hello", save_as=bad_save_as)
            mock_write.assert_not_called()

        assert list(tmp_path.glob("*.wav")) == []
        assert list(output_dir.glob("*.wav")) == []

    def test_direct_save_audio_rejects_traversal_voice_before_write(
        self, tmp_path: Path
    ) -> None:
        output_dir = tmp_path / "audio_out"
        engine = VoiceEngine(Config(output_dir=output_dir, backend="mock"))
        audio = np.zeros(1600, dtype=np.float32)

        with patch.object(sf, "write", wraps=sf.write) as mock_write:
            with pytest.raises(ValueError):
                engine._save_audio(audio, 24000, None, "hello", "../direct_escape")
            mock_write.assert_not_called()

        assert list(tmp_path.glob("*.wav")) == []

    def test_symlink_escape_rejected_before_write(self, tmp_path: Path) -> None:
        output_dir = tmp_path / "audio_out"
        output_dir.mkdir(parents=True, exist_ok=True)
        outside_target = tmp_path / "outside_canary.wav"
        outside_target.write_bytes(b"original-sentinel")
        link_path = output_dir / "sneaky.wav"

        engine = VoiceEngine(Config(output_dir=output_dir, backend="mock"))
        audio = np.zeros(1600, dtype=np.float32)

        # Try creating a real OS symlink when permitted (Linux/macOS/Windows Dev Mode)
        real_symlink_created = False
        try:
            link_path.symlink_to(outside_target)
            real_symlink_created = True
        except OSError:
            real_symlink_created = False

        if real_symlink_created:
            with patch.object(sf, "write", wraps=sf.write) as mock_write:
                with pytest.raises(ValueError, match="symlink"):
                    engine._save_audio(audio, 24000, "sneaky.wav", "hello", "af_bella")
                mock_write.assert_not_called()
            assert outside_target.read_bytes() == b"original-sentinel"

        # Deterministic cross-platform check ensuring symlink & resolve confinement execute
        original_is_symlink = Path.is_symlink

        def fake_is_symlink(self_path: Path) -> bool:
            if self_path.name == "sim_link.wav":
                return True
            return original_is_symlink(self_path)

        with (
            patch.object(Path, "is_symlink", fake_is_symlink),
            patch.object(sf, "write", wraps=sf.write) as mock_write,
        ):
            with pytest.raises(ValueError, match="symlink"):
                engine._save_audio(audio, 24000, "sim_link.wav", "hello", "af_bella")
            mock_write.assert_not_called()

        # Also verify the post-resolve is_relative_to guard fires if resolve escapes base_dir
        original_resolve = Path.resolve

        def fake_resolve(self_path: Path, strict: bool = False) -> Path:
            if self_path.name == "sim_escape.wav":
                return outside_target
            return original_resolve(self_path, strict=strict)

        with (
            patch.object(Path, "resolve", fake_resolve),
            patch.object(sf, "write", wraps=sf.write) as mock_write,
        ):
            with pytest.raises(ValueError, match="escapes"):
                engine._save_audio(audio, 24000, "sim_escape.wav", "hello", "af_bella")
            mock_write.assert_not_called()

        assert outside_target.read_bytes() == b"original-sentinel"


class TestMCPPathTraversalConfinement:
    """Reproduces the bb2ecc4e proof script across VoiceEngine and embedded MCPServer."""

    async def test_mcp_and_engine_traversal_repro_blocked(
        self, tmp_path: Path
    ) -> None:
        output_dir = tmp_path / "out"
        engine = VoiceEngine(Config(output_dir=output_dir, backend="mock"))
        server = create_mcp_server(engine)
        await server.start()

        try:
            resp = await server.call(
                "voice.speak",
                {"text": "hello", "voice": "../canary_mcp_voice"},
            )
            assert not resp.success
            assert resp.error is not None

            with pytest.raises(ValueError):
                engine.speak("hello", save_as="../canary_save_as.wav")

            assert list(tmp_path.glob("*.wav")) == []
            assert list(output_dir.glob("*.wav")) == []
        finally:
            await server.stop()

    async def test_speak_and_stream_tools_fail_fast_on_unsafe_voice(
        self, tmp_path: Path
    ) -> None:
        output_dir = tmp_path / "out"
        engine = VoiceEngine(Config(output_dir=output_dir, backend="mock"))

        with patch.object(engine, "speak", wraps=engine.speak) as mock_speak:
            with pytest.raises(ValueError):
                await SpeakTool().execute(
                    engine, {"text": "hello", "voice": "../canary_mcp_voice"}
                )
            with pytest.raises(ValueError):
                await StreamTool().execute(
                    engine, {"text": "hello", "voice": "..\\canary_stream"}
                )
            mock_speak.assert_not_called()

        assert list(tmp_path.glob("*.wav")) == []
