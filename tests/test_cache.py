"""
Tests for v2.1 caching features.

Tests GraphCache, LRUCache, CacheStats, and cached_compile.
"""

from concurrent.futures import ThreadPoolExecutor

import pytest

from voice_soundboard.graph import ControlGraph, SpeakerRef, TokenEvent
from voice_soundboard.runtime.cache import (
    CacheStats,
    GraphCache,
    LRUCache,
    cached_compile,
)


class TestLRUCache:
    """Tests for generic LRUCache."""

    def test_basic_put_get(self):
        """Basic put and get operations."""
        cache = LRUCache(max_size=10)

        cache.put("key1", "value1")
        cache.put("key2", "value2")

        assert cache.get("key1") == "value1"
        assert cache.get("key2") == "value2"

    def test_get_missing(self):
        """Getting missing key returns None."""
        cache = LRUCache(max_size=10)

        assert cache.get("nonexistent") is None

    def test_eviction_on_full(self):
        """LRU item is evicted when cache is full."""
        cache = LRUCache(max_size=3)

        cache.put("a", 1)
        cache.put("b", 2)
        cache.put("c", 3)

        # Access 'a' to make it recently used
        cache.get("a")

        # Add new item, should evict 'b' (least recently used)
        cache.put("d", 4)

        assert cache.get("a") == 1  # Still there (recently accessed)
        assert cache.get("b") is None  # Evicted
        assert cache.get("c") == 3
        assert cache.get("d") == 4
        assert cache.stats.evictions == 1

    def test_clear(self):
        """Clear removes all items."""
        cache = LRUCache(max_size=10)

        cache.put("key1", "value1")
        cache.put("key2", "value2")

        cache.clear()

        assert cache.get("key1") is None
        assert cache.get("key2") is None
        assert len(cache) == 0

    def test_size_and_remove(self):
        """Cache reports correct size and supports removal."""
        cache = LRUCache(max_size=10)

        assert len(cache) == 0

        cache.put("a", 1)
        assert len(cache) == 1
        assert "a" in cache

        cache.put("b", 2)
        assert len(cache) == 2

        assert cache.remove("a") is True
        assert cache.remove("a") is False
        assert len(cache) == 1

    def test_thread_safety(self):
        """Cache is thread-safe."""
        cache = LRUCache(max_size=100)

        def writer(n):
            for i in range(100):
                cache.put(f"key-{n}-{i}", i)

        def reader(n):
            for i in range(100):
                cache.get(f"key-{n}-{i}")

        with ThreadPoolExecutor(max_workers=10) as executor:
            futures = []
            for i in range(5):
                futures.append(executor.submit(writer, i))
                futures.append(executor.submit(reader, i))

            for f in futures:
                f.result()


class TestCacheStats:
    """Tests for CacheStats."""

    def test_hit_rate(self):
        """Calculate hit rate."""
        stats = CacheStats(hits=2, misses=1)

        assert stats.hit_rate == pytest.approx(2 / 3, abs=0.01)

    def test_empty_stats(self):
        """Empty stats have 0 hit rate."""
        stats = CacheStats()

        assert stats.hit_rate == 0.0

    def test_reset(self):
        """Reset clears stats."""
        stats = CacheStats(hits=3, misses=2, evictions=1)

        stats.reset()

        assert stats.hits == 0
        assert stats.misses == 0
        assert stats.evictions == 0


class TestGraphCache:
    """Tests for GraphCache."""

    @pytest.fixture
    def sample_graph(self):
        """Create a sample graph."""
        return ControlGraph(
            tokens=[
                TokenEvent(text="Hello"),
                TokenEvent(text="world"),
            ],
            speaker=SpeakerRef.from_voice("af_bella"),
        )

    def test_cache_graph(self, sample_graph):
        """Cache and retrieve a graph by key."""
        cache = GraphCache(max_size=10)
        key = cache.make_key(text="Hello world", voice="af_bella")

        cache.put(key, sample_graph)

        cached = cache.get(key)
        assert cached is sample_graph

    def test_cache_miss(self):
        """Missing key returns None."""
        cache = GraphCache(max_size=10)

        result = cache.get("missing-key")
        assert result is None

    def test_content_based_hashing(self):
        """Same parameters produce same cache key; different parameters differ."""
        k1 = GraphCache.make_key(text="Hello", voice="af_bella", speed=1.0)
        k2 = GraphCache.make_key(text="Hello", voice="af_bella", speed=1.0)
        k3 = GraphCache.make_key(text="Goodbye", voice="af_bella", speed=1.0)

        assert k1 == k2
        assert k1 != k3

    def test_disabled_cache_noops(self, sample_graph):
        """Disabled cache returns None and ignores puts."""
        cache = GraphCache(max_size=10, enabled=False)
        key = cache.make_key(text="Hello world", voice="af_bella")

        cache.put(key, sample_graph)
        assert cache.get(key) is None

    def test_stats_tracking(self, sample_graph):
        """Cache tracks hit/miss stats."""
        cache = GraphCache(max_size=10)
        key = cache.make_key(text="Hello world", voice="af_bella")

        # Miss
        cache.get(key)

        # Store and hit twice
        cache.put(key, sample_graph)
        cache.get(key)
        cache.get(key)

        assert cache.stats.misses == 1
        assert cache.stats.hits == 2
        assert cache.hit_rate == pytest.approx(2 / 3, abs=0.01)

    def test_invalidate(self, sample_graph):
        """Invalidate specific graph key."""
        cache = GraphCache(max_size=10)
        key = cache.make_key(text="Hello world", voice="af_bella")

        cache.put(key, sample_graph)
        assert cache.get(key) is not None

        assert cache.invalidate(key) is True
        assert cache.get(key) is None

    def test_cached_compile_wrapper(self, sample_graph):
        """cached_compile reuses cached graphs across identical calls."""
        cache = GraphCache(max_size=10)
        calls = 0

        def fake_compile(text, **kwargs):
            nonlocal calls
            calls += 1
            return sample_graph

        wrapped = cached_compile(cache, fake_compile)

        g1 = wrapped("Hello world", voice="af_bella")
        g2 = wrapped("Hello world", voice="af_bella")

        assert g1 is sample_graph
        assert g2 is sample_graph
        assert calls == 1
        assert cache.stats.hits == 1
        assert cache.stats.misses == 1
