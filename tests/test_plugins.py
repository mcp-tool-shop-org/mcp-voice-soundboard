"""
Tests for v2.3 plugins module.
"""

from unittest.mock import Mock

import numpy as np
import pytest

from voice_soundboard.plugins import (
    AudioPlugin,
    BackendPlugin,
    CompilerPlugin,
    HookManager,
    HookType,
    Plugin,
    PluginRegistry,
    get_registry,
    plugin,
)
from voice_soundboard.plugins.base import PluginType
from voice_soundboard.plugins.compiler import TransformPlugin


@pytest.fixture(autouse=True)
def _clean_global_registry():
    """Keep global plugin registry isolated between tests."""
    reg = get_registry()
    reg.clear()
    yield
    reg.clear()


class TestPluginBase:
    """Tests for Plugin base class."""

    def test_plugin_metadata_and_decorator(self):
        @plugin
        class TestPlugin(Plugin):
            name = "test-plugin"
            version = "1.0.0"
            author = "Test Author"
            description = "A test plugin"

            def on_load(self, registry):
                pass

        p = TestPlugin()
        assert p.meta.name == "test-plugin"
        assert p.meta.version == "1.0.0"
        assert p.meta.author == "Test Author"
        assert p.meta.description == "A test plugin"
        assert "test-plugin" in get_registry().plugins

    def test_plugin_decorator_requires_name(self):
        with pytest.raises(ValueError, match="name"):

            @plugin
            class UnnamedPlugin(Plugin):
                def on_load(self, registry):
                    pass

    def test_plugin_lifecycle(self):
        class LifecyclePlugin(Plugin):
            name = "lifecycle"

            def __init__(self):
                super().__init__()
                self.initialized = False
                self.cleaned_up = False

            def on_load(self, registry):
                self.initialized = True

            def on_unload(self):
                self.cleaned_up = True

        registry = PluginRegistry()
        p = LifecyclePlugin()
        registry.register(p)
        assert p.initialized

        registry.unregister("lifecycle")
        assert p.cleaned_up


class TestBackendPlugin:
    """Tests for BackendPlugin."""

    def test_backend_plugin_synthesize(self):
        class MockBackendPlugin(BackendPlugin):
            name = "mock_backend"

            @property
            def sample_rate(self) -> int:
                return 24000

            def synthesize(self, graph):
                return np.zeros(1000, dtype=np.float32)

            def get_voices(self):
                return ["voice1", "voice2"]

        bp = MockBackendPlugin()

        audio = bp.synthesize(Mock())
        assert isinstance(audio, np.ndarray)
        assert len(audio) == 1000

        voices = bp.get_voices()
        assert voices == ["voice1", "voice2"]
        assert bp.is_voice_available("voice1")
        assert not bp.is_voice_available("missing")


class TestCompilerPlugin:
    """Tests for CompilerPlugin and TransformPlugin."""

    def test_compiler_plugin_pre_compile(self):
        class UpperTransformPlugin(TransformPlugin):
            name = "upper_transform"

            def transform(self, text: str) -> str:
                return text.upper()

        cp = UpperTransformPlugin()
        out_text, out_ctx = cp.pre_compile("hello world", {"voice": "af_bella"})
        assert out_text == "HELLO WORLD"
        assert out_ctx["voice"] == "af_bella"

    def test_compiler_plugin_registration(self):
        class PassthroughCompiler(CompilerPlugin):
            name = "passthrough_compiler"

        registry = PluginRegistry()
        cp = PassthroughCompiler()
        registry.register(cp)
        assert cp in registry.get_compiler_plugins()


class TestAudioPlugin:
    """Tests for AudioPlugin."""

    def test_audio_plugin_process(self):
        class GainPlugin(AudioPlugin):
            name = "gain"

            def __init__(self, gain: float = 2.0):
                super().__init__()
                self.gain = gain

            def process(self, audio, sample_rate, context):
                return (audio * self.gain).astype(audio.dtype)

        ap = GainPlugin(gain=2.0)

        input_audio = np.array([0.1, 0.2, 0.3], dtype=np.float32)
        output = ap.process(input_audio, 24000, {})

        np.testing.assert_allclose(output, [0.2, 0.4, 0.6], atol=1e-6)


class TestPluginRegistry:
    """Tests for PluginRegistry."""

    def test_register_and_unregister_plugin(self):
        registry = PluginRegistry()

        class RemovablePlugin(Plugin):
            name = "removable"
            version = "1.0.0"

            def on_load(self, reg):
                pass

        registry.register(RemovablePlugin())
        assert "removable" in registry.plugins
        assert registry.get("removable") is not None

        registry.unregister("removable")
        assert "removable" not in registry.plugins

    def test_list_plugins_by_type(self):
        registry = PluginRegistry()

        class Backend1(BackendPlugin):
            name = "backend1"
            version = "1.0.0"

            @property
            def sample_rate(self) -> int:
                return 24000

            def synthesize(self, graph):
                return np.zeros(100, dtype=np.float32)

        class Audio1(AudioPlugin):
            name = "audio1"
            version = "1.0.0"

            def process(self, audio, sample_rate, context):
                return audio

        registry.register(Backend1())
        registry.register(Audio1())

        backends = list(registry.list_plugins(plugin_type=PluginType.BACKEND))
        assert len(backends) == 1
        assert backends[0].name == "backend1"
        assert registry.get_backend("backend1") is not None

        audio_plugins = list(registry.list_plugins(plugin_type=PluginType.AUDIO))
        assert len(audio_plugins) == 1
        assert audio_plugins[0].name == "audio1"
        assert len(registry.get_audio_plugins()) == 1


class TestHookManager:
    """Tests for HookManager."""

    def test_register_hook(self):
        manager = HookManager()

        calls = []

        def my_hook(data):
            calls.append(data)

        manager.register(HookType.PRE_SYNTHESIS, my_hook)
        manager.trigger(HookType.PRE_SYNTHESIS, {"text": "hello"})

        assert len(calls) == 1
        assert calls[0]["text"] == "hello"

    def test_multiple_hooks(self):
        manager = HookManager()

        results = []

        def hook1(data):
            results.append(f"hook1: {data}")

        def hook2(data):
            results.append(f"hook2: {data}")

        manager.register(HookType.POST_SYNTHESIS, hook1)
        manager.register(HookType.POST_SYNTHESIS, hook2)
        manager.trigger(HookType.POST_SYNTHESIS, "test")

        assert len(results) == 2
        assert "hook1: test" in results
        assert "hook2: test" in results

    def test_unregister_hook(self):
        manager = HookManager()

        calls = []

        def my_hook(data):
            calls.append(data)

        manager.register(HookType.PRE_SYNTHESIS, my_hook)
        manager.unregister(HookType.PRE_SYNTHESIS, my_hook)
        manager.trigger(HookType.PRE_SYNTHESIS, "test")

        assert len(calls) == 0


class TestPluginDependencies:
    """Tests for plugin dependency handling."""

    def test_plugin_with_dependencies(self):
        registry = PluginRegistry()

        class BasePlugin(Plugin):
            name = "base"
            version = "1.0.0"

            def on_load(self, reg):
                pass

        class DependentPlugin(Plugin):
            name = "dependent"
            version = "1.0.0"

            def __init__(self):
                super().__init__()
                self._meta.dependencies = ["base"]

            def on_load(self, reg):
                pass

        with pytest.raises(ValueError, match="requires 'base'"):
            registry.register(DependentPlugin())

        registry.register(BasePlugin())
        registry.register(DependentPlugin())

        assert "base" in registry.plugins
        assert "dependent" in registry.plugins
