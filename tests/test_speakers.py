"""
Tests for v2.1 speaker database features.

Tests SpeakerDB for managing speaker identities.
"""

from pathlib import Path

import numpy as np
import pytest

from voice_soundboard.speakers import SpeakerDB, SpeakerEntry


class TestSpeakerEntry:
    """Tests for SpeakerEntry dataclass."""

    def test_create_entry(self):
        """Create a speaker entry."""
        entry = SpeakerEntry(
            name="john_doe",
            embedding_file="john_doe.vsemb",
        )

        assert entry.name == "john_doe"
        assert entry.embedding_file == "john_doe.vsemb"
        assert entry.tags == []

    def test_entry_with_metadata(self):
        """Create entry with additional metadata."""
        entry = SpeakerEntry(
            name="jane_doe",
            embedding_file="jane_doe.vsemb",
            tags=["female", "english", "professional"],
            description="Professional narrator voice",
        )

        assert "female" in entry.tags
        assert entry.description == "Professional narrator voice"
        assert SpeakerEntry.from_dict(entry.to_dict()) == entry


class TestSpeakerDB:
    """Tests for SpeakerDB."""

    @pytest.fixture
    def sample_embedding(self) -> list[float]:
        """Create a deterministic sample embedding."""
        rng = np.random.default_rng(7)
        return rng.standard_normal(256).astype(np.float32).tolist()

    @pytest.fixture
    def temp_db(self, tmp_path: Path) -> SpeakerDB:
        """Create a temporary database."""
        return SpeakerDB(tmp_path)

    def test_add_and_get_speaker(self, temp_db: SpeakerDB, sample_embedding: list[float]):
        """Add a speaker from embedding and retrieve SpeakerRef and SpeakerEntry."""
        temp_db.add_embedding(
            "speaker1",
            sample_embedding,
            description="Speaker One",
        )

        ref = temp_db.get("speaker1")
        entry = temp_db.get_entry("speaker1")

        assert ref.type == "embedding"
        assert ref.name == "speaker1"
        np.testing.assert_allclose(ref.value, sample_embedding, atol=1e-5)
        assert entry.description == "Speaker One"

    def test_get_nonexistent_raises_key_error(self, temp_db: SpeakerDB):
        """Getting nonexistent speaker raises KeyError."""
        with pytest.raises(KeyError):
            temp_db.get("nonexistent")

    def test_remove_speaker(self, temp_db: SpeakerDB, sample_embedding: list[float]):
        """Remove a speaker from database."""
        temp_db.add_embedding("to_remove", sample_embedding, description="Remove Me")

        assert "to_remove" in temp_db
        removed = temp_db.remove("to_remove")

        assert removed is True
        assert "to_remove" not in temp_db

    def test_remove_nonexistent(self, temp_db: SpeakerDB):
        """Removing nonexistent speaker returns False."""
        assert temp_db.remove("nonexistent") is False

    def test_list_speakers(self, temp_db: SpeakerDB, sample_embedding: list[float]):
        """List all speaker names in database."""
        temp_db.add_embedding("speaker1", sample_embedding)
        temp_db.add_embedding("speaker2", sample_embedding)
        temp_db.add_embedding("speaker3", sample_embedding)

        speakers = temp_db.list()

        assert len(speakers) == 3
        assert set(speakers) == {"speaker1", "speaker2", "speaker3"}

    def test_search_by_query(self, temp_db: SpeakerDB, sample_embedding: list[float]):
        """Search speakers by query in name/description."""
        temp_db.add_embedding("john", sample_embedding, description="John Smith")
        temp_db.add_embedding("jane", sample_embedding, description="Jane Doe")
        temp_db.add_embedding("bob", sample_embedding, description="Bob Smith")

        results = temp_db.search(query="Smith")

        assert len(results) == 2
        assert {r.name for r in results} == {"john", "bob"}

    def test_search_by_tags(self, temp_db: SpeakerDB, sample_embedding: list[float]):
        """Search speakers by tags."""
        temp_db.add_embedding(
            "narrator1", sample_embedding, tags=["professional", "english"]
        )
        temp_db.add_embedding("narrator2", sample_embedding, tags=["casual", "english"])
        temp_db.add_embedding(
            "narrator3", sample_embedding, tags=["professional", "german"]
        )

        results = temp_db.search(tags=["professional"])

        assert len(results) == 2
        assert {r.name for r in results} == {"narrator1", "narrator3"}

    def test_persistence(self, tmp_path: Path, sample_embedding: list[float]):
        """Database persists across instances."""
        db1 = SpeakerDB(tmp_path)
        db1.add_embedding("persistent", sample_embedding, description="Persistent Speaker")

        db2 = SpeakerDB(tmp_path)
        entry = db2.get_entry("persistent")
        assert entry.name == "persistent"
        assert entry.description == "Persistent Speaker"

    def test_update_speaker_with_overwrite(
        self, temp_db: SpeakerDB, sample_embedding: list[float]
    ):
        """Updating an existing speaker requires overwrite=True."""
        temp_db.add_embedding("updatable", sample_embedding, description="Original")

        with pytest.raises(ValueError, match="already exists"):
            temp_db.add_embedding("updatable", sample_embedding, description="Duplicate")

        temp_db.add_embedding(
            "updatable",
            sample_embedding,
            description="Updated",
            overwrite=True,
        )

        assert temp_db.get_entry("updatable").description == "Updated"

    def test_count_via_len(self, temp_db: SpeakerDB, sample_embedding: list[float]):
        """Count speakers in database via len()."""
        assert len(temp_db) == 0

        temp_db.add_embedding("s1", sample_embedding)
        assert len(temp_db) == 1

        temp_db.add_embedding("s2", sample_embedding)
        assert len(temp_db) == 2
