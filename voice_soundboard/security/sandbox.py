"""
Resource limits and Python guards for trusted plugins.

The worker inherits host privileges. No available strategy provides an OS
security boundary for untrusted source. PluginSandbox.execute_code refuses
that input before compilation, context serialization or worker creation.
"""

from __future__ import annotations

import ast
import builtins as py_builtins
import io
import math
import multiprocessing
import operator
import pickle
import signal
import time
import types
import warnings
from contextlib import contextmanager
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Callable, Protocol, runtime_checkable


class SandboxStrategy(Enum):
    """Available sandboxing strategies."""

    RESTRICTED_PYTHON = "restricted_python"
    WASM = "wasm"
    CONTAINER = "container"
    PROCESS = "process"


class SandboxViolation(Exception):
    """Raised when a plugin violates sandbox restrictions."""

    def __init__(self, violation_type: str, message: str, plugin_id: str | None = None):
        self.violation_type = violation_type
        self.plugin_id = plugin_id
        super().__init__(f"Sandbox violation ({violation_type}): {message}")


@dataclass
class SandboxConfig:
    """Configuration for plugin sandbox."""

    # Resource limits
    max_memory_mb: int = 512
    max_cpu_seconds: float = 10.0
    max_execution_time_seconds: float = 30.0

    # Import restrictions
    allowed_imports: list[str] = field(default_factory=lambda: [
        "numpy", "scipy", "json", "re", "math", "collections",
        "itertools", "functools", "dataclasses", "typing",
    ])
    blocked_imports: list[str] = field(default_factory=lambda: [
        "os", "sys", "subprocess", "socket", "http", "urllib",
        "requests", "shutil", "pathlib", "io", "builtins",
    ])

    # Requested restrictions. No current backend enforces OS access policy.
    network_access: bool = False
    filesystem_access: bool = False
    environment_access: bool = False

    # Sandboxing strategy
    strategy: SandboxStrategy = SandboxStrategy.RESTRICTED_PYTHON

    # Audit hooks
    log_all_calls: bool = False
    audit_callback: Callable[[str, Any], None] | None = None


@dataclass
class SandboxExecutionResult:
    """Result of sandboxed plugin execution."""

    success: bool
    result: Any = None
    error: Exception | None = None
    execution_time_seconds: float = 0.0
    memory_used_mb: float = 0.0
    cpu_time_seconds: float = 0.0
    calls_made: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


@runtime_checkable
class SandboxedPlugin(Protocol):
    """Protocol for plugins that can be sandboxed."""

    @property
    def plugin_id(self) -> str:
        """Unique identifier for the plugin."""
        ...

    def process(self, data: Any) -> Any:
        """Process data within the sandbox."""
        ...


_IMPLEMENTED_STRATEGIES = frozenset({
    SandboxStrategy.RESTRICTED_PYTHON,
    SandboxStrategy.PROCESS,
})

_FORBIDDEN_BUILTINS = frozenset({
    "object",
    "type",
    "getattr",
    "hasattr",
    "issubclass",
    "setattr",
    "delattr",
    "eval",
    "exec",
    "compile",
    "open",
    "input",
    "breakpoint",
    "globals",
    "locals",
    "vars",
    "dir",
    "memoryview",
    "super",
    "classmethod",
    "staticmethod",
    "property",
    "__import__",
    "__build_class__",
})

_INPLACE_OPS: dict[str, Callable[[Any, Any], Any]] = {
    "+=": operator.iadd,
    "-=": operator.isub,
    "*=": operator.imul,
    "/=": operator.itruediv,
    "//=": operator.ifloordiv,
    "%=": operator.imod,
    "**=": operator.ipow,
    "<<=": operator.ilshift,
    ">>=": operator.irshift,
    "&=": operator.iand,
    "^=": operator.ixor,
    "|=": operator.ior,
    "@=": operator.imatmul,
}

_SAFE_MUTABLE_TYPES = (dict, list, set, bytearray)

_UNSERIALIZABLE_HOST_TYPES = (
    types.ModuleType,
    types.FunctionType,
    types.BuiltinFunctionType,
    types.MethodType,
    types.BuiltinMethodType,
    types.CodeType,
    types.FrameType,
    types.TracebackType,
    types.GeneratorType,
    type,
)

_ALLOWED_UNPICKLE_CLASSES: dict[str, frozenset[str]] = {
    "builtins": frozenset({
        "set",
        "frozenset",
        "tuple",
        "slice",
        "complex",
        "bytes",
        "bytearray",
        "range",
    }),
    "collections": frozenset({
        "OrderedDict",
        "deque",
        "Counter",
    }),
    "numpy": frozenset({
        "ndarray",
        "dtype",
    }),
    "numpy.core.multiarray": frozenset({
        "_reconstruct",
        "scalar",
    }),
    "numpy._core.multiarray": frozenset({
        "_reconstruct",
        "scalar",
    }),
    "numpy.core.numeric": frozenset({
        "_frombuffer",
    }),
    "numpy._core.numeric": frozenset({
        "_frombuffer",
    }),
}


def _load_restricted_python() -> dict[str, Any]:
    """Import required RestrictedPython components or fail closed."""
    try:
        from RestrictedPython import (
            PrintCollector,
            RestrictingNodeTransformer,
            compile_restricted,
            safe_builtins,
        )
        from RestrictedPython.Eval import (
            default_guarded_getitem,
            default_guarded_getiter,
        )
        from RestrictedPython.Guards import (
            guarded_iter_unpack_sequence,
            guarded_unpack_sequence,
            safer_getattr,
        )
    except ImportError as exc:
        raise SandboxViolation(
            "missing_dependency",
            "RestrictedPython is required for sandboxed execution; "
            "install 'voice-soundboard[security]'",
        ) from exc

    return {
        "PrintCollector": PrintCollector,
        "RestrictingNodeTransformer": RestrictingNodeTransformer,
        "compile_restricted": compile_restricted,
        "safe_builtins": safe_builtins,
        "default_guarded_getitem": default_guarded_getitem,
        "default_guarded_getiter": default_guarded_getiter,
        "guarded_iter_unpack_sequence": guarded_iter_unpack_sequence,
        "guarded_unpack_sequence": guarded_unpack_sequence,
        "safer_getattr": safer_getattr,
    }


def _make_sandbox_policy(base_transformer: type) -> type:
    """Create a RestrictedPython AST policy allowing only the __result__ variable name."""

    class _SandboxNodeTransformer(base_transformer):  # type: ignore[valid-type, misc]
        def check_name(
            self,
            node: ast.AST,
            name: str | None,
            allow_magic_methods: bool = False,
        ) -> None:
            # Allow only direct variable load/store of the output variable __result__.
            # Attribute access (ast.Attribute) and all other _-prefixed identifiers
            # remain strictly forbidden.
            if isinstance(node, ast.Name) and name == "__result__":
                return
            super().check_name(node, name, allow_magic_methods=allow_magic_methods)

    return _SandboxNodeTransformer


def _compile_sandbox_code(code: str, filename: str) -> tuple[types.CodeType, list[str]]:
    """Apply RestrictedPython checks to a trusted worker's source."""
    rp = _load_restricted_python()
    policy = _make_sandbox_policy(rp["RestrictingNodeTransformer"])
    try:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", SyntaxWarning)
            compiled = rp["compile_restricted"](
                code,
                filename=filename,
                mode="exec",
                policy=policy,
            )
        compile_warnings = [str(w.message) for w in caught]
    except SyntaxError as exc:
        raise SandboxViolation(
            "compile",
            f"Restricted compilation failed: {exc}",
        ) from exc

    if compiled is None:
        raise SandboxViolation(
            "compile",
            "Restricted compilation produced no executable code",
        )
    return compiled, compile_warnings


def _guarded_write(obj: Any) -> Any:
    """Permit item/element mutation only on safe pure-data containers."""
    if isinstance(obj, _SAFE_MUTABLE_TYPES):
        return obj
    raise SandboxViolation(
        "write",
        f"Mutation of '{type(obj).__name__}' objects is not allowed in sandbox",
    )


def _guarded_inplacevar(op: str, x: Any, y: Any) -> Any:
    """Safe augmented assignment operator for RestrictedPython."""
    fn = _INPLACE_OPS.get(op)
    if fn is None:
        raise SandboxViolation("operator", f"Unsupported in-place operator '{op}'")
    return fn(x, y)


def _make_guarded_getattr(safer_getattr: Callable[..., Any]) -> Callable[..., Any]:
    """Wrap RestrictedPython.Guards.safer_getattr to reject all _-prefixed attributes."""

    def _guarded_getattr(obj: Any, name: str, *default: Any) -> Any:
        if not isinstance(name, str) or name.startswith("_"):
            raise SandboxViolation(
                "attribute",
                f"Access to restricted attribute '{name}' is not allowed",
            )
        if isinstance(obj, str) and name in ("format", "format_map"):
            raise SandboxViolation(
                "attribute",
                f"Access to 'str.{name}' is not allowed in sandbox",
            )
        try:
            if default:
                return safer_getattr(obj, name, default[0])
            return safer_getattr(obj, name)
        except AttributeError as exc:
            if "is an invalid attribute name because it starts with" in str(exc) or (
                isinstance(obj, str) and name in ("format", "format_map")
            ):
                raise SandboxViolation("attribute", str(exc)) from exc
            raise

    return _guarded_getattr


def _contains_disallowed_result_object(value: Any, _seen: set[int] | None = None) -> bool:
    """Reject host modules, functions, types, frames, and code objects in __result__."""
    if isinstance(value, _UNSERIALIZABLE_HOST_TYPES):
        return True
    if _seen is None:
        _seen = set()
    obj_id = id(value)
    if obj_id in _seen:
        return False
    if isinstance(value, (list, tuple, set, frozenset)):
        _seen.add(obj_id)
        return any(_contains_disallowed_result_object(item, _seen) for item in value)
    if isinstance(value, dict):
        _seen.add(obj_id)
        return any(
            _contains_disallowed_result_object(k, _seen)
            or _contains_disallowed_result_object(v, _seen)
            for k, v in value.items()
        )
    return False


class _RestrictedUnpickler(pickle.Unpickler):
    """Unpickler restricted to safe pure-data value types."""

    def find_class(self, module: str, name: str) -> Any:
        allowed = _ALLOWED_UNPICKLE_CLASSES.get(module)
        if allowed is not None and name in allowed:
            return super().find_class(module, name)
        raise pickle.UnpicklingError(
            f"Deserialization of '{module}.{name}' is not allowed from sandbox"
        )


def _safe_loads(data: bytes) -> Any:
    """Deserialize pickled sandbox data using the restricted unpickler."""
    return _RestrictedUnpickler(io.BytesIO(data)).load()


def _serialize_result(value: Any) -> bytes:
    """Validate and serialize a sandbox result value."""
    if _contains_disallowed_result_object(value):
        raise SandboxViolation(
            "serialization",
            f"Sandbox result of type '{type(value).__name__}' is not serializable",
        )
    try:
        data = pickle.dumps(value, protocol=pickle.HIGHEST_PROTOCOL)
        # Verify the parent's restricted unpickler accepts the payload before sending.
        _safe_loads(data)
    except Exception as exc:
        raise SandboxViolation(
            "serialization",
            f"Sandbox result is not serializable: {exc}",
        ) from exc
    return data


class RestrictedGlobals:
    """Restricted global namespace for sandboxed execution."""

    # Safe builtins that plugins can use (introspection builtins excluded)
    SAFE_BUILTINS = {
        "abs", "all", "any", "ascii", "bin", "bool", "bytearray", "bytes",
        "chr", "complex", "dict", "divmod", "enumerate", "filter", "float",
        "format", "frozenset", "hash", "hex", "int", "isinstance", "iter",
        "len", "list", "map", "max", "min", "next", "oct", "ord", "pow",
        "range", "repr", "reversed", "round", "set", "slice", "sorted",
        "str", "sum", "tuple", "zip",
    }

    @classmethod
    def create(cls, config: SandboxConfig) -> dict[str, Any]:
        """Create restricted globals namespace with RestrictedPython guards."""
        rp = _load_restricted_python()

        restricted_builtins: dict[str, Any] = {}

        # Start from RestrictedPython's safe_builtins, excluding forbidden names
        for name, value in rp["safe_builtins"].items():
            if name not in _FORBIDDEN_BUILTINS:
                restricted_builtins[name] = value

        # Merge explicitly allowed SAFE_BUILTINS, excluding forbidden names
        for name in cls.SAFE_BUILTINS:
            if name not in _FORBIDDEN_BUILTINS and hasattr(py_builtins, name):
                restricted_builtins[name] = getattr(py_builtins, name)

        # Add restricted __import__
        restricted_builtins["__import__"] = cls._create_restricted_import(config)

        return {
            "__builtins__": restricted_builtins,
            "__name__": "__sandbox__",
            "__doc__": None,
            "__metaclass__": None,
            "_getattr_": _make_guarded_getattr(rp["safer_getattr"]),
            "_getitem_": rp["default_guarded_getitem"],
            "_getiter_": rp["default_guarded_getiter"],
            "_iter_unpack_sequence_": rp["guarded_iter_unpack_sequence"],
            "_unpack_sequence_": rp["guarded_unpack_sequence"],
            "_write_": _guarded_write,
            "_inplacevar_": _guarded_inplacevar,
            "_print_": rp["PrintCollector"],
        }

    @classmethod
    def _create_restricted_import(cls, config: SandboxConfig) -> Callable[..., Any]:
        """Create an import function that only allows approved modules."""

        def restricted_import(
            name: str,
            globals_dict: dict[str, Any] | None = None,
            locals_dict: dict[str, Any] | None = None,
            fromlist: tuple[str, ...] = (),
            level: int = 0,
        ) -> Any:
            if level != 0:
                raise SandboxViolation(
                    "import",
                    "Relative imports are not allowed in sandbox",
                )

            if not isinstance(name, str) or not name:
                raise SandboxViolation("import", "Invalid module name")

            parts = name.split(".")
            if any(not part or part.startswith("_") for part in parts):
                raise SandboxViolation(
                    "import",
                    f"Import of private/invalid module '{name}' is not allowed",
                )

            if fromlist:
                for item in fromlist:
                    if not isinstance(item, str) or item.startswith("_"):
                        raise SandboxViolation(
                            "import",
                            f"Import of private attribute '{item}' from '{name}' is not allowed",
                        )

            base_module = parts[0]

            if base_module in config.blocked_imports or name in config.blocked_imports:
                raise SandboxViolation(
                    "import",
                    f"Import of '{name}' is not allowed",
                )

            if base_module not in config.allowed_imports:
                raise SandboxViolation(
                    "import",
                    f"Import of '{name}' is not in allowed list",
                )

            return py_builtins.__import__(
                name,
                globals_dict,
                locals_dict,
                fromlist,
                0,
            )

        return restricted_import


class ResourceMonitor:
    """Track wall-clock and CPU usage during sandboxed execution."""

    def __init__(self, config: SandboxConfig):
        self.config = config
        self.start_time: float = 0.0
        self.start_cpu_time: float = 0.0
        self.stopped: bool = True

    def start(self) -> None:
        """Start resource timing."""
        self.start_time = time.perf_counter()
        self.start_cpu_time = time.process_time()
        self.stopped = False

    def stop(self) -> tuple[float, float]:
        """Stop timing and return (execution_time, cpu_time)."""
        execution_time = time.perf_counter() - self.start_time
        cpu_time = time.process_time() - self.start_cpu_time
        self.stopped = True
        return execution_time, cpu_time

    def check_limits(self, plugin_id: str | None = None) -> None:
        """Raise SandboxViolation on the calling thread if limits are exceeded."""
        elapsed = time.perf_counter() - self.start_time
        if elapsed > self.config.max_execution_time_seconds:
            raise SandboxViolation(
                "timeout",
                f"Execution exceeded {self.config.max_execution_time_seconds}s limit",
                plugin_id,
            )

        cpu_time = time.process_time() - self.start_cpu_time
        if cpu_time > self.config.max_cpu_seconds:
            raise SandboxViolation(
                "cpu_limit",
                f"CPU time exceeded {self.config.max_cpu_seconds}s limit",
                plugin_id,
            )


def _apply_posix_rlimits(config: SandboxConfig) -> list[str]:
    """Apply RLIMIT_CPU and RLIMIT_AS on POSIX platforms; return any non-fatal notices."""
    notices: list[str] = []
    try:
        import resource as _resource
    except ImportError:
        notices.append(
            "POSIX resource limits (RLIMIT_CPU/RLIMIT_AS) unavailable on this platform; "
            "enforcing wall-clock timeout via worker termination"
        )
        return notices

    resource: Any = _resource

    if config.max_cpu_seconds > 0 and hasattr(resource, "RLIMIT_CPU"):
        try:
            soft, hard = resource.getrlimit(resource.RLIMIT_CPU)
            cpu_limit = max(1, int(math.ceil(config.max_cpu_seconds)))
            if hard != resource.RLIM_INFINITY:
                cpu_limit = min(cpu_limit, hard)
            resource.setrlimit(resource.RLIMIT_CPU, (cpu_limit, hard))
        except (ValueError, OSError) as exc:
            notices.append(f"Could not apply RLIMIT_CPU: {exc}")

    if config.max_memory_mb > 0 and hasattr(resource, "RLIMIT_AS"):
        try:
            soft, hard = resource.getrlimit(resource.RLIMIT_AS)
            mem_bytes = int(config.max_memory_mb) * 1024 * 1024
            if hard != resource.RLIM_INFINITY:
                mem_bytes = min(mem_bytes, hard)
            resource.setrlimit(resource.RLIMIT_AS, (mem_bytes, hard))
        except (ValueError, OSError) as exc:
            notices.append(f"Could not apply RLIMIT_AS: {exc}")

    return notices


def _sandbox_worker(
    code: str,
    context_bytes: bytes | None,
    config_dict: dict[str, Any],
    plugin_id: str,
    send_conn: Any,
) -> None:
    """Spawnable worker for PluginSandbox.execute_trusted_code."""
    start_cpu = time.process_time()
    notices: list[str] = []
    try:
        config = SandboxConfig(
            max_memory_mb=config_dict["max_memory_mb"],
            max_cpu_seconds=config_dict["max_cpu_seconds"],
            max_execution_time_seconds=config_dict["max_execution_time_seconds"],
            allowed_imports=list(config_dict["allowed_imports"]),
            blocked_imports=list(config_dict["blocked_imports"]),
            network_access=config_dict["network_access"],
            filesystem_access=config_dict["filesystem_access"],
            environment_access=config_dict["environment_access"],
            strategy=SandboxStrategy(config_dict["strategy"]),
        )

        notices = _apply_posix_rlimits(config)

        compiled, compile_warnings = _compile_sandbox_code(code, f"<sandbox:{plugin_id}>")
        notices.extend(compile_warnings)
        sandbox_globals = RestrictedGlobals.create(config)

        if context_bytes is not None:
            context = _safe_loads(context_bytes)
            sandbox_globals.update(context)

        exec(compiled, sandbox_globals)  # noqa: S102 - compiled via RestrictedPython

        cpu_time = time.process_time() - start_cpu
        if config.max_cpu_seconds > 0 and cpu_time > config.max_cpu_seconds:
            send_conn.send((
                "violation",
                "cpu_limit",
                f"CPU time exceeded {config.max_cpu_seconds}s limit",
                cpu_time,
                notices,
            ))
            return

        result_value = sandbox_globals.get("__result__")
        result_bytes = _serialize_result(result_value)
        send_conn.send(("ok", result_bytes, cpu_time, notices))

    except SandboxViolation as exc:
        cpu_time = time.process_time() - start_cpu
        send_conn.send((
            "violation",
            exc.violation_type,
            str(exc),
            cpu_time,
            notices,
        ))
    except MemoryError:
        cpu_time = time.process_time() - start_cpu
        send_conn.send((
            "violation",
            "memory_limit",
            "Execution exceeded memory limit",
            cpu_time,
            notices,
        ))
    except Exception as exc:
        cpu_time = time.process_time() - start_cpu
        send_conn.send((
            "violation",
            "runtime_error",
            str(exc),
            cpu_time,
            notices,
        ))
    finally:
        try:
            send_conn.close()
        except Exception:
            pass


class PluginSandbox:
    """
    Monitor trusted plugin objects or run reviewed source with resource limits.

    Both execution modes require the same trust as running the plugin directly
    on the host. Import lists and resource limits cannot provide OS isolation.
    """

    def __init__(
        self,
        max_memory_mb: int = 512,
        max_cpu_seconds: float = 10.0,
        allowed_imports: list[str] | None = None,
        network_access: bool = False,
        filesystem_access: bool = False,
        strategy: SandboxStrategy = SandboxStrategy.RESTRICTED_PYTHON,
        config: SandboxConfig | None = None,
    ):
        if config:
            self.config = config
        else:
            self.config = SandboxConfig(
                max_memory_mb=max_memory_mb,
                max_cpu_seconds=max_cpu_seconds,
                allowed_imports=(
                    SandboxConfig().allowed_imports if allowed_imports is None else allowed_imports
                ),
                network_access=network_access,
                filesystem_access=filesystem_access,
                strategy=strategy,
            )

        self._active_contexts: dict[str, SandboxExecutionResult] = {}
        self._monitor: ResourceMonitor | None = None

    def _validate_strategy(self) -> None:
        """Fail closed for unimplemented strategies or missing RestrictedPython."""
        if self.config.strategy not in _IMPLEMENTED_STRATEGIES:
            raise SandboxViolation(
                "unsupported_strategy",
                f"Sandbox strategy '{self.config.strategy.value}' is not implemented",
            )
        # Ensure RestrictedPython is installed; never fall back to raw compile/exec.
        _load_restricted_python()

    @contextmanager
    def execute(self, plugin: SandboxedPlugin):
        """
        Monitor a trusted in-process plugin's wall-clock and CPU usage on exit.
        """
        self._validate_strategy()

        plugin_id = plugin.plugin_id
        execution_result = SandboxExecutionResult(success=False)
        self._active_contexts[plugin_id] = execution_result

        monitor = ResourceMonitor(self.config)
        self._monitor = monitor
        monitor.start()

        try:
            yield execution_result
            exec_time, cpu_time = monitor.stop()
            execution_result.execution_time_seconds = exec_time
            execution_result.cpu_time_seconds = cpu_time

            if exec_time > self.config.max_execution_time_seconds:
                err = SandboxViolation(
                    "timeout",
                    f"Execution exceeded {self.config.max_execution_time_seconds}s limit",
                    plugin_id,
                )
                execution_result.error = err
                raise err

            if cpu_time > self.config.max_cpu_seconds:
                err = SandboxViolation(
                    "cpu_limit",
                    f"CPU time exceeded {self.config.max_cpu_seconds}s limit",
                    plugin_id,
                )
                execution_result.error = err
                raise err

            execution_result.success = True

        except SandboxViolation as e:
            if e.plugin_id is None:
                e.plugin_id = plugin_id
            execution_result.error = e
            raise

        except Exception as e:
            execution_result.error = e
            raise SandboxViolation(
                "runtime_error",
                f"Plugin raised exception: {e}",
                plugin_id,
            ) from e

        finally:
            if not monitor.stopped:
                exec_time, cpu_time = monitor.stop()
                execution_result.execution_time_seconds = exec_time
                execution_result.cpu_time_seconds = cpu_time

            self._active_contexts.pop(plugin_id, None)

    def execute_code(
        self,
        code: str,
        context: dict[str, Any] | None = None,
        plugin_id: str = "anonymous",
    ) -> SandboxExecutionResult:
        """
        Refuse untrusted source until an OS-isolated backend is available.

        Preserve strategy and dependency errors for existing callers. Never
        inspect the submitted source or context, even for an empty program.
        """
        self._validate_strategy()
        return SandboxExecutionResult(
            success=False,
            error=SandboxViolation(
                "isolation_unavailable",
                "Untrusted plugin execution requires OS isolation, which is unavailable.",
                plugin_id,
            ),
        )

    def execute_trusted_code(
        self,
        code: str,
        context: dict[str, Any] | None = None,
        plugin_id: str = "anonymous",
    ) -> SandboxExecutionResult:
        """Run host-reviewed source and trusted context in a resource-limited worker.

        Only call for code you would run directly as the host user. The worker
        can access host files, environment and network. Never route untrusted
        input here, including as a fallback from execute_code().
        """
        self._validate_strategy()

        start_time = time.perf_counter()
        result = SandboxExecutionResult(success=False)

        # Validate context keys and serialize before spawning worker.
        context_bytes: bytes | None = None
        if context is not None:
            for key in context:
                if not isinstance(key, str) or key.startswith("_"):
                    result.error = SandboxViolation(
                        "context",
                        f"Context key '{key}' is not allowed",
                        plugin_id,
                    )
                    result.execution_time_seconds = time.perf_counter() - start_time
                    return result
            try:
                context_bytes = _serialize_result(context)
            except SandboxViolation as exc:
                exc.plugin_id = plugin_id
                result.error = exc
                result.execution_time_seconds = time.perf_counter() - start_time
                return result

        # Pre-validate compilation with RestrictedPython before spawning worker.
        try:
            _compile_sandbox_code(code, f"<sandbox:{plugin_id}>")
        except SandboxViolation as exc:
            exc.plugin_id = plugin_id
            result.error = exc
            result.execution_time_seconds = time.perf_counter() - start_time
            return result

        config_dict = {
            "max_memory_mb": self.config.max_memory_mb,
            "max_cpu_seconds": self.config.max_cpu_seconds,
            "max_execution_time_seconds": self.config.max_execution_time_seconds,
            "allowed_imports": list(self.config.allowed_imports),
            "blocked_imports": list(self.config.blocked_imports),
            "network_access": self.config.network_access,
            "filesystem_access": self.config.filesystem_access,
            "environment_access": self.config.environment_access,
            "strategy": self.config.strategy.value,
        }

        ctx = multiprocessing.get_context("spawn")
        recv_conn, send_conn = ctx.Pipe(duplex=False)
        process = ctx.Process(
            target=_sandbox_worker,
            args=(code, context_bytes, config_dict, plugin_id, send_conn),
            daemon=True,
        )

        payload: tuple[Any, ...] | None = None
        timed_out = False

        try:
            process.start()
            # Parent does not write to send_conn; close immediately.
            send_conn.close()

            timeout = max(0.0, float(self.config.max_execution_time_seconds))
            deadline = start_time + timeout

            while True:
                remaining = deadline - time.perf_counter()
                if remaining <= 0:
                    timed_out = True
                    break

                wait_slice = min(remaining, 0.05)
                if recv_conn.poll(wait_slice):
                    try:
                        payload = recv_conn.recv()
                    except EOFError:
                        payload = None
                    break

                if not process.is_alive():
                    if recv_conn.poll(0.05):
                        try:
                            payload = recv_conn.recv()
                        except EOFError:
                            payload = None
                    break

            if timed_out and process.is_alive():
                process.kill()
                process.join(timeout=5.0)
            else:
                process.join(timeout=1.0)
                if process.is_alive():
                    process.kill()
                    process.join(timeout=5.0)

            exitcode = process.exitcode
        finally:
            try:
                send_conn.close()
            except Exception:
                pass
            try:
                recv_conn.close()
            except Exception:
                pass
            try:
                process.close()
            except Exception:
                pass

        result.execution_time_seconds = time.perf_counter() - start_time

        if timed_out:
            result.error = SandboxViolation(
                "timeout",
                f"Execution exceeded {self.config.max_execution_time_seconds}s limit",
                plugin_id,
            )
            return result

        if payload is None:
            sigxcpu = getattr(signal, "SIGXCPU", None)
            sigkill = getattr(signal, "SIGKILL", None)
            if sigxcpu is not None and exitcode == -sigxcpu:
                result.error = SandboxViolation(
                    "cpu_limit",
                    f"CPU time exceeded {self.config.max_cpu_seconds}s limit",
                    plugin_id,
                )
            elif sigkill is not None and exitcode == -sigkill:
                result.error = SandboxViolation(
                    "resource_limit",
                    "Sandbox worker was terminated by OS resource limits",
                    plugin_id,
                )
            else:
                result.error = SandboxViolation(
                    "runtime_error",
                    f"Sandbox worker terminated unexpectedly (exit code {exitcode})",
                    plugin_id,
                )
            return result

        status = payload[0]
        if status == "ok":
            _, result_bytes, cpu_time, notices = payload
            result.cpu_time_seconds = cpu_time
            result.warnings.extend(notices)
            try:
                result.result = _safe_loads(result_bytes)
                result.success = True
            except Exception as exc:
                result.error = SandboxViolation(
                    "serialization",
                    f"Failed to deserialize sandbox result: {exc}",
                    plugin_id,
                )
        else:
            _, violation_type, message, cpu_time, notices = payload
            result.cpu_time_seconds = cpu_time
            result.warnings.extend(notices)
            # Strip duplicate prefix if worker stringified a SandboxViolation
            prefix = f"Sandbox violation ({violation_type}): "
            if isinstance(message, str) and message.startswith(prefix):
                message = message[len(prefix):]
            result.error = SandboxViolation(violation_type, message, plugin_id)

        return result

    def validate_plugin(self, plugin: SandboxedPlugin) -> list[str]:
        """
        Validate a plugin before execution.

        Returns a list of warnings/issues found.
        """
        warnings = []

        # Check for required protocol methods
        if not hasattr(plugin, "plugin_id"):
            warnings.append("Plugin missing 'plugin_id' property")

        if not hasattr(plugin, "process"):
            warnings.append("Plugin missing 'process' method")

        return warnings
