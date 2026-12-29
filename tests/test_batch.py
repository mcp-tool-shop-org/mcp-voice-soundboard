"""
Tests for v2.1 batch synthesis features.

Tests BatchSynthesizer for processing multiple items efficiently.
"""

from pathlib import Path

import numpy as np
import pytest

from voice_soundboard.engine.backends.mock import MockBackend
from voice_soundboard.graph import ControlGraph, SpeakerRef, TokenEvent
from voice_soundboard.runtime.batch import (
    BatchItem,
    BatchResult,
    BatchSynthesizer,
    batch_synthesize,
)


class TestBatchItem:
    """Tests for BatchItem dataclass."""

    def test_create_from_text(self):
        """Create batch item from text."""
        item = BatchItem(
            index=0,
            text="Hello world",
            voice="af_bella",
        )

        assert item.index == 0
        assert item.text == "Hello world"
        assert item.voice == "af_bella"
        assert not item.success

    def test_create_with_graph_and_audio(self):
        """Create batch item with pre-built graph and synthesized audio."""
        graph = ControlGraph(
            tokens=[TokenEvent(text="Hello")],
            speaker=SpeakerRef.from_voice("af_bella"),
        )
        audio = np.zeros(4800, dtype=np.float32)

        item = BatchItem(
            index=1,
            text="Hello",
            graph=graph,
            audio=audio,
            duration_seconds=0.2,
        )

        assert item.graph is not None
        assert item.success

    def test_item_with_error_not_successful(self):
        """Item with an error reports success=False."""
        item = BatchItem(
            index=0,
            text="Hello",
            audio=None,
            error="Synthesis failed",
        )

        assert not item.success
        assert item.error == "Synthesis failed"


class TestBatchResult:
    """Tests for BatchResult."""

    def test_result_with_mixed_items(self):
        """Result aggregates counts, duration, and failures."""
        audio = np.zeros(4800, dtype=np.float32)
        ok_item = BatchItem(index=0, text="Hello", audio=audio, duration_seconds=0.2)
        failed_item = BatchItem(index=1, text="Oops", error="Synthesis failed")

        result = BatchResult(
            items=[ok_item, failed_item],
            total_time=0.5,
            compile_time=0.1,
            synth_time=0.4,
        )

        assert len(result) == 2
        assert result.success_count == 1
        assert result.failure_count == 1
        assert result.total_duration == pytest.approx(0.2)
        assert result.failures() == [failed_item]
        assert list(result) == [ok_item, failed_item]


class TestBatchSynthesizer:
    """Tests for BatchSynthesizer."""

    @pytest.fixture
    def batch_synth(self):
        """Create a batch synthesizer with mock backend."""
        backend = MockBackend()
        return BatchSynthesizer(backend)

    def test_synthesize_single(self, batch_synth):
        """Synthesize single item."""
        result = batch_synth.synthesize(["Hello world"], voice="af_bella")

        assert len(result) == 1
        assert result.items[0].index == 0
        assert result.items[0].success
        assert result.items[0].audio is not None

    def test_synthesize_multiple(self, batch_synth):
        """Synthesize multiple items."""
        texts = ["Hello", "World", "Goodbye"]

        result = batch_synth.synthesize(texts, voice="af_bella")

        assert len(result) == 3
        assert result.success_count == 3
        assert result.failure_count == 0

    def test_preserves_order(self, batch_synth):
        """Results are in same order as inputs."""
        texts = ["First", "Second", "Third"]

        result = batch_synth.synthesize(texts, voice="af_bella")

        assert [r.index for r in result] == [0, 1, 2]
        assert [r.text for r in result] == texts

    def test_with_custom_compile_fn(self):
        """Synthesize using a custom compile function returning ControlGraphs."""
        backend = MockBackend()

        def custom_compile(text, **kwargs):
            return ControlGraph(
                tokens=[TokenEvent(text=text)],
                speaker=SpeakerRef.from_voice(kwargs.get("voice") or "af_bella"),
            )

        synth = BatchSynthesizer(backend, compile_fn=custom_compile)
        result = synth.synthesize(["Hello", "World"], voice="af_bella")

        assert len(result) == 2
        assert all(r.success for r in result)

    def test_save_to_directory(self, batch_synth, tmp_path: Path):
        """Save results to directory."""
        result = batch_synth.synthesize(["Hello", "World"], voice="af_bella", output_dir=tmp_path)

        files = sorted(tmp_path.glob("*.wav"))
        assert len(files) == 2
        assert all(r.audio_path is not None and r.audio_path.exists() for r in result)

    def test_with_progress_callback(self, batch_synth):
        """Progress callback is called."""
        progress_calls = []

        def on_progress(completed, total):
            progress_calls.append((completed, total))

        batch_synth.synthesize(["Hello", "World"], voice="af_bella", on_progress=on_progress)

        assert progress_calls == [(1, 2), (2, 2)]

    def test_parallel_compile(self):
        """Parallel compilation with multiple workers."""
        synth = BatchSynthesizer(MockBackend(), max_workers=4)
        texts = [f"Text {i}" for i in range(10)]

        result = synth.synthesize(texts, voice="af_bella")

        assert len(result) == 10
        assert result.success_count == 10


class TestConvenienceFunction:
    """Tests for batch_synthesize convenience function."""

    def test_basic_usage(self):
        """Basic convenience function usage."""
        texts = ["Hello", "World", "Goodbye"]

        results = batch_synthesize(texts, voice="af_bella", backend="mock")

        assert len(results) == 3
        assert all(r.success for r in results)

    def test_with_output_dir(self, tmp_path: Path):
        """Save to output directory."""
        texts = ["Hello", "World"]

        results = batch_synthesize(
            texts,
            voice="af_bella",
            backend="mock",
            output_dir=tmp_path,
        )

        files = list(tmp_path.glob("*.wav"))
        assert len(files) == 2
        assert results.success_count == 2
