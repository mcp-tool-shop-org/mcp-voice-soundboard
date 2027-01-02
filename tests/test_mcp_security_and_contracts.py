"""Offline security and contract test suite for all 7 voice_soundboard.mcp modules.

Covers:
- c158a58e: WebSocket authentication, Origin validation, principal binding
  (anti-spoofing), full PolicyEnforcer enforcement in tool dispatch, fail-closed
  unknown tools, anonymous rate/stream bucketing, and ADMIN-gated shutdown.
- 17bedbeb: ListVoicesTool language filter fix.
- 25888ed3: Offline unit and contract tests across interrupts.py,
  observability.py, policy.py, server.py, sessions.py, testing.py, and tools.py.
"""

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List

import pytest

from voice_soundboard.adapters.api import Config, VoiceEngine
from voice_soundboard.mcp import (
    CapabilityFlags,
    InterruptConfig,
    InterruptEvent,
    InterruptHandler,
    InterruptReason,
    ListVoicesTool,
    MCPCallRecord,
    MCPConfig,
    MCPMock,
    MCPPolicy,
    MCPServer,
    MCPSession,
    MCPTestHarness,
    MetadataCollector,
    MetadataConfig,
    PolicyEnforcer,
    PolicyViolation,
    SessionConfig,
    SessionManager,
    SessionState,
    SpeakTool,
    StatusTool,
    StreamTool,
    SynthesisMetadata,
    ToolRegistry,
    create_mcp_server,
)
from voice_soundboard.mcp.interrupts import (
    InterruptBehavior,
    apply_fade_out,
    create_interrupt_acknowledgement,
)
from voice_soundboard.mcp.observability import (
    DEFAULT_PRICING,
    BackendPricing,
    MetricType,
    collect_synthesis_metadata,
)
from voice_soundboard.mcp.policy import (
    ANONYMOUS_AGENT_ID,
    RateLimitConfig,
    create_restricted_policy,
    create_trusted_policy,
)
from voice_soundboard.mcp.server import (
    DEFAULT_PROTOCOL_VERSION,
    JSONRPC_VERSION,
    MCPRequest,
    MCPResponse,
    SUPPORTED_PROTOCOL_VERSIONS,
    ServerState,
)
from voice_soundboard.mcp.sessions import SessionPriority
from voice_soundboard.mcp.tools import (
    LEGACY_TOOL_NAME_ALIASES,
    InterruptTool,
    MCPTool,
    ToolCategory,
    ToolSchema,
    create_default_tools,
    normalize_tool_name,
)


def _make_engine(tmp_path: Path) -> VoiceEngine:
    return VoiceEngine(Config(output_dir=tmp_path / "audio", backend="mock"))


# ---------------------------------------------------------------------------
# 1. Policy & Fail-Closed Security Tests (policy.py + server.py)
# ---------------------------------------------------------------------------


class TestPolicySecurityAndEnforcement:
    """Tests for fail-closed policy checks, anonymous bucketing, and tool dispatch."""

    def test_allows_tool_fails_closed_for_unknown_tools(self) -> None:
        policy_none = MCPPolicy(allow_tools=None, capabilities=CapabilityFlags.NONE)
        assert policy_none.allows_tool("custom.admin_tool") is False
        assert policy_none.allows_tool("voice.speak") is False

        policy_all = MCPPolicy(allow_tools=None, capabilities=CapabilityFlags.ALL)
        assert policy_all.allows_tool("custom.admin_tool") is False
        assert policy_all.allows_tool("voice.speak") is True

        explicit = MCPPolicy(allow_tools={"custom.admin_tool"})
        assert explicit.allows_tool("custom.admin_tool") is True
        assert explicit.allows_tool("voice.speak") is False

        denied = MCPPolicy(
            allow_tools={"custom.admin_tool"},
            deny_tools={"custom.admin_tool"},
        )
        assert denied.allows_tool("custom.admin_tool") is False

    def test_anonymous_rate_limit_and_stream_bucketing(self) -> None:
        policy = MCPPolicy(
            rate_limit=RateLimitConfig(
                requests_per_minute=2,
                characters_per_minute=100,
                concurrent_streams=1,
                burst_allowance=1.0,
            ),
        )
        enforcer = PolicyEnforcer(policy)

        # Oversized character request for agent_id=None must fail closed
        with pytest.raises(PolicyViolation) as exc_info:
            enforcer.check_rate_limit(None, character_count=999999)
        assert exc_info.value.violation_type == "rate_limit"

        # Request-per-minute tracking works for None and empty string in shared bucket
        enforcer.check_rate_limit(None, character_count=10)
        enforcer.record_request(None, character_count=10)
        enforcer.check_rate_limit("", character_count=10)
        enforcer.record_request("", character_count=10)

        with pytest.raises(PolicyViolation) as rpm_exc:
            enforcer.check_rate_limit(None, character_count=5)
        assert rpm_exc.value.violation_type == "rate_limit"

        # Concurrent streams are tracked in anonymous bucket too
        enforcer.check_concurrent_streams(None)
        enforcer.record_stream_start(None)
        with pytest.raises(PolicyViolation) as stream_exc:
            enforcer.check_concurrent_streams(None)
        assert stream_exc.value.violation_type == "concurrent_streams"

        enforcer.record_stream_end(None)
        enforcer.check_concurrent_streams(None)

        stats = enforcer.get_agent_stats(ANONYMOUS_AGENT_ID)
        assert stats["requests_last_minute"] == 2
        assert stats["characters_last_minute"] == 20
        assert stats["active_streams"] == 0
        assert stats["violations"] >= 3

    def test_policy_helpers_and_factories(self) -> None:
        restricted = create_restricted_policy(max_requests=5, max_characters=200)
        assert restricted.allows_tool("voice.speak")
        assert not restricted.allows_tool("voice.stream")
        assert not restricted.allows_backend("openai")
        assert restricted.allows_backend("mock")

        trusted = create_trusted_policy()
        assert trusted.allows_backend("openai")
        assert trusted.has_capability(CapabilityFlags.EXTERNAL_BACKENDS)
        assert not trusted.has_capability(CapabilityFlags.ADMIN)

        enforcer = PolicyEnforcer(restricted)
        enforcer.set_agent_policy("vip", trusted)
        assert enforcer.get_policy("vip") is trusted
        assert enforcer.get_policy("other") is restricted
        assert enforcer.get_agent_stats("nonexistent") == {}

    async def test_server_enforces_text_voice_backend_and_rate_limits(
        self, tmp_path: Path
    ) -> None:
        engine = _make_engine(tmp_path)
        policy = MCPPolicy(
            capabilities=CapabilityFlags.STANDARD,
            max_text_length=20,
            allowed_voices={"af_bella"},
            allowed_backends={"mock"},
            allow_external_backends=False,
            rate_limit=RateLimitConfig(
                requests_per_minute=2,
                characters_per_minute=50,
                concurrent_streams=1,
                burst_allowance=1.0,
            ),
        )
        enforcer = PolicyEnforcer(policy)
        registry = ToolRegistry()
        for tool in create_default_tools():
            registry.register(tool)

        server = MCPServer(
            engine=engine,
            config=MCPConfig(),
            tool_registry=registry,
            session_manager=SessionManager(),
            policy_enforcer=enforcer,
        )
        await server.start()

        try:
            # 1. Oversized text rejected even with agent_id=None
            resp_len = await server.call(
                "voice.speak",
                {"text": "A" * 50, "voice": "af_bella"},
                agent_id=None,
            )
            assert not resp_len.success
            assert resp_len.error is not None
            assert resp_len.error["violation_type"] == "text_length"

            # 2. Disallowed voice rejected even with agent_id=None
            resp_voice = await server.call(
                "voice.speak",
                {"text": "Hello", "voice": "bm_george"},
                agent_id=None,
            )
            assert not resp_voice.success
            assert resp_voice.error is not None
            assert resp_voice.error["violation_type"] == "voice_access"

            # 3. Disallowed backend rejected
            resp_backend = await server.call(
                "voice.list_voices",
                {"backend": "openai"},
                agent_id=None,
            )
            assert not resp_backend.success
            assert resp_backend.error is not None
            assert resp_backend.error["violation_type"] == "backend_access"

            # 4. Valid calls succeed and count against anonymous RPM rate limit
            ok1 = await server.call(
                "voice.speak", {"text": "Hello", "voice": "af_bella"}, agent_id=None
            )
            assert ok1.success
            ok2 = await server.call(
                "voice.speak", {"text": "World", "voice": "af_bella"}, agent_id=None
            )
            assert ok2.success

            # 5. Third anonymous request exceeds requests_per_minute=2
            blocked = await server.call(
                "voice.speak", {"text": "Again", "voice": "af_bella"}, agent_id=None
            )
            assert not blocked.success
            assert blocked.error is not None
            assert blocked.error["violation_type"] == "rate_limit"

            # Stats confirm record_request ran on successful invocations
            stats = enforcer.get_agent_stats(ANONYMOUS_AGENT_ID)
            assert stats["requests_last_minute"] == 2
            assert stats["characters_last_minute"] == 10
        finally:
            await server.stop()

    async def test_server_enforces_concurrent_stream_limits(
        self, tmp_path: Path
    ) -> None:
        started = asyncio.Event()
        release = asyncio.Event()

        class SlowStreamingEngine:
            config = Config(output_dir=tmp_path / "audio", backend="mock")
            _backend_name = "mock"

            async def stream(self, text: str, voice: str | None = None):
                started.set()
                await release.wait()
                yield b"chunk-1"

        policy = MCPPolicy(
            capabilities=CapabilityFlags.STANDARD,
            rate_limit=RateLimitConfig(concurrent_streams=1),
        )
        enforcer = PolicyEnforcer(policy)
        registry = ToolRegistry()
        registry.register(StreamTool())

        server = MCPServer(
            engine=SlowStreamingEngine(),  # type: ignore[arg-type]
            config=MCPConfig(),
            tool_registry=registry,
            session_manager=SessionManager(),
            policy_enforcer=enforcer,
        )
        await server.start()

        try:
            first_task = asyncio.create_task(
                server.call("voice.stream", {"text": "First stream"}, agent_id="agent-s")
            )
            await asyncio.wait_for(started.wait(), timeout=2.0)

            # Second concurrent stream for same agent must be rejected
            second_resp = await server.call(
                "voice.stream", {"text": "Second stream"}, agent_id="agent-s"
            )
            assert not second_resp.success
            assert second_resp.error is not None
            assert second_resp.error["violation_type"] == "concurrent_streams"

            release.set()
            first_resp = await first_task
            assert first_resp.success
            assert first_resp.result["chunks_sent"] == 1
            # Stream counter cleanly decremented back to 0
            assert enforcer.get_agent_stats("agent-s")["active_streams"] == 0
        finally:
            await server.stop()

    async def test_shutdown_requires_authenticated_admin_capability(
        self, tmp_path: Path
    ) -> None:
        engine = _make_engine(tmp_path)
        enforcer = PolicyEnforcer(
            MCPPolicy(capabilities=CapabilityFlags.STANDARD),
            agent_policies={
                "admin-1": MCPPolicy(capabilities=CapabilityFlags.ALL),
                "user-1": MCPPolicy(capabilities=CapabilityFlags.FULL),
            },
        )
        server = MCPServer(
            engine=engine,
            config=MCPConfig(),
            tool_registry=ToolRegistry(),
            policy_enforcer=enforcer,
        )
        await server.start()
        assert server.state == ServerState.RUNNING

        # Unauthenticated shutdown rejected
        resp_anon = await server._process_request(
            MCPRequest(id="sd-1", method="shutdown", params={}, agent_id=None)
        )
        assert not resp_anon.success
        assert server.state == ServerState.RUNNING

        # Non-admin shutdown rejected
        resp_user = await server._process_request(
            MCPRequest(id="sd-2", method="shutdown", params={}, agent_id="user-1")
        )
        assert not resp_user.success
        assert server.state == ServerState.RUNNING

        # Shutdown without policy enforcer also fails closed
        no_policy_server = MCPServer(
            engine=engine,
            config=MCPConfig(enable_policy=False),
            tool_registry=ToolRegistry(),
            policy_enforcer=None,
        )
        await no_policy_server.start()
        resp_no_pol = await no_policy_server._process_request(
            MCPRequest(id="sd-3", method="shutdown", params={}, agent_id="admin-1")
        )
        assert not resp_no_pol.success
        assert no_policy_server.state == ServerState.RUNNING
        await no_policy_server.stop()

        # Authenticated admin shutdown succeeds
        resp_admin = await server._process_request(
            MCPRequest(id="sd-4", method="shutdown", params={}, agent_id="admin-1")
        )
        assert resp_admin.success
        assert resp_admin.result == {"status": "shutting_down"}
        if server._stop_task is not None:
            await server._stop_task
        assert server.state == ServerState.STOPPED


# ---------------------------------------------------------------------------
# 2. WebSocket Auth, Origin Validation & Principal Binding (server.py)
# ---------------------------------------------------------------------------


class TestWebSocketSecurity:
    """Tests WebSocket handshake auth, Origin allowlisting, and anti-spoofing."""

    def test_config_defaults_and_secret_redaction(self) -> None:
        cfg = MCPConfig(auth_tokens={"super-secret-token-value": "agent-1"})
        assert cfg.host == "127.0.0.1"
        assert cfg.allow_unauthenticated is False
        assert cfg.allowed_origins is None
        assert "super-secret-token-value" not in repr(cfg)

    def test_origin_and_legacy_process_request_validation(self, tmp_path: Path) -> None:
        engine = _make_engine(tmp_path)
        cfg = MCPConfig(auth_tokens={"tok-alpha": "agent-alpha"})
        server = create_mcp_server(engine, config=cfg)

        # Loopback origins accepted by default, non-loopback rejected
        assert server._is_origin_allowed(None) is True
        assert server._is_origin_allowed("http://127.0.0.1:8765") is True
        assert server._is_origin_allowed("http://localhost:3000") is True
        assert server._is_origin_allowed("https://[::1]:8443") is True
        assert server._is_origin_allowed("https://untrusted.example") is False
        assert server._is_origin_allowed("http://localhost.evil.com") is False
        assert server._is_origin_allowed("http://localhost@evil.com") is False
        assert server._is_origin_allowed("null") is False
        assert server._is_origin_allowed("http://127.0.0.1:99999") is False

        # Legacy process_request(path, headers) rejects untrusted Origin with 403
        legacy_origin_rej = server._process_ws_request(
            "/", {"Origin": "https://untrusted.example", "Authorization": "Bearer tok-alpha"}
        )
        assert legacy_origin_rej[0] == HTTPStatus.FORBIDDEN

        # Legacy process_request rejects missing/invalid bearer token with 401
        legacy_no_auth = server._process_ws_request("/", {"Origin": "http://localhost:8765"})
        assert legacy_no_auth[0] == HTTPStatus.UNAUTHORIZED
        legacy_bad_auth = server._process_ws_request(
            "/", {"Authorization": "Bearer wrong-token"}
        )
        assert legacy_bad_auth[0] == HTTPStatus.UNAUTHORIZED

        # Valid legacy handshake returns None (accepted)
        assert (
            server._process_ws_request(
                "/",
                {"Origin": "http://127.0.0.1:8765", "Authorization": "Bearer tok-alpha"},
            )
            is None
        )

    async def test_handle_websocket_supports_both_signatures_and_blocks_spoofing(
        self, tmp_path: Path
    ) -> None:
        engine = _make_engine(tmp_path)
        enforcer = PolicyEnforcer(
            MCPPolicy(capabilities=CapabilityFlags.BASIC),
            agent_policies={
                "agent-basic": MCPPolicy(capabilities=CapabilityFlags.BASIC),
                "agent-admin": MCPPolicy(capabilities=CapabilityFlags.ALL),
            },
        )
        registry = ToolRegistry()
        for tool in create_default_tools():
            registry.register(tool)

        server = MCPServer(
            engine=engine,
            config=MCPConfig(auth_tokens={"tok-basic": "agent-basic"}),
            tool_registry=registry,
            session_manager=SessionManager(),
            policy_enforcer=enforcer,
        )
        await server.start()

        class FakeWebSocket:
            def __init__(self, messages: List[str], headers: Dict[str, str]):
                self._messages = list(messages)
                self.request = SimpleNamespace(headers=headers)
                self.sent: List[Dict[str, Any]] = []
                self.closed_code: int | None = None

            def __aiter__(self):
                return self

            async def __anext__(self) -> str:
                if not self._messages:
                    raise StopAsyncIteration
                return self._messages.pop(0)

            async def send(self, payload: str) -> None:
                self.sent.append(json.loads(payload))

            async def close(self, code: int = 1000, reason: str = "") -> None:
                self.closed_code = code

        try:
            # 1-arg signature (websockets >= 13): attempt agent_id spoofing as agent-admin
            ws_modern = FakeWebSocket(
                messages=[
                    json.dumps({
                        "id": "spoof-tool",
                        "method": "tools/call",
                        "params": {"name": "voice.interrupt", "arguments": {}},
                        "agent_id": "agent-admin",
                    }),
                    json.dumps({
                        "id": "spoof-shutdown",
                        "method": "shutdown",
                        "params": {},
                        "agent_id": "agent-admin",
                    }),
                    "not-json",
                    json.dumps(["not-an-object"]),
                ],
                headers={"Authorization": "Bearer tok-basic"},
            )
            await server._handle_websocket(ws_modern)
            assert ws_modern.sent[0]["error"]["code"] == -32001
            assert ws_modern.sent[1]["error"]["code"] == -32001
            assert ws_modern.sent[2]["error"]["code"] == -32700
            assert ws_modern.sent[3]["error"]["code"] == -32600
            assert server.state == ServerState.RUNNING

            # 2-arg legacy signature (websocket, path) works seamlessly
            ws_legacy = FakeWebSocket(
                messages=[json.dumps({"id": "ping-1", "method": "ping", "params": {}})],
                headers={"Authorization": "Bearer tok-basic"},
            )
            await server._handle_websocket(ws_legacy, "/ws")
            assert ws_legacy.sent[0]["result"]["pong"] is True

            # Unauthenticated direct call closes with policy violation code 1008
            ws_unauth = FakeWebSocket(messages=[], headers={})
            await server._handle_websocket(ws_unauth)
            assert ws_unauth.closed_code == 1008
        finally:
            await server.stop()

    async def test_cross_agent_session_hijack_blocked(self, tmp_path: Path) -> None:
        engine = _make_engine(tmp_path)
        sessions = SessionManager()
        server = MCPServer(
            engine=engine,
            config=MCPConfig(),
            tool_registry=ToolRegistry(),
            session_manager=sessions,
            policy_enforcer=PolicyEnforcer(MCPPolicy()),
        )
        for tool in create_default_tools():
            server.register_tool(tool)
        await server.start()

        try:
            owner_session = sessions.create_session("agent-a")
            resp = await server.call(
                "voice.interrupt",
                {},
                agent_id="agent-b",
                session_id=owner_session.session_id,
            )
            assert not resp.success
            assert resp.error is not None
            assert resp.error["violation_type"] == "session_access"
        finally:
            await server.stop()

    async def test_live_websocket_handshake_auth_origin_and_spoofing(
        self, tmp_path: Path
    ) -> None:
        websockets = pytest.importorskip("websockets")
        from websockets.exceptions import InvalidStatus

        engine = _make_engine(tmp_path)
        enforcer = PolicyEnforcer(
            MCPPolicy(capabilities=CapabilityFlags.BASIC),
            agent_policies={
                "agent-basic": MCPPolicy(
                    capabilities=CapabilityFlags.BASIC,
                    allowed_voices={"af_bella"},
                    max_text_length=40,
                ),
                "agent-admin": MCPPolicy(capabilities=CapabilityFlags.ALL),
            },
        )
        registry = ToolRegistry()
        for tool in create_default_tools():
            registry.register(tool)

        cfg = MCPConfig(
            host="127.0.0.1",
            port=0,
            auth_tokens={"tok-basic-live": "agent-basic", "tok-admin-live": "agent-admin"},
        )
        server = MCPServer(
            engine=engine,
            config=cfg,
            tool_registry=registry,
            session_manager=SessionManager(),
            policy_enforcer=enforcer,
        )

        run_task = asyncio.create_task(server.run())
        await server.wait_until_serving(timeout=5.0)
        uri = f"ws://127.0.0.1:{server.bound_port}"

        try:
            # 1. Cross-origin unauthenticated handshake rejected (403)
            with pytest.raises(InvalidStatus) as exc_cross_unauth:
                async with websockets.connect(
                    uri, origin="https://untrusted.example"
                ):
                    pass
            assert exc_cross_unauth.value.response.status_code == 403

            # 2. Cross-origin even WITH valid bearer token rejected (403)
            with pytest.raises(InvalidStatus) as exc_cross_auth:
                async with websockets.connect(
                    uri,
                    origin="https://untrusted.example",
                    additional_headers={"Authorization": "Bearer tok-basic-live"},
                ):
                    pass
            assert exc_cross_auth.value.response.status_code == 403

            # 3. Loopback origin without token rejected (401)
            with pytest.raises(InvalidStatus) as exc_no_tok:
                async with websockets.connect(uri, origin="http://127.0.0.1:8765"):
                    pass
            assert exc_no_tok.value.response.status_code == 401

            # 4. Bad bearer token rejected (401)
            with pytest.raises(InvalidStatus) as exc_bad_tok:
                async with websockets.connect(
                    uri,
                    additional_headers={"Authorization": "Bearer wrong-token"},
                ):
                    pass
            assert exc_bad_tok.value.response.status_code == 401

            # 5. Valid bearer token connects, executes allowed tools, blocks spoofing
            async with websockets.connect(
                uri,
                origin="http://127.0.0.1:8765",
                additional_headers={"Authorization": "Bearer tok-basic-live"},
            ) as ws:
                # Allowed call succeeds
                await ws.send(json.dumps({
                    "id": "ok-1",
                    "method": "tools/call",
                    "params": {
                        "name": "voice.speak",
                        "arguments": {"text": "Hello authenticated", "voice": "af_bella"},
                    },
                }))
                ok_reply = json.loads(await ws.recv())
                assert "result" in ok_reply
                assert ok_reply["result"]["voice"] == "af_bella"

                # Spoofing agent_id="agent-admin" cannot invoke shutdown or disallowed voice
                await ws.send(json.dumps({
                    "id": "spoof-1",
                    "method": "shutdown",
                    "params": {},
                    "agent_id": "agent-admin",
                }))
                sd_reply = json.loads(await ws.recv())
                assert "error" in sd_reply
                assert sd_reply["error"]["code"] == -32001
                assert server.state == ServerState.RUNNING

                await ws.send(json.dumps({
                    "id": "spoof-2",
                    "method": "tools/call",
                    "params": {
                        "name": "voice.speak",
                        "arguments": {"text": "Nope", "voice": "bm_george"},
                    },
                    "agent_id": "agent-admin",
                }))
                voice_reply = json.loads(await ws.recv())
                assert "error" in voice_reply
                assert voice_reply["error"]["violation_type"] == "voice_access"
        finally:
            await server.stop()
            await asyncio.wait_for(run_task, timeout=5.0)

    async def test_live_websocket_explicit_origin_allowlist_and_opt_in_unauth(
        self, tmp_path: Path
    ) -> None:
        websockets = pytest.importorskip("websockets")
        from websockets.exceptions import InvalidStatus

        engine = _make_engine(tmp_path)
        cfg = MCPConfig(
            host="127.0.0.1",
            port=0,
            allow_unauthenticated=True,
            allowed_origins=["https://trusted-ui.example"],
        )
        server = create_mcp_server(engine, config=cfg)
        run_task = asyncio.create_task(server.run())
        await server.wait_until_serving(timeout=5.0)
        uri = f"ws://127.0.0.1:{server.bound_port}"

        try:
            # Non-allowlisted origin (even loopback) rejected when explicit allowlist set
            with pytest.raises(InvalidStatus) as exc_rej:
                async with websockets.connect(uri, origin="http://127.0.0.1:8765"):
                    pass
            assert exc_rej.value.response.status_code == 403

            # Allowlisted origin works with explicit allow_unauthenticated=True
            async with websockets.connect(
                uri, origin="https://trusted-ui.example"
            ) as ws:
                await ws.send(json.dumps({"id": "p1", "method": "ping", "params": {}}))
                reply = json.loads(await ws.recv())
                assert reply["result"]["pong"] is True
        finally:
            await server.stop()
            await asyncio.wait_for(run_task, timeout=5.0)


# ---------------------------------------------------------------------------
# 3. Tools Contract Tests (tools.py) — Including 17bedbeb Language Filter Fix
# ---------------------------------------------------------------------------


class TestMCPToolsContracts:
    """Tests all MCP tool implementations and the ListVoicesTool language filter."""

    async def test_list_voices_language_filter_matches_requested_language(
        self, tmp_path: Path
    ) -> None:
        class CatalogEngine:
            def list_voices(self) -> List[Dict[str, Any]]:
                return [
                    {"id": "af_bella", "language": "en-US", "gender": "female", "backend": "kokoro"},
                    {"id": "bm_george", "language": "en-GB", "gender": "male", "backend": "kokoro"},
                    {"id": "ef_dora", "language": "es-ES", "gender": "female", "backend": "kokoro"},
                    {"id": "ff_siwis", "language": "fr-FR", "gender": "female", "backend": "piper"},
                ]

        tool = ListVoicesTool()

        en_res = await tool.execute(CatalogEngine(), {"language": "en"})  # type: ignore[arg-type]
        assert en_res["count"] == 2
        assert {v["id"] for v in en_res["voices"]} == {"af_bella", "bm_george"}

        en_female = await tool.execute(
            CatalogEngine(), {"language": "en", "gender": "female"}  # type: ignore[arg-type]
        )
        assert [v["id"] for v in en_female["voices"]] == ["af_bella"]

        piper_only = await tool.execute(
            CatalogEngine(), {"backend": "piper"}  # type: ignore[arg-type]
        )
        assert [v["id"] for v in piper_only["voices"]] == ["ff_siwis"]

        # Fallback branch on VoiceEngine (no list_voices attr) also respects filters
        engine = _make_engine(tmp_path)
        fallback_en = await tool.execute(engine, {"language": "en"})
        assert fallback_en["count"] == 2
        fallback_fr = await tool.execute(engine, {"language": "fr"})
        assert fallback_fr["count"] == 0
        fallback_male = await tool.execute(engine, {"gender": "male"})
        assert [v["id"] for v in fallback_male["voices"]] == ["am_adam"]

    async def test_speak_stream_interrupt_status_and_registry(
        self, tmp_path: Path
    ) -> None:
        engine = _make_engine(tmp_path)
        registry = ToolRegistry()
        for tool in create_default_tools():
            registry.register(tool)

        assert len(registry.list_tools()) == 5
        assert len(registry.list_by_category(ToolCategory.QUERY)) == 2
        assert len(registry.list_by_category(ToolCategory.CONTROL)) == 1
        assert registry.unregister("voice.status") is True
        assert registry.unregister("voice.status") is False
        registry.register(StatusTool())

        # Schema helper
        schema = ToolSchema(properties={"text": {"type": "string"}}, required=["text"])
        assert schema.to_dict()["required"] == ["text"]

        # SpeakTool validation errors
        speak = SpeakTool()
        with pytest.raises(ValueError, match="Missing required argument"):
            await speak.execute(engine, {})
        with pytest.raises(ValueError, match="must be string"):
            await speak.execute(engine, {"text": 123})

        # SpeakTool execution
        speak_res = await speak.execute(engine, {"text": "Hello tools", "speed": 1.1})
        assert speak_res["audio_path"] is not None
        assert Path(speak_res["audio_path"]).exists()
        assert speak_res["duration_ms"] is not None and speak_res["duration_ms"] > 0

        # StreamTool fallback on non-streaming engine
        session = MCPSession("sess-1", "agent-1")
        session.activate()
        stream_tool = StreamTool()
        assert stream_tool.streaming is True
        fallback_stream = await stream_tool.execute(
            engine, {"text": "Fallback stream"}, session=session
        )
        assert fallback_stream["streaming_supported"] is False
        assert fallback_stream["status"] == "completed"

        # StreamTool with async streaming engine + interruption
        class StreamingEngine:
            async def stream(self, text: str, voice: str | None = None):
                yield b"a"
                session.interrupt_all(reason="user_spoke")
                yield b"b"

        stream_res = await stream_tool.execute(
            StreamingEngine(), {"text": "Stream me"}, session=session  # type: ignore[arg-type]
        )
        assert stream_res["interrupted"] is True
        assert stream_res["chunks_sent"] >= 1

        # InterruptTool (specific stream & all streams)
        session.register_stream("s-1")
        session.update_stream("s-1", audio_ms_played=320)
        interrupt_tool = InterruptTool()
        assert interrupt_tool.interruptible is False
        int_one = await interrupt_tool.execute(
            engine, {"stream_id": "s-1", "reason": "user_spoke"}, session=session
        )
        assert int_one["audio_ms_played"] == 320
        assert int_one["streams_interrupted"] == 1

        session.register_stream("s-2")
        int_all = await interrupt_tool.execute(engine, {}, session=session)
        assert int_all["streams_interrupted"] == 1

        # StatusTool (healthy, failing health_check, include_metrics)
        status_tool = StatusTool()
        basic_status = await status_tool.execute(engine, {})
        assert basic_status["healthy"] is True

        class MetricEngine:
            _backend_name = "mock"

            def health_check(self) -> Dict[str, Any]:
                return {"healthy": True, "queue": 0}

            def get_metrics(self) -> Dict[str, Any]:
                return {"rtf": 0.1}

        rich_status = await status_tool.execute(
            MetricEngine(), {"include_metrics": True}  # type: ignore[arg-type]
        )
        assert rich_status["backend_status"]["queue"] == 0
        assert rich_status["metrics"]["rtf"] == 0.1

        class BrokenHealthEngine:
            def health_check(self) -> Dict[str, Any]:
                raise RuntimeError("backend offline")

        broken_status = await status_tool.execute(
            BrokenHealthEngine(), {}  # type: ignore[arg-type]
        )
        assert broken_status["healthy"] is False
        assert "backend offline" in broken_status["error"]


# ---------------------------------------------------------------------------
# 4. Server Protocol Handlers & Lifecycle (server.py)
# ---------------------------------------------------------------------------


class TestMCPServerLifecycleAndProtocol:
    """Tests MCPServer lifecycle, events, protocol handlers, and error paths."""

    async def test_protocol_methods_and_lifecycle(self, tmp_path: Path) -> None:
        engine = _make_engine(tmp_path)
        server = create_mcp_server(engine)

        events: List[str] = []

        async def async_listener(event_type: str, data: Any) -> None:
            events.append(f"async:{event_type}")

        server.on_event(lambda et, _d: events.append(f"sync:{et}"))
        server.on_event(async_listener)

        await server.start()
        with pytest.raises(RuntimeError, match="Cannot start"):
            await server.start()

        info = server.get_info()
        assert info["state"] == ServerState.RUNNING.value
        assert "voice_speak" in info["tools"]
        assert set(info["tools"]) == {
            "voice_speak",
            "voice_stream",
            "voice_interrupt",
            "voice_list_voices",
            "voice_status",
        }

        # initialize (default protocolVersion + valid MCP capabilities object)
        init_resp = await server._process_request(
            MCPRequest(id="1", method="initialize", params={})
        )
        assert init_resp.success
        assert init_resp.result["protocolVersion"] == DEFAULT_PROTOCOL_VERSION
        assert init_resp.result["serverInfo"]["name"] == "voice-soundboard"
        assert isinstance(init_resp.result["capabilities"]["tools"], dict)
        assert init_resp.result["capabilities"]["tools"] == {"listChanged": False}
        assert init_resp.result["capabilities"]["experimental"] == {
            "streaming": True,
            "sessions": True,
        }
        init_wire = init_resp.to_dict()
        assert init_wire["jsonrpc"] == JSONRPC_VERSION
        assert init_wire["id"] == "1"

        # initialize negotiates supported client protocolVersion and falls back on unknown
        for supported in SUPPORTED_PROTOCOL_VERSIONS:
            neg_resp = await server._process_request(
                MCPRequest(
                    id=10,
                    method="initialize",
                    params={"protocolVersion": supported},
                )
            )
            assert neg_resp.success
            assert neg_resp.result["protocolVersion"] == supported
            assert neg_resp.to_dict()["id"] == 10

        fallback_init = await server._process_request(
            MCPRequest(
                id="11",
                method="initialize",
                params={"protocolVersion": "1999-01-01"},
            )
        )
        assert fallback_init.result["protocolVersion"] == DEFAULT_PROTOCOL_VERSION

        # tools/list exposes canonical underscore names matching TypeScript server
        list_resp = await server._process_request(
            MCPRequest(id="2", method="tools/list", params={})
        )
        assert list_resp.success
        listed_names = [t["name"] for t in list_resp.result["tools"]]
        assert listed_names == [
            "voice_speak",
            "voice_stream",
            "voice_interrupt",
            "voice_list_voices",
            "voice_status",
        ]
        assert all("." not in name for name in listed_names)

        # tools/call returns standard MCP CallToolResult (content + isError + structuredContent)
        call_resp = await server.call(
            "voice_speak",
            {"text": "Protocol check", "voice": "af_bella", "format": "mp3"},
        )
        assert call_resp.success
        assert call_resp.result["isError"] is False
        assert isinstance(call_resp.result["content"], list)
        assert call_resp.result["content"][0]["type"] == "text"
        parsed_content = json.loads(call_resp.result["content"][0]["text"])
        assert parsed_content["voice"] == "af_bella"
        assert parsed_content["format"] == "mp3"
        assert parsed_content["_metadata"]["tool"] == "voice_speak"
        assert call_resp.result["structuredContent"] == parsed_content

        # TypeScript camelCase streamId alias on voice_interrupt
        int_resp = await server.call(
            "voice_interrupt",
            {"streamId": "stream-ts-1", "reason": "manual"},
        )
        assert int_resp.success
        assert int_resp.result["stream_id"] == "stream-ts-1"
        assert int_resp.result["isError"] is False

        # Legacy dot-separated alias normalization across registry, policy, and server
        assert normalize_tool_name("voice.speak") == "voice_speak"
        assert normalize_tool_name("custom_tool") == "custom_tool"
        for legacy_name, canonical_name in LEGACY_TOOL_NAME_ALIASES.items():
            assert normalize_tool_name(legacy_name) == canonical_name
            policy_allow_legacy = MCPPolicy(allow_tools={legacy_name})
            assert policy_allow_legacy.allows_tool(canonical_name) is True
            policy_deny_legacy = MCPPolicy(
                allow_tools={canonical_name}, deny_tools={legacy_name}
            )
            assert policy_deny_legacy.allows_tool(canonical_name) is False

        # ping
        ping_resp = await server._process_request(
            MCPRequest(id="3", method="ping", params={})
        )
        assert ping_resp.success
        assert ping_resp.result["pong"] is True

        # unknown method
        unknown_resp = await server._process_request(
            MCPRequest(id="4", method="no/such_method", params={})
        )
        assert not unknown_resp.success
        assert unknown_resp.error["code"] == -32601
        unknown_wire = unknown_resp.to_dict()
        assert unknown_wire["jsonrpc"] == JSONRPC_VERSION
        assert "error" in unknown_wire

        # request timeout
        class SlowTool(MCPTool):
            @property
            def name(self) -> str:
                return "custom.slow"

            @property
            def description(self) -> str:
                return "Sleeps"

            @property
            def input_schema(self) -> Dict[str, Any]:
                return {"type": "object", "properties": {}, "required": []}

            async def execute(self, eng, args, session=None) -> Dict[str, Any]:
                await asyncio.sleep(0.5)
                return {}

        timeout_server = MCPServer(
            engine=engine,
            config=MCPConfig(request_timeout=0.05),
            tool_registry=ToolRegistry(),
            policy_enforcer=PolicyEnforcer(MCPPolicy(allow_tools={"custom.slow"})),
        )
        timeout_server.register_tool(SlowTool())
        await timeout_server.start()
        to_resp = await timeout_server.call("custom.slow", {})
        assert not to_resp.success
        assert to_resp.error["code"] == -32000
        await timeout_server.stop()

        await server.stop()
        # Idempotent stop
        await server.stop()
        assert "sync:server_started" in events
        assert "async:server_stopped" in events

        # MCPResponse metadata serialization includes JSON-RPC 2.0 framing
        meta_resp = MCPResponse(id="m1", result={"ok": True}, metadata={"trace": "t1"})
        assert meta_resp.to_dict()["jsonrpc"] == JSONRPC_VERSION
        assert meta_resp.to_dict()["metadata"] == {"trace": "t1"}

    async def test_websocket_jsonrpc_framing_validation_and_notifications(
        self, tmp_path: Path
    ) -> None:
        engine = _make_engine(tmp_path)
        server = create_mcp_server(
            engine,
            config=MCPConfig(allow_unauthenticated=True),
        )
        await server.start()

        class FakeWS:
            def __init__(self, messages: List[str]):
                self._messages = list(messages)
                self.request = SimpleNamespace(headers={})
                self.sent: List[Dict[str, Any]] = []

            def __aiter__(self):
                return self

            async def __anext__(self) -> str:
                if not self._messages:
                    raise StopAsyncIteration
                return self._messages.pop(0)

            async def send(self, payload: str) -> None:
                self.sent.append(json.loads(payload))

        try:
            ws = FakeWS(
                messages=[
                    # Valid JSON-RPC 2.0 initialize with integer id
                    json.dumps({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {"protocolVersion": "2024-11-05"},
                    }),
                    # JSON-RPC 2.0 notification (no id) must produce NO response
                    json.dumps({
                        "jsonrpc": "2.0",
                        "method": "notifications/initialized",
                    }),
                    # params=None defaults to {}
                    json.dumps({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/list",
                        "params": None,
                    }),
                    # Unsupported jsonrpc version -> -32600
                    json.dumps({
                        "jsonrpc": "1.0",
                        "id": 3,
                        "method": "ping",
                    }),
                    # Missing/empty method -> -32600
                    json.dumps({
                        "jsonrpc": "2.0",
                        "id": 4,
                        "method": "   ",
                    }),
                    # Non-object params -> -32602
                    json.dumps({
                        "jsonrpc": "2.0",
                        "id": 5,
                        "method": "tools/list",
                        "params": ["not-a-dict"],
                    }),
                    # Non-object JSON payload -> -32600 with jsonrpc + id=None
                    json.dumps([1, 2, 3]),
                    # Invalid JSON -> -32700 with jsonrpc + id=None
                    "{broken",
                ]
            )
            await server._handle_websocket(ws)

            # 8 messages sent, 1 notification skipped => 7 responses
            assert len(ws.sent) == 7
            for frame in ws.sent:
                assert frame["jsonrpc"] == "2.0"
                assert "id" in frame

            assert ws.sent[0]["id"] == 1
            assert ws.sent[0]["result"]["protocolVersion"] == "2024-11-05"
            assert ws.sent[0]["result"]["capabilities"]["tools"] == {"listChanged": False}

            assert ws.sent[1]["id"] == 2
            assert len(ws.sent[1]["result"]["tools"]) == 5

            assert ws.sent[2]["id"] == 3
            assert ws.sent[2]["error"]["code"] == -32600

            assert ws.sent[3]["id"] == 4
            assert ws.sent[3]["error"]["code"] == -32600

            assert ws.sent[4]["id"] == 5
            assert ws.sent[4]["error"]["code"] == -32602

            assert ws.sent[5]["id"] is None
            assert ws.sent[5]["error"]["code"] == -32600

            assert ws.sent[6]["id"] is None
            assert ws.sent[6]["error"]["code"] == -32700
        finally:
            await server.stop()


# ---------------------------------------------------------------------------
# 5. Sessions Module Tests (sessions.py)
# ---------------------------------------------------------------------------


class TestMCPSessions:
    """Tests MCPSession and SessionManager lifecycle, isolation, and priorities."""

    def test_session_streams_conversations_and_states(self) -> None:
        cfg = SessionConfig(max_concurrent_streams=2, priority=SessionPriority.HIGH)
        session = MCPSession("s-1", "agent-a", config=cfg)
        assert session.state == SessionState.CREATED
        assert not session.is_active

        seen_events: List[str] = []
        session.on_event(lambda et, _d: seen_events.append(et))

        session.activate()
        assert session.is_active
        session.suspend()
        assert session.state == SessionState.SUSPENDED
        session.activate()

        session.register_stream("st-1", text="hi", voice="af_bella", interruptible=True)
        session.register_stream("st-2", text="critical", interruptible=False)
        with pytest.raises(RuntimeError, match="Maximum concurrent streams"):
            session.register_stream("st-3")

        session.update_stream("st-1", audio_ms_played=150)
        assert session.is_interrupted("st-1") is False
        assert session.is_interrupted("unknown-stream") is True

        with pytest.raises(RuntimeError, match="not interruptible"):
            session.interrupt_stream("st-2")

        played = session.interrupt_stream("st-1", reason="user_spoke")
        assert played == 150
        assert session.is_interrupted("st-1") is True
        assert session.interrupt_stream("unknown") == 0

        session.complete_stream("st-2")
        assert len(session.active_streams) == 0

        session.add_conversation("conv-1")
        assert session.has_conversation("conv-1") is True
        info = session.get_info()
        assert info["priority"] == SessionPriority.HIGH.value
        assert "conv-1" in info["conversations"]

        session.close()
        assert session.state == SessionState.CLOSED
        assert "session_closed" in seen_events

    def test_session_manager_lifecycle_expiry_and_priority(self) -> None:
        manager = SessionManager(SessionConfig(timeout_seconds=0.01))
        low_sess = manager.create_session(
            "agent-low", SessionConfig(priority=SessionPriority.LOW, timeout_seconds=10.0)
        )
        high_sess = manager.create_session(
            "agent-high", SessionConfig(priority=SessionPriority.HIGH, timeout_seconds=10.0)
        )
        assert manager.session_count == 2
        assert manager.active_session_count == 2

        # Owner can self-interrupt; higher priority can interrupt lower, not vice versa
        assert manager.can_interrupt("agent-low", low_sess) is True
        assert manager.can_interrupt("agent-high", low_sess) is True
        assert manager.can_interrupt("agent-low", high_sess) is False
        assert manager.can_interrupt("unknown-agent", low_sess) is False

        # get_or_create_session reuses existing
        same = manager.get_or_create_session(low_sess.session_id, "agent-low")
        assert same is low_sess

        # Expiry cleanup
        exp_sess = manager.create_session("agent-exp", SessionConfig(timeout_seconds=0.0))
        exp_sess._last_activity -= 5.0
        cleaned = manager.cleanup_expired()
        assert cleaned == 1
        assert manager.get_session(exp_sess.session_id) is None

        stats = manager.get_stats()
        assert stats["total_sessions"] == 2
        assert manager.close_agent_sessions("agent-low") == 1
        assert manager.close_session("nonexistent") is False


# ---------------------------------------------------------------------------
# 6. Interrupts Module Tests (interrupts.py)
# ---------------------------------------------------------------------------


class TestMCPInterrupts:
    """Tests InterruptHandler, rollback points, fade-out, and acknowledgements."""

    async def test_interrupt_handler_rollback_and_fade_out(self) -> None:
        cfg = InterruptConfig(
            min_audio_before_interrupt_ms=100,
            enable_rollback=True,
            max_rollback_ms=2500,
        )
        handler = InterruptHandler(cfg)
        captured: List[InterruptEvent] = []
        handler.on_event(captured.append)

        handler.register_stream("st-1", total_duration_ms=5000, session_id="sess-1")
        handler.register_stream("st-2", total_duration_ms=2000, interruptible=False, session_id="sess-2")

        # Below min_audio_before_interrupt_ms -> cannot interrupt yet
        assert handler.can_interrupt("st-1") is False
        assert handler.can_interrupt("missing") is False

        # Advance position and accumulate rollback points (with trimming past max_rollback_ms)
        for pos, offset in [(500, 5), (1500, 15), (2600, 26), (3700, 37)]:
            handler.update_position("st-1", pos, text_offset=offset)

        assert handler.can_interrupt("st-1") is True
        assert handler.can_interrupt("st-2") is False

        points = handler.get_rollback_points("st-1")
        assert len(points) >= 2
        assert handler.rollback("st-1").position_ms == points[-1].position_ms  # type: ignore[union-attr]
        assert handler.rollback("st-1", target_ms=2000).position_ms <= 2000  # type: ignore[union-attr]
        assert handler.rollback("missing") is None

        # interrupt_all filtered by session_id
        events = handler.interrupt_all(reason=InterruptReason.USER_SPOKE, session_id="sess-1")
        assert len(events) == 1
        evt = events[0]
        assert evt.reason == InterruptReason.USER_SPOKE
        assert evt.audio_ms_played == 3700
        assert evt.audio_ms_remaining == 1300
        assert evt.to_dict()["event"] == "voice.interrupted"
        assert len(captured) == 1

        ack = create_interrupt_acknowledgement(evt)
        assert ack["acknowledged"] is True
        assert ack["can_resume"] is True

        handler.complete_stream("st-2")
        assert handler.get_active_streams() == {}

        # Fade-out helper steps smoothly to 0.0
        volumes: List[float] = []
        await apply_fade_out(volumes.append, duration_ms=10, steps=4)
        assert volumes[0] == 1.0
        assert volumes[-1] == 0.0
        assert InterruptBehavior.IMMEDIATE.value == "immediate"


# ---------------------------------------------------------------------------
# 7. Observability Module Tests (observability.py)
# ---------------------------------------------------------------------------


class TestMCPObservability:
    """Tests SynthesisMetadata, MetadataCollector, SynthesisTracker, and cost estimation."""

    def test_metadata_collector_tracker_and_helper(self, tmp_path: Path) -> None:
        cfg = MetadataConfig(include_quality=True)
        collector = MetadataCollector(config=cfg)
        assert MetricType.COST.value == "cost"
        assert "openai" in DEFAULT_PRICING

        collector.set_pricing("custom", BackendPricing("custom", 0.001, 0.01, 0))
        assert collector.estimate_cost("custom", 100) == pytest.approx(0.11)
        assert collector.estimate_cost("unknown-backend", 100) == 0.0

        with collector.track("op-1") as tracker:
            assert collector.get_metadata("op-1") is tracker.metadata
            (
                tracker.set_duration(1200.0)
                .set_voice("af_bella")
                .set_backend("openai")
                .set_emotion("joy")
                .set_text_stats("Hello world")
                .set_cache_hit(False)
                .set_audio_format(24000, channels=1)
                .set_quality_score(1.5)  # clamped to 1.0
            )

        assert collector.get_metadata("op-1") is None
        md = tracker.metadata
        assert md.quality_score == 1.0
        assert md.cost_estimate > 0.0
        assert md.real_time_factor >= 0.0
        assert md.characters_per_second >= 0.0
        serialized = md.to_dict()
        assert serialized["voice"] == "af_bella"
        assert serialized["quality_score"] == 1.0

        with collector.track("op-2") as tracker2:
            tracker2.set_cache_hit(True).set_text_stats("Cached").set_backend("kokoro")

        agg = collector.get_aggregate_stats()
        assert agg["total_operations"] == 2
        assert agg["cache_hit_rate"] == pytest.approx(0.5)

        # Convenience helper against real VoiceEngine + SpeechResult
        engine = _make_engine(tmp_path)
        engine._backend_name = "kokoro"
        res = engine.speak("Observability test")
        collected = collect_synthesis_metadata(engine, "Observability test", res, 12.5)
        assert isinstance(collected, SynthesisMetadata)
        assert collected.backend == "kokoro"
        assert collected.character_count == len("Observability test")


# ---------------------------------------------------------------------------
# 8. Testing Harness Module Tests (testing.py)
# ---------------------------------------------------------------------------


class TestMCPTestingUtilities:
    """Tests MCPMock assertions and MCPTestHarness record/replay/persistence."""

    async def test_mcp_mock_and_assertions(self) -> None:
        async with MCPMock() as mock:
            mock.on("voice.speak").when(
                lambda _t, a: a.get("text") == "boom"
            ).raises("Simulated failure", latency_ms=0.0)
            mock.on("voice.speak").returns(
                {"audio_path": "out.wav"}, latency_ms=0.0
            )

            res = await mock.call(
                "voice.speak", {"text": "hello", "voice": "af_bella"}, agent_id="a1"
            )
            assert res == {"audio_path": "out.wav"}

            with pytest.raises(Exception, match="Simulated failure"):
                await mock.call("voice.speak", {"text": "boom"})

            mock.assert_called("voice.speak")
            mock.assert_not_called("voice.interrupt")
            mock.assert_called_with("voice.speak", {"text": "hello"})
            mock.assert_call_count("voice.speak", 2)

            with pytest.raises(AssertionError):
                mock.assert_called("voice.status")
            with pytest.raises(AssertionError):
                mock.assert_not_called("voice.speak")
            with pytest.raises(AssertionError):
                mock.assert_called_with("voice.speak", {"text": "missing"})
            with pytest.raises(AssertionError):
                mock.assert_call_count("voice.speak", 99)

            records = mock.calls
            assert len(records) == 2
            assert isinstance(records[0], MCPCallRecord)
            assert records[0].success is True
            assert records[1].success is False
            assert records[0].to_dict()["agent_id"] == "a1"

            mock.reset()
            assert mock.calls == []

    async def test_mcp_test_harness_record_replay_and_save_load(
        self, tmp_path: Path
    ) -> None:
        harness = MCPTestHarness()

        async with harness.record("trace-1") as rec:
            rec.record("tool_call", {"tool": "voice.speak", "text": "one"})
            rec.record("tool_result", {"status": "ok"})

        trace = harness.get_trace("trace-1")
        assert len(trace) == 2

        trace_file = tmp_path / "trace.json"
        harness.save_trace("trace-1", str(trace_file))
        loaded = harness.load_trace(str(trace_file))
        assert [e.event_type for e in loaded] == ["tool_call", "tool_result"]

        async with harness.replay("trace-1") as rep:
            e1 = rep.next_event()
            e2 = rep.next_event()
            e3 = rep.next_event()
        assert e1 is not None and e1.event_type == "tool_call"
        assert e2 is not None and e2.event_type == "tool_result"
        assert e3 is None

        with harness.replay(loaded) as rep2:
            assert rep2.next_event() is not None


class TestCIGateContracts:
    """Contract assertions for non-release CI, typecheck, lint, and PR site-build gates."""

    @staticmethod
    def _repo_root() -> Path:
        return Path(__file__).resolve().parent.parent

    def test_ci_workflow_gates_and_timeouts(self) -> None:
        import yaml

        ci_path = self._repo_root() / ".github" / "workflows" / "ci.yml"
        workflow = yaml.safe_load(ci_path.read_text(encoding="utf-8"))

        triggers = workflow.get(True) or workflow.get("on")
        push_paths = set(triggers["push"]["paths"])
        for required_path in (
            "packages/**",
            "package.json",
            "pnpm-workspace.yaml",
            "tsconfig.base.json",
            "scripts/**",
            "tools/**",
            "voice_soundboard/**",
            "tests/**",
            "pyproject.toml",
            "Dockerfile",
            "Dockerfile.mcp",
            ".dockerignore",
            "fly.toml",
        ):
            assert required_path in push_paths

        jobs = workflow["jobs"]
        for job_name in (
            "node-test",
            "node-smoke",
            "python-test",
            "docker-build",
            "dependency-audit",
        ):
            assert job_name in jobs
            assert jobs[job_name].get("timeout-minutes") == 15
            assert jobs[job_name].get("permissions") == {"contents": "read"}

        smoke_runs = [step.get("run", "") for step in jobs["node-smoke"]["steps"]]
        assert any("node --check scripts/check-doc-drift.mjs" in cmd for cmd in smoke_runs)
        assert any("node scripts/check-doc-drift.mjs" in cmd for cmd in smoke_runs)
        assert any("pnpm typecheck" in cmd for cmd in smoke_runs)

        py_runs = [step.get("run", "") for step in jobs["python-test"]["steps"]]
        assert any("ruff check ." in cmd for cmd in py_runs)
        assert any("mypy voice_soundboard" in cmd for cmd in py_runs)
        assert any("pytest" in cmd for cmd in py_runs)

        docker_matrix = jobs["docker-build"]["strategy"]["matrix"]["dockerfile"]
        assert set(docker_matrix) == {"Dockerfile", "Dockerfile.mcp"}
        docker_runs = [step.get("run", "") for step in jobs["docker-build"]["steps"]]
        assert any("docker build" in cmd for cmd in docker_runs)

        audit_runs = [step.get("run", "") for step in jobs["dependency-audit"]["steps"]]
        assert any("pnpm audit" in cmd for cmd in audit_runs)
        assert any("pip-audit" in cmd for cmd in audit_runs)
        assert not any("--ignore-vuln" in cmd for cmd in audit_runs)

    def test_docker_mcp_and_fly_bind_non_loopback_without_auth_bypass(self) -> None:
        root = self._repo_root()
        dockerfile_mcp = (root / "Dockerfile.mcp").read_text(encoding="utf-8")
        fly_toml = (root / "fly.toml").read_text(encoding="utf-8")

        assert "ENV VOICE_SOUNDBOARD_HOST=0.0.0.0" in dockerfile_mcp
        assert "VOICE_SOUNDBOARD_ALLOW_UNAUTHENTICATED_REMOTE" not in dockerfile_mcp
        assert 'VOICE_SOUNDBOARD_HOST = "0.0.0.0"' in fly_toml
        assert "VOICE_SOUNDBOARD_ALLOW_UNAUTHENTICATED_REMOTE" not in fly_toml

    def test_pages_workflow_builds_site_on_pr_without_deploying(self) -> None:
        import yaml

        pages_path = self._repo_root() / ".github" / "workflows" / "pages.yml"
        workflow = yaml.safe_load(pages_path.read_text(encoding="utf-8"))
        triggers = workflow.get(True) or workflow.get("on")
        assert "pull_request" in triggers
        assert "site/**" in triggers["pull_request"]["paths"]
        assert workflow["jobs"]["deploy"]["if"] == "github.event_name != 'pull_request'"

    def test_workspace_typecheck_and_tsconfig_gates(self) -> None:
        root = self._repo_root()
        root_pkg = json.loads((root / "package.json").read_text(encoding="utf-8"))
        core_pkg = json.loads((root / "packages" / "core" / "package.json").read_text(encoding="utf-8"))
        mcp_pkg = json.loads((root / "packages" / "mcp-server" / "package.json").read_text(encoding="utf-8"))
        tsconfig = json.loads((root / "tsconfig.base.json").read_text(encoding="utf-8"))
        core_tc = json.loads((root / "packages" / "core" / "tsconfig.typecheck.json").read_text(encoding="utf-8"))
        mcp_tc = json.loads((root / "packages" / "mcp-server" / "tsconfig.typecheck.json").read_text(encoding="utf-8"))

        assert root_pkg["scripts"]["typecheck"] == "pnpm -r typecheck"
        assert "pnpm typecheck" in root_pkg["scripts"]["verify"]
        assert core_pkg["scripts"]["typecheck"] == "tsc -p tsconfig.typecheck.json --noEmit"
        assert mcp_pkg["scripts"]["typecheck"] == "tsc -p tsconfig.typecheck.json --noEmit"
        assert core_tc["include"] == ["src", "tests"]
        assert core_tc["compilerOptions"]["noEmit"] is True
        assert mcp_tc["include"] == ["src", "tests"]
        assert mcp_tc["compilerOptions"]["noEmit"] is True
        assert tsconfig["compilerOptions"]["strict"] is True
        assert tsconfig["compilerOptions"]["noFallthroughCasesInSwitch"] is True
