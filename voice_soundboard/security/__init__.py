"""
Voice Soundboard v2.4 - Security Module

Production-grade security for enterprise deployments.

Components:
    PluginSandbox   - Resource monitoring for trusted plugins
    InputValidator  - SSML and markup injection prevention
    AuditLogger     - Security event logging and monitoring
    RateLimiter     - Per-client rate limiting
    SecretManager   - Secure API key handling

Usage:
    from voice_soundboard.security import PluginSandbox, InputValidator

    # In-process monitoring for a trusted plugin
    sandbox = PluginSandbox(
        max_cpu_seconds=10,
    )

    with sandbox.execute(plugin):
        result = plugin.process(audio)

    # Input validation
    validator = InputValidator(
        max_length=10000,
        allow_ssml=True,
        sanitize_markup=True,
    )

    safe_text = validator.validate(user_input)
    engine.speak(safe_text)
"""

from voice_soundboard.security.sandbox import (
    PluginSandbox,
    SandboxConfig,
    SandboxStrategy,
    SandboxViolation,
    SandboxExecutionResult,
)

from voice_soundboard.security.validation import (
    InputValidator,
    ValidationConfig,
    ValidationError,
    SSMLSanitizer,
)

from voice_soundboard.security.audit import (
    AuditLogger,
    AuditEvent,
    AuditEventType,
    AuditSeverity,
    AuditConfig,
)

from voice_soundboard.security.rate_limit import (
    RateLimiter,
    RateLimitConfig,
    RateLimitExceeded,
    TokenBucket,
)

from voice_soundboard.security.secrets import (
    SecretManager,
    SecretConfig,
    SecretNotFound,
    SecretExpired,
)

__all__ = [
    # Sandbox
    "PluginSandbox",
    "SandboxConfig",
    "SandboxStrategy",
    "SandboxViolation",
    "SandboxExecutionResult",
    # Validation
    "InputValidator",
    "ValidationConfig",
    "ValidationError",
    "SSMLSanitizer",
    # Audit
    "AuditLogger",
    "AuditEvent",
    "AuditEventType",
    "AuditSeverity",
    "AuditConfig",
    # Rate Limiting
    "RateLimiter",
    "RateLimitConfig",
    "RateLimitExceeded",
    "TokenBucket",
    # Secrets
    "SecretManager",
    "SecretConfig",
    "SecretNotFound",
    "SecretExpired",
]
