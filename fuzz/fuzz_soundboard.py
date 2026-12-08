"""Atheris fuzz harness for voice_soundboard parsers, validators, and decoders.

Run locally with Atheris (OSS-Fuzz / Linux):
    python fuzz/fuzz_soundboard.py -max_total_time=60
"""

from __future__ import annotations

import sys

import atheris

with atheris.instrument_imports():
    from voice_soundboard.compiler import compile_request
    from voice_soundboard.compiler.text import normalize_text, tokenize
    from voice_soundboard.formats.converter import AudioFormat, FormatConverter
    from voice_soundboard.security.validation import InputValidator, SSMLSanitizer, ValidationConfig


def TestOneInput(data: bytes) -> None:
    """Exercise text compiler, SSML sanitizer, and WAV/PCM decoder with fuzzed bytes."""
    fdp = atheris.FuzzedDataProvider(data)
    text = fdp.ConsumeUnicodeNoSurrogates(512)
    raw = fdp.ConsumeBytes(512)

    # 1. Text normalization, tokenization, and request compilation
    normalize_text(text)
    tokenize(text, normalize=fdp.ConsumeBool())
    compile_request(
        text,
        voice=fdp.ConsumeUnicodeNoSurrogates(32) or None,
        emotion=fdp.ConsumeUnicodeNoSurrogates(24) or None,
        style=fdp.ConsumeUnicodeNoSurrogates(64) or None,
    )

    # 2. Input validation and SSML sanitization
    allow_ssml = fdp.ConsumeBool()
    validator = InputValidator(allow_ssml=allow_ssml)
    result = validator.validate_full(text)
    if allow_ssml:
        sanitizer = SSMLSanitizer(ValidationConfig())
        sanitized, _ = sanitizer.sanitize(text)
        sanitizer.is_balanced(sanitized)
    if result.valid:
        assert "<script" not in result.sanitized_text.lower()

    # 3. Audio container/PCM header decoding (must raise ValueError, never struct/ZeroDivision)
    converter = FormatConverter()
    for hint in (None, AudioFormat.WAV, AudioFormat.PCM):
        try:
            converter.decode(raw, format_hint=hint)
        except ValueError:
            pass


def main() -> None:
    atheris.Setup(sys.argv, TestOneInput)
    atheris.Fuzz()


if __name__ == "__main__":
    main()
