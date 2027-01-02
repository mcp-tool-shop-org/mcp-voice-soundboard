"""
CLI Adapter - Command-line interface.

Thin wrapper over compiler + engine.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path


def main(args: list[str] | None = None) -> int:
    """CLI entry point."""
    from voice_soundboard import __version__

    parser = argparse.ArgumentParser(
        prog="voice-soundboard",
        description="Text-to-speech for AI agents and developers",
    )
    
    parser.add_argument("-V", "--version", action="version", version=f"%(prog)s {__version__}")
    subparsers = parser.add_subparsers(dest="command", help="Commands")
    
    # speak command
    speak_parser = subparsers.add_parser("speak", help="Generate speech from text")
    speak_parser.add_argument("text", help="Text to speak")
    speak_parser.add_argument("-v", "--voice", help="Voice ID (e.g., af_bella)")
    speak_parser.add_argument("-p", "--preset", help="Voice preset (e.g., narrator)")
    speak_parser.add_argument("-e", "--emotion", help="Emotion (e.g., happy, calm)")
    speak_parser.add_argument("-s", "--speed", type=float, help="Speed multiplier")
    speak_parser.add_argument("--style", help="Natural language style")
    speak_parser.add_argument("-o", "--output", help="Output filename")
    speak_parser.add_argument("--play", action="store_true", help="Play audio after generation")
    
    # voices command
    subparsers.add_parser("voices", help="List available voices")
    
    # presets command
    subparsers.add_parser("presets", help="List voice presets")
    
    # emotions command
    subparsers.add_parser("emotions", help="List available emotions")
    
    # validate-assets command (v2.1)
    validate_parser = subparsers.add_parser(
        "validate-assets", 
        help="Validate audio event assets"
    )
    validate_parser.add_argument("path", help="Path to assets directory")
    validate_parser.add_argument(
        "--sample-rate", 
        type=int, 
        default=24000,
        help="Expected sample rate (default: 24000)"
    )
    validate_parser.add_argument(
        "--fix",
        action="store_true",
        help="Attempt to fix issues (resample, convert to mono)"
    )
    
    # version command
    subparsers.add_parser("version", help="Show version")

    # compass command (v2.5.10+: Tool Compass v2.6.0+ progressive semantic gateway)
    compass_parser = subparsers.add_parser(
        "compass",
        help="Generate Tool Compass (v2.6.0+) gateway or MCP client config",
    )
    compass_parser.add_argument(
        "--mode",
        default="jam-studio",
        help="Preset server bundle: jam-studio | creative-worlds | solo | full-studio (default: jam-studio)",
    )
    compass_parser.add_argument(
        "--servers",
        help="Comma-separated server subset overriding --mode (voice,jam,humor,storyboard,world,intern,knowledge,polyglot)",
    )
    compass_parser.add_argument(
        "--embedder",
        default="ollama",
        help="Embedding backend: ollama | npu | openai-compatible | hash (default: ollama)",
    )
    compass_parser.add_argument("--embed-url", help="Override embedding endpoint URL")
    compass_parser.add_argument("--embed-model", help="Override embedding model name")
    compass_parser.add_argument(
        "--inline-schemas",
        type=int,
        default=2,
        help="Top-N compass() matches with inlined schemas (0..10, default: 2)",
    )
    compass_parser.add_argument(
        "--local",
        action="store_true",
        help="Point voice backend at local packages/mcp-server/dist/cli.js via node",
    )
    compass_parser.add_argument(
        "--local-server-path",
        help="Explicit path to local cli.js (implies --local)",
    )
    compass_parser.add_argument(
        "--tts-url",
        help="Set VOICE_SOUNDBOARD_TTS_URL in voice backend env",
    )
    compass_parser.add_argument(
        "--voice-backend",
        help="Append --backend=<http|python|mock|none> to voice backend args",
    )
    compass_parser.add_argument(
        "--out",
        help="Atomically write BOM-free UTF-8 compass_config.json to disk",
    )
    compass_parser.add_argument(
        "--client",
        help="Print MCP client config snippet: claude | antigravity | cursor | vscode",
    )
    compass_parser.add_argument(
        "--runner",
        default="npx",
        help="Gateway launcher for --client: npx | uvx | python | docker (default: npx)",
    )
    compass_parser.add_argument(
        "--config-path",
        help="TOOL_COMPASS_CONFIG path for --client (default: --out path or ./compass_config.json)",
    )
    compass_parser.add_argument(
        "--server-name",
        default="tool-compass",
        help="Server key for --client (default: tool-compass)",
    )
    
    parsed = parser.parse_args(args)
    
    if parsed.command is None:
        parser.print_help()
        return 0
    
    if parsed.command == "version":
        print(f"voice-soundboard {__version__}")
        return 0
    
    if parsed.command == "voices":
        return _cmd_voices()
    
    if parsed.command == "presets":
        return _cmd_presets()
    
    if parsed.command == "emotions":
        return _cmd_emotions()
    
    if parsed.command == "speak":
        return _cmd_speak(parsed)
    
    if parsed.command == "validate-assets":
        return _cmd_validate_assets(parsed)

    if parsed.command == "compass":
        return _cmd_compass(parsed)

    return 1


def _cmd_speak(args: argparse.Namespace) -> int:
    """Handle speak command."""
    from voice_soundboard import VoiceEngine
    
    engine = VoiceEngine()
    
    try:
        result = engine.speak(
            args.text,
            voice=args.voice,
            preset=args.preset,
            emotion=args.emotion,
            speed=args.speed,
            style=args.style,
            save_as=args.output,
        )
        
        print(f"Audio saved to: {result.audio_path}")
        print(f"Duration: {result.duration_seconds:.2f}s")
        print(f"Voice: {result.voice_used}")
        
        if args.play:
            _play_audio(result.audio_path)
        
        return 0
        
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def _cmd_voices() -> int:
    """List available voices."""
    from voice_soundboard.compiler import VOICES
    
    print("Available voices:")
    print()
    
    # Group by accent
    by_accent: dict[str, list] = {}
    for voice_id, info in VOICES.items():
        accent = info.accent
        if accent not in by_accent:
            by_accent[accent] = []
        by_accent[accent].append((voice_id, info))
    
    for accent in sorted(by_accent.keys()):
        print(f"  {accent.title()}:")
        for voice_id, info in sorted(by_accent[accent]):
            print(f"    {voice_id:15} - {info.name} ({info.gender}, {info.style})")
        print()
    
    return 0


def _cmd_presets() -> int:
    """List voice presets."""
    from voice_soundboard.compiler import PRESETS
    
    print("Voice presets:")
    print()
    for name, config in PRESETS.items():
        print(f"  {name:15} - {config.description}")
        print(f"                    Voice: {config.voice}, Speed: {config.speed}")
        print()
    
    return 0


def _cmd_emotions() -> int:
    """List available emotions."""
    from voice_soundboard.compiler import EMOTIONS
    
    print("Available emotions:")
    print()
    for name, profile in EMOTIONS.items():
        mods = []
        if profile.speed != 1.0:
            mods.append(f"speed={profile.speed:.2f}")
        if profile.pitch != 1.0:
            mods.append(f"pitch={profile.pitch:.2f}")
        if profile.energy != 1.0:
            mods.append(f"energy={profile.energy:.2f}")
        
        mod_str = ", ".join(mods) if mods else "neutral"
        print(f"  {name:15} - {mod_str}")
    
    return 0


def _cmd_validate_assets(args: argparse.Namespace) -> int:
    """Validate audio event assets (v2.1 feature)."""
    from voice_soundboard.adapters.asset_validator import validate_assets_directory
    
    path = Path(args.path)
    if not path.exists():
        print(f"Error: Directory not found: {path}", file=sys.stderr)
        return 1
    
    results = validate_assets_directory(
        path,
        expected_sample_rate=args.sample_rate,
        fix_issues=args.fix,
    )
    
    # Print results
    print(f"\nAsset Validation: {path}")
    print("=" * 50)
    
    passed = 0
    failed = 0
    fixed = 0
    
    for result in results:
        status = "✅" if result.valid else "❌"
        if result.fixed:
            status = "🔧"
            fixed += 1
        
        if result.valid:
            passed += 1
        else:
            failed += 1
        
        print(f"{status} {result.relative_path}")
        
        if result.valid and not result.fixed:
            info = f"   mono, {result.bit_depth}-bit, {result.sample_rate}Hz, {result.duration:.2f}s"
            print(info)
        
        for issue in result.issues:
            print(f"   ⚠️  {issue}")
    
    print()
    print(f"Passed: {passed}, Failed: {failed}, Fixed: {fixed}")
    
    return 0 if failed == 0 else 1


def _cmd_compass(args: argparse.Namespace) -> int:
    """Generate Tool Compass (v2.6.0+) gateway config or MCP client snippet."""
    import json
    from voice_soundboard.compass import (
        CompassOptionError,
        build_compass_client_config,
        build_compass_config,
        write_compass_config_file,
    )

    try:
        servers = args.servers.split(",") if args.servers is not None else None
        gateway_cfg = build_compass_config(
            mode=args.mode,
            servers=servers,
            embedder=args.embedder,
            embed_url=args.embed_url,
            embed_model=args.embed_model,
            inline_schemas_top_n=args.inline_schemas,
            local=bool(args.local),
            local_server_path=args.local_server_path,
            tts_url=args.tts_url,
            voice_backend=args.voice_backend,
        )

        written_path: str | None = None
        if args.out:
            written_path = write_compass_config_file(args.out, gateway_cfg)

        resolved_config_path = args.config_path or written_path or "./compass_config.json"

        if args.client:
            snippet = build_compass_client_config(
                client=args.client,
                runner=args.runner,
                config_path=resolved_config_path,
                server_name=args.server_name,
            )
            print(json.dumps(snippet, indent=2))
            return 0

        if written_path:
            backends_csv = ", ".join(gateway_cfg["backends"].keys())
            print(f"Wrote Tool Compass config ({backends_csv}) to {written_path}")
            return 0

        print(json.dumps(gateway_cfg, indent=2))
        return 0
    except CompassOptionError as err:
        print(f"voice-soundboard: {err}", file=sys.stderr)
        return 1


def _play_audio(path: Path) -> None:
    """Play audio file (best effort)."""
    try:
        import sounddevice as sd
        import soundfile as sf
        
        data, sr = sf.read(path)
        sd.play(data, sr)
        sd.wait()
    except ImportError:
        print("(Install sounddevice to enable playback)", file=sys.stderr)
    except Exception as e:
        print(f"(Playback failed: {e})", file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main())
