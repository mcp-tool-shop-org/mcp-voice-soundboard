"""Offline security coverage tests for rate_limit.py and secrets.py (insight 25888ed3)."""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone

import pytest

import voice_soundboard.security.rate_limit as rate_limit_mod
from voice_soundboard.security.rate_limit import (
    RateLimitConfig,
    RateLimiter,
    RateLimitExceeded,
    RateLimitStatus,
    RateLimitStrategy,
    SlidingWindowCounter,
    TokenBucket,
)
from voice_soundboard.security.secrets import (
    EnvironmentBackend,
    MemoryBackend,
    Secret,
    SecretConfig,
    SecretExpired,
    SecretManager,
    SecretNotFound,
    SecretSource,
)


class TestTokenBucket:
    """Offline tests for TokenBucket."""

    def test_acquire_exhaust_and_refill(self, monkeypatch: pytest.MonkeyPatch) -> None:
        clock = [100.0]
        monkeypatch.setattr(rate_limit_mod.time, "monotonic", lambda: clock[0])

        bucket = TokenBucket(capacity=3, refill_rate=2.0)
        assert bucket.current_tokens == pytest.approx(3.0)

        assert bucket.try_acquire(1) == (True, 0.0)
        assert bucket.try_acquire(2) == (True, 0.0)
        assert bucket.current_tokens == pytest.approx(0.0)

        ok, retry_after = bucket.try_acquire(1)
        assert ok is False
        assert retry_after == pytest.approx(0.5)

        # Advance 0.5s -> 1 token refilled
        clock[0] += 0.5
        assert bucket.current_tokens == pytest.approx(1.0)
        assert bucket.try_acquire(1) == (True, 0.0)

        # Advance 10s -> capped at capacity
        clock[0] += 10.0
        assert bucket.current_tokens == pytest.approx(3.0)

    def test_cost_exceeding_remaining_does_not_consume(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        clock = [50.0]
        monkeypatch.setattr(rate_limit_mod.time, "monotonic", lambda: clock[0])

        bucket = TokenBucket(capacity=2, refill_rate=1.0)
        ok, retry = bucket.try_acquire(5)
        assert ok is False
        assert retry == pytest.approx(3.0)
        assert bucket.current_tokens == pytest.approx(2.0)


class TestSlidingWindowCounter:
    """Offline tests for SlidingWindowCounter."""

    def test_window_limit_and_expiration(self, monkeypatch: pytest.MonkeyPatch) -> None:
        clock = [1000.0]
        monkeypatch.setattr(rate_limit_mod.time, "time", lambda: clock[0])

        counter = SlidingWindowCounter(limit=2, window_seconds=10, precision_seconds=1)
        assert counter.try_acquire() == (True, 1, 0.0)
        assert counter.try_acquire() == (True, 2, 0.0)
        assert counter.current_count == 2

        ok, count, retry_after = counter.try_acquire()
        assert ok is False
        assert count == 2
        assert retry_after >= 0.0

        # Advance past window expiry
        clock[0] += 11.0
        assert counter.current_count == 0
        assert counter.try_acquire() == (True, 1, 0.0)


class TestRateLimiter:
    """Offline tests for RateLimiter normal flows and boundary rejections."""

    def test_check_enforces_burst_and_raises_with_metadata(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        clock = [200.0]
        monkeypatch.setattr(rate_limit_mod.time, "monotonic", lambda: clock[0])

        limiter = RateLimiter(requests_per_second=2.0, burst_size=2)
        s1 = limiter.check("client-a")
        s2 = limiter.check("client-a")
        assert isinstance(s1, RateLimitStatus)
        assert s1.allowed is True
        assert s1.remaining == 1
        assert s2.allowed is True
        assert s2.remaining == 0

        with pytest.raises(RateLimitExceeded) as exc_info:
            limiter.check("client-a")
        err = exc_info.value
        assert err.client_id == "client-a"
        assert err.limit == 2
        assert err.retry_after_seconds == pytest.approx(0.5)
        assert "client-a" in str(err)

        # Non-raising mode returns denied status
        denied = limiter.check("client-a", raise_on_limit=False)
        assert denied.allowed is False
        assert denied.retry_after_seconds == pytest.approx(0.5)

    def test_per_client_isolation_status_reset_and_overrides(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        clock = [300.0]
        monkeypatch.setattr(rate_limit_mod.time, "monotonic", lambda: clock[0])

        cfg = RateLimitConfig(
            requests_per_second=1.0,
            burst_size=1,
            strategy=RateLimitStrategy.TOKEN_BUCKET,
        )
        limiter = RateLimiter(config=cfg)

        limiter.check("alpha")
        assert limiter.get_status("alpha").allowed is False
        # Distinct client is unaffected
        assert limiter.get_status("beta").allowed is True
        assert limiter.check("beta").allowed is True

        # Reset restores capacity
        limiter.reset("alpha")
        assert limiter.get_status("alpha").allowed is True
        assert limiter.get_status("alpha").remaining == 1

        # Per-client limit override applies on reset
        limiter.set_client_limit("alpha", requests_per_second=5.0, burst_size=3)
        status = limiter.get_status("alpha")
        assert status.limit == 3
        assert status.remaining == 3
        assert limiter.cleanup_expired() == 0


class TestSecretsBackendsAndManager:
    """Offline tests for Secret, MemoryBackend, EnvironmentBackend, and SecretManager."""

    def test_secret_repr_hides_value_and_expiry_checks(self) -> None:
        raw_secret = "tok-super-sensitive-value-9999"
        active = Secret(
            name="DEMO_KEY",
            value=raw_secret,
            source=SecretSource.MEMORY,
            expires_at=datetime.now(timezone.utc) + timedelta(minutes=5),
        )
        assert active.is_expired is False
        assert raw_secret not in repr(active)
        assert "DEMO_KEY" in repr(active)

        expired_at = datetime.now(timezone.utc) - timedelta(seconds=10)
        expired = Secret(
            name="OLD_KEY",
            value=raw_secret,
            source=SecretSource.MEMORY,
            expires_at=expired_at,
        )
        assert expired.is_expired is True

        exc = SecretExpired("OLD_KEY", expired_at)
        assert exc.secret_name == "OLD_KEY"
        assert exc.expired_at == expired_at

    def test_memory_and_environment_backends(self, monkeypatch: pytest.MonkeyPatch) -> None:
        mem = MemoryBackend()
        assert mem.get("MISSING") is None
        mem.set("K1", "v1")
        assert mem.get("K1") == "v1"
        assert mem.list() == ["K1"]
        mem.delete("K1")
        assert mem.get("K1") is None

        prefix = "TEST_VSB_SEC_"
        monkeypatch.delenv(f"{prefix}TOKEN", raising=False)
        env_backend = EnvironmentBackend(prefix=prefix)
        env_backend.set("TOKEN", "abc123")
        try:
            assert os.environ[f"{prefix}TOKEN"] == "abc123"
            assert env_backend.get("TOKEN") == "abc123"
            assert "TOKEN" in env_backend.list()
        finally:
            env_backend.delete("TOKEN")
        assert env_backend.get("TOKEN") is None

    def test_secret_manager_discovery_precedence_and_errors(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("VOICE_SOUNDBOARD_CUSTOM_KEY", "prefixed-val")
        monkeypatch.setenv("PLAIN_TEST_SECRET_XYZ", "plain-val")
        monkeypatch.delenv("VOICE_SOUNDBOARD_NO_SUCH_SECRET", raising=False)
        monkeypatch.delenv("NO_SUCH_SECRET", raising=False)

        mgr = SecretManager()
        assert mgr.get("CUSTOM_KEY") == "prefixed-val"
        assert mgr.get("PLAIN_TEST_SECRET_XYZ") == "plain-val"

        # Runtime memory value overrides environment
        mgr.set("CUSTOM_KEY", "memory-override")
        assert mgr.get("CUSTOM_KEY") == "memory-override"
        secret_obj = mgr.get_secret("CUSTOM_KEY")
        assert secret_obj is not None
        assert secret_obj.source is SecretSource.MEMORY

        # Missing secret behavior
        assert mgr.get("NO_SUCH_SECRET") is None
        assert mgr.get("NO_SUCH_SECRET", default="fallback") == "fallback"
        assert mgr.get("NO_SUCH_SECRET", default="fallback", required=True) == "fallback"
        assert mgr.get_secret("NO_SUCH_SECRET") is None

        with pytest.raises(SecretNotFound) as exc_info:
            mgr.get("NO_SUCH_SECRET", required=True)
        assert exc_info.value.secret_name == "NO_SUCH_SECRET"

        # Validation helper
        assert mgr.validate_required("CUSTOM_KEY", "NO_SUCH_SECRET") == ["NO_SUCH_SECRET"]
        assert mgr.validate_required("CUSTOM_KEY", "PLAIN_TEST_SECRET_XYZ") == []

        # Delete removes from memory and cache, falling back to env
        mgr.delete("CUSTOM_KEY")
        assert mgr.get("CUSTOM_KEY") == "prefixed-val"

        # Refresh picks up updated env value
        monkeypatch.setenv("VOICE_SOUNDBOARD_CUSTOM_KEY", "rotated-val")
        assert mgr.get("CUSTOM_KEY") == "prefixed-val"  # cached
        assert mgr.refresh("CUSTOM_KEY") == "rotated-val"

        # List available includes discovered secrets
        available = mgr.list_available()
        assert "CUSTOM_KEY" in available
        assert "PLAIN_TEST_SECRET_XYZ" in available

    def test_secret_manager_masking_and_nocache_mode(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        mgr = SecretManager(config=SecretConfig(cache_secrets=False, use_environment=False))
        mgr.set("SHORT", "12345678")
        assert mgr.get("SHORT") == "12345678"
        assert mgr.mask_value("12345678", visible_chars=4) == "********"
        assert mgr.mask_value("sk-1234567890abcd", visible_chars=4) == "sk-1*********abcd"

        # Secret with already-elapsed expiry is evicted from cache
        caching_mgr = SecretManager(config=SecretConfig(cache_secrets=True, use_environment=False))
        caching_mgr.set("EPHEMERAL", "temp-val", expires_in=timedelta(seconds=-1))
        # Cache entry is expired and evicted; memory backend still holds raw value unless deleted
        assert caching_mgr._get_cached("EPHEMERAL") is None
