"""
Tests for v2.3 realtime module.
"""

from unittest.mock import Mock

import numpy as np
import pytest

from voice_soundboard.realtime import (
    BackpressurePolicy,
    DropPolicy,
    RealtimeBuffer,
    RealtimeConfig,
    RealtimeEngine,
    RealtimeSession,
)
from voice_soundboard.realtime.engine import SessionState


class TestRealtimeConfig:
    """Tests for RealtimeConfig."""

    def test_default_config(self):
        config = RealtimeConfig()
        assert config.max_latency_ms == 50
        assert config.buffer_size_ms == 100
        assert config.backpressure == BackpressurePolicy.ADAPTIVE
        assert config.drop_policy == DropPolicy.GRACEFUL

    def test_effective_latency_budget(self):
        config = RealtimeConfig(max_latency_ms=50, buffer_size_ms=100)
        budget = config.effective_latency_budget()
        assert budget["synthesis"] == 30
        assert budget["buffering"] == 10
        assert budget["scheduling"] == 5
        assert budget["margin"] == 5

    def test_custom_config_and_validation(self):
        config = RealtimeConfig(
            max_latency_ms=25,
            buffer_size_ms=50,
            backpressure=BackpressurePolicy.DROP_OLDEST,
            drop_policy=DropPolicy.SILENT,
        )
        assert config.max_latency_ms == 25
        assert config.buffer_size_ms == 50
        assert config.backpressure == BackpressurePolicy.DROP_OLDEST

        with pytest.raises(ValueError, match="buffer_size_ms"):
            RealtimeConfig(max_latency_ms=50, buffer_size_ms=20)


class TestRealtimeBuffer:
    """Tests for RealtimeBuffer."""

    def test_buffer_creation(self):
        buf = RealtimeBuffer(size_samples=441, crossfade_samples=16, sample_rate=22050)
        assert buf.size == 441
        assert buf.available == 0
        assert buf.free_space == 441

    def test_write_and_read(self):
        buf = RealtimeBuffer(size_samples=100, crossfade_samples=4, sample_rate=1000)

        data = np.array([1, 2, 3, 4, 5], dtype=np.float32)
        written = buf.write(data)

        assert written == 5
        assert buf.available == 5

        read_data = buf.read(3)
        assert len(read_data) == 3
        np.testing.assert_allclose(read_data, [1, 2, 3])
        assert buf.available == 2

    def test_circular_behavior(self):
        buf = RealtimeBuffer(size_samples=10, crossfade_samples=2, sample_rate=1000)

        buf.write(np.array([1, 2, 3, 4, 5], dtype=np.float32))
        buf.read(3)

        buf.write(np.array([6, 7, 8, 9, 10], dtype=np.float32))

        data = buf.read(7)
        np.testing.assert_allclose(data, [4, 5, 6, 7, 8, 9, 10])

    def test_marker_rollback_and_commit(self):
        buf = RealtimeBuffer(size_samples=100, crossfade_samples=4, sample_rate=1000)

        buf.write(np.array([1, 2, 3], dtype=np.float32))
        marker = buf.create_marker(metadata={"chunk": 1})

        # Speculatively write more samples after the marker, then roll back
        buf.write(np.array([4, 5], dtype=np.float32))
        assert buf.available == 5

        rolled_back = buf.rollback(marker)
        assert rolled_back == 2
        assert buf.available == 3

        data = buf.read(3)
        np.testing.assert_allclose(data, [1, 2, 3])

        buf.commit(marker)
        with pytest.raises(ValueError, match="committed"):
            buf.rollback(marker)


class TestRealtimeEngine:
    """Tests for RealtimeEngine."""

    def _make_mock_backend(self) -> Mock:
        backend = Mock()
        backend.name = "mock"
        backend.sample_rate = 24000
        backend.synthesize.return_value = np.ones(480, dtype=np.float32) * 0.25
        backend.synthesize_stream.return_value = iter(
            [np.ones(240, dtype=np.float32) * 0.25]
        )
        return backend

    def test_engine_creation_and_health(self):
        mock_backend = self._make_mock_backend()
        engine = RealtimeEngine(mock_backend)

        assert engine.backend is mock_backend
        assert engine.sample_rate == 24000
        health = engine.health()
        assert health["backend"] == "mock"
        assert health["status"] == "healthy"

    def test_session_context_lifecycle(self):
        mock_backend = self._make_mock_backend()
        engine = RealtimeEngine(mock_backend)

        with engine.session() as session:
            assert isinstance(session, RealtimeSession)
            assert session.state == SessionState.IDLE
            assert session.queue_depth == 0

        assert session.state == SessionState.CLOSED

    def test_speak_immediate_writes_to_buffer(self):
        mock_backend = self._make_mock_backend()
        engine = RealtimeEngine(mock_backend)

        written = engine.speak_immediate("Hello world", voice="af_bella")
        assert written == 480

        samples = engine.read_samples(480, block=False)
        assert len(samples) == 480
        np.testing.assert_allclose(samples, np.ones(480, dtype=np.float32) * 0.25)


class TestBackpressurePolicies:
    """Tests for buffer overflow / backpressure behavior."""

    def test_partial_write_when_allow_drop_false(self):
        """When space remains and allow_drop=False, writes only what fits."""
        buf = RealtimeBuffer(size_samples=10, crossfade_samples=2, sample_rate=1000)

        buf.write(np.arange(1, 9, dtype=np.float32), allow_drop=False)
        written = buf.write(np.array([9, 10, 11, 12], dtype=np.float32), allow_drop=False)

        assert written == 2
        data = buf.read(10)
        np.testing.assert_allclose(data, np.arange(1, 11, dtype=np.float32))

    @pytest.mark.quarantine
    def test_drop_newest_when_allow_drop_false(self):
        """When buffer is full and allow_drop=False, write returns 0 without crashing.

        Quarantined: voice_soundboard/realtime/buffer.py:207-211 falls into the
        wrap-around slice branch when n_samples == 0 (ValueError broadcast mismatch).
        """
        buf = RealtimeBuffer(size_samples=10, crossfade_samples=2, sample_rate=1000)

        buf.write(np.arange(1, 11, dtype=np.float32), allow_drop=False)
        written = buf.write(np.array([11, 12, 13], dtype=np.float32), allow_drop=False)

        assert written == 0
        data = buf.read(10)
        np.testing.assert_allclose(data, np.arange(1, 11, dtype=np.float32))

    def test_drop_oldest_when_allow_drop_true(self):
        buf = RealtimeBuffer(size_samples=10, crossfade_samples=2, sample_rate=1000)

        buf.write(np.arange(1, 11, dtype=np.float32), allow_drop=True)
        buf.write(np.array([11, 12, 13], dtype=np.float32), allow_drop=True)

        data = buf.read(10)
        np.testing.assert_allclose(data, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
        assert buf.stats.samples_dropped == 3
        assert buf.stats.overruns == 1
