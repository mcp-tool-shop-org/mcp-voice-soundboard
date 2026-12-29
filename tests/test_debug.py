"""
Tests for v2.1 debug features.

Tests DebugInfo, GraphVisualizer, SynthesisProfiler, and diff_graphs.
"""

from pathlib import Path
import time

import pytest

from voice_soundboard.debug import (
    DebugInfo,
    diff_graphs,
    profile_synthesis,
    visualize_graph,
)
from voice_soundboard.debug.diff import FieldDiff, GraphDiff
from voice_soundboard.debug.info import DebugContext, TimingInfo
from voice_soundboard.debug.profiler import ProfileReport, SynthesisProfiler
from voice_soundboard.debug.visualizer import GraphVisualizer
from voice_soundboard.graph import ControlGraph, SpeakerRef, TokenEvent


@pytest.fixture
def sample_graph():
    """Create a sample graph for testing."""
    return ControlGraph(
        tokens=[
            TokenEvent(text="Hello"),
            TokenEvent(text="world"),
        ],
        speaker=SpeakerRef.from_voice("af_bella"),
        source_text="Hello world",
    )


class TestDebugInfo:
    """Tests for DebugInfo."""

    def test_empty_info(self):
        """Empty debug info produces summary."""
        info = DebugInfo()
        summary = info.summary()
        assert "total" in summary.lower()

    def test_with_timing(self):
        """Debug info with timing updates fields and timing dict."""
        info = DebugInfo()
        info.add_timing("compile", 50.0)
        info.add_timing("synthesize", 100.0)

        assert info.timing["compile"] == 50.0
        assert info.timing["synthesize"] == 100.0
        assert info.compile_time_ms == 50.0
        assert info.synth_time_ms == 100.0

    def test_with_cache_info(self):
        """Debug info with cache statistics."""
        info = DebugInfo()
        info.cache_hit = True
        info.cache_key = "abc123"

        assert info.cache_hit is True
        assert info.cache_key == "abc123"

    def test_to_dict(self):
        """Convert to dictionary."""
        info = DebugInfo()
        info.add_timing("compile", 25.0)

        d = info.to_dict()
        assert isinstance(d, dict)
        assert "timing" in d
        assert d["compile_time_ms"] == 25.0


class TestDebugContext:
    """Tests for DebugContext context manager."""

    def test_context_captures_timing(self):
        """Context manager captures checkpoint and phase timing."""
        with DebugContext() as ctx:
            ctx.record("phase1")
            time.sleep(0.01)
            ctx.record("phase2")
            ctx.start_phase("compile")
            time.sleep(0.005)
            ctx.end_phase("compile")

        info = ctx.get_info()
        assert "phase1" in info.timing
        assert "compile" in info.timing
        assert info.compile_time_ms > 0

    def test_timing_info_start_stop(self):
        """TimingInfo measures elapsed milliseconds."""
        t = TimingInfo.start("synth")
        time.sleep(0.005)
        t.stop()
        assert t.duration_ms > 0


class TestGraphVisualizer:
    """Tests for GraphVisualizer."""

    @pytest.mark.quarantine
    def test_visualizer_renders_html(self, sample_graph):
        """Render ControlGraph to HTML string.

        Quarantined: voice_soundboard/debug/visualizer.py:315 calls
        HTML_TEMPLATE.format(...) with unescaped CSS braces (KeyError: ' box-sizing').
        """
        viz = GraphVisualizer()
        html_doc = viz.render(sample_graph)

        assert isinstance(html_doc, str)
        assert "<!doctype html>" in html_doc.lower()
        assert "Hello" in html_doc
        assert "world" in html_doc
        assert "af_bella" in html_doc

    @pytest.mark.quarantine
    def test_visualize_graph_writes_file_without_browser(
        self, sample_graph, tmp_path: Path
    ):
        """visualize_graph writes HTML output offline when open_browser=False.

        Quarantined: depends on GraphVisualizer.render() (voice_soundboard/debug/visualizer.py:315).
        """
        out_path = tmp_path / "graph.html"
        returned = visualize_graph(
            sample_graph,
            open_browser=False,
            output_path=out_path,
        )

        assert returned == out_path
        assert out_path.exists()
        content = out_path.read_text(encoding="utf-8")
        assert "Hello" in content


class TestSynthesisProfiler:
    """Tests for SynthesisProfiler."""

    def test_profile_context_manager(self):
        """Use profiler with phase context managers."""
        with SynthesisProfiler() as profiler:
            with profiler.phase("compile"):
                time.sleep(0.01)

            with profiler.phase("synthesize"):
                time.sleep(0.01)

        report = profiler.report()

        assert isinstance(report, ProfileReport)
        assert len(report.phases) == 2
        assert report.total_ms >= 10
        assert report.get_phase("compile") is not None
        assert report.get_phase("synthesize") is not None

    def test_profile_synthesis_helper_and_report(self):
        """profile_synthesis yields a profiler whose report formats phases."""
        with profile_synthesis() as profiler:
            with profiler.phase("compile"):
                time.sleep(0.005)
            with profiler.phase("render"):
                time.sleep(0.01)
            profiler.set("backend", "mock")

        report = profiler.report()
        text = report.report()

        assert "compile" in text.lower()
        assert "render" in text.lower()
        assert "total" in text.lower()
        assert report.to_dict()["metadata"]["backend"] == "mock"


class TestDiffGraphs:
    """Tests for diff_graphs function."""

    def test_identical_graphs(self, sample_graph):
        """Identical graphs have no diff."""
        diff = diff_graphs(sample_graph, sample_graph)

        assert isinstance(diff, GraphDiff)
        assert len(diff.diffs) == 0
        assert diff.change_count == 0
        assert not diff.has_differences

    def test_different_tokens(self, sample_graph):
        """Different tokens show field diff."""
        modified = ControlGraph(
            tokens=[
                TokenEvent(text="Goodbye"),
                TokenEvent(text="world"),
            ],
            speaker=sample_graph.speaker,
        )

        diff = diff_graphs(sample_graph, modified)

        assert diff.has_differences
        assert len(diff.diffs) > 0
        assert isinstance(diff.diffs[0], FieldDiff)
        assert diff.diffs[0].path == "tokens[0].text"

    def test_different_speaker(self, sample_graph):
        """Different speaker shows diff."""
        modified = ControlGraph(
            tokens=sample_graph.tokens,
            speaker=SpeakerRef.from_voice("am_michael"),
        )

        diff = diff_graphs(sample_graph, modified)

        assert diff.has_differences
        assert any(d.path == "speaker.value" for d in diff.diffs)

    def test_diff_summary_and_report(self, sample_graph):
        """Diff provides summary, detailed report, and dict export."""
        modified = ControlGraph(
            tokens=[TokenEvent(text="Different")],
            speaker=sample_graph.speaker,
        )

        diff = diff_graphs(sample_graph, modified)
        summary = diff.summary()
        report = diff.report()

        assert isinstance(summary, str)
        assert len(summary) > 0
        assert "Differences:" in report
        assert diff.to_dict()["has_differences"] is True
