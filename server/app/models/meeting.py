import enum
import uuid
from datetime import datetime

from sqlalchemy import ARRAY, Boolean, DateTime, Float, ForeignKey, Integer, String, Text, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db import Base
from app.models.api_key import ApiKey
from app.models.call_type import CallType
from app.models.enum_types import pg_enum
from app.models.mixins import TimestampMixin, UUIDPrimaryKeyMixin
from app.models.user import User
from app.models.voice_identity import VoiceIdentity


class MeetingStatus(str, enum.Enum):
    RECORDING = "recording"
    PROCESSING = "processing"
    READY = "ready"
    FAILED = "failed"


class Channel(str, enum.Enum):
    ME = "me"
    THEM = "them"
    UNKNOWN = "unknown"


class ActionItemStatus(str, enum.Enum):
    OPEN = "open"
    DONE = "done"


class ActionItemSource(str, enum.Enum):
    LIVE = "live"
    REPORT = "report"


class CaptureMode(str, enum.Enum):
    """How audio arrives — not the same as call type (sales vs 1:1).
    open_mic is the default: one pipe, speaker labels distinguish people.
    meeting_tab is mic + shared tab (Meet/Teams/Zoom). upload is a file.
    """

    OPEN_MIC = "open_mic"
    MEETING_TAB = "meeting_tab"
    UPLOAD = "upload"


class CaptureApp(str, enum.Enum):
    MEET = "meet"
    TEAMS = "teams"
    ZOOM = "zoom"
    OTHER = "other"


class Meeting(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "meetings"

    owner_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    organization_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), index=True
    )
    call_profile_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("call_profiles.id", ondelete="SET NULL")
    )
    title: Mapped[str] = mapped_column(String(255), default="Untitled meeting")
    status: Mapped[MeetingStatus] = mapped_column(
        pg_enum(MeetingStatus, "meeting_status"), default=MeetingStatus.RECORDING
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    duration_seconds: Mapped[int | None] = mapped_column(Integer)
    audio_path: Mapped[str | None] = mapped_column(String(1024))
    summary: Mapped[str | None] = mapped_column(Text)
    processing_error: Mapped[str | None] = mapped_column(Text)
    # Why the last report run failed (LLM error, unparseable output, empty
    # summary) — set by app/services/copilot/report.py:generate_report,
    # cleared on the next success. Lets the UI show the failure + Retry
    # instead of polling for a report that's never coming.
    report_error: Mapped[str | None] = mapped_column(Text)
    # Admin-managed (app/models/call_type.py) — SET NULL rather than
    # CASCADE so deleting a call type never deletes or blocks deleting the
    # meetings that used it; a meeting whose type was later removed just
    # reads as untyped.
    call_type_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("call_types.id", ondelete="SET NULL")
    )
    # The response body fetched by this meeting's call type's pre-call
    # hook, if pre_call_use_as_context is on (app/services/admin/
    # call_hooks.py:dispatch_pre_call, fired from create_meeting or the
    # async corella.dispatch_pre_call worker) — capped at
    # settings.pre_call_context_max_chars before storing. Fed into the
    # live copilot's prompt alongside the regular knowledge-base context
    # (app/services/copilot/live.py:run_cycle). None when no pre-call is
    # configured, it failed, or the feature is off.
    pre_call_context: Mapped[str | None] = mapped_column(Text)
    # Set once, the moment a live WS session's auth actually resolves via
    # an API key (app/ws/live_session.py:live_session_ws) — not at
    # meeting-creation, since creation and streaming can in principle be
    # driven by different credentials, and "is/was this meeting recorded
    # by an external system" is a question about the streaming session,
    # not the create call. SET NULL (not CASCADE) so deleting a key never
    # deletes the meetings it was used on — a meeting whose key was later
    # removed just loses the traceability label, same rationale as
    # call_type_id above.
    api_key_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("api_keys.id", ondelete="SET NULL")
    )
    key_topics: Mapped[list[str] | None] = mapped_column(ARRAY(String))
    sentiment: Mapped[str | None] = mapped_column(String(255))
    notable_quotes: Mapped[list[str] | None] = mapped_column(ARRAY(String))
    coach_score: Mapped[int | None] = mapped_column(Integer)
    estimated_cost_usd: Mapped[float | None] = mapped_column(Float)
    capture_mode: Mapped[CaptureMode] = mapped_column(
        pg_enum(CaptureMode, "meeting_capture_mode"), default=CaptureMode.OPEN_MIC
    )
    capture_app: Mapped[CaptureApp | None] = mapped_column(
        pg_enum(CaptureApp, "meeting_capture_app")
    )

    owner: Mapped[User] = relationship(lazy="joined")
    call_type: Mapped[CallType | None] = relationship(lazy="joined")
    api_key: Mapped[ApiKey | None] = relationship(lazy="joined")

    @property
    def has_audio(self) -> bool:
        """Not a column — lets MeetingRead expose whether audio exists
        without leaking the on-disk `audio_path` to the API.
        """
        return self.audio_path is not None

    @property
    def owner_name(self) -> str:
        """Not a column — lets MeetingRead show whose meeting this is, since
        a group member can now view another member's report."""
        return self.owner.full_name

    @property
    def api_key_name(self) -> str | None:
        """Not a column — lets MeetingRead/GroupMeetingRead show which
        integration (by its own admin-chosen label) is/was actually
        streaming this meeting, via the api_key relationship above. None
        for a meeting created and recorded through the browser."""
        return self.api_key.name if self.api_key else None


class Speaker(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    """A speaker identity, scoped to one meeting's own online clustering
    (Phase F/F-2) — `label` ("Speaker 2"/"Them 3") is always set as the
    anonymous fallback. `voice_identity_id` (Phase O) is set once this
    cluster is matched or newly resolved against the durable,
    cross-meeting VoiceIdentity library — when present, its
    display_name takes precedence over `label` for rendering.
    """

    __tablename__ = "speakers"

    owner_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    meeting_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("meetings.id", ondelete="CASCADE")
    )
    label: Mapped[str] = mapped_column(String(255), default="Unknown speaker")
    channel: Mapped[Channel] = mapped_column(
        pg_enum(Channel, "speaker_channel"), default=Channel.UNKNOWN
    )
    voice_identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("voice_identities.id", ondelete="SET NULL")
    )

    voice_identity: Mapped[VoiceIdentity | None] = relationship(lazy="joined")

    @property
    def display_label(self) -> str:
        """label, unless a resolved cross-meeting identity overrides it."""
        if self.voice_identity is not None and self.voice_identity.display_name:
            return self.voice_identity.display_name
        return self.label

    @property
    def linked_user_id(self) -> uuid.UUID | None:
        """Set only when this speaker's resolved identity is an enrolled
        account, not an anonymous recognized-by-name guest — lets the
        frontend render "Me" only for the viewer's own linked identity,
        the real name otherwise (see TranscriptSegmentRead)."""
        return self.voice_identity.linked_user_id if self.voice_identity else None


class TranscriptSegment(UUIDPrimaryKeyMixin, Base):
    __tablename__ = "transcript_segments"

    meeting_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    speaker_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("speakers.id", ondelete="SET NULL")
    )
    channel: Mapped[Channel] = mapped_column(
        pg_enum(Channel, "segment_channel"), default=Channel.UNKNOWN
    )
    start_ms: Mapped[int] = mapped_column(Integer)
    end_ms: Mapped[int] = mapped_column(Integer)
    text: Mapped[str] = mapped_column(Text)
    is_partial: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )

    speaker: Mapped[Speaker | None] = relationship(lazy="joined")

    @property
    def speaker_label(self) -> str | None:
        """Not a column — lets TranscriptSegmentRead expose the speaker's
        display label via the `speaker_id` relationship above. Prefers a
        resolved cross-meeting VoiceIdentity name (Phase O) over the
        anonymous per-meeting "Speaker N"/"Them N" fallback.
        """
        return self.speaker.display_label if self.speaker else None

    @property
    def linked_user_id(self) -> uuid.UUID | None:
        """Set only when this segment's resolved identity is an enrolled
        account — lets the frontend render "Me" for the viewer's own
        linked identity and the real name otherwise (Phase O)."""
        return self.speaker.linked_user_id if self.speaker else None


class CopilotInsight(UUIDPrimaryKeyMixin, Base):
    """One live-copilot cycle's suggestion/blockers/coach_score
    (app/services/copilot/live.py:run_cycle), persisted so MeetingDetail
    can show them next to the transcript after the call — action items
    from the same cycle already survive (ActionItem below); this was the
    one piece of that result that used to only ever reach the frontend
    over the WebSocket and vanish once the connection closed.

    No TimestampMixin — same reasoning as TranscriptSegment right above:
    an immutable snapshot of one cycle's result, never updated in place.
    """

    __tablename__ = "copilot_insights"

    meeting_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    # The end_ms of the most recent transcript segment this cycle actually
    # saw (all_segments[-1].end_ms in run_cycle) — anchors this insight to
    # the transcript's own clock, not session-elapsed wall time, so it
    # lines up with TranscriptSegment.start_ms/end_ms for display.
    at_ms: Mapped[int] = mapped_column(Integer)
    suggestion: Mapped[str | None] = mapped_column(Text)
    blockers: Mapped[list[str]] = mapped_column(ARRAY(String), default=list)
    # Persisted on every row, even one with no suggestion/blockers — the
    # system prompt requires this on every response (unlike suggestion),
    # so gating it on suggestion/blockers being non-empty would leave a
    # score-over-time view sparse for no reason.
    coach_score: Mapped[int | None] = mapped_column(Integer)
    # Closed enum in app/services/copilot/sentiment.py — stored as a
    # string so older free-text meetings.sentiment rows are unaffected.
    sentiment: Mapped[str | None] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class Note(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "notes"

    meeting_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    author_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE")
    )
    body: Mapped[str] = mapped_column(Text)


class ActionItem(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "action_items"

    meeting_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    text: Mapped[str] = mapped_column(Text)
    status: Mapped[ActionItemStatus] = mapped_column(
        pg_enum(ActionItemStatus, "action_item_status"), default=ActionItemStatus.OPEN
    )
    source: Mapped[ActionItemSource] = mapped_column(
        pg_enum(ActionItemSource, "action_item_source"), default=ActionItemSource.LIVE
    )
