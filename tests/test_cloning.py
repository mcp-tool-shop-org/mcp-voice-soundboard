"""
Tests for v2.1 voice cloning features.

Tests EmbeddingExtractor and embedding storage.
"""

from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from voice_soundboard.cloning import (
    EmbeddingExtractor,
    EmbeddingFile,
    EmbeddingFormat,
    extract_embedding,
    load_embedding,
    save_embedding,
)
from voice_soundboard.cloning.storage import list_embeddings, load_embedding_file


@pytest.fixture
def sample_wav(tmp_path: Path) -> Path:
    """Write a deterministic 2-second 16kHz sine wave WAV file."""
    sr = 16000
    t = np.linspace(0, 2.0, sr * 2, endpoint=False, dtype=np.float32)
    audio = 0.2 * np.sin(2 * np.pi * 220.0 * t)
    wav_path = tmp_path / "reference.wav"
    sf.write(str(wav_path), audio, sr)
    return wav_path


class TestEmbeddingExtractor:
    """Tests for EmbeddingExtractor."""

    def test_extract_mel_from_audio_file(self, sample_wav: Path):
        """Extract mel embedding from reference WAV file offline."""
        extractor = EmbeddingExtractor(backend="mel")
        result = extractor.extract(sample_wav)

        assert isinstance(result.embedding, list)
        assert len(result.embedding) == 240  # 80 mel bands x (mean, std, range)
        assert result.format == EmbeddingFormat.MEL
        assert result.source_file == "reference.wav"
        assert result.sample_rate == 16000
        assert result.duration_seconds == pytest.approx(2.0, abs=0.05)

    def test_extract_convenience_function(self, sample_wav: Path):
        """Test extract_embedding convenience function with mel backend."""
        embedding = extract_embedding(sample_wav, backend="mel")

        assert isinstance(embedding, list)
        assert len(embedding) == 240

    def test_extract_missing_file_raises(self, tmp_path: Path):
        """Missing reference audio raises FileNotFoundError."""
        extractor = EmbeddingExtractor(backend="mel")

        with pytest.raises(FileNotFoundError):
            extractor.extract(tmp_path / "missing.wav")

    def test_extract_too_short_raises(self, tmp_path: Path):
        """Audio shorter than 1 second raises ValueError."""
        short_wav = tmp_path / "short.wav"
        sf.write(str(short_wav), np.zeros(8000, dtype=np.float32), 16000)

        extractor = EmbeddingExtractor(backend="mel")
        with pytest.raises(ValueError, match="too short"):
            extractor.extract(short_wav)

    def test_extract_unknown_backend_raises(self, sample_wav: Path):
        """Unknown backend name raises ValueError."""
        extractor = EmbeddingExtractor(backend="unknown")
        with pytest.raises(ValueError, match="Unknown backend"):
            extractor.extract(sample_wav)


class TestEmbeddingStorage:
    """Tests for embedding storage functions."""

    @pytest.fixture
    def sample_embedding(self) -> list[float]:
        """Create a deterministic sample embedding."""
        rng = np.random.default_rng(42)
        return rng.standard_normal(256).astype(np.float32).tolist()

    def test_save_and_load(self, sample_embedding: list[float], tmp_path: Path):
        """Save and load embedding roundtrip."""
        path = tmp_path / "test.vsemb"

        saved_path = save_embedding(sample_embedding, path, name="test_speaker")
        assert saved_path == path

        loaded = load_embedding(path)
        np.testing.assert_array_almost_equal(sample_embedding, loaded, decimal=5)

    def test_save_with_metadata(self, sample_embedding: list[float], tmp_path: Path):
        """Save embedding with metadata and read back via load_embedding_file."""
        path = tmp_path / "test.vsemb"

        save_embedding(
            sample_embedding,
            path,
            name="test_speaker",
            description="Reference narrator voice",
            format=EmbeddingFormat.RESEMBLYZER.value,
        )

        emb_file = load_embedding_file(path)

        assert emb_file.name == "test_speaker"
        assert emb_file.description == "Reference narrator voice"
        assert emb_file.format == EmbeddingFormat.RESEMBLYZER.value

    def test_load_nonexistent(self, tmp_path: Path):
        """Loading nonexistent file raises FileNotFoundError."""
        with pytest.raises(FileNotFoundError):
            load_embedding(tmp_path / "nonexistent.vsemb")

    def test_embedding_file_and_list(self, sample_embedding: list[float], tmp_path: Path):
        """Test EmbeddingFile serialization and directory listing."""
        emb_file = EmbeddingFile(
            embedding=sample_embedding,
            format=EmbeddingFormat.RESEMBLYZER.value,
            name="speaker1",
            source_file="original.wav",
        )

        path = tmp_path / "emb.vsemb"
        save_embedding(emb_file, path)

        loaded = load_embedding_file(path)
        assert loaded.name == "speaker1"
        assert loaded.source_file == "original.wav"
        np.testing.assert_array_almost_equal(
            emb_file.embedding,
            loaded.embedding,
            decimal=5,
        )

        all_files = list_embeddings(tmp_path)
        assert len(all_files) == 1
        assert all_files[0].name == "speaker1"
