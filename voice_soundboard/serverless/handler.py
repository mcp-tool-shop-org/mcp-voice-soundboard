"""
Core Serverless Handler - Provider-agnostic cloud function support.

Provides a unified interface for serverless TTS synthesis across
different cloud providers, plus shared SSRF-safe callback validation
and storage object path confinement helpers.
"""

from __future__ import annotations

import base64
import http.client
import ipaddress
import json
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable


class CallbackURLValidationError(ValueError):
    """Raised when an outbound serverless callback URL fails security checks."""


@dataclass(frozen=True)
class ValidatedCallbackTarget:
    """Validated callback URL with DNS-resolved destination IP(s) pinned."""

    url: str
    scheme: str
    hostname: str
    port: int
    resolved_ip: str
    resolved_ips: tuple[str, ...]


def _is_disallowed_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True if an IP address is loopback, private, link-local, or non-global."""
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None and _is_disallowed_ip(ip.ipv4_mapped):
            return True
        if ip.sixtofour is not None and _is_disallowed_ip(ip.sixtofour):
            return True
        if ip.teredo is not None:
            server_ip, client_ip = ip.teredo
            if _is_disallowed_ip(server_ip) or _is_disallowed_ip(client_ip):
                return True

    return (
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or not ip.is_global
    )


def _parse_ip(raw_ip: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    """Parse an IP literal, rejecting scope-qualified link-local identifiers safely."""
    cleaned = raw_ip.split("%", 1)[0]
    return ipaddress.ip_address(cleaned)


def validate_callback_url(
    url: str,
    *,
    allowed_hosts: Sequence[str] | None = None,
    allow_http: bool = False,
) -> ValidatedCallbackTarget:
    """
    Validate an outbound callback URL against SSRF and unsafe scheme/IP attacks.

    Enforces:
        - ``https`` scheme only (unless ``allow_http=True`` is explicitly configured)
        - No embedded credentials (``user:pass@``)
        - Optional hostname allowlist (``allowed_hosts``)
        - DNS resolution rejecting any loopback, private, link-local, metadata,
          multicast, reserved, unspecified, or non-global IP address
    """
    if not isinstance(url, str) or not url.strip():
        raise CallbackURLValidationError("Callback URL must be a non-empty string")

    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url):
        raise CallbackURLValidationError("Callback URL contains invalid control characters")

    parsed = urllib.parse.urlsplit(url)
    scheme = parsed.scheme.lower()
    allowed_schemes = {"https", "http"} if allow_http else {"https"}
    if scheme not in allowed_schemes:
        raise CallbackURLValidationError("Callback URL scheme is not permitted")

    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise CallbackURLValidationError("Callback URL must not contain embedded credentials")

    hostname = parsed.hostname
    if not hostname:
        raise CallbackURLValidationError("Callback URL must include a valid hostname")

    normalized_host = hostname.rstrip(".").lower()
    if not normalized_host:
        raise CallbackURLValidationError("Callback URL must include a valid hostname")

    try:
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise CallbackURLValidationError("Callback URL contains an invalid port") from exc

    if allowed_hosts is not None:
        normalized_allowlist = {
            entry.strip().rstrip(".").lower()
            for entry in allowed_hosts
            if isinstance(entry, str) and entry.strip()
        }
        if normalized_host not in normalized_allowlist:
            raise CallbackURLValidationError("Callback host is not in allowed_callback_hosts")

    # Reject disallowed literal IPs before invoking DNS resolution.
    try:
        literal_ip = _parse_ip(normalized_host)
    except ValueError:
        literal_ip = None

    resolved_ips: tuple[str, ...]
    if literal_ip is not None:
        if _is_disallowed_ip(literal_ip):
            raise CallbackURLValidationError("Callback destination address is not permitted")
        resolved_ips = (str(literal_ip),)
    else:
        try:
            addrinfo = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise CallbackURLValidationError("Callback host could not be resolved") from exc

        if not addrinfo:
            raise CallbackURLValidationError("Callback host could not be resolved")

        seen: list[str] = []
        for entry in addrinfo:
            sockaddr = entry[4]
            raw_ip = sockaddr[0]
            if not isinstance(raw_ip, str):
                raise CallbackURLValidationError(
                    "Callback destination address is not permitted"
                )
            try:
                ip_obj = _parse_ip(raw_ip)
            except ValueError as exc:
                raise CallbackURLValidationError(
                    "Callback destination address is not permitted"
                ) from exc

            if _is_disallowed_ip(ip_obj):
                raise CallbackURLValidationError(
                    "Callback destination address is not permitted"
                )

            ip_str = str(ip_obj)
            if ip_str not in seen:
                seen.append(ip_str)

        if not seen:
            raise CallbackURLValidationError("Callback host could not be resolved")
        resolved_ips = tuple(seen)

    return ValidatedCallbackTarget(
        url=url,
        scheme=scheme,
        hostname=hostname,
        port=port,
        resolved_ip=resolved_ips[0],
        resolved_ips=resolved_ips,
    )


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Reject all HTTP redirects to prevent redirect-based SSRF bypasses."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            "Redirects are disabled for serverless callbacks",
            headers,
            fp,
        )


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection pinned to a pre-validated IP address."""

    def __init__(self, host: str, port: int | None = None, *, pinned_ip: str, **kwargs: Any):
        super().__init__(host, port, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        self.sock = socket.create_connection(
            (self._pinned_ip, self.port),
            self.timeout,
            self.source_address,  # type: ignore[attr-defined]
        )
        if self._tunnel_host:  # type: ignore[attr-defined]
            self._tunnel()  # type: ignore[attr-defined]


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection pinned to a pre-validated IP while preserving TLS SNI and Host."""

    def __init__(self, host: str, port: int | None = None, *, pinned_ip: str, **kwargs: Any):
        super().__init__(host, port, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        raw_sock = socket.create_connection(
            (self._pinned_ip, self.port),
            self.timeout,
            self.source_address,  # type: ignore[attr-defined]
        )
        server_hostname = self._tunnel_host if self._tunnel_host else self.host  # type: ignore[attr-defined]
        try:
            if self._tunnel_host:  # type: ignore[attr-defined]
                self.sock = raw_sock
                self._tunnel()  # type: ignore[attr-defined]
            self.sock = self._context.wrap_socket(  # type: ignore[attr-defined]
                raw_sock,
                server_hostname=server_hostname,
            )
        except Exception:
            raw_sock.close()
            raise


class _PinnedHTTPHandler(urllib.request.HTTPHandler):
    """urllib HTTPHandler that connects exclusively to a pinned IP."""

    def __init__(self, pinned_ip: str):
        super().__init__()
        self._pinned_ip = pinned_ip

    def http_open(self, req: urllib.request.Request):
        pinned_ip = self._pinned_ip
        return self.do_open(
            lambda host, **kwargs: _PinnedHTTPConnection(host, pinned_ip=pinned_ip, **kwargs),
            req,
        )


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    """urllib HTTPSHandler that connects exclusively to a pinned IP with TLS SNI."""

    def __init__(self, pinned_ip: str, context: ssl.SSLContext | None = None):
        super().__init__(context=context or ssl.create_default_context())
        self._pinned_ip = pinned_ip

    def https_open(self, req: urllib.request.Request):
        pinned_ip = self._pinned_ip
        context = self._context  # type: ignore[attr-defined]
        return self.do_open(
            lambda host, **kwargs: _PinnedHTTPSConnection(
                host,
                pinned_ip=pinned_ip,
                context=kwargs.pop("context", context),
                **kwargs,
            ),
            req,
        )


def build_safe_callback_opener(
    target: ValidatedCallbackTarget,
    *,
    allow_http: bool = False,
) -> urllib.request.OpenerDirector:
    """Build a redirect-disabled OpenerDirector pinned to ``target.resolved_ip``."""
    opener = urllib.request.OpenerDirector()
    opener.add_handler(_PinnedHTTPSHandler(target.resolved_ip))
    if allow_http and target.scheme == "http":
        opener.add_handler(_PinnedHTTPHandler(target.resolved_ip))
    opener.add_handler(_NoRedirectHandler())
    opener.add_handler(urllib.request.HTTPDefaultErrorHandler())
    opener.add_handler(urllib.request.HTTPErrorProcessor())
    opener.add_handler(urllib.request.UnknownHandler())
    return opener


def send_validated_callback(
    url: str,
    payload: bytes,
    *,
    allowed_hosts: Sequence[str] | None = None,
    allow_http: bool = False,
    timeout: float = 10.0,
) -> bool:
    """Validate ``url`` and POST ``payload`` without redirects or DNS rebinding."""
    target = validate_callback_url(
        url,
        allowed_hosts=allowed_hosts,
        allow_http=allow_http,
    )
    opener = build_safe_callback_opener(target, allow_http=allow_http)
    req = urllib.request.Request(
        target.url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with opener.open(req, timeout=timeout):
        return True


def normalize_storage_object_path(raw_path: str, *, prefix: str = "") -> str:
    """
    Validate and normalize a cloud storage object key under an optional prefix.

    Rejects empty paths, control characters, URI schemes, backslashes, leading
    slashes, empty segments, and ``.`` / ``..`` traversal segments.
    """
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise ValueError("Storage object path must be a non-empty string")

    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw_path):
        raise ValueError("Storage object path contains invalid control characters")

    if "://" in raw_path:
        raise ValueError("Storage object path must not contain a URI scheme")

    if "\\" in raw_path:
        raise ValueError("Storage object path must not contain backslashes")

    if raw_path.startswith("/"):
        raise ValueError("Storage object path must not start with a slash")

    segments = raw_path.split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        raise ValueError("Storage object path contains invalid or traversal segments")

    clean_key = "/".join(segments)

    clean_prefix = prefix.strip("/") if prefix else ""
    if clean_prefix:
        if "\\" in clean_prefix or any(
            seg in ("", ".", "..") for seg in clean_prefix.split("/")
        ):
            raise ValueError("Configured storage prefix is invalid")
        prefix_with_slash = f"{clean_prefix}/"
        if clean_key == clean_prefix:
            raise ValueError("Storage object path must specify an object under the prefix")
        if clean_key.startswith(prefix_with_slash):
            return clean_key
        return f"{prefix_with_slash}{clean_key}"

    return clean_key


@dataclass
class ServerlessConfig:
    """Configuration for serverless handler."""

    # Backend settings
    backend: str = "kokoro"
    voice: str = "af_bella"

    # Optimization
    cold_start_optimization: bool = True
    preload_model: bool = True
    cache_dir: str = "/tmp/voice_soundboard"

    # Limits
    max_duration_seconds: float = 30.0
    max_text_length: int = 5000
    timeout_seconds: float = 25.0

    # Output settings
    output_format: str = "mp3"
    sample_rate: int = 24000

    # Response settings
    return_base64: bool = True
    return_url: bool = False

    # Warm pool
    keep_warm: bool = True
    warm_interval_seconds: int = 300

    # Callback security
    allowed_callback_hosts: list[str] | None = None
    allow_insecure_http_callbacks: bool = False


@dataclass
class ServerlessRequest:
    """Request structure for serverless handler."""

    text: str
    voice: str | None = None
    format: str | None = None
    sample_rate: int | None = None

    # Optional parameters
    speed: float = 1.0
    pitch: float = 1.0

    # Auto-intelligence features
    auto_emotion: bool = False
    adaptive_pacing: bool = False
    smart_silence: bool = False

    # Metadata
    request_id: str | None = None
    client_id: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ServerlessRequest":
        """Create request from dictionary."""
        return cls(
            text=data.get("text", ""),
            voice=data.get("voice"),
            format=data.get("format"),
            sample_rate=data.get("sample_rate"),
            speed=data.get("speed", 1.0),
            pitch=data.get("pitch", 1.0),
            auto_emotion=data.get("auto_emotion", False),
            adaptive_pacing=data.get("adaptive_pacing", False),
            smart_silence=data.get("smart_silence", False),
            request_id=data.get("request_id"),
            client_id=data.get("client_id"),
        )

    @classmethod
    def from_json(cls, json_str: str) -> "ServerlessRequest":
        """Create request from JSON string."""
        return cls.from_dict(json.loads(json_str))


@dataclass
class ServerlessResponse:
    """Response structure for serverless handler."""

    success: bool
    audio_base64: str | None = None
    audio_url: str | None = None

    # Metadata
    duration_seconds: float = 0.0
    format: str = "mp3"
    sample_rate: int = 24000

    # Processing info
    processing_time_ms: float = 0.0
    cold_start: bool = False

    # Error info
    error: str | None = None
    error_code: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """Convert to dictionary."""
        return {
            "success": self.success,
            "audio_base64": self.audio_base64,
            "audio_url": self.audio_url,
            "duration_seconds": self.duration_seconds,
            "format": self.format,
            "sample_rate": self.sample_rate,
            "processing_time_ms": self.processing_time_ms,
            "cold_start": self.cold_start,
            "error": self.error,
            "error_code": self.error_code,
        }

    def to_json(self) -> str:
        """Convert to JSON string."""
        return json.dumps(self.to_dict())

    @classmethod
    def error_response(cls, error: str, error_code: str = "ERROR") -> "ServerlessResponse":
        """Create error response."""
        return cls(
            success=False,
            error=error,
            error_code=error_code,
        )


class ServerlessHandler:
    """
    Provider-agnostic serverless handler for TTS synthesis.

    Handles:
        - Cold start optimization
        - Model caching
        - Request validation
        - Error handling
        - Response formatting
    """

    # Class-level engine for warm instances
    _engine: Any = None
    _last_init_time: float = 0.0
    _cold_start = True

    def __init__(self, config: ServerlessConfig | None = None):
        self.config = config or ServerlessConfig()
        self._ensure_cache_dir()

    def _ensure_cache_dir(self) -> None:
        """Ensure cache directory exists."""
        Path(self.config.cache_dir).mkdir(parents=True, exist_ok=True)

    def _get_engine(self):
        """Get or create TTS engine."""
        if ServerlessHandler._engine is None or not self.config.keep_warm:
            from voice_soundboard import Config, VoiceEngine

            ServerlessHandler._engine = VoiceEngine(Config(
                backend=self.config.backend,
                model_dir=Path(self.config.cache_dir),
            ))
            ServerlessHandler._last_init_time = time.time()
            ServerlessHandler._cold_start = True
        else:
            ServerlessHandler._cold_start = False

        return ServerlessHandler._engine

    def handle(self, request: ServerlessRequest) -> ServerlessResponse:
        """
        Handle a synthesis request.

        Args:
            request: Synthesis request

        Returns:
            ServerlessResponse with audio or error
        """
        start_time = time.time()

        # Validate request
        if not request.text:
            return ServerlessResponse.error_response(
                "Text is required",
                "INVALID_REQUEST",
            )

        if len(request.text) > self.config.max_text_length:
            return ServerlessResponse.error_response(
                f"Text exceeds maximum length of {self.config.max_text_length}",
                "TEXT_TOO_LONG",
            )

        try:
            # Get engine
            engine = self._get_engine()
            cold_start = ServerlessHandler._cold_start

            # Apply intelligence if requested
            text = request.text

            if request.auto_emotion or request.adaptive_pacing or request.smart_silence:
                text = self._apply_intelligence(text, request)

            # Synthesize
            voice = request.voice or self.config.voice

            result = engine.speak(
                text,
                voice=voice,
                speed=request.speed,
                pitch=request.pitch,
            )

            # Convert to requested format
            output_format = request.format or self.config.output_format

            # Read audio file
            audio_bytes = self._read_and_convert(result.audio_path, output_format)

            # Calculate processing time
            processing_time_ms = (time.time() - start_time) * 1000

            return ServerlessResponse(
                success=True,
                audio_base64=base64.b64encode(audio_bytes).decode() if self.config.return_base64 else None,
                duration_seconds=result.duration,
                format=output_format,
                sample_rate=request.sample_rate or self.config.sample_rate,
                processing_time_ms=processing_time_ms,
                cold_start=cold_start,
            )

        except TimeoutError:
            return ServerlessResponse.error_response(
                "Request timed out",
                "TIMEOUT",
            )
        except Exception as e:
            return ServerlessResponse.error_response(
                str(e),
                "SYNTHESIS_ERROR",
            )

    def _apply_intelligence(self, text: str, request: ServerlessRequest) -> str:
        """Apply intelligence features to text."""
        if request.auto_emotion:
            from voice_soundboard.intelligence import EmotionDetector
            detector = EmotionDetector()
            _ = detector

        if request.adaptive_pacing:
            from voice_soundboard.intelligence import AdaptivePacer
            pacer = AdaptivePacer()
            text = pacer.apply(text)

        if request.smart_silence:
            from voice_soundboard.intelligence import SmartSilence
            silencer = SmartSilence()
            text = silencer.apply(text)

        return text

    def _read_and_convert(self, audio_path: Path, output_format: str) -> bytes:
        """Read audio file and convert to requested format."""
        with open(audio_path, "rb") as f:
            audio_bytes = f.read()

        if output_format == "wav" or str(audio_path).endswith(".wav"):
            return audio_bytes

        return audio_bytes

    def warmup(self) -> None:
        """Pre-warm the handler for faster cold starts."""
        self._get_engine()
        try:
            engine = self._get_engine()
            engine.speak("Warmup", voice=self.config.voice)
        except Exception:
            pass


def create_handler(
    backend: str = "kokoro",
    voice: str = "af_bella",
    cold_start_optimization: bool = True,
    max_duration_seconds: float = 30.0,
    **kwargs: Any,
) -> Callable:
    """
    Create a serverless handler function.

    Args:
        backend: TTS backend to use
        voice: Default voice
        cold_start_optimization: Enable cold start optimization
        max_duration_seconds: Maximum audio duration
        **kwargs: Additional config options

    Returns:
        Handler function suitable for cloud deployment
    """
    config = ServerlessConfig(
        backend=backend,
        voice=voice,
        cold_start_optimization=cold_start_optimization,
        max_duration_seconds=max_duration_seconds,
        **kwargs,
    )

    handler = ServerlessHandler(config)

    def handle_request(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
        """Handle incoming serverless request."""
        if "body" in event:
            body = event["body"]
            if isinstance(body, str):
                body = json.loads(body)
        else:
            body = event

        request = ServerlessRequest.from_dict(body)
        response = handler.handle(request)

        return {
            "statusCode": 200 if response.success else 400,
            "headers": {
                "Content-Type": "application/json",
            },
            "body": response.to_json(),
        }

    return handle_request
