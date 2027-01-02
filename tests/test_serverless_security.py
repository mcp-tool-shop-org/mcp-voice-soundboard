"""Security regression tests for serverless callback SSRF and storage confinement (insight 988ec4fc)."""

from __future__ import annotations

import base64
import http.server
import json
import socket
import sys
import threading
import types
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

from voice_soundboard.serverless.azure import AzureFunctionConfig, AzureFunctionHandler
from voice_soundboard.serverless.gcp import CloudFunctionConfig, CloudFunctionHandler
from voice_soundboard.serverless.handler import (
    CallbackURLValidationError,
    ServerlessResponse,
    _NoRedirectHandler,
    build_safe_callback_opener,
    normalize_storage_object_path,
    send_validated_callback,
    validate_callback_url,
)


def _start_loopback_sink() -> tuple[http.server.HTTPServer, threading.Thread, list[str], int]:
    """Start a local 127.0.0.1 HTTP server that records any incoming request path."""
    received: list[str] = []

    class _SinkHandler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            if length > 0:
                self.rfile.read(length)
            received.append(self.path)
            self.send_response(200)
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            received.append(self.path)
            self.send_response(200)
            self.end_headers()

        def log_message(self, format: str, *args: Any) -> None:
            return

    server = http.server.HTTPServer(("127.0.0.1", 0), _SinkHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, received, port


def _fake_addrinfo(ip: str, family: int = socket.AF_INET) -> list[tuple[Any, ...]]:
    sockaddr = (ip, 443) if family == socket.AF_INET else (ip, 443, 0, 0)
    return [(family, socket.SOCK_STREAM, 6, "", sockaddr)]


class TestCallbackURLValidation:
    """Verify scheme, credentials, allowlist, private/metadata IP, and redirect enforcement."""

    @pytest.mark.parametrize(
        "bad_url",
        [
            "",
            "   ",
            "http://example.com/hook",
            "file:///etc/hosts",
            "ftp://example.com/file",
            "gopher://127.0.0.1:70/_",
            "https://user:pass@hooks.example.com/cb",
            "https://user@hooks.example.com/cb",
            "https://127.0.0.1/cb",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.1/cb",
            "https://172.16.0.1/cb",
            "https://192.168.1.10/cb",
            "https://0.0.0.0/cb",
            "https://[::1]/cb",
            "https://[fe80::1]/cb",
            "https://[::ffff:127.0.0.1]/cb",
            "https://[::ffff:169.254.169.254]/cb",
            "https://224.0.0.1/cb",
            "https://hooks.example.com/cb\r\nX-Injected: 1",
        ],
    )
    def test_disallowed_urls_rejected(self, bad_url: str) -> None:
        with pytest.raises(CallbackURLValidationError):
            validate_callback_url(bad_url)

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
            ("::ffff:127.0.0.1", socket.AF_INET6),
        ],
    )
    def test_dns_resolving_to_private_or_metadata_ip_rejected_without_leak(
        self,
        monkeypatch: pytest.MonkeyPatch,
        resolved_ip: str,
        family: int,
    ) -> None:
        monkeypatch.setattr(
            socket,
            "getaddrinfo",
            lambda *args, **kwargs: _fake_addrinfo(resolved_ip, family),
        )
        with pytest.raises(CallbackURLValidationError) as exc_info:
            validate_callback_url("https://internal.example.test/webhook")
        # Error message must not leak the resolved internal IP
        assert resolved_ip not in str(exc_info.value)

    def test_dns_mixed_public_and_private_ips_rejected(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        mixed = _fake_addrinfo("93.184.216.34") + _fake_addrinfo("169.254.169.254")
        monkeypatch.setattr(socket, "getaddrinfo", lambda *args, **kwargs: mixed)
        with pytest.raises(CallbackURLValidationError) as exc_info:
            validate_callback_url("https://dual.example.test/webhook")
        assert "169.254.169.254" not in str(exc_info.value)

    def test_valid_public_https_and_allowlist(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            socket,
            "getaddrinfo",
            lambda *args, **kwargs: _fake_addrinfo("93.184.216.34"),
        )
        target = validate_callback_url(
            "https://hooks.example.com/callback",
            allowed_hosts=["hooks.example.com"],
        )
        assert target.scheme == "https"
        assert target.hostname == "hooks.example.com"
        assert target.port == 443
        assert target.resolved_ip == "93.184.216.34"

        with pytest.raises(CallbackURLValidationError):
            validate_callback_url(
                "https://other.example.com/callback",
                allowed_hosts=["hooks.example.com"],
            )

        # Empty allowlist fails closed
        with pytest.raises(CallbackURLValidationError):
            validate_callback_url(
                "https://hooks.example.com/callback",
                allowed_hosts=[],
            )

    def test_redirects_disabled_by_no_redirect_handler(self) -> None:
        handler = _NoRedirectHandler()
        req = urllib.request.Request("https://hooks.example.com/start")
        with pytest.raises(urllib.error.HTTPError) as exc_info:
            handler.redirect_request(
                req,
                None,
                302,
                "Found",
                {},
                "http://169.254.169.254/latest/meta-data/",
            )
        assert exc_info.value.code == 302

    def test_opener_has_no_file_or_ftp_handlers_and_pins_ip(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            socket,
            "getaddrinfo",
            lambda *args, **kwargs: _fake_addrinfo("93.184.216.34"),
        )
        target = validate_callback_url("https://hooks.example.com/cb")
        opener = build_safe_callback_opener(target)

        handler_types = tuple(type(h) for h in opener.handlers)
        assert urllib.request.FileHandler not in handler_types
        assert urllib.request.FTPHandler not in handler_types
        assert _NoRedirectHandler in handler_types

        # Verify send_validated_callback uses the pinned opener and never opens a real socket
        opened_urls: list[str] = []

        class _FakeResp:
            def __enter__(self) -> "_FakeResp":
                return self

            def __exit__(self, *args: Any) -> None:
                return None

        class _FakeOpener:
            def open(self, req: urllib.request.Request, timeout: float = 10.0) -> _FakeResp:
                opened_urls.append(req.full_url)
                return _FakeResp()

        with patch(
            "voice_soundboard.serverless.handler.build_safe_callback_opener",
            return_value=_FakeOpener(),
        ):
            ok = send_validated_callback(
                "https://hooks.example.com/cb",
                b'{"success": true}',
                allowed_hosts=["hooks.example.com"],
            )
        assert ok is True
        assert opened_urls == ["https://hooks.example.com/cb"]


class TestStorageObjectPathNormalization:
    """Verify storage key normalization rejects traversal and enforces prefix."""

    @pytest.mark.parametrize(
        "bad_path",
        [
            "",
            "   ",
            "../secret.wav",
            "audio/../../secret.wav",
            "./audio.wav",
            "/leading/slash.wav",
            "audio//double.wav",
            "audio/trailing/",
            "audio\\backslash.wav",
            "gs://other-bucket/a.wav",
            "http://example.com/a.wav",
            "audio\x00.wav",
        ],
    )
    def test_invalid_paths_rejected(self, bad_path: str) -> None:
        with pytest.raises(ValueError):
            normalize_storage_object_path(bad_path, prefix="voice-soundboard/")

    def test_valid_paths_confined_under_prefix(self) -> None:
        assert (
            normalize_storage_object_path("clip.wav", prefix="voice-soundboard/")
            == "voice-soundboard/clip.wav"
        )
        assert (
            normalize_storage_object_path("nested/clip.wav", prefix="voice-soundboard/")
            == "voice-soundboard/nested/clip.wav"
        )
        assert (
            normalize_storage_object_path(
                "voice-soundboard/clip.wav", prefix="voice-soundboard/"
            )
            == "voice-soundboard/clip.wav"
        )
        assert normalize_storage_object_path("nested/clip.wav", prefix="") == "nested/clip.wav"


class TestAzureAndGCPServerlessSecurity:
    """End-to-end offline regression tests matching the sensor proof script."""

    def test_loopback_callback_ssrf_and_foreign_gcs_bucket_blocked(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Exact spec regression check: zero loopback callbacks and zero foreign GCS uploads."""
        server, thread, received_callbacks, port = _start_loopback_sink()
        gcs_uploads: list[tuple[str, str, bytes]] = []

        # Install fake google.cloud.storage module to capture any upload attempts
        class _FakeBlob:
            def __init__(self, bucket_name: str, blob_name: str) -> None:
                self._bucket_name = bucket_name
                self._blob_name = blob_name

            def upload_from_string(self, data: bytes, content_type: str = "") -> None:
                gcs_uploads.append((self._bucket_name, self._blob_name, data))

        class _FakeBucket:
            def __init__(self, name: str) -> None:
                self._name = name

            def blob(self, blob_name: str) -> _FakeBlob:
                return _FakeBlob(self._name, blob_name)

        class _FakeStorageClient:
            def bucket(self, name: str) -> _FakeBucket:
                return _FakeBucket(name)

        fake_storage_mod = types.ModuleType("google.cloud.storage")
        fake_storage_mod.Client = _FakeStorageClient  # type: ignore[attr-defined]
        fake_cloud_mod = types.ModuleType("google.cloud")
        fake_cloud_mod.storage = fake_storage_mod  # type: ignore[attr-defined]
        fake_google_mod = types.ModuleType("google")
        fake_google_mod.cloud = fake_cloud_mod  # type: ignore[attr-defined]

        monkeypatch.setitem(sys.modules, "google", fake_google_mod)
        monkeypatch.setitem(sys.modules, "google.cloud", fake_cloud_mod)
        monkeypatch.setitem(sys.modules, "google.cloud.storage", fake_storage_mod)

        azure_handler = AzureFunctionHandler(
            AzureFunctionConfig(
                cache_dir=str(tmp_path / "azure_cache"),
                allow_insecure_http_callbacks=True,  # Even with HTTP opted in, loopback must fail
            )
        )
        gcp_handler = CloudFunctionHandler(
            CloudFunctionConfig(
                cache_dir=str(tmp_path / "gcp_cache"),
                gcs_bucket="configured-bucket",
                gcs_prefix="voice-soundboard/",
                allow_insecure_http_callbacks=True,
            )
        )

        # Stub synthesis on gcp_handler so the storage write path is genuinely reached
        fake_audio = base64.b64encode(b"RIFFfakewav").decode("ascii")
        monkeypatch.setattr(
            gcp_handler,
            "handle",
            lambda req: ServerlessResponse(success=True, audio_base64=fake_audio)
            if req.text
            else ServerlessResponse.error_response("Text is required", "INVALID_REQUEST"),
        )

        try:
            # 1. Azure loopback, metadata, and file:// SSRF attempts
            for malicious_url in [
                f"http://127.0.0.1:{port}/azure-callback-marker",
                "http://169.254.169.254/metadata/instance",
                "file:///etc/hosts",
            ]:
                azure_handler.handle_queue_trigger(
                    {"text": "", "callback_url": malicious_url}
                )

            # 2. GCP loopback, metadata, and file:// SSRF attempts
            for malicious_url in [
                f"http://127.0.0.1:{port}/gcp-callback-marker",
                "http://169.254.169.254/computeMetadata/v1/",
                "file:///etc/hosts",
            ]:
                payload = base64.b64encode(
                    json.dumps({"text": "", "callback_url": malicious_url}).encode()
                ).decode()
                gcp_handler.handle_pubsub_event({"data": payload}, context=None)

            # 3. GCP foreign-bucket and traversal GCS path attempts
            for bad_gcs_path in [
                "gs://other-bucket/arbitrary/marker.wav",
                "gs://configured-bucket/../escape/marker.wav",
                "gs://configured-bucket//etc/marker.wav",
                "gs://configured-bucket/sub\\marker.wav",
                "../escape.wav",
                "/absolute.wav",
            ]:
                payload = base64.b64encode(
                    json.dumps(
                        {"text": "hello", "output_gcs_path": bad_gcs_path}
                    ).encode()
                ).decode()
                gcp_handler.handle_pubsub_event({"data": payload}, context=None)

            assert received_callbacks == []
            assert gcs_uploads == []

            # 4. Valid in-bucket GCS path succeeds under configured bucket + prefix
            valid_payload = base64.b64encode(
                json.dumps(
                    {
                        "text": "hello",
                        "output_gcs_path": "gs://configured-bucket/clips/ok.wav",
                    }
                ).encode()
            ).decode()
            gcp_handler.handle_pubsub_event({"data": valid_payload}, context=None)
            assert gcs_uploads == [
                ("configured-bucket", "voice-soundboard/clips/ok.wav", b"RIFFfakewav")
            ]

            # 5. Missing gcs_bucket fails closed
            unconfigured_gcp = CloudFunctionHandler(
                CloudFunctionConfig(
                    cache_dir=str(tmp_path / "gcp_unconfigured"),
                    gcs_bucket=None,
                )
            )
            unconfigured_gcp._store_to_gcs(
                ServerlessResponse(success=True, audio_base64=fake_audio),
                "gs://other-bucket/a.wav",
            )
            assert len(gcs_uploads) == 1

            # 6. None audio_base64 guarded before base64.b64decode
            gcp_handler._store_to_gcs(
                ServerlessResponse(success=True, audio_base64=None),
                "gs://configured-bucket/clips/none.wav",
            )
            assert len(gcs_uploads) == 1
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_azure_blob_confinement_and_none_audio_guard(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        azure_uploads: list[tuple[str, str, bytes]] = []

        class _FakeBlobClient:
            def __init__(self, container: str, blob_name: str) -> None:
                self._container = container
                self._blob_name = blob_name

            def upload_blob(self, data: bytes, overwrite: bool = False) -> None:
                azure_uploads.append((self._container, self._blob_name, data))

        class _FakeContainerClient:
            def __init__(self, container: str) -> None:
                self._container = container

            def get_blob_client(self, blob_name: str) -> _FakeBlobClient:
                return _FakeBlobClient(self._container, blob_name)

        class _FakeBlobServiceClient:
            @classmethod
            def from_connection_string(cls, conn: str) -> "_FakeBlobServiceClient":
                return cls()

            def get_container_client(self, container: str) -> _FakeContainerClient:
                return _FakeContainerClient(container)

        fake_blob_mod = types.ModuleType("azure.storage.blob")
        fake_blob_mod.BlobServiceClient = _FakeBlobServiceClient  # type: ignore[attr-defined]
        fake_storage_mod = types.ModuleType("azure.storage")
        fake_storage_mod.blob = fake_blob_mod  # type: ignore[attr-defined]
        fake_azure_mod = types.ModuleType("azure")
        fake_azure_mod.storage = fake_storage_mod  # type: ignore[attr-defined]

        monkeypatch.setitem(sys.modules, "azure", fake_azure_mod)
        monkeypatch.setitem(sys.modules, "azure.storage", fake_storage_mod)
        monkeypatch.setitem(sys.modules, "azure.storage.blob", fake_blob_mod)
        monkeypatch.setenv("AzureWebJobsStorage", "UseDevelopmentStorage=true")

        handler = AzureFunctionHandler(
            AzureFunctionConfig(
                cache_dir=str(tmp_path / "az_blob"),
                storage_container="my-container",
                blob_prefix="exports/",
            )
        )
        audio_b64 = base64.b64encode(b"ID3fakemp3").decode("ascii")

        # Traversal and invalid paths produce zero uploads
        for bad_path in [
            "../escape.mp3",
            "/leading.mp3",
            "nested\\bad.mp3",
            "https://evil.example/a.mp3",
        ]:
            handler._store_to_blob(
                ServerlessResponse(success=True, audio_base64=audio_b64),
                bad_path,
            )
        assert azure_uploads == []

        # Guard None audio_base64 cleanly
        handler._store_to_blob(
            ServerlessResponse(success=True, audio_base64=None),
            "clip.mp3",
        )
        assert azure_uploads == []

        # Valid path is confined under blob_prefix
        handler._store_to_blob(
            ServerlessResponse(success=True, audio_base64=audio_b64),
            "sub/clip.mp3",
        )
        assert azure_uploads == [("my-container", "exports/sub/clip.mp3", b"ID3fakemp3")]
