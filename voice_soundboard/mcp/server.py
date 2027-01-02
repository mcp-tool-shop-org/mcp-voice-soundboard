"""
MCP Server - Model Context Protocol server for Voice Soundboard.

Provides an embedded MCP-compliant server that exposes Voice Soundboard
as a tool provider for AI agents.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import re
import time
import uuid
import weakref
from dataclasses import dataclass, field
from enum import Enum
from http import HTTPStatus
from typing import Any, Callable, Dict, List, Optional, Tuple, TYPE_CHECKING
from urllib.parse import urlparse

from voice_soundboard.mcp.policy import (
    ANONYMOUS_AGENT_ID,
    CapabilityFlags,
    PolicyViolation,
)
from voice_soundboard.mcp.tools import normalize_tool_name

if TYPE_CHECKING:
    from voice_soundboard.adapters import VoiceEngine
    from voice_soundboard.mcp.tools import MCPTool, ToolRegistry
    from voice_soundboard.mcp.sessions import SessionManager
    from voice_soundboard.mcp.policy import PolicyEnforcer

logger = logging.getLogger(__name__)

JSONRPC_VERSION = "2.0"
DEFAULT_PROTOCOL_VERSION = "2025-03-26"
SUPPORTED_PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")

_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_LOOPBACK_ORIGIN_RE = re.compile(
    r"^https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$"
)


def _get_header(headers: Any, name: str) -> Optional[str]:
    """Case-insensitive lookup across websockets Headers or dict mappings."""
    if headers is None:
        return None
    if hasattr(headers, "get"):
        val = headers.get(name)
        if val is not None:
            return str(val)
        lower_name = name.lower()
        if hasattr(headers, "items"):
            for k, v in headers.items():
                if str(k).lower() == lower_name:
                    return str(v)
    return None


class ServerState(Enum):
    """MCP server states."""
    
    INITIALIZING = "initializing"
    READY = "ready"
    RUNNING = "running"
    STOPPING = "stopping"
    STOPPED = "stopped"
    ERROR = "error"


@dataclass
class MCPConfig:
    """Configuration for MCP server.
    
    Attributes:
        host: Server host address (defaults to loopback 127.0.0.1)
        port: Server port
        name: Server name for discovery
        version: Server version string
        max_concurrent_requests: Maximum concurrent requests
        request_timeout: Request timeout in seconds
        enable_streaming: Enable streaming tool support
        enable_sessions: Enable session management
        enable_policy: Enable policy enforcement
        auth_tokens: Mapping of bearer token -> verified agent_id
        allow_unauthenticated: Explicit opt-in to allow unauthenticated WS clients
        allowed_origins: Explicit Origin allowlist (None = loopback-only default)
        metadata: Additional server metadata
    """
    
    host: str = "127.0.0.1"
    port: int = 8765
    name: str = "voice-soundboard"
    version: str = "2.5.0"
    max_concurrent_requests: int = 100
    request_timeout: float = 30.0
    enable_streaming: bool = True
    enable_sessions: bool = True
    enable_policy: bool = True
    auth_tokens: Dict[str, str] = field(default_factory=dict, repr=False)
    allow_unauthenticated: bool = False
    allowed_origins: Optional[List[str]] = None
    metadata: Dict[str, Any] = field(default_factory=dict)


@dataclass
class MCPRequest:
    """Represents an MCP request.
    
    Attributes:
        id: Unique request identifier
        method: Method being called
        params: Method parameters
        agent_id: Agent making the request
        session_id: Session context
        timestamp: Request timestamp
    """
    
    id: str | int
    method: str
    params: Dict[str, Any]
    agent_id: Optional[str] = None
    session_id: Optional[str] = None
    timestamp: float = field(default_factory=time.time)


@dataclass
class MCPResponse:
    """Represents a JSON-RPC 2.0 MCP response.
    
    Attributes:
        id: Request ID this responds to
        result: Result data
        error: Error information if failed
        metadata: Response metadata
    """
    
    id: str | int | None
    result: Optional[Any] = None
    error: Optional[Dict[str, Any]] = None
    metadata: Dict[str, Any] = field(default_factory=dict)
    
    @property
    def success(self) -> bool:
        """Check if response is successful."""
        return self.error is None
    
    def to_dict(self) -> Dict[str, Any]:
        """Convert to JSON-RPC 2.0 response dictionary."""
        data: Dict[str, Any] = {
            "jsonrpc": JSONRPC_VERSION,
            "id": self.id,
        }
        if self.error:
            data["error"] = self.error
        else:
            data["result"] = self.result
        if self.metadata:
            data["metadata"] = self.metadata
        return data


class MCPServer:
    """
    Model Context Protocol server for Voice Soundboard.
    
    Exposes Voice Soundboard capabilities as MCP-compliant tools
    for AI agents to consume.
    
    Example:
        engine = VoiceEngine()
        server = MCPServer(engine)
        
        # Register tools
        server.register_tool(SpeakTool())
        server.register_tool(StreamTool())
        
        # Start server
        await server.start()
        
        # Handle requests
        result = await server.call("voice.speak", {"text": "Hello"})
    """
    
    def __init__(
        self,
        engine: "VoiceEngine",
        config: Optional[MCPConfig] = None,
        tool_registry: Optional["ToolRegistry"] = None,
        session_manager: Optional["SessionManager"] = None,
        policy_enforcer: Optional["PolicyEnforcer"] = None,
    ):
        """
        Initialize MCP server.
        
        Args:
            engine: Voice engine instance
            config: Server configuration
            tool_registry: Tool registry for tool management
            session_manager: Session manager for sessions
            policy_enforcer: Policy enforcer for permissions
        """
        self.engine = engine
        self.config = config or MCPConfig()
        self._tool_registry = tool_registry
        self._session_manager = session_manager
        self._policy_enforcer = policy_enforcer
        
        self._state = ServerState.INITIALIZING
        self._server = None
        self._ws_server: Any = None
        self._active_requests: Dict[str | int, MCPRequest] = {}
        self._request_semaphore: Optional[asyncio.Semaphore] = None
        self._handlers: Dict[str, Callable] = {}
        self._event_listeners: List[Callable] = []
        self._ws_principals: weakref.WeakKeyDictionary[Any, Optional[str]] = weakref.WeakKeyDictionary()
        self._ws_principal_fallback: Dict[int, Optional[str]] = {}
        self._stop_event: Optional[asyncio.Event] = None
        self._ready_event: Optional[asyncio.Event] = None
        self._stop_task: Optional[asyncio.Task[None]] = None
        
        self._setup_default_handlers()
    
    @property
    def state(self) -> ServerState:
        """Get current server state."""
        return self._state
    
    @property
    def bound_port(self) -> int:
        """Return actual listening port when WebSocket server is active, else config.port."""
        if self._ws_server is not None and getattr(self._ws_server, "sockets", None):
            return int(self._ws_server.sockets[0].getsockname()[1])
        return self.config.port

    async def wait_until_serving(self, timeout: float = 5.0) -> None:
        """Wait until ``run()`` has bound its WebSocket listener."""
        if self._ready_event is None:
            self._ready_event = asyncio.Event()
        await asyncio.wait_for(self._ready_event.wait(), timeout=timeout)
    
    @property
    def tools(self) -> List[str]:
        """Get list of registered tools."""
        if self._tool_registry:
            return list(self._tool_registry.list_tools().keys())
        return []
    
    def _setup_default_handlers(self) -> None:
        """Set up default protocol handlers."""
        self._handlers["initialize"] = self._handle_initialize
        self._handlers["tools/list"] = self._handle_list_tools
        self._handlers["tools/call"] = self._handle_call_tool
        self._handlers["ping"] = self._handle_ping
        self._handlers["shutdown"] = self._handle_shutdown
    
    async def _handle_initialize(
        self,
        request: MCPRequest,
    ) -> Dict[str, Any]:
        """Handle MCP initialize handshake with protocol version negotiation."""
        requested_version = request.params.get("protocolVersion")
        protocol_version = (
            requested_version
            if isinstance(requested_version, str)
            and requested_version in SUPPORTED_PROTOCOL_VERSIONS
            else DEFAULT_PROTOCOL_VERSION
        )
        return {
            "protocolVersion": protocol_version,
            "serverInfo": {
                "name": self.config.name,
                "version": self.config.version,
            },
            "capabilities": {
                "tools": {"listChanged": False},
                "experimental": {
                    "streaming": self.config.enable_streaming,
                    "sessions": self.config.enable_sessions,
                },
            },
        }
    
    async def _handle_list_tools(
        self,
        request: MCPRequest,
    ) -> Dict[str, Any]:
        """Handle tool listing request."""
        tools = []
        
        if self._tool_registry:
            for name, tool in self._tool_registry.list_tools().items():
                tools.append({
                    "name": name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                })
        
        return {"tools": tools}
    
    async def _handle_call_tool(
        self,
        request: MCPRequest,
    ) -> Dict[str, Any]:
        """Handle tool call request."""
        tool_name = request.params.get("name")
        arguments = request.params.get("arguments", {})
        
        if not tool_name or not isinstance(tool_name, str):
            raise ValueError("Tool name required")
        if not isinstance(arguments, dict):
            raise ValueError("Tool arguments must be a dictionary")

        canonical_tool_name = normalize_tool_name(tool_name)

        text_arg = arguments.get("text")
        policy_text = text_arg if isinstance(text_arg, str) else None

        voice_arg = arguments.get("voice")
        effective_voice = voice_arg if isinstance(voice_arg, str) and voice_arg else None
        if (
            effective_voice is None
            and canonical_tool_name in ("voice_speak", "voice_stream")
            and hasattr(self.engine, "config")
            and getattr(self.engine.config, "default_voice", None)
        ):
            effective_voice = self.engine.config.default_voice

        backend_arg = arguments.get("backend")
        effective_backend: str | None
        if isinstance(backend_arg, str) and backend_arg:
            effective_backend = backend_arg
        else:
            loaded_backend = getattr(self.engine, "_backend", None)
            effective_backend = (
                getattr(loaded_backend, "name", None)
                or getattr(self.engine, "_backend_name", None)
                or (
                    self.engine.config.backend
                    if hasattr(self.engine, "config")
                    and hasattr(self.engine.config, "backend")
                    else None
                )
            )
        
        # Enforce full policy checks before dispatching tool execution
        if self.config.enable_policy and self._policy_enforcer:
            self._policy_enforcer.check_all(
                canonical_tool_name,
                request.agent_id,
                text=policy_text,
                voice=effective_voice,
                backend=effective_backend,
            )
        
        # Get tool from registry
        if not self._tool_registry:
            raise ValueError("No tool registry configured")
        
        tool = self._tool_registry.get_tool(canonical_tool_name)
        if not tool:
            raise ValueError(f"Unknown tool: {tool_name}")

        is_streaming = bool(getattr(tool, "streaming", False))
        if self.config.enable_policy and self._policy_enforcer and is_streaming:
            self._policy_enforcer.check_concurrent_streams(request.agent_id)
        
        # Get or create session (enforcing agent ownership on existing sessions)
        session = None
        if self.config.enable_sessions and self._session_manager:
            session_owner = request.agent_id or ANONYMOUS_AGENT_ID
            if request.session_id:
                existing = self._session_manager.get_session(request.session_id)
                if existing is not None and existing.agent_id != session_owner:
                    raise PolicyViolation(
                        "Access denied to session owned by another agent",
                        tool=canonical_tool_name,
                        agent_id=request.agent_id,
                        violation_type="session_access",
                    )
                session = existing or self._session_manager.create_session(session_owner)
            else:
                session = self._session_manager.get_or_create_session(
                    None,
                    session_owner,
                )

        # Record request and active stream counters
        if self.config.enable_policy and self._policy_enforcer:
            self._policy_enforcer.record_request(
                request.agent_id,
                character_count=len(policy_text) if policy_text else 0,
            )
            if is_streaming:
                self._policy_enforcer.record_stream_start(request.agent_id)
        
        # Execute tool
        start_time = time.time()
        try:
            result = await tool.execute(
                self.engine,
                arguments,
                session=session,
            )
        finally:
            if self.config.enable_policy and self._policy_enforcer and is_streaming:
                self._policy_enforcer.record_stream_end(request.agent_id)
        latency_ms = (time.time() - start_time) * 1000
        
        # Build standard MCP CallToolResult while preserving top-level fields
        payload = dict(result)
        payload["_metadata"] = {
            "latency_ms": round(latency_ms, 2),
            "tool": canonical_tool_name,
            "session_id": session.session_id if session else None,
        }
        return {
            **payload,
            "content": [{"type": "text", "text": json.dumps(payload)}],
            "isError": False,
            "structuredContent": payload,
        }
    
    async def _handle_ping(
        self,
        request: MCPRequest,
    ) -> Dict[str, Any]:
        """Handle ping request."""
        return {"pong": True, "timestamp": time.time()}
    
    async def _handle_shutdown(
        self,
        request: MCPRequest,
    ) -> Dict[str, Any]:
        """Handle shutdown request (requires authenticated ADMIN capability)."""
        if not self.config.enable_policy or not self._policy_enforcer:
            raise PolicyViolation(
                "Shutdown denied: policy enforcement with ADMIN capability is required",
                tool="shutdown",
                agent_id=request.agent_id,
                violation_type="capability",
            )
        if not request.agent_id:
            self._policy_enforcer._record_violation(None, "capability")
            raise PolicyViolation(
                "Shutdown denied: authenticated principal with ADMIN capability is required",
                tool="shutdown",
                agent_id=None,
                violation_type="capability",
            )
        self._policy_enforcer.check_capability(
            CapabilityFlags.ADMIN,
            request.agent_id,
            action="shutdown",
        )
        self._stop_task = asyncio.create_task(self.stop())
        return {"status": "shutting_down"}
    
    def register_tool(self, tool: "MCPTool") -> None:
        """
        Register a tool with the server.
        
        Args:
            tool: Tool to register
        """
        if self._tool_registry:
            self._tool_registry.register(tool)
        else:
            logger.warning("No tool registry configured")
    
    def on_event(self, callback: Callable) -> None:
        """
        Register an event listener.
        
        Args:
            callback: Callback function for events
        """
        self._event_listeners.append(callback)
    
    async def _emit_event(self, event_type: str, data: Any) -> None:
        """Emit an event to listeners."""
        for listener in self._event_listeners:
            try:
                if asyncio.iscoroutinefunction(listener):
                    await listener(event_type, data)
                else:
                    listener(event_type, data)
            except Exception as e:
                logger.error(f"Event listener error: {e}")
    
    async def call(
        self,
        tool_name: str,
        arguments: Dict[str, Any],
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> MCPResponse:
        """
        Call a tool directly.
        
        Args:
            tool_name: Name of tool to call
            arguments: Tool arguments
            agent_id: Agent making the call
            session_id: Session context
            
        Returns:
            MCPResponse with result or error
        """
        request = MCPRequest(
            id=str(uuid.uuid4()),
            method="tools/call",
            params={"name": tool_name, "arguments": arguments},
            agent_id=agent_id,
            session_id=session_id,
        )
        
        return await self._process_request(request)
    
    async def _process_request(
        self,
        request: MCPRequest,
    ) -> MCPResponse:
        """Process an MCP request."""
        # Check concurrency limit
        if self._request_semaphore:
            async with self._request_semaphore:
                return await self._execute_request(request)
        else:
            return await self._execute_request(request)
    
    async def _execute_request(
        self,
        request: MCPRequest,
    ) -> MCPResponse:
        """Execute a request."""
        self._active_requests[request.id] = request
        
        try:
            # Find handler
            handler = self._handlers.get(request.method)
            if not handler:
                return MCPResponse(
                    id=request.id,
                    error={
                        "code": -32601,
                        "message": f"Unknown method: {request.method}",
                    },
                )
            
            # Execute with timeout
            try:
                result = await asyncio.wait_for(
                    handler(request),
                    timeout=self.config.request_timeout,
                )
                return MCPResponse(id=request.id, result=result)
            except asyncio.TimeoutError:
                return MCPResponse(
                    id=request.id,
                    error={
                        "code": -32000,
                        "message": "Request timeout",
                    },
                )
            except PolicyViolation as e:
                logger.warning(f"Policy violation: {e}")
                return MCPResponse(
                    id=request.id,
                    error={
                        "code": -32001,
                        "message": str(e),
                        "type": "policy_violation",
                        "violation_type": e.violation_type,
                    },
                )
            except Exception as e:
                logger.error(f"Request error: {e}")
                return MCPResponse(
                    id=request.id,
                    error={
                        "code": -32603,
                        "message": str(e),
                    },
                )
        finally:
            self._active_requests.pop(request.id, None)
    
    def _is_origin_allowed(self, origin: Optional[str]) -> bool:
        """Validate WebSocket Origin header against explicit allowlist or loopback default."""
        if origin is None:
            return True
        if self.config.allowed_origins is not None:
            return origin in self.config.allowed_origins
        try:
            parsed = urlparse(origin)
            port = parsed.port
        except ValueError:
            return False
        if parsed.scheme not in ("http", "https"):
            return False
        if parsed.hostname not in _LOOPBACK_HOSTS:
            return False
        if parsed.username is not None or parsed.password is not None:
            return False
        if parsed.path or parsed.params or parsed.query or parsed.fragment:
            return False
        if port is not None and port == 0:
            return False
        return True

    def _authenticate_bearer(self, auth_header: Optional[str]) -> Tuple[bool, Optional[str]]:
        """Validate Authorization Bearer token using constant-time comparison."""
        if not auth_header:
            if self.config.allow_unauthenticated:
                return (True, None)
            return (False, None)
        parts = auth_header.strip().split(None, 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            return (False, None)
        token = parts[1].strip()
        if not token or not self.config.auth_tokens:
            return (False, None)
        matched_agent: Optional[str] = None
        for expected_token, agent_id in self.config.auth_tokens.items():
            if hmac.compare_digest(token, expected_token):
                matched_agent = agent_id
        if matched_agent is None:
            return (False, None)
        return (True, matched_agent)

    def _serve_origins(self) -> List[Any]:
        """Build origins allowlist for websockets.serve."""
        if self.config.allowed_origins is not None:
            return [None, *self.config.allowed_origins]
        return [None, _LOOPBACK_ORIGIN_RE]

    def _set_ws_principal(self, connection: Any, agent_id: Optional[str]) -> None:
        """Bind authenticated principal to a WebSocket connection object."""
        try:
            self._ws_principals[connection] = agent_id
        except TypeError:
            self._ws_principal_fallback[id(connection)] = agent_id

    def _get_ws_principal(self, connection: Any) -> Tuple[bool, Optional[str]]:
        """Retrieve authenticated principal bound during handshake."""
        try:
            if connection in self._ws_principals:
                return (True, self._ws_principals[connection])
        except TypeError:
            pass
        if id(connection) in self._ws_principal_fallback:
            return (True, self._ws_principal_fallback[id(connection)])
        return (False, None)

    def _pop_ws_principal(self, connection: Any) -> None:
        """Remove stored principal mapping for a closed connection."""
        try:
            self._ws_principals.pop(connection, None)
        except TypeError:
            pass
        self._ws_principal_fallback.pop(id(connection), None)

    def _process_ws_request(self, arg1: Any, arg2: Any) -> Any:
        """
        Validate Origin and Bearer auth during WebSocket HTTP upgrade.

        Supports both websockets>=13 ``(connection, request)`` and legacy
        ``(path, request_headers)`` callback signatures.
        """
        is_modern = hasattr(arg2, "headers") and hasattr(arg1, "respond")
        headers = arg2.headers if is_modern else arg2

        origin = _get_header(headers, "Origin")
        if not self._is_origin_allowed(origin):
            logger.warning("Rejected WebSocket connection from untrusted Origin")
            if is_modern:
                return arg1.respond(HTTPStatus.FORBIDDEN, "Forbidden: untrusted Origin\n")
            return (HTTPStatus.FORBIDDEN, [], b"Forbidden: untrusted Origin\n")

        auth_header = _get_header(headers, "Authorization")
        authorized, agent_id = self._authenticate_bearer(auth_header)
        if not authorized:
            logger.warning("Rejected unauthenticated WebSocket connection")
            if is_modern:
                return arg1.respond(HTTPStatus.UNAUTHORIZED, "Unauthorized\n")
            return (
                HTTPStatus.UNAUTHORIZED,
                [("WWW-Authenticate", "Bearer")],
                b"Unauthorized\n",
            )

        if is_modern:
            self._set_ws_principal(arg1, agent_id)
        return None

    async def start(self) -> None:
        """Start the MCP server."""
        if self._state not in (ServerState.INITIALIZING, ServerState.STOPPED):
            raise RuntimeError(f"Cannot start from state: {self._state}")
        
        self._state = ServerState.READY
        self._request_semaphore = asyncio.Semaphore(
            self.config.max_concurrent_requests
        )
        self._stop_event = asyncio.Event()
        if self._ready_event is None:
            self._ready_event = asyncio.Event()
        else:
            self._ready_event.clear()
        
        logger.info(
            f"MCP server '{self.config.name}' ready on "
            f"{self.config.host}:{self.config.port}"
        )
        
        await self._emit_event("server_started", {
            "host": self.config.host,
            "port": self.config.port,
        })
        
        self._state = ServerState.RUNNING
    
    async def run(self) -> None:
        """Run the server until stopped."""
        if self._state in (ServerState.INITIALIZING, ServerState.STOPPED):
            await self.start()
        
        # Start WebSocket server for external connections
        try:
            import websockets
            
            async with websockets.serve(
                self._handle_websocket,
                self.config.host,
                self.config.port,
                origins=self._serve_origins(),
                process_request=self._process_ws_request,
            ) as ws_server:
                self._ws_server = ws_server
                if self._ready_event:
                    self._ready_event.set()
                logger.info(
                    f"WebSocket server running on {self.config.host}:{self.bound_port}"
                )
                if self._stop_event:
                    await self._stop_event.wait()
        except ImportError:
            logger.warning("websockets not installed, running without WebSocket support")
            if self._ready_event:
                self._ready_event.set()
            if self._stop_event:
                await self._stop_event.wait()
        finally:
            self._ws_server = None
            if self._state != ServerState.STOPPED:
                await self.stop()
    
    async def _handle_websocket(
        self,
        websocket: Any,
        path: Optional[str] = None,
    ) -> None:
        """Handle WebSocket connections (supports websockets>=13 and legacy signatures)."""
        try:
            found, authenticated_agent_id = self._get_ws_principal(websocket)
            if not found:
                # Fallback verification for legacy websockets or direct invocation
                req_obj = getattr(websocket, "request", None)
                headers = (
                    getattr(req_obj, "headers", None)
                    if req_obj is not None
                    else getattr(websocket, "request_headers", None)
                )
                origin = _get_header(headers, "Origin")
                if not self._is_origin_allowed(origin):
                    if hasattr(websocket, "close"):
                        await websocket.close(code=1008, reason="Forbidden Origin")
                    return
                authorized, authenticated_agent_id = self._authenticate_bearer(
                    _get_header(headers, "Authorization")
                )
                if not authorized:
                    if hasattr(websocket, "close"):
                        await websocket.close(code=1008, reason="Unauthorized")
                    return

            async for message in websocket:
                try:
                    data = json.loads(message)
                    if not isinstance(data, dict):
                        await websocket.send(json.dumps({
                            "jsonrpc": JSONRPC_VERSION,
                            "id": None,
                            "error": {"code": -32600, "message": "Invalid Request: expected JSON object"},
                        }))
                        continue

                    if "jsonrpc" in data and data["jsonrpc"] != JSONRPC_VERSION:
                        await websocket.send(json.dumps({
                            "jsonrpc": JSONRPC_VERSION,
                            "id": data.get("id"),
                            "error": {"code": -32600, "message": "Invalid Request: jsonrpc must be '2.0'"},
                        }))
                        continue

                    method = data.get("method")
                    if not isinstance(method, str) or not method.strip():
                        await websocket.send(json.dumps({
                            "jsonrpc": JSONRPC_VERSION,
                            "id": data.get("id"),
                            "error": {"code": -32600, "message": "Invalid Request: method must be a non-empty string"},
                        }))
                        continue

                    # JSON-RPC 2.0 notifications omit "id" and MUST NOT receive a response
                    if "id" not in data:
                        logger.debug("Received MCP notification: %s", method)
                        continue

                    params = data.get("params")
                    if params is None:
                        params = {}
                    elif not isinstance(params, dict):
                        await websocket.send(json.dumps({
                            "jsonrpc": JSONRPC_VERSION,
                            "id": data["id"],
                            "error": {"code": -32602, "message": "Invalid params: expected JSON object"},
                        }))
                        continue

                    request = MCPRequest(
                        id=data["id"],
                        method=method,
                        params=params,
                        # Always bind agent_id strictly from authenticated connection principal
                        agent_id=authenticated_agent_id,
                        session_id=data.get("session_id"),
                    )
                    
                    response = await self._process_request(request)
                    await websocket.send(json.dumps(response.to_dict()))
                    
                except json.JSONDecodeError as e:
                    await websocket.send(json.dumps({
                        "jsonrpc": JSONRPC_VERSION,
                        "id": None,
                        "error": {"code": -32700, "message": f"Parse error: {e}"},
                    }))
        except Exception as e:
            logger.error(f"WebSocket error: {e}")
        finally:
            self._pop_ws_principal(websocket)
    
    async def stop(self) -> None:
        """Stop the MCP server."""
        if self._state == ServerState.STOPPED:
            return
        
        self._state = ServerState.STOPPING
        
        if self._stop_event:
            self._stop_event.set()
        
        # Cancel active requests
        for request_id in list(self._active_requests.keys()):
            logger.warning(f"Cancelling request: {request_id}")
        
        await self._emit_event("server_stopped", {})
        
        self._state = ServerState.STOPPED
        logger.info("MCP server stopped")
    
    def get_info(self) -> Dict[str, Any]:
        """Get server information."""
        return {
            "name": self.config.name,
            "version": self.config.version,
            "state": self._state.value,
            "tools": self.tools,
            "active_requests": len(self._active_requests),
            "capabilities": {
                "streaming": self.config.enable_streaming,
                "sessions": self.config.enable_sessions,
                "policy": self.config.enable_policy,
            },
        }


def create_mcp_server(
    engine: "VoiceEngine",
    config: Optional[MCPConfig] = None,
    register_default_tools: bool = True,
) -> MCPServer:
    """
    Factory function to create a configured MCP server.
    
    Args:
        engine: Voice engine instance
        config: Server configuration
        register_default_tools: Whether to register default tools
        
    Returns:
        Configured MCPServer instance
        
    Example:
        engine = VoiceEngine()
        server = create_mcp_server(engine)
        await server.run()
    """
    from voice_soundboard.mcp.tools import ToolRegistry, create_default_tools
    from voice_soundboard.mcp.sessions import SessionManager
    from voice_soundboard.mcp.policy import PolicyEnforcer, MCPPolicy
    
    config = config or MCPConfig()
    
    # Create components
    tool_registry = ToolRegistry()
    session_manager = SessionManager() if config.enable_sessions else None
    policy_enforcer = PolicyEnforcer(MCPPolicy()) if config.enable_policy else None
    
    # Create server
    server = MCPServer(
        engine=engine,
        config=config,
        tool_registry=tool_registry,
        session_manager=session_manager,
        policy_enforcer=policy_enforcer,
    )
    
    # Register default tools
    if register_default_tools:
        for tool in create_default_tools():
            server.register_tool(tool)
    
    return server
