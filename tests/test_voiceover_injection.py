"""Security regression tests for VoiceOverAdapter AppleScript injection (insight 9d03fda4)."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from voice_soundboard.accessibility import AccessibilityBridge
from voice_soundboard.accessibility.screen_readers.voiceover import (
    VoiceOverAdapter,
    _VOICEOVER_SPEAK_SCRIPT,
)


class TestVoiceOverAppleScriptInjection:
    """Verify untrusted text is passed strictly via argv after '--', never interpolated into -e."""

    def test_accessibility_bridge_inert_marker_not_interpolated(self) -> None:
        """Exact spec regression check via AccessibilityBridge.announce."""
        inert_input = 'hello\\" -- inert-marker'

        with patch("voice_soundboard.accessibility.screen_readers.voiceover.subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(returncode=0)
            AccessibilityBridge(adapter=VoiceOverAdapter()).announce(inert_input)

        assert mock_run.call_count == 1
        cmd = mock_run.call_args.args[0]
        assert cmd[0] == "osascript"
        assert cmd[1] == "-e"
        script_arg = cmd[2]
        assert script_arg == _VOICEOVER_SPEAK_SCRIPT
        assert "on run argv" in script_arg
        assert "item 1 of argv" in script_arg
        assert "inert-marker" not in script_arg
        assert inert_input not in script_arg
        assert cmd[3] == "--"
        assert cmd[4] == inert_input

    @pytest.mark.parametrize(
        "payload",
        [
            'hello\\" -- inert-marker',
            'quote" & (do shell script "id") & "',
            "single'quote\\backslash",
            "line1\nline2\r\nline3",
            "",
            "-v",
            "--output-file=/tmp/pwn",
            "--",
        ],
    )
    def test_speak_passes_all_payloads_after_double_dash(self, payload: str) -> None:
        adapter = VoiceOverAdapter()

        with patch("voice_soundboard.accessibility.screen_readers.voiceover.subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(returncode=0)
            adapter.speak(payload)

        assert mock_run.call_count == 1
        cmd = mock_run.call_args.args[0]
        assert cmd == ["osascript", "-e", _VOICEOVER_SPEAK_SCRIPT, "--", payload]
        if payload:
            assert payload not in cmd[2]

    def test_speak_with_interrupt_stops_before_speaking(self) -> None:
        adapter = VoiceOverAdapter()
        payload = 'hello\\" -- inert-marker'

        with patch("voice_soundboard.accessibility.screen_readers.voiceover.subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(returncode=0)
            adapter.speak(payload, interrupt=True)

        assert mock_run.call_count == 2
        stop_cmd = mock_run.call_args_list[0].args[0]
        speak_cmd = mock_run.call_args_list[1].args[0]
        assert stop_cmd[0] == "osascript"
        assert "stop speaking" in stop_cmd[2]
        assert speak_cmd == ["osascript", "-e", _VOICEOVER_SPEAK_SCRIPT, "--", payload]

    @pytest.mark.parametrize(
        "payload",
        [
            "-o",
            "--file-format=WAVE",
            "-f /etc/passwd",
            'hello\\" -- inert-marker',
            "",
        ],
    )
    def test_fallback_say_passes_double_dash_before_text(self, payload: str) -> None:
        adapter = VoiceOverAdapter()
        calls: list[list[str]] = []

        def _fake_run(cmd: list[str], *args, **kwargs):
            calls.append(cmd)
            if cmd[0] == "osascript":
                raise FileNotFoundError("osascript not available")
            return MagicMock(returncode=0)

        with patch(
            "voice_soundboard.accessibility.screen_readers.voiceover.subprocess.run",
            side_effect=_fake_run,
        ):
            adapter.speak(payload)

        assert len(calls) == 2
        assert calls[0] == ["osascript", "-e", _VOICEOVER_SPEAK_SCRIPT, "--", payload]
        assert calls[1] == ["say", "--", payload]
