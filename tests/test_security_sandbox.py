"""Security regression tests for PluginSandbox (insight 51bca14b)."""

from __future__ import annotations

import builtins
import sys
import time
from typing import Any

import numpy as np
import pytest

from voice_soundboard.security import (
    PluginSandbox,
    SandboxConfig,
    SandboxExecutionResult,
    SandboxStrategy,
    SandboxViolation,
)
from voice_soundboard.security.sandbox import (
    RestrictedGlobals,
    _apply_posix_rlimits,
    _safe_loads,
)


class _DummyPlugin:
    def __init__(self, plugin_id: str = "dummy", sleep_seconds: float = 0.0) -> None:
        self._plugin_id = plugin_id
        self._sleep_seconds = sleep_seconds

    @property
    def plugin_id(self) -> str:
        return self._plugin_id

    def process(self, data: Any) -> Any:
        if self._sleep_seconds > 0:
            time.sleep(self._sleep_seconds)
        return data


class TestRestrictedGlobalsHardening:
    """Verify dangerous introspection builtins and private attribute access are removed."""

    def test_dangerous_builtins_removed_from_safe_builtins(self) -> None:
        forbidden = {"object", "type", "getattr", "hasattr", "issubclass", "eval", "exec", "compile", "open"}
        assert forbidden.isdisjoint(RestrictedGlobals.SAFE_BUILTINS)

        sandbox_globals = RestrictedGlobals.create(SandboxConfig())
        sandbox_builtins = sandbox_globals["__builtins__"]
        for name in forbidden:
            assert name not in sandbox_builtins, f"Forbidden builtin '{name}' exposed"

    def test_guarded_getattr_blocks_dunder_and_str_format(self) -> None:
        sandbox_globals = RestrictedGlobals.create(SandboxConfig())
        guarded_getattr = sandbox_globals["_getattr_"]

        with pytest.raises(SandboxViolation) as exc_info:
            guarded_getattr([], "__class__")
        assert exc_info.value.violation_type == "attribute"

        with pytest.raises(SandboxViolation) as exc_info:
            guarded_getattr([], "_private")
        assert exc_info.value.violation_type == "attribute"

        with pytest.raises(SandboxViolation) as exc_info:
            guarded_getattr("{0.__class__}", "format")
        assert exc_info.value.violation_type == "attribute"

        with pytest.raises(SandboxViolation) as exc_info:
            guarded_getattr("{x}", "format_map")
        assert exc_info.value.violation_type == "attribute"


class TestUntrustedBoundary:
    @pytest.mark.parametrize("strategy", [SandboxStrategy.RESTRICTED_PYTHON, SandboxStrategy.PROCESS])
    @pytest.mark.parametrize("request_access", [False, True])
    def test_refuses_before_processing_input(
        self, strategy: SandboxStrategy, request_access: bool, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from voice_soundboard.security import sandbox as module

        def unexpected(*args: Any, **kwargs: Any) -> None:
            pytest.fail("untrusted input reached the worker pipeline")

        monkeypatch.setattr(module, "_serialize_result", unexpected)
        monkeypatch.setattr(module, "_compile_sandbox_code", unexpected)
        monkeypatch.setattr(module.multiprocessing, "get_context", unexpected)
        config = SandboxConfig(
            strategy=strategy,
            network_access=request_access,
            filesystem_access=request_access,
            environment_access=request_access,
        )
        sandbox = PluginSandbox(config=config)
        result = sandbox.execute_code("__result__ = 42", {"value": 42}, plugin_id="example")
        assert not result.success and result.result is None
        assert isinstance(result.error, SandboxViolation)
        assert result.error.violation_type == "isolation_unavailable"
        assert result.error.plugin_id == "example"

    def test_explicit_trust_is_per_call(self) -> None:
        sandbox = PluginSandbox()
        code = "__result__ = 6 * 7"
        reviewed = sandbox.execute_trusted_code(code)
        assert reviewed.success and reviewed.result == 42
        denied = sandbox.execute_code(code)
        assert not denied.success and isinstance(denied.error, SandboxViolation)
        assert denied.error.violation_type == "isolation_unavailable"

    def test_empty_allowlist_stays_empty(self) -> None:
        sandbox = PluginSandbox(allowed_imports=[])
        assert sandbox.config.allowed_imports == []
        result = sandbox.execute_trusted_code("import math")
        assert not result.success and isinstance(result.error, SandboxViolation)
        assert result.error.violation_type == "import"


class TestTrustedWorkerGuards:
    """Exercise the worker guards directly so default refusal cannot mask a regression."""

    def test_dunder_traversal_blocked(self) -> None:
        """Exact spec regression check: object.__subclasses__() must be blocked."""
        sandbox = PluginSandbox()
        res = sandbox.execute_trusted_code("__result__ = len(object.__subclasses__())")
        assert not res.success, "dunder access must be blocked"
        assert isinstance(res.error, SandboxViolation)

    @pytest.mark.parametrize(
        "payload",
        [
            "__result__ = ().__class__.__base__.__subclasses__()",
            "__result__ = getattr((), '__class__')",
            "__result__ = hasattr((), '__class__')",
            "__result__ = type(1)",
            "__result__ = issubclass(bool, int)",
            "__result__ = '{0.__class__}'.format(())",
            "__result__ = '{x.__class__}'.format_map({'x': ()})",
            "__result__ = __builtins__",
            "x = [1]\n__result__ = x.__len__()",
        ],
    )
    def test_escape_vectors_blocked(self, payload: str) -> None:
        sandbox = PluginSandbox()
        res = sandbox.execute_trusted_code(payload)
        assert not res.success, f"Payload unexpectedly succeeded: {payload}"
        assert isinstance(res.error, SandboxViolation)

    @pytest.mark.parametrize(
        "payload",
        [
            "import os\n__result__ = os.getcwd()",
            "import subprocess\n__result__ = subprocess.run(['echo', 'hi'])",
            "import sys\n__result__ = sys.version",
            "import pathlib\n__result__ = str(pathlib.Path('.'))",
            "from os import environ\n__result__ = dict(environ)",
            "from math import __loader__\n__result__ = str(__loader__)",
            "import socket\n__result__ = socket.gethostname()",
        ],
    )
    def test_blocked_and_unlisted_imports_rejected(self, payload: str) -> None:
        sandbox = PluginSandbox()
        res = sandbox.execute_trusted_code(payload)
        assert not res.success
        assert isinstance(res.error, SandboxViolation)

    def test_module_mutation_blocked(self) -> None:
        sandbox = PluginSandbox()
        res = sandbox.execute_trusted_code("import math\nmath.sqrt = None\n__result__ = 1")
        assert not res.success
        assert isinstance(res.error, SandboxViolation)

    def test_timeout_enforced_by_worker_termination(self) -> None:
        """Exact spec regression check: infinite loop is killed within wall-clock timeout."""
        cfg = SandboxConfig(max_execution_time_seconds=0.1, max_cpu_seconds=10.0)
        start = time.perf_counter()
        res_timeout = PluginSandbox(config=cfg).execute_trusted_code("while True: pass")
        elapsed = time.perf_counter() - start

        assert not res_timeout.success
        assert isinstance(res_timeout.error, SandboxViolation)
        assert res_timeout.error.violation_type == "timeout"
        assert elapsed < 5.0

    def test_safe_pure_data_snippets_succeed(self) -> None:
        sandbox = PluginSandbox()
        code = """
import math
import json
import re

vals = [1, 2, 3, 4]
vals.append(5)
vals[0] = 10
total = 0
for idx, val in enumerate(vals):
    total += val + idx

matches = re.findall(r"\\d+", "a1b22c333")
payload = json.dumps({"sqrt": math.sqrt(16), "total": total, "matches": matches})
__result__ = json.loads(payload)
"""
        res = sandbox.execute_trusted_code(code)
        assert res.success, f"Unexpected error: {res.error}"
        assert res.error is None
        assert res.result == {"sqrt": 4.0, "total": 34, "matches": ["1", "22", "333"]}

    def test_safe_numpy_and_context_roundtrip(self) -> None:
        sandbox = PluginSandbox()
        code = """
import numpy as np
arr = np.array(values, dtype=float)
__result__ = {"scaled": (arr * factor).tolist(), "arr": arr * factor}
"""
        res = sandbox.execute_trusted_code(code, context={"values": [1.0, 2.0, 3.0], "factor": 2.5})
        assert res.success, f"Unexpected error: {res.error}"
        assert res.result["scaled"] == [2.5, 5.0, 7.5]
        assert np.allclose(res.result["arr"], np.array([2.5, 5.0, 7.5]))

    def test_print_works_inside_sandbox(self) -> None:
        sandbox = PluginSandbox()
        res = sandbox.execute_trusted_code("print('hello sandbox')\n__result__ = 'ok'")
        assert res.success, f"Unexpected error: {res.error}"
        assert res.result == "ok"

    def test_private_context_key_rejected(self) -> None:
        sandbox = PluginSandbox()
        res = sandbox.execute_trusted_code("__result__ = 1", context={"__builtins__": {}})
        assert not res.success
        assert isinstance(res.error, SandboxViolation)
        assert res.error.violation_type == "context"

    @pytest.mark.parametrize(
        "code",
        [
            "import math\n__result__ = math",
            "def f(x):\n    return x\n__result__ = f",
            "__result__ = lambda x: x + 1",
            "__result__ = (i for i in range(3))",
        ],
    )
    def test_non_serializable_result_returns_sandbox_violation(self, code: str) -> None:
        sandbox = PluginSandbox()
        res = sandbox.execute_trusted_code(code)
        assert not res.success
        assert isinstance(res.error, SandboxViolation)
        assert res.error.violation_type == "serialization"

    @pytest.mark.parametrize(
        "strategy",
        [SandboxStrategy.WASM, SandboxStrategy.CONTAINER],
    )
    def test_unimplemented_strategies_fail_closed(self, strategy: SandboxStrategy) -> None:
        sandbox = PluginSandbox(strategy=strategy)
        for run in (sandbox.execute_code, sandbox.execute_trusted_code):
            with pytest.raises(SandboxViolation) as exc_info:
                run("__result__ = 1")
            assert exc_info.value.violation_type == "unsupported_strategy"

        plugin = _DummyPlugin()
        with pytest.raises(SandboxViolation) as ctx_exc:
            with sandbox.execute(plugin):
                plugin.process("hello")
        assert ctx_exc.value.violation_type == "unsupported_strategy"

    def test_missing_restricted_python_fails_closed(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Never silently fall back to raw compile/exec when RestrictedPython is absent."""
        real_import = builtins.__import__

        def _block_rp(name: str, *args: Any, **kwargs: Any) -> Any:
            if name == "RestrictedPython" or name.startswith("RestrictedPython."):
                raise ImportError("Simulated missing RestrictedPython")
            return real_import(name, *args, **kwargs)

        for mod_name in list(sys.modules):
            if mod_name == "RestrictedPython" or mod_name.startswith("RestrictedPython."):
                monkeypatch.delitem(sys.modules, mod_name, raising=False)
        monkeypatch.setattr(builtins, "__import__", _block_rp)

        sandbox = PluginSandbox(strategy=SandboxStrategy.RESTRICTED_PYTHON)
        for run in (sandbox.execute_code, sandbox.execute_trusted_code):
            with pytest.raises(SandboxViolation) as exc_info:
                run("__result__ = 1 + 1")
            assert exc_info.value.violation_type == "missing_dependency"

        with pytest.raises(SandboxViolation) as globals_exc:
            RestrictedGlobals.create(SandboxConfig())
        assert globals_exc.value.violation_type == "missing_dependency"


class TestInProcessExecuteAndResourceLimits:
    """Verify PluginSandbox.execute enforces wall-clock budget cleanly without daemon-thread errors."""

    def test_execute_context_manager_success(self) -> None:
        sandbox = PluginSandbox(config=SandboxConfig(max_execution_time_seconds=2.0))
        plugin = _DummyPlugin("fast")
        with sandbox.execute(plugin) as exec_result:
            output = plugin.process("audio-chunk")
        assert output == "audio-chunk"
        assert isinstance(exec_result, SandboxExecutionResult)
        assert exec_result.success is True
        assert exec_result.error is None

    def test_execute_context_manager_enforces_wall_clock_timeout(self) -> None:
        cfg = SandboxConfig(max_execution_time_seconds=0.05, max_cpu_seconds=10.0)
        sandbox = PluginSandbox(config=cfg)
        plugin = _DummyPlugin("slow", sleep_seconds=0.12)

        with pytest.raises(SandboxViolation) as exc_info:
            with sandbox.execute(plugin):
                plugin.process("audio")

        assert exc_info.value.violation_type == "timeout"
        assert exc_info.value.plugin_id == "slow"

    def test_apply_posix_rlimits_calls_setrlimit_when_available(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls: list[tuple[int, tuple[int, int]]] = []

        class _FakeResource:
            RLIMIT_CPU = 0
            RLIMIT_AS = 9
            RLIM_INFINITY = -1

            @staticmethod
            def getrlimit(kind: int) -> tuple[int, int]:
                return (-1, -1)

            @staticmethod
            def setrlimit(kind: int, limits: tuple[int, int]) -> None:
                calls.append((kind, limits))

        monkeypatch.setitem(sys.modules, "resource", _FakeResource)
        notices = _apply_posix_rlimits(
            SandboxConfig(max_cpu_seconds=3.5, max_memory_mb=128)
        )
        assert notices == []
        assert (0, (4, -1)) in calls
        assert (9, (128 * 1024 * 1024, -1)) in calls

    def test_process_strategy_uses_restricted_worker(self) -> None:
        sandbox = PluginSandbox(strategy=SandboxStrategy.PROCESS)
        ok = sandbox.execute_trusted_code("__result__ = sum([1, 2, 3])")
        assert ok.success and ok.result == 6
        blocked = sandbox.execute_trusted_code("__result__ = len(object.__subclasses__())")
        assert not blocked.success and isinstance(blocked.error, SandboxViolation)

    def test_restricted_unpickler_rejects_arbitrary_callable_gadget(self) -> None:
        import os
        import pickle

        class _EvilGadget:
            def __reduce__(self):
                return (os.system, ("echo pwned",))

        payload = pickle.dumps(_EvilGadget(), protocol=pickle.HIGHEST_PROTOCOL)
        with pytest.raises(pickle.UnpicklingError):
            _safe_loads(payload)
