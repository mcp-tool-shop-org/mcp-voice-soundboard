"""Security regression tests for AuditLogger and AuditSeverity (insight 95587f4c)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import voice_soundboard.security as security_pkg
from voice_soundboard.security import (
    AuditConfig,
    AuditEvent,
    AuditEventType,
    AuditLogger,
    AuditSeverity,
)

ALL_SEVERITIES = [
    AuditSeverity.DEBUG,
    AuditSeverity.INFO,
    AuditSeverity.WARNING,
    AuditSeverity.ERROR,
    AuditSeverity.CRITICAL,
]


class TestAuditSeverityOrdering:
    """Verify numeric severity ranks and top-level exports."""

    def test_exported_in_security_package(self) -> None:
        assert "AuditSeverity" in security_pkg.__all__
        assert security_pkg.AuditSeverity is AuditSeverity

    def test_numeric_levels_and_string_values_preserved(self) -> None:
        expected = [
            (AuditSeverity.DEBUG, "debug", 10),
            (AuditSeverity.INFO, "info", 20),
            (AuditSeverity.WARNING, "warning", 30),
            (AuditSeverity.ERROR, "error", 40),
            (AuditSeverity.CRITICAL, "critical", 50),
        ]
        for sev, expected_val, expected_level in expected:
            assert sev.value == expected_val
            assert sev.level == expected_level

        levels = [sev.level for sev in ALL_SEVERITIES]
        assert levels == sorted(levels)
        assert len(set(levels)) == 5


class TestAuditLoggerSeverityFiltering:
    """Verify all 25 (min_severity, event_severity) pairs and default security_violation behavior."""

    @pytest.mark.parametrize("min_severity", ALL_SEVERITIES)
    @pytest.mark.parametrize("event_severity", ALL_SEVERITIES)
    def test_all_25_severity_combinations(
        self,
        tmp_path: Path,
        min_severity: AuditSeverity,
        event_severity: AuditSeverity,
    ) -> None:
        log_path = tmp_path / f"audit_{min_severity.value}_{event_severity.value}.jsonl"
        callback_events: list[AuditEvent] = []

        config = AuditConfig(
            log_to_file=True,
            log_file_path=log_path,
            min_severity=min_severity,
            async_logging=False,
        )
        logger = AuditLogger(config=config)
        logger.add_callback(callback_events.append)

        try:
            event = logger.log(
                AuditEventType.SECURITY_VIOLATION,
                severity=event_severity,
                message=f"min={min_severity.value},event={event_severity.value}",
            )
            logger.flush()
        finally:
            logger.close()

        should_record = event_severity.level >= min_severity.level
        lines = [line for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]

        if should_record:
            assert event is not None
            assert event.severity is event_severity
            assert len(callback_events) == 1
            assert callback_events[0].event_id == event.event_id
            assert len(lines) == 1
            parsed = json.loads(lines[0])
            assert parsed["severity"] == event_severity.value
            assert parsed["event_type"] == "SECURITY_VIOLATION"
        else:
            assert event is None
            assert callback_events == []
            assert lines == []

    def test_default_logger_records_error_and_critical_security_violations(
        self, tmp_path: Path
    ) -> None:
        """Exact spec regression check for default AuditLogger(min_severity=INFO)."""
        log_path = tmp_path / "default_audit.jsonl"
        logger = AuditLogger(log_file=log_path)

        try:
            info_ctrl = logger.log(
                AuditEventType.AUTH_FAILURE,
                severity=AuditSeverity.INFO,
                message="marker-info-control",
            )
            debug_drop = logger.log(
                AuditEventType.AUTH_SUCCESS,
                severity=AuditSeverity.DEBUG,
                message="marker-debug-dropped",
            )
            err_default = logger.security_violation(message="marker-error-violation")
            crit_explicit = logger.security_violation(
                message="marker-critical-violation",
                severity=AuditSeverity.CRITICAL,
            )
            err_direct = logger.log(
                AuditEventType.PLUGIN_ERROR,
                severity=AuditSeverity.ERROR,
                message="marker-plugin-error",
            )
        finally:
            logger.close()

        assert debug_drop is None
        assert info_ctrl is not None
        assert err_default is not None
        assert crit_explicit is not None
        assert err_direct is not None

        records = [
            json.loads(line)
            for line in log_path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        messages = [r["message"] for r in records]
        severities = [r["severity"] for r in records]

        assert messages == [
            "marker-info-control",
            "marker-error-violation",
            "marker-critical-violation",
            "marker-plugin-error",
        ]
        assert severities == ["info", "error", "critical", "error"]

    def test_sensitive_metadata_redaction_and_event_filters(self, tmp_path: Path) -> None:
        log_path = tmp_path / "redacted.jsonl"
        config = AuditConfig(
            log_to_file=True,
            log_file_path=log_path,
            min_severity=AuditSeverity.DEBUG,
            event_types_exclude=[AuditEventType.RATE_LIMIT_CHECK],
            async_logging=False,
        )
        logger = AuditLogger(config=config)

        try:
            excluded = logger.log(
                AuditEventType.RATE_LIMIT_CHECK,
                severity=AuditSeverity.CRITICAL,
            )
            recorded = logger.log(
                AuditEventType.SECRET_ACCESSED,
                severity=AuditSeverity.WARNING,
                metadata={
                    "api_key": "sk-live-secret-1234",
                    "nested": {"password": "hunter2", "safe": "ok"},
                },
            )
        finally:
            logger.close()

        assert excluded is None
        assert recorded is not None
        assert recorded.metadata["api_key"] == "[REDACTED]"
        assert recorded.metadata["nested"]["password"] == "[REDACTED]"
        assert recorded.metadata["nested"]["safe"] == "ok"
