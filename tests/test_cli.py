"""Offline contracts for CLI information and playback diagnostics."""

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from voice_soundboard import __version__
from voice_soundboard.adapters import cli


@pytest.mark.parametrize("flag", ["-V", "--version"])
def test_version_flags_match_subcommand(flag, capsys):
    assert cli.main(["version"]) == 0
    expected = capsys.readouterr()
    assert expected.out == f"voice-soundboard {__version__}\n"
    with pytest.raises(SystemExit) as exit_info:
        cli.main([flag])
    assert exit_info.value.code == 0
    assert capsys.readouterr() == expected


@pytest.mark.parametrize("missing", [True, False])
def test_playback_diagnostics_use_stderr(missing, monkeypatch, capsys):
    def unavailable(_data, _rate):
        raise RuntimeError("device unavailable")

    monkeypatch.setitem(sys.modules, "sounddevice", None if missing else SimpleNamespace(play=unavailable))
    monkeypatch.setitem(sys.modules, "soundfile", SimpleNamespace(read=lambda _: ([], 24000)))
    cli._play_audio(Path("synthetic.wav"))
    captured = capsys.readouterr()
    assert captured.out == ""
    assert ("Install sounddevice" if missing else "Playback failed: device unavailable") in captured.err
