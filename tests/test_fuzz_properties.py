"""Deterministic offline CPU fuzz and property tests for voice_soundboard."""

from __future__ import annotations

import struct

import numpy as np
from hypothesis import given, settings
from hypothesis import strategies as st

from voice_soundboard.compiler import compile_request
from voice_soundboard.compiler.compile import validate_voice_id
from voice_soundboard.compiler.text import normalize_text, number_to_words, tokenize
from voice_soundboard.formats.converter import AudioFormat, FormatConverter, convert_format
from voice_soundboard.formats.loudness import measure_loudness, normalize_loudness
from voice_soundboard.formats.sample_rate import convert_sample_rate
from voice_soundboard.security.validation import InputValidator, SSMLSanitizer, ValidationConfig
from voice_soundboard.v3.spatial import ListenerNode, Orientation3D, Position3D


@given(
    text=st.text(max_size=400),
    voice=st.one_of(st.none(), st.text(max_size=40)),
    preset=st.one_of(st.none(), st.text(max_size=40)),
    emotion=st.one_of(st.none(), st.text(max_size=40)),
    style=st.one_of(st.none(), st.text(max_size=60)),
    speed=st.one_of(st.none(), st.floats(0.1, 4.0, allow_nan=False, allow_infinity=False)),
    normalize=st.booleans(),
)
@settings(max_examples=150, derandomize=True)
def test_fuzz_compile_request_never_crashes(
    text: str,
    voice: str | None,
    preset: str | None,
    emotion: str | None,
    style: str | None,
    speed: float | None,
    normalize: bool,
) -> None:
    """compile_request, normalize_text, and tokenize handle arbitrary text and hints safely."""
    norm = normalize_text(text)
    assert isinstance(norm, str)
    tokens = tokenize(text, normalize=normalize)
    assert isinstance(tokens, list)
    try:
        graph = compile_request(
            text,
            voice=voice,
            preset=preset,
            emotion=emotion,
            style=style,
            speed=speed,
            normalize=normalize,
        )
    except ValueError:
        assert voice is not None and voice != ""
        try:
            validate_voice_id(voice)
        except ValueError:
            return
        raise AssertionError(
            f"compile_request raised ValueError for valid voice {voice!r}"
        ) from None
    assert isinstance(graph.tokens, list)


@given(n=st.integers(min_value=-1_000_000, max_value=1_000_000))
@settings(max_examples=150, derandomize=True)
def test_fuzz_number_to_words_non_empty(n: int) -> None:
    """number_to_words returns a non-empty string for any integer."""
    words = number_to_words(n)
    assert words.strip() != ""


@given(text=st.text(max_size=400), allow_ssml=st.booleans())
@settings(max_examples=150, derandomize=True)
def test_fuzz_input_validator_blocks_reassembled_scripts(text: str, allow_ssml: bool) -> None:
    """InputValidator enforces length limits and leaves no raw <script or javascript: when valid."""
    validator = InputValidator(max_length=500, allow_ssml=allow_ssml)
    result = validator.validate_full(text)
    assert len(result.sanitized_text) <= 500
    if result.valid and not allow_ssml:
        assert "<script" not in result.sanitized_text.lower()
    if result.valid and allow_ssml:
        lower = result.sanitized_text.lower()
        assert "javascript:" not in lower
        assert "<script" not in lower


def test_validator_regression_nested_tag_and_say_as() -> None:
    """Regression tests for SSML sanitization bypasses and hyphenated/self-closing tags."""
    validator = InputValidator(allow_ssml=True)

    # Nested disallowed tag assembling javascript: must be caught on fixed-point pass
    bypass = validator.validate_full("<speak>java<bad/>script:alert(1)</speak>")
    assert bypass.valid is False
    assert "javascript:" not in bypass.sanitized_text.lower()

    # Nested <script> inside <script> must be completely stripped
    nested = validator.validate_full("<scr<script>x</script>ipt>alert(1)</scr<script>x</script>ipt>")
    assert nested.valid is False
    assert "<script" not in nested.sanitized_text.lower()

    # Hyphenated allowed SSML tag <say-as> must be preserved
    say_as = validator.validate_full('<speak><say-as interpret-as="digits">123</say-as></speak>')
    assert say_as.valid is True
    assert '<say-as interpret-as="digits">123</say-as>' in say_as.sanitized_text

    # Self-closing <break/> must stay self-closing and balanced
    brk = validator.validate_full('<speak>Hello<break time="500ms"/>world</speak>')
    assert '<break time="500ms"/>' in brk.sanitized_text
    sanitizer = SSMLSanitizer(ValidationConfig())
    assert sanitizer.is_balanced(brk.sanitized_text) is True


@given(raw=st.binary(min_size=0, max_size=256))
@settings(max_examples=200, derandomize=True)
def test_fuzz_decoder_rejects_malformed_bytes_cleanly(raw: bytes) -> None:
    """FormatConverter.decode raises ValueError (never struct.error/ZeroDivisionError) on junk."""
    converter = FormatConverter()
    for hint in (None, AudioFormat.WAV, AudioFormat.PCM):
        try:
            audio, meta = converter.decode(raw, format_hint=hint)
            assert meta.sample_rate > 0
            assert len(audio) >= 0
        except ValueError:
            pass


def test_decoder_regression_zero_sample_rate_and_truncated_wav() -> None:
    """Regression tests for truncated WAV headers and zero sample_rate/channels."""
    converter = FormatConverter()
    # Truncated RIFF header
    for payload in (b"RIFF", b"RIFF\x00\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00"):
        try:
            converter.decode(payload, format_hint=AudioFormat.WAV)
            raise AssertionError("Expected ValueError for truncated WAV")
        except ValueError:
            pass

    # Valid header structure but sample_rate=0 -> must raise ValueError, not ZeroDivisionError
    bad_fmt = struct.pack("<HHIIHH", 1, 1, 0, 0, 2, 16)
    bad_wav = (
        b"RIFF"
        + struct.pack("<I", 36)
        + b"WAVEfmt "
        + struct.pack("<I", len(bad_fmt))
        + bad_fmt
        + b"data"
        + struct.pack("<I", 2)
        + b"\x00\x00"
    )
    try:
        converter.decode(bad_wav, format_hint=AudioFormat.WAV)
        raise AssertionError("Expected ValueError for sample_rate=0")
    except ValueError:
        pass


@given(
    samples=st.lists(
        st.floats(-5.0, 5.0, allow_nan=False, allow_infinity=False),
        min_size=1,
        max_size=1024,
    ),
    sr_in=st.sampled_from([8000, 16000, 22050, 24000, 44100, 48000]),
    sr_out=st.sampled_from([8000, 16000, 22050, 24000, 44100, 48000]),
)
@settings(max_examples=80, derandomize=True)
def test_fuzz_audio_resampling_loudness_and_wav_roundtrip(
    samples: list[float],
    sr_in: int,
    sr_out: int,
) -> None:
    """Resampling, loudness measurement/normalization, and WAV roundtrip stay finite and safe."""
    arr = np.array(samples, dtype=np.float32)
    resampled = convert_sample_rate(arr, sr_in, sr_out)
    assert np.all(np.isfinite(resampled))

    stats = measure_loudness(arr, sr_in)
    assert np.isfinite(stats.integrated)
    normalized = normalize_loudness(arr, -16.0, sr_in)
    assert np.all(np.isfinite(normalized))

    wav_bytes = convert_format(arr, AudioFormat.WAV, sample_rate=sr_in)
    decoded, meta = FormatConverter().decode(wav_bytes, format_hint=AudioFormat.WAV)
    assert meta.sample_rate == sr_in
    assert len(decoded) == len(arr)


@given(
    x=st.floats(-1.0, 1.0, allow_nan=False, allow_infinity=False),
    y=st.floats(-1.0, 1.0, allow_nan=False, allow_infinity=False),
    z=st.floats(0.01, 50.0, allow_nan=False, allow_infinity=False),
    yaw=st.floats(-360.0, 360.0, allow_nan=False, allow_infinity=False),
    pitch=st.floats(-360.0, 360.0, allow_nan=False, allow_infinity=False),
    roll=st.floats(-360.0, 360.0, allow_nan=False, allow_infinity=False),
)
@settings(max_examples=100, derandomize=True)
def test_fuzz_spatial_binaural_bounds(
    x: float,
    y: float,
    z: float,
    yaw: float,
    pitch: float,
    roll: float,
) -> None:
    """Spatial rotation, ITD, and ILD gains stay finite."""
    pos = Position3D(x, y, z)
    orient = Orientation3D(yaw=yaw, pitch=pitch, roll=roll)
    rotated = orient.rotate_position(pos)
    assert np.isfinite(rotated.x) and np.isfinite(rotated.y) and np.isfinite(rotated.z)
    listener = ListenerNode(name="listener", orientation=orient)
    itd = listener.calculate_itd(pos)
    left_gain, right_gain = listener.calculate_ild(pos)
    assert np.isfinite(itd)
    assert np.isfinite(left_gain) and np.isfinite(right_gain)
