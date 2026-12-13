"""Unit and CLI parity tests for `voice_soundboard.compass` (`voice-soundboard compass`)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from voice_soundboard import (
    build_compass_client_config,
    build_compass_config,
    write_compass_config_file,
)
from voice_soundboard.adapters.cli import main as cli_main
from voice_soundboard.compass import (
    COMPASS_CLIENTS,
    COMPASS_EMBEDDERS,
    COMPASS_MODES,
    COMPASS_RUNNERS,
    STUDIO_SERVER_IDS,
    VOICE_COMPASS_KEYWORDS,
    CompassOptionError,
)


def test_compass_constants_and_keywords() -> None:
    assert COMPASS_MODES == ("jam-studio", "creative-worlds", "solo", "full-studio")
    assert COMPASS_EMBEDDERS == ("ollama", "npu", "openai-compatible", "hash")
    assert COMPASS_CLIENTS == ("claude", "antigravity", "cursor", "vscode")
    assert COMPASS_RUNNERS == ("npx", "uvx", "python", "docker")
    assert STUDIO_SERVER_IDS == (
        "voice",
        "jam",
        "humor",
        "storyboard",
        "world",
        "intern",
        "knowledge",
        "polyglot",
    )
    assert VOICE_COMPASS_KEYWORDS == (
        "voice",
        "tts",
        "speech",
        "speak",
        "soundboard",
        "dialogue",
        "prosody",
        "ssml",
        "kokoro",
        "piper",
        "lufs",
        "mastering",
        "narrate",
        "sfx",
        "table-read",
        "comedic-voice",
    )


def test_build_compass_config_presets_and_backends() -> None:
    jam = build_compass_config()
    assert jam["embedding_provider"] == "ollama"
    assert jam["ollama_url"] == "http://localhost:11434"
    assert jam["embedding_model"] == "nomic-embed-text"
    assert jam["default_top_k"] == 6
    assert jam["min_confidence"] == 0.25
    assert jam["hybrid_search"] is True
    assert jam["progressive_disclosure"] is True
    assert jam["compass_inline_schemas_top_n"] == 2
    assert jam["auto_sync"] is True
    assert list(jam["backends"].keys()) == ["voice", "jam", "humor"]

    creative = build_compass_config(mode="creative-worlds")
    assert list(creative["backends"].keys()) == [
        "voice",
        "storyboard",
        "world",
        "humor",
        "intern",
    ]

    solo = build_compass_config(mode="solo")
    assert list(solo["backends"].keys()) == ["voice"]

    full = build_compass_config(mode="full-studio")
    assert list(full["backends"].keys()) == list(STUDIO_SERVER_IDS)
    assert full["backends"]["voice"]["args"] == ["-y", "@mcptoolshop/voice-soundboard-mcp"]
    assert full["backends"]["jam"]["args"] == [
        "-y",
        "-p",
        "@mcptoolshop/ai-jam-sessions",
        "ai-jam-sessions-mcp",
    ]
    assert full["backends"]["humor"]["args"] == ["-y", "@mcptoolshop/sensor-humor"]
    assert full["backends"]["storyboard"]["args"] == ["-y", "@storyboard-os/mcp"]
    assert full["backends"]["world"]["args"] == ["-y", "@world-forge/mcp"]
    assert full["backends"]["intern"]["args"] == ["-y", "ollama-intern-mcp"]
    assert full["backends"]["knowledge"]["args"] == [
        "-y",
        "-p",
        "@mcptoolshop/repo-knowledge",
        "rk",
        "mcp",
    ]
    assert full["backends"]["polyglot"]["args"] == ["-y", "@mcptoolshop/polyglot-mcp"]


def test_build_compass_config_embedders_and_local_options() -> None:
    npu = build_compass_config(embedder="npu")
    assert npu["embedding_provider"] == "ollama"
    assert npu["ollama_url"] == "http://127.0.0.1:11491"
    assert npu["embedding_model"] == "bge-base-en-v1.5"
    assert npu["embedding_query_prefix"] == ""
    assert npu["embedding_document_prefix"] == ""

    oai = build_compass_config(embedder="openai-compatible")
    assert oai["embedding_provider"] == "openai-compatible"
    assert oai["embedding_base_url"] == "http://127.0.0.1:1234"
    assert oai["embedding_model"] == "text-embedding-3-small"

    hashed = build_compass_config(
        mode="solo",
        embedder="hash",
        local=True,
        local_server_path="/srv/cli.js",
        tts_url="http://127.0.0.1:19999",
        voice_backend="http",
        inline_schemas_top_n=3,
    )
    assert hashed["embedding_provider"] == "hash"
    assert hashed["compass_inline_schemas_top_n"] == 3
    assert hashed["backends"]["voice"]["command"] == "node"
    assert hashed["backends"]["voice"]["args"] == ["/srv/cli.js", "--backend=http"]
    assert hashed["backends"]["voice"]["env"] == {
        "VOICE_SOUNDBOARD_TTS_URL": "http://127.0.0.1:19999"
    }


def test_build_compass_config_validation_errors() -> None:
    with pytest.raises(CompassOptionError):
        build_compass_config(mode="invalid")
    with pytest.raises(CompassOptionError):
        build_compass_config(embedder="invalid")
    with pytest.raises(CompassOptionError):
        build_compass_config(voice_backend="invalid")
    with pytest.raises(CompassOptionError):
        build_compass_config(inline_schemas_top_n=-1)
    with pytest.raises(CompassOptionError):
        build_compass_config(inline_schemas_top_n=11)
    with pytest.raises(CompassOptionError):
        build_compass_config(inline_schemas_top_n=True)  # type: ignore[arg-type]
    with pytest.raises(CompassOptionError):
        build_compass_config(servers=[""])
    with pytest.raises(CompassOptionError):
        build_compass_config(servers=["voice", "bogus"])


def test_client_config_and_cli_execution(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    vscode = build_compass_client_config(
        client="vscode",
        runner="docker",
        config_path="/opt/compass.json",
    )
    assert "mcp" in vscode
    assert "tool-compass" in vscode["mcp"]["servers"]

    out_file = tmp_path / "compass_config.json"
    written = write_compass_config_file(out_file, build_compass_config(mode="solo", embedder="hash"))
    raw = Path(written).read_bytes()
    assert raw[0] == ord("{")  # BOM-free UTF-8

    rc = cli_main(["compass", "--mode", "solo", "--embedder", "hash"])
    assert rc == 0
    captured = capsys.readouterr()
    assert json.loads(captured.out)["embedding_provider"] == "hash"

    rc_client = cli_main(
        [
            "compass",
            "--mode",
            "jam-studio",
            "--out",
            str(out_file),
            "--client",
            "antigravity",
            "--runner",
            "uvx",
        ]
    )
    assert rc_client == 0
    client_out = json.loads(capsys.readouterr().out)
    assert client_out["mcpServers"]["tool-compass"]["command"] == "uvx"

    rc_err = cli_main(["compass", "--mode", "nonexistent"])
    assert rc_err == 1
    assert "voice-soundboard:" in capsys.readouterr().err
