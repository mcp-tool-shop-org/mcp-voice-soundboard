"""
Tests for v2.3 conversation module.
"""

from unittest.mock import Mock

import numpy as np
import pytest

from voice_soundboard.conversation import (
    Conversation,
    ScriptParser,
    Speaker,
    SpeakerStyle,
    Timeline,
    Turn,
    TurnType,
)
from voice_soundboard.conversation.conversation import ConversationResult


class TestSpeaker:
    """Tests for Speaker class."""

    def test_speaker_creation(self):
        speaker = Speaker(name="Alice")
        assert speaker.name == "Alice"
        assert speaker.voice is None

    def test_speaker_with_voice(self):
        speaker = Speaker(name="Bob", voice="af_bob", language="en")
        assert speaker.name == "Bob"
        assert speaker.voice == "af_bob"
        assert speaker.language == "en"

    def test_speaker_style(self):
        style = SpeakerStyle(
            pitch=1.1,
            speed=0.9,
            emotion="excited",
        )
        speaker = Speaker(name="Alice", style=style)

        assert speaker.style.pitch == 1.1
        assert speaker.style.speed == 0.9
        assert speaker.emotion == "excited"


class TestTurn:
    """Tests for Turn class."""

    def test_turn_creation(self):
        turn = Turn(
            speaker="Alice",
            text="Hello, world!",
        )
        assert turn.speaker == "Alice"
        assert turn.speaker_id == "Alice"
        assert turn.text == "Hello, world!"
        assert turn.turn_type == TurnType.SPEECH

    def test_turn_with_timing(self):
        turn = Turn.speech("Alice", "Hello!").with_timing(0.0, 1500.0)
        assert turn.start_time == 0.0
        assert turn.duration == 1.5
        assert turn.end_time_ms == 1500.0

    def test_pause_turn(self):
        turn = Turn(
            speaker="",
            text="",
            turn_type=TurnType.PAUSE,
            duration=0.5,
        )
        assert turn.turn_type == TurnType.PAUSE
        assert turn.is_pause
        assert turn.duration == 0.5
        assert turn.duration_ms == 500.0


class TestTimeline:
    """Tests for Timeline class."""

    def test_timeline_creation(self):
        timeline = Timeline()
        assert len(timeline.turns) == 0
        assert timeline.total_duration == 0.0

    def test_add_turn(self):
        timeline = Timeline()

        turn1 = Turn(speaker="Alice", text="Hello!", duration=1.0)
        turn2 = Turn(speaker="Bob", text="Hi there!", duration=1.5)

        timeline.add_turn(turn1)
        timeline.add_turn(turn2)

        assert len(timeline.turns) == 2
        assert timeline.turns[0].start_time == 0.0
        assert timeline.turns[1].start_time == 1.0
        assert timeline.total_duration == 2.5

    def test_turn_at_time(self):
        timeline = Timeline()

        turn1 = Turn(speaker="Alice", text="First", duration=1.0)
        turn2 = Turn(speaker="Bob", text="Second", duration=1.0)

        timeline.add_turn(turn1)
        timeline.add_turn(turn2)

        assert timeline.turn_at(0.5) == turn1
        assert timeline.turn_at(1.5) == turn2
        assert timeline.turn_at(2.5) is None


class TestConversation:
    """Tests for Conversation class."""

    def test_conversation_creation(self):
        alice = Speaker(name="Alice", voice="af_sky")
        bob = Speaker(name="Bob", voice="am_adam")

        conv = Conversation(speakers={"alice": alice, "bob": bob})

        assert len(conv.speakers) == 2
        assert conv.speakers["alice"] == alice
        assert conv.speakers["bob"] == bob

    def test_add_turn_by_speaker_id(self):
        alice = Speaker(name="Alice")
        bob = Speaker(name="Bob")

        conv = Conversation(speakers={"alice": alice, "bob": bob})

        conv.add("alice", "Hello, Bob!")
        conv.add("bob", "Hi, Alice!")

        assert len(conv.turns) == 2
        assert conv.turns[0].text == "Hello, Bob!"
        assert conv.turns[1].text == "Hi, Alice!"

    def test_add_unknown_speaker_raises(self):
        conv = Conversation(speakers={"alice": Speaker(name="Alice")})

        with pytest.raises(ValueError, match="Unknown speaker"):
            conv.add("charlie", "Hello?")

    def test_add_pause_and_action(self):
        conv = Conversation(speakers={"alice": Speaker(name="Alice")})

        conv.add("alice", "Hello...")
        conv.add_pause(1000)
        conv.add_action("alice", "sighs")
        conv.add("alice", "Are you there?")

        assert len(conv.turns) == 4
        assert conv.turns[1].turn_type == TurnType.PAUSE
        assert conv.turns[1].duration_ms == 1000
        assert conv.turns[2].turn_type == TurnType.ACTION

    def test_conversation_synthesis(self):
        alice = Speaker(name="Alice", voice="af_sky")

        conv = Conversation(speakers={"alice": alice})
        conv.add("alice", "Hello!")

        mock_engine = Mock()
        mock_engine.speak.return_value = Mock(
            audio=np.ones(2400, dtype=np.float32) * 0.5,
            sample_rate=24000,
        )

        result = conv.synthesize(mock_engine)

        assert isinstance(result, ConversationResult)
        assert result.sample_rate == 24000
        assert len(result.audio) > 0
        assert len(result.timeline.turns) == 1
        mock_engine.speak.assert_called_once()

    def test_from_script_and_stream(self):
        conv = Conversation(
            speakers={
                "alice": Speaker(name="Alice", voice="af_sky"),
                "bob": Speaker(name="Bob", voice="am_adam"),
            }
        )
        conv.from_script([("alice", "Hello!"), ("bob", "Hi!")])

        mock_engine = Mock()
        mock_engine.speak.return_value = Mock(
            audio=np.zeros(1200, dtype=np.float32),
            sample_rate=24000,
        )

        streamed = list(conv.synthesize_stream(mock_engine))
        assert len(streamed) == 2
        assert streamed[0][0].speaker_id == "alice"
        assert streamed[1][0].speaker_id == "bob"

        conv.clear()
        assert len(conv.turns) == 0


class TestScriptParser:
    """Tests for ScriptParser."""

    def test_parse_simple_dialogue(self):
        script = """
        ALICE: Hello, Bob!
        BOB: Hi, Alice! How are you?
        ALICE: I'm doing great, thanks!
        """

        parser = ScriptParser()
        turns = parser.parse(script)
        speakers = parser.get_speakers()

        assert len(speakers) == 2
        assert len(turns) == 3
        assert turns[0].speaker_id == "alice"
        assert turns[0].text == "Hello, Bob!"
        assert turns[1].speaker_id == "bob"

    def test_parse_bracket_format(self):
        script = """
        [ALICE] Hello!
        [BOB] Hi there.
        """

        parser = ScriptParser()
        turns = parser.parse(script, format="bracket")

        assert len(turns) == 2
        assert turns[0].speaker_id == "alice"
        assert turns[1].text == "Hi there."

    def test_parse_action_lines(self):
        script = """
        ALICE: *laughs*
        BOB: (nods slowly)
        """

        parser = ScriptParser()
        turns = parser.parse(script)

        assert len(turns) == 2
        assert all(t.turn_type == TurnType.ACTION for t in turns)

    def test_parse_empty_script(self):
        parser = ScriptParser()
        turns = parser.parse("")

        assert turns == []

    def test_parse_comments_ignored(self):
        script = """
        # This is a comment
        ALICE: Hello!
        # Another comment
        BOB: Hi!
        """

        parser = ScriptParser()
        turns = parser.parse(script)

        assert len(turns) == 2
