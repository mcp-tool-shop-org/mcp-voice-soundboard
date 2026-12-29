"""
Tests for v2.3 monitoring module.
"""

import io
import json
from unittest.mock import patch

import pytest

from voice_soundboard.monitoring import (
    ComponentHealth,
    Counter,
    Gauge,
    HealthCheck,
    HealthStatus,
    Histogram,
    LogLevel,
    MetricsCollector,
    StructuredLogger,
)


class TestHealthCheck:
    """Tests for HealthCheck."""

    def test_health_check_creation(self):
        health = HealthCheck()
        assert health is not None
        assert health.is_ready() is True

    def test_register_component(self):
        health = HealthCheck()

        def backend_check():
            return ComponentHealth(
                name="custom_backend",
                status=HealthStatus.HEALTHY,
                message="Backend operational",
            )

        health.register_checker("custom_backend", backend_check)

        result = health.check(force=True)
        assert "custom_backend" in result["components"]
        assert result["components"]["custom_backend"]["status"] == "healthy"
        assert result["status"] == "healthy"
        assert health.is_healthy() is True

    def test_overall_health_degraded(self):
        health = HealthCheck()

        health.register_checker(
            "healthy",
            lambda: ComponentHealth(
                name="healthy",
                status=HealthStatus.HEALTHY,
            ),
        )
        health.register_checker(
            "degraded",
            lambda: ComponentHealth(
                name="degraded",
                status=HealthStatus.DEGRADED,
                message="High latency",
            ),
        )

        result = health.check(force=True)
        assert result["status"] == "degraded"

    def test_overall_health_unhealthy(self):
        health = HealthCheck()

        health.register_checker(
            "healthy",
            lambda: ComponentHealth(
                name="healthy",
                status=HealthStatus.HEALTHY,
            ),
        )
        health.register_checker(
            "unhealthy",
            lambda: ComponentHealth(
                name="unhealthy",
                status=HealthStatus.UNHEALTHY,
                message="Connection failed",
            ),
        )

        result = health.check(force=True)
        assert result["status"] == "unhealthy"


class TestCounter:
    """Tests for Counter metric."""

    def test_counter_increment(self):
        counter = Counter("requests", "Total requests")

        assert counter.get() == 0

        counter.inc()
        assert counter.get() == 1

        counter.inc(5)
        assert counter.get() == 6

    def test_counter_with_labels(self):
        counter = Counter("requests", "Total requests", labels=["method", "status"])

        counter.inc(method="GET", status="200")
        counter.inc(method="POST", status="201")
        counter.inc(method="GET", status="200")

        assert counter.get(method="GET", status="200") == 2
        assert counter.get(method="POST", status="201") == 1


class TestGauge:
    """Tests for Gauge metric."""

    def test_gauge_set(self):
        gauge = Gauge("temperature", "Current temperature")

        gauge.set(25.5)
        assert gauge.get() == 25.5

        gauge.set(30.0)
        assert gauge.get() == 30.0

    def test_gauge_inc_dec(self):
        gauge = Gauge("connections", "Active connections")

        gauge.set(10)
        gauge.inc()
        assert gauge.get() == 11

        gauge.dec(3)
        assert gauge.get() == 8


class TestHistogram:
    """Tests for Histogram metric."""

    def test_histogram_observe(self):
        histogram = Histogram(
            "latency",
            "Request latency",
            buckets=[0.01, 0.05, 0.1, 0.5, 1.0],
        )

        histogram.observe(0.008)
        histogram.observe(0.03)
        histogram.observe(0.07)
        histogram.observe(0.3)
        histogram.observe(0.8)

        stats = histogram.get_stats()
        assert stats["count"] == 5
        assert stats["sum"] == pytest.approx(1.208, rel=0.01)

    def test_histogram_percentiles(self):
        histogram = Histogram("response_time", "Response time")

        for i in range(100):
            histogram.observe(i / 100)

        stats = histogram.get_stats()
        assert 0.4 <= stats["p50"] <= 0.6
        assert stats["p99"] > 0.9


class TestMetricsCollector:
    """Tests for MetricsCollector."""

    def test_register_custom_metrics(self):
        collector = MetricsCollector()

        counter = collector.register_counter("test_counter", "A test counter")
        gauge = collector.register_gauge("test_gauge", "A test gauge")
        histogram = collector.register_histogram("test_histogram", "A test histogram")

        assert isinstance(counter, Counter)
        assert isinstance(gauge, Gauge)
        assert isinstance(histogram, Histogram)

    def test_record_and_report(self):
        collector = MetricsCollector()

        collector.record_synthesis(latency_ms=42.0, backend="mock", voice="af_bella")
        collector.set_queue_depth(3)
        collector.set_buffer_fill(0.5)

        report = collector.get_report()
        assert report["synthesis"]["total"] == 1
        assert report["queue_depth"] == 3
        assert report["buffer_fill"] == 0.5

    def test_export_prometheus(self):
        collector = MetricsCollector()

        collector.record_synthesis(latency_ms=25.0, backend="mock", voice="af_bella")
        collector.record_error("timeout")
        collector.set_queue_depth(2)

        output = collector.export_prometheus()

        assert "voice_soundboard_synthesis_total" in output
        assert 'backend="mock"' in output
        assert "voice_soundboard_errors_total" in output
        assert 'type="timeout"' in output
        assert "voice_soundboard_queue_depth 2" in output


class TestStructuredLogger:
    """Tests for StructuredLogger."""

    def test_log_levels(self):
        stream = io.StringIO()
        logger = StructuredLogger("test", level=LogLevel.DEBUG, output=stream)

        logger.debug("evt_debug", "debug message")
        logger.info("evt_info", "info message")
        logger.warning("evt_warn", "warning message")
        logger.error("evt_err", "error message")

        lines = [line for line in stream.getvalue().splitlines() if line]
        assert len(lines) == 4

    def test_structured_fields(self):
        stream = io.StringIO()
        logger = StructuredLogger("test", output=stream)

        with patch.object(logger, "_emit") as mock_emit:
            logger.info("user_login", "User logged in", user_id=123, ip="192.168.1.1")

            mock_emit.assert_called_once()
            record = mock_emit.call_args[0][0]
            assert record.event == "user_login"
            assert record.data["user_id"] == 123
            assert record.data["ip"] == "192.168.1.1"

    def test_bind_context(self):
        stream = io.StringIO()
        logger = StructuredLogger("test", output=stream)

        bound = logger.bind(request_id="abc123")

        with patch.object(bound, "_emit") as mock_emit:
            bound.info("processing", "Processing")

            mock_emit.assert_called_once()
            record = mock_emit.call_args[0][0]
            assert record.data.get("request_id") == "abc123"

    def test_json_output(self):
        stream = io.StringIO()
        logger = StructuredLogger("test", output=stream, json_format=True)

        logger.info("test_event", "Test message", key="value")

        parsed = json.loads(stream.getvalue().strip())
        assert parsed["event"] == "test_event"
        assert parsed["message"] == "Test message"
        assert parsed["key"] == "value"


class TestLogLevel:
    """Tests for LogLevel enum."""

    def test_log_level_ordering(self):
        assert LogLevel.DEBUG.numeric < LogLevel.INFO.numeric
        assert LogLevel.INFO.numeric < LogLevel.WARNING.numeric
        assert LogLevel.WARNING.numeric < LogLevel.ERROR.numeric
        assert LogLevel.ERROR.numeric < LogLevel.CRITICAL.numeric

    def test_level_filtering(self):
        stream = io.StringIO()
        logger = StructuredLogger("test", level=LogLevel.WARNING, output=stream)

        emissions = []
        logger._emit = lambda record: emissions.append(record)

        logger.debug("d", "debug")
        logger.info("i", "info")
        logger.warning("w", "warning")
        logger.error("e", "error")

        levels = [r.level for r in emissions]
        assert "debug" not in levels
        assert "info" not in levels
        assert "warning" in levels
        assert "error" in levels
