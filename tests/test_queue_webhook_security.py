"""Offline SSRF regression tests for SynthesisQueue webhooks (insight c583f4d7)."""

from __future__ import annotations

import json
import logging
import socket
import types
import urllib.error
import urllib.request
from typing import Any

import pytest

from voice_soundboard.distributed.queue import (
    JobState,
    QueueConfig,
    QueueJob,
    SynthesisQueue,
)
from voice_soundboard.serverless.handler import _NoRedirectHandler


def _fake_addrinfo(ip: str, family: int = socket.AF_INET) -> list[tuple[Any, ...]]:
    sockaddr = (ip, 443) if family == socket.AF_INET else (ip, 443, 0, 0)
    return [(family, socket.SOCK_STREAM, 6, "", sockaddr)]


class _FakeResponse:
    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *args: Any) -> None:
        return None


class _RecordingOpener:
    def __init__(self, calls: list[tuple[urllib.request.Request, float]]) -> None:
        self._calls = calls

    def open(self, req: urllib.request.Request, timeout: float = 10.0) -> _FakeResponse:
        self._calls.append((req, timeout))
        return _FakeResponse()


def _make_queue(**config_kwargs: Any) -> SynthesisQueue:
    config = QueueConfig(backend="memory://", **config_kwargs)
    return SynthesisQueue(backend="memory://", config=config)


def _block_network(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail immediately if any test attempts a live socket or urlopen call."""

    def _forbidden(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Unexpected live network call in offline unit test")

    monkeypatch.setattr(socket, "create_connection", _forbidden)
    monkeypatch.setattr(urllib.request, "urlopen", _forbidden)
    monkeypatch.setattr(socket, "getaddrinfo", _forbidden)


class TestSynthesisQueueWebhookSSRF:
    """Ensure SynthesisQueue rejects unsafe webhook destinations without network I/O."""

    @pytest.mark.parametrize(
        "bad_url",
        [
            "",
            "   ",
            "http://hooks.example.com/cb",
            "file:///etc/hosts",
            "ftp://hooks.example.com/file",
            "gopher://127.0.0.1:70/_",
            "https://user:pass@hooks.example.com/cb",
            "https://127.0.0.1:8080/canary",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.5/hook",
            "https://172.16.1.2/hook",
            "https://192.168.1.10/hook",
            "https://" + ".".join(("100", "64", "0", "1")) + "/hook",
            "https://0.0.0.0/hook",
            "https://[::1]/hook",
            "https://[fc00::1]/hook",
            "https://[fd00:ec2::254]/latest/meta-data/",
            "https://[fe80::1]/hook",
            "https://[::ffff:127.0.0.1]/hook",
            "https://[::ffff:169.254.169.254]/hook",
            "https://224.0.0.1/hook",
            "https://hooks.example.com/cb\r\nX-Injected: 1",
        ],
    )
    def test_disallowed_urls_blocked_with_default_config(
        self,
        bad_url: str,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        _block_network(monkeypatch)
        opener_calls: list[Any] = []
        monkeypatch.setattr(
            "voice_soundboard.serverless.handler.build_safe_callback_opener",
            lambda *args, **kwargs: opener_calls.append((args, kwargs)),
        )

        queue = _make_queue()
        job = QueueJob(job_id="job-bad-1", text="hello", callback_url=bad_url)

        with caplog.at_level(logging.WARNING, logger="voice_soundboard.distributed.queue"):
            queue._send_webhook(job)

        assert opener_calls == []
        if bad_url:
            assert any("Rejected queue webhook URL" in rec.message for rec in caplog.records)

    @pytest.mark.parametrize(
        "bad_url",
        [
            "http://127.0.0.1:9999/canary",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.1.2.3/hook",
            "http://192.168.0.1/hook",
            "http://[::1]:9999/canary",
            "file:///etc/passwd",
        ],
    )
    def test_private_loopback_metadata_blocked_even_with_http_opt_in(
        self,
        bad_url: str,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        _block_network(monkeypatch)
        opener_calls: list[Any] = []
        monkeypatch.setattr(
            "voice_soundboard.serverless.handler.build_safe_callback_opener",
            lambda *args, **kwargs: opener_calls.append((args, kwargs)),
        )

        queue = _make_queue(allow_insecure_http_webhooks=True)
        job = QueueJob(job_id="job-http-bad", text="hello", callback_url=bad_url)

        with caplog.at_level(logging.WARNING, logger="voice_soundboard.distributed.queue"):
            queue._send_webhook(job)

        assert opener_calls == []
        assert any("Rejected queue webhook URL" in rec.message for rec in caplog.records)

    @pytest.mark.parametrize(
        "resolved_ip,family",
        [
            ("127.0.0.1", socket.AF_INET),
            ("169.254.169.254", socket.AF_INET),
            ("10.23.45.67", socket.AF_INET),
            ("172.16.8.9", socket.AF_INET),
            ("192.168.0.5", socket.AF_INET),
            (".".join(("100", "64", "0", "1")), socket.AF_INET),
            ("::1", socket.AF_INET6),
            ("fe80::1", socket.AF_INET6),
            ("fc00::1", socket.AF_INET6),
            ("fd00:ec2::254", socket.AF_INET6),
            ("::ffff:127.0.0.1", socket.AF_INET6),
        ],
    )
    def test_dns_resolving_to_non_global_ip_blocked_without_leak(
        self,
        resolved_ip: str,
        family: int,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        _block_network(monkeypatch)
        monkeypatch.setattr(
            socket,
            "getaddrinfo",
            lambda *args, **kwargs: _fake_addrinfo(resolved_ip, family),
        )
        opener_calls: list[Any] = []
        monkeypatch.setattr(
            "voice_soundboard.serverless.handler.build_safe_callback_opener",
            lambda *args, **kwargs: opener_calls.append((args, kwargs)),
        )

        queue = _make_queue()
        job = QueueJob(
            job_id="job-dns-priv",
            text="hello",
            callback_url="https://internal.example.test/webhook",
        )

        with caplog.at_level(logging.WARNING, logger="voice_soundboard.distributed.queue"):
            queue._send_webhook(job)

        assert opener_calls == []
        assert any("Rejected queue webhook URL" in rec.message for rec in caplog.records)
        assert all(resolved_ip not in rec.message for rec in caplog.records)

    def test_dns_mixed_public_and_private_ips_blocked(
        self,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        _block_network(monkeypatch)
        mixed = _fake_addrinfo("93.184.216.34") + _fake_addrinfo("169.254.169.254")
        monkeypatch.setattr(socket, "getaddrinfo", lambda *args, **kwargs: mixed)
        opener_calls: list[Any] = []
        monkeypatch.setattr(
            "voice_soundboard.serverless.handler.build_safe_callback_opener",
            lambda *args, **kwargs: opener_calls.append((args, kwargs)),
        )

        queue = _make_queue()
        job = QueueJob(
            job_id="job-dns-mixed",
            text="hello",
            callback_url="https://dual.example.test/webhook",
        )

        with caplog.at_level(logging.WARNING, logger="voice_soundboard.distributed.queue"):
            queue._send_webhook(job)

        assert opener_calls == []
        assert all("169.254.169.254" not in rec.message for rec in caplog.records)

    def test_allowed_webhook_hosts_allowlist_enforced(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        _block_network(monkeypatch)
        monkeypatch.setattr(
            socket,
            "getaddrinfo",
            lambda *args, **kwargs: _fake_addrinfo("93.184.216.34"),
        )
        recorded: list[tuple[urllib.request.Request, float]] = []
        monkeypatch.setattr(
            "voice_soundboard.serverless.handler.build_safe_callback_opener",
            lambda *args, **kwargs: _RecordingOpener(recorded),
        )

        restricted = _make_queue(allowed_webhook_hosts=["hooks.example.com"])
        restricted._send_webhook(
            QueueJob(job_id="job-other", text="hi", callback_url="https://evil.example.com/cb")
        )
        assert recorded == []

        empty_allowlist = _make_queue(allowed_webhook_hosts=[])
        empty_allowlist._send_webhook(
            QueueJob(job_id="job-empty", text="hi", callback_url="https://hooks.example.com/cb")
        )
        assert recorded == []

        restricted._send_webhook(
            QueueJob(job_id="job-ok", text="hi", callback_url="https://hooks.example.com/cb")
        )
        assert len(recorded) == 1

    def test_valid_public_https_webhook_uses_pinned_no_redirect_opener(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        _block_network(monkeypatch)
        monkeypatch.setattr(
            socket,
            "getaddrinfo",
            lambda *args, **kwargs: _fake_addrinfo("93.184.216.34"),
        )
        recorded: list[tuple[urllib.request.Request, float]] = []
        seen_targets: list[str] = []

        from voice_soundboard.serverless import handler as sl_handler

        real_builder = sl_handler.build_safe_callback_opener

        def _spy_builder(target: Any, *, allow_http: bool = False) -> _RecordingOpener:
            opener = real_builder(target, allow_http=allow_http)
            handler_types = tuple(type(h) for h in opener.handlers)
            assert _NoRedirectHandler in handler_types
            assert urllib.request.FileHandler not in handler_types
            assert urllib.request.FTPHandler not in handler_types
            seen_targets.append(target.resolved_ip)
            return _RecordingOpener(recorded)

        monkeypatch.setattr(sl_handler, "build_safe_callback_opener", _spy_builder)

        queue = _make_queue(webhook_timeout_seconds=7.5)
        job = QueueJob(
            job_id="job-public-1",
            text="hello world",
            callback_url="https://hooks.example.com/callback",
        )
        queue._send_webhook(job)

        assert seen_targets == ["93.184.216.34"]
        assert len(recorded) == 1
        req, timeout = recorded[0]
        assert req.full_url == "https://hooks.example.com/callback"
        assert req.get_method() == "POST"
        assert req.get_header("Content-type") == "application/json"
        assert timeout == 7.5
        body = json.loads(req.data.decode("utf-8"))  # type: ignore[union-attr]
        assert body["job_id"] == "job-public-1"
        assert body["text"] == "hello world"

    def test_process_job_blocks_loopback_webhook_and_completes_callbacks(
        self,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        _block_network(monkeypatch)
        opener_calls: list[Any] = []
        monkeypatch.setattr(
            "voice_soundboard.serverless.handler.build_safe_callback_opener",
            lambda *args, **kwargs: opener_calls.append((args, kwargs)),
        )

        queue = _make_queue(allow_insecure_http_webhooks=True)
        queue._engine = types.SimpleNamespace(
            speak=lambda text, voice="af_bella": types.SimpleNamespace(audio_path="out.wav")
        )
        completed_jobs: list[QueueJob] = []
        queue.add_completion_callback(completed_jobs.append)

        job_id = queue.submit(
            text="hello",
            callback_url="http://127.0.0.1:12345/ssrf-canary",
        )
        job = queue._backend.get_job(job_id)
        assert job is not None

        with caplog.at_level(logging.WARNING, logger="voice_soundboard.distributed.queue"):
            queue._process_job(job)

        assert job.state == JobState.COMPLETED
        assert job.result_path == "out.wav"
        assert opener_calls == []
        assert len(completed_jobs) == 1
        assert any("Rejected queue webhook URL" in rec.message for rec in caplog.records)

    def test_redirect_error_is_contained_without_crashing_worker(
        self,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        _block_network(monkeypatch)
        monkeypatch.setattr(
            socket,
            "getaddrinfo",
            lambda *args, **kwargs: _fake_addrinfo("93.184.216.34"),
        )

        class _RedirectOpener:
            def open(self, req: urllib.request.Request, timeout: float = 10.0) -> Any:
                raise urllib.error.HTTPError(
                    req.full_url,
                    302,
                    "Redirects are disabled for serverless callbacks",
                    {},  # type: ignore[arg-type]
                    None,
                )

        monkeypatch.setattr(
            "voice_soundboard.serverless.handler.build_safe_callback_opener",
            lambda *args, **kwargs: _RedirectOpener(),
        )

        queue = _make_queue()
        job = QueueJob(
            job_id="job-redir",
            text="hello",
            callback_url="https://hooks.example.com/start",
        )

        with caplog.at_level(logging.WARNING, logger="voice_soundboard.distributed.queue"):
            queue._send_webhook(job)

        assert any("Queue webhook delivery failed" in rec.message for rec in caplog.records)

    def test_enable_webhooks_false_skips_delivery(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        _block_network(monkeypatch)
        send_calls: list[Any] = []
        monkeypatch.setattr(
            "voice_soundboard.distributed.queue.send_validated_callback",
            lambda *args, **kwargs: send_calls.append((args, kwargs)),
        )

        queue = _make_queue(enable_webhooks=False)
        queue._engine = types.SimpleNamespace(
            speak=lambda text, voice="af_bella": types.SimpleNamespace(audio_path="out.wav")
        )
        job_id = queue.submit(
            text="hello",
            callback_url="https://hooks.example.com/callback",
        )
        job = queue._backend.get_job(job_id)
        assert job is not None

        queue._process_job(job)

        assert job.state == JobState.COMPLETED
        assert send_calls == []

    def test_unserializable_metadata_does_not_crash_send_webhook(
        self,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        _block_network(monkeypatch)
        queue = _make_queue()
        job = QueueJob(
            job_id="job-bad-json",
            text="hello",
            callback_url="https://hooks.example.com/callback",
            metadata={"bad": object()},
        )

        with caplog.at_level(logging.WARNING, logger="voice_soundboard.distributed.queue"):
            queue._send_webhook(job)

        assert any("Queue webhook delivery failed" in rec.message for rec in caplog.records)
