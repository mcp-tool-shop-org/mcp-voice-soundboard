"""
Offline smoke tests importing all voice_soundboard subpackages and exercising
voice_soundboard.testing.fixtures cleanly under pytest -W error.
"""

from __future__ import annotations

import importlib
from pathlib import Path

import numpy as np
import pytest

import voice_soundboard
from voice_soundboard.testing import (
    SAMPLE_TEXTS,
    create_test_audio,
    create_test_engine,
    create_test_graph,
)
from voice_soundboard.testing.fixtures import (
    AudioBuilder,
    create_test_audio_bytes,
    noise,
    silence,
    tone,
)

PACKAGE_ROOT = Path(voice_soundboard.__file__).resolve().parent

EXPECTED_SUBPACKAGES = sorted(
    p.name
    for p in PACKAGE_ROOT.iterdir()
    if p.is_dir() and (p / "__init__.py").exists() and not p.name.startswith("_")
)


def test_subpackage_discovery_non_empty():
    """Verify subpackage discovery covers the full voice_soundboard package tree."""
    assert len(EXPECTED_SUBPACKAGES) >= 25
    assert "testing" in EXPECTED_SUBPACKAGES
    assert "graph" in EXPECTED_SUBPACKAGES
    assert "compiler" in EXPECTED_SUBPACKAGES
    assert "engine" in EXPECTED_SUBPACKAGES


@pytest.mark.parametrize("subpackage", EXPECTED_SUBPACKAGES)
def test_subpackage_imports_cleanly(subpackage: str):
    """Every voice_soundboard subpackage imports cleanly with zero warnings."""
    mod = importlib.import_module(f"voice_soundboard.{subpackage}")
    assert mod is not None


class TestTestingFixtures:
    """Verify voice_soundboard.testing.fixtures helpers work end-to-end."""

    def test_sample_texts_present(self):
        assert "hello" in SAMPLE_TEXTS
        assert len(SAMPLE_TEXTS) >= 5

    @pytest.mark.parametrize("audio_type", ["tone", "silence", "noise", "speech_like"])
    def test_create_test_audio_types(self, audio_type: str):
        audio = create_test_audio(duration=0.1, sample_rate=24000, audio_type=audio_type)
        assert isinstance(audio, np.ndarray)
        assert audio.dtype == np.float32
        assert len(audio) == 2400

    def test_create_test_audio_bytes(self):
        raw = create_test_audio_bytes(duration=0.1, sample_rate=24000)
        assert isinstance(raw, bytes)
        assert len(raw) == 2400 * 2  # int16 = 2 bytes per sample

    def test_create_test_graph_is_valid_control_graph(self):
        graph = create_test_graph(
            text="Hello world test",
            voice_id="af_bella",
            speed=1.2,
            pitch=1.05,
            energy=0.9,
        )

        assert graph.validate() == []
        assert graph.speaker.type == "voice_id"
        assert graph.speaker.value == "af_bella"
        assert graph.global_speed == 1.2
        assert graph.source_text == "Hello world test"
        assert [t.text for t in graph.tokens] == ["Hello", "world", "test"]
        assert graph.tokens[0].pitch_scale == 1.05
        assert graph.tokens[0].energy_scale == 0.9
        assert graph.tokens[0].pause_after == pytest.approx(0.1)
        assert graph.tokens[-1].pause_after == 0.0

    def test_create_test_engine_speaks_offline(self, tmp_path: Path):
        engine = create_test_engine(backend="mock", output_dir=tmp_path)
        result = engine.speak("Hello from fixture", save_as="fixture_test.wav")

        assert result.audio_path.exists()
        assert result.audio_path.parent == tmp_path

    def test_audio_builder_and_helpers(self):
        built = (
            AudioBuilder(sample_rate=16000)
            .add_silence(0.05)
            .add_tone(440.0, 0.05)
            .add_noise(0.05)
            .add_speech_like(0.05)
            .build()
        )
        assert built.dtype == np.float32
        assert len(built) == int(0.2 * 16000)

        assert len(silence(0.05, sample_rate=16000)) == 800
        assert len(tone(440.0, 0.05, sample_rate=16000)) == 800
        assert len(noise(0.05, sample_rate=16000)) == 800
