"""Offline CLI argument injection regression tests for OrcaAdapter (insight 8d40cea6)."""

from __future__ import annotations

import subprocess
import sys
from typing import Any

import pytest

from voice_soundboard.accessibility.screen_readers.orca import OrcaAdapter


def _make_adapter(monkeypatch: pytest.MonkeyPatch) -> OrcaAdapter:
    """Instantiate OrcaAdapter without touching D-Bus."""
    monkeypatch.setattr(OrcaAdapter, "_connect_dbus", lambda self: None)
    return OrcaAdapter()


class TestOrcaEspeakArgumentInjection:
    """Ensure announcement text is separated from espeak options with '--'."""

    @pytest.mark.parametrize(
        "payload",
        [
            "-w /tmp/pwned.wav",
            "-w/tmp/pwned.wav",
            "-f /etc/passwd",
            "--stdout",
            "--version",
            "-v mb-en1",
            "--",
            "Hello from Orca",
        ],
    )
    def test_speak_via_espeak_inserts_end_of_options_separator(
        self,
        payload: str,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        calls: list[tuple[list[str], dict[str, Any]]] = []

        def _fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
            calls.append((cmd, kwargs))
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        monkeypatch.setattr(subprocess, "run", _fake_run)

        adapter = _make_adapter(monkeypatch)
        adapter._speak_via_espeak(payload)

        assert len(calls) == 1
        cmd, kwargs = calls[0]
        assert cmd == ["espeak", "--", payload]
        assert kwargs.get("capture_output") is True
        assert kwargs.get("timeout") == 30.0

    def test_speak_fallback_uses_end_of_options_separator_without_speechd(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        calls: list[list[str]] = []

        def _fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
            calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        monkeypatch.setitem(sys.modules, "speechd", None)
        monkeypatch.setattr(subprocess, "run", _fake_run)

        adapter = _make_adapter(monkeypatch)
        payload = "-w /tmp/injected.wav"
        adapter.speak(payload)

        assert calls == [["espeak", "--", payload]]

    def test_speak_via_espeak_suppresses_subprocess_errors(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        def _boom(*args: Any, **kwargs: Any) -> Any:
            raise FileNotFoundError("espeak not installed")

        monkeypatch.setattr(subprocess, "run", _boom)

        adapter = _make_adapter(monkeypatch)
        adapter._speak_via_espeak("-w /tmp/ignored.wav")
