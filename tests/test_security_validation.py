"""Unit tests for voice_soundboard.security.validation."""

from __future__ import annotations

import pytest

from voice_soundboard.security.validation import (
    InjectionType,
    InputValidator,
    SSMLSanitizer,
    ValidationConfig,
    ValidationError,
)


class TestSSMLSanitizer:
    def test_preserves_allowed_tags_and_attributes(self) -> None:
        sanitizer = SSMLSanitizer(ValidationConfig())
        text = '<speak><prosody rate="fast">Hello</prosody><break time="250ms"/></speak>'
        sanitized, removed = sanitizer.sanitize(text)
        assert sanitized == text
        assert removed == []
        assert sanitizer.is_balanced(sanitized)

    def test_strips_disallowed_tags_and_attributes(self) -> None:
        sanitizer = SSMLSanitizer(ValidationConfig())
        sanitized, removed = sanitizer.sanitize(
            '<speak><iframe src="https://evil.test">x</iframe><voice name="af_bella" onclick="alert(1)">Hi</voice></speak>'
        )
        assert "<iframe" not in sanitized
        assert "onclick" not in sanitized
        assert '<voice name="af_bella">Hi</voice>' in sanitized
        assert "tag:iframe" in removed
        assert "attr:voice@onclick" in removed

    @pytest.mark.parametrize(
        "unsafe_src",
        [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:audio/wav;base64,UklGRg==",
            "vbscript:msgbox(1)",
            "http://169.254.169.254/latest/meta-data/",
            "ftp://example.com/clip.wav",
            "../../secret.wav",
            "/etc/shadow",
            "//evil.example/a.wav",
            r"\\server\share\a.wav",
            "https://user:pass@example.com/a.wav",
            "   ",
        ],
    )
    def test_rejects_unsafe_audio_src_uris(self, unsafe_src: str) -> None:
        sanitizer = SSMLSanitizer(ValidationConfig())
        sanitized, removed = sanitizer.sanitize(f'<audio src="{unsafe_src}"/>')
        assert "src=" not in sanitized
        assert "attr:audio@src" in removed

    @pytest.mark.parametrize(
        "safe_src",
        [
            "https://cdn.example.com/audio/chime.wav",
            "sounds/chime.wav",
            "chime.wav",
        ],
    )
    def test_allows_safe_audio_src_uris(self, safe_src: str) -> None:
        sanitizer = SSMLSanitizer(ValidationConfig())
        sanitized, removed = sanitizer.sanitize(f'<audio src="{safe_src}"/>')
        assert f'src="{safe_src}"' in sanitized
        assert removed == []

    def test_is_balanced_detects_mismatched_and_unclosed_tags(self) -> None:
        sanitizer = SSMLSanitizer(ValidationConfig())
        assert sanitizer.is_balanced("<speak><p>Hi</p><break time='1s'/></speak>")
        assert not sanitizer.is_balanced("<speak><p>Hi</speak></p>")
        assert not sanitizer.is_balanced("<speak><p>Unclosed</speak>")
        assert not sanitizer.is_balanced("</speak>")


class TestInputValidator:
    def test_allows_normal_prose_with_semicolons(self) -> None:
        validator = InputValidator()
        prose = "We arrived early; however, the doors were still locked; patience paid off."
        result = validator.validate_full(prose)
        assert result.valid is True
        assert result.blocked_content == []
        assert result.sanitized_text == prose
        assert validator.validate(prose) == prose
        assert validator.is_safe(prose) is True

    @pytest.mark.parametrize(
        "payload",
        [
            "hello; rm -rf /tmp/test",
            "hello; cat /etc/passwd",
            "hello; /bin/sh -c id",
            "hello $(whoami)",
            "hello `id`",
            "hello | sh",
            "hello && whoami",
        ],
    )
    def test_blocks_real_shell_command_injection(self, payload: str) -> None:
        validator = InputValidator()
        result = validator.validate_full(payload)
        assert result.valid is False
        assert any(kind == InjectionType.COMMAND for kind, _ in result.blocked_content)
        with pytest.raises(ValidationError) as exc_info:
            validator.validate(payload)
        assert exc_info.value.error_type == "command"

    def test_honors_custom_config_allow_ssml_false(self) -> None:
        cfg = ValidationConfig(allow_ssml=False, sanitize_markup=True)
        validator = InputValidator(config=cfg)
        assert validator._ssml_sanitizer is None
        out = validator.validate('<prosody rate="fast">Hello</prosody>')
        assert "&lt;prosody" in out
        assert "<prosody" not in out

    def test_honors_custom_config_allow_ssml_true_over_default_arg(self) -> None:
        cfg = ValidationConfig(allow_ssml=True, ssml_tags_allowed=["speak", "emphasis"])
        validator = InputValidator(allow_ssml=False, config=cfg)
        assert validator._ssml_sanitizer is not None
        result = validator.validate_full('<speak><emphasis level="strong">Hi</emphasis><p>drop</p></speak>')
        assert result.valid is True
        assert '<emphasis level="strong">Hi</emphasis>' in result.sanitized_text
        assert "<p>" not in result.sanitized_text

    def test_blocks_script_and_path_traversal_and_strips_control_chars(self) -> None:
        validator = InputValidator()
        res_script = validator.validate_full("<script>alert(1)</script>Hello")
        assert res_script.valid is False
        assert any(kind == InjectionType.SCRIPT for kind, _ in res_script.blocked_content)
        assert "<script" not in res_script.sanitized_text.lower()

        res_path = validator.validate_full("read ../../etc/passwd now")
        assert res_path.valid is False
        assert any(kind == InjectionType.PATH_TRAVERSAL for kind, _ in res_path.blocked_content)

        res_ctrl = validator.validate_full("Hello\x00\x07   world")
        assert res_ctrl.valid is True
        assert res_ctrl.sanitized_text == "Hello world"

    def test_truncates_oversized_input_with_warning(self) -> None:
        validator = InputValidator(max_length=10)
        res = validator.validate_full("a" * 25)
        assert res.valid is True
        assert len(res.sanitized_text) == 10
        assert any("truncated" in w.lower() for w in res.warnings)

    def test_validate_raise_on_error_false_returns_sanitized(self) -> None:
        validator = InputValidator()
        out = validator.validate("safe $(whoami) text", raise_on_error=False)
        assert "$(whoami)" not in out
        assert "safe" in out
