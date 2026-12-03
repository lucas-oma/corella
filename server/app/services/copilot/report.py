from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.cost import UsageKind
from app.models.meeting import ActionItem, ActionItemSource, CaptureMode, Meeting, TranscriptSegment
from app.services.copilot.action_items import list_report_action_items, replace_report_action_items
from app.services.copilot.cost import add_meeting_cost
from app.services.copilot.json_parse import as_str_list, parse_json_response
from app.services.copilot.sentiment import SENTIMENT_CHOICES, parse_sentiment
from app.services.copilot.talk_ratio import talk_ratio
from app.services.llm.base import LLMError, LLMMessage, complete
from app.services.llm.pricing import estimate_cost_usd
from app.services.llm.resolve import ResolvedProvider
from app.services.transcript_format import format_transcript, speaker_share

_SYSTEM_PROMPT = f"""You are summarizing a completed call transcript. Respond with ONLY a single JSON object, no other text, in exactly this shape:

{{
  "title": "<a short, specific title for this call, 3-8 words>",
  "summary": "<a few sentences summarizing what was discussed and any conclusions reached>",
  "key_topics": ["<a distinct topic or theme discussed, 2-5 items>"],
  "sentiment": "<exactly one of {SENTIMENT_CHOICES} — overall tone, not how well the call went>",
  "notable_quotes": ["<a directly-quoted, noteworthy line from the transcript, verbatim, 0-4 items>"],
  "coach_score": <integer 0-100 rating how well this call went for Me overall, considering engagement and whether Them's questions or concerns were addressed>,
  "action_items": ["<a distinct, concrete next step — 3-8 items, merge paraphrases of the same task, only real commitments not a restated project plan, or [] if none>"]
}}

sentiment must be one of those eight words exactly."""


class ReportError(Exception):
    """Raised when a report can't be generated — no transcript yet, or the
    LLM call/parse failed. Callers surface .args[0] as the error detail."""


@dataclass
class ReportResult:
    title: str
    summary: str
    key_topics: list[str]
    sentiment: str | None
    notable_quotes: list[str]
    coach_score: int | None
    estimated_cost_usd: float | None
    action_items: list[ActionItem]  # report digest only (source=report), after replace
    talk_ratio: dict[str, int] | None  # None unless meeting_tab with them audio
    speaker_share: list[dict[str, str | int]] | None


async def generate_report(db: AsyncSession, meeting: Meeting, provider: ResolvedProvider) -> ReportResult:
    """Generates and persists the report. On ReportError, records the
    reason on meeting.report_error (committed) before re-raising, so both
    the automatic worker path and the manual route leave a visible failure
    behind; a successful run clears it. No pending changes exist at any
    ReportError point (the cost ledger is already committed), so committing
    here only writes the error.
    """
    try:
        return await _generate_report(db, meeting, provider)
    except ReportError as e:
        meeting.report_error = str(e)[:2000]
        await db.commit()
        raise


async def _generate_report(db: AsyncSession, meeting: Meeting, provider: ResolvedProvider) -> ReportResult:
    segments = list(
        await db.scalars(
            select(TranscriptSegment)
            .where(TranscriptSegment.meeting_id == meeting.id)
            .order_by(TranscriptSegment.start_ms)
        )
    )
    if not segments:
        raise ReportError("This meeting has no transcript yet")

    capture_mode = meeting.capture_mode or CaptureMode.OPEN_MIC
    transcript_text = format_transcript(
        segments, owner_id=meeting.owner_id, capture_mode=capture_mode
    )
    ratio = talk_ratio(segments)
    # Me/Them talk ratio is only honest when a second audio pipe existed.
    # Open-mic / upload is all one channel — 100% Me would be a lie.
    has_channel_data = capture_mode == CaptureMode.MEETING_TAB and ratio["them"] > 0
    share = speaker_share(segments, owner_id=meeting.owner_id, capture_mode=capture_mode)

    live_items = list(
        await db.scalars(
            select(ActionItem.text).where(
                ActionItem.meeting_id == meeting.id, ActionItem.source == ActionItemSource.LIVE
            )
        )
    )

    user_content = f"Full transcript:\n{transcript_text}"
    if share:
        user_content += "\n\nTalk share — " + ", ".join(f"{row['label']}: {row['pct']}%" for row in share)
    if has_channel_data:
        user_content += f"\n\nTalk ratio — Me: {ratio['me']}%, Them: {ratio['them']}%"
    if live_items:
        user_content += (
            "\n\nAction items captured live during the call — deduplicate and summarize "
            "these into the action_items array; do not repeat paraphrases:\n"
            + "\n".join(f"- {text}" for text in live_items)
        )

    # meeting.call_type is a lazy="joined" relationship (app/models/meeting.py)
    # — admin-managed now (app/models/call_type.py), not a hardcoded dict.
    # None (no type, or a type whose row was later deleted) or blank
    # guidance both mean "no extra steering," same graceful fallback the
    # old dict.get() already had for an unmapped enum value.
    system_prompt = _SYSTEM_PROMPT
    guidance = meeting.call_type.report_guidance if meeting.call_type else None
    if guidance:
        system_prompt += f"\n\n{guidance}"

    messages = [
        LLMMessage(role="system", content=system_prompt),
        LLMMessage(role="user", content=user_content),
    ]

    try:
        response = await complete(
            provider.provider,
            provider.model,
            messages,
            provider.api_key,
            provider.base_url,
            max_tokens=2048,
        )
    except LLMError as e:
        raise ReportError(f"Report generation failed: {e}") from e

    # The call itself cost money regardless of whether the JSON below parses
    # cleanly, so track and commit it before parsing can fail. Logged even
    # when cost is None (unpriced model) — add_meeting_cost still records
    # the ledger row, just skips the meeting's running-total bump.
    cost = estimate_cost_usd(
        provider.provider, provider.model, response.input_tokens, response.output_tokens
    )
    await add_meeting_cost(
        db,
        meeting.id,
        meeting.owner_id,
        provider.provider,
        provider.model,
        response.input_tokens,
        response.output_tokens,
        cost,
        UsageKind.REPORT,
    )
    await db.commit()

    try:
        parsed = parse_json_response(response.text)
    except ValueError as e:
        raise ReportError(f"Report generation failed: {e}") from e

    summary = str(parsed.get("summary") or "").strip()
    if not summary:
        raise ReportError("The model returned an empty summary")

    title = str(parsed.get("title") or "").strip() or meeting.title
    key_topics = as_str_list(parsed.get("key_topics"))
    sentiment = parse_sentiment(parsed.get("sentiment"))
    notable_quotes = as_str_list(parsed.get("notable_quotes"))
    raw_score = parsed.get("coach_score")
    coach_score = int(raw_score) if isinstance(raw_score, int | float) else None

    await replace_report_action_items(db, meeting.id, as_str_list(parsed.get("action_items")))

    meeting.title = title
    meeting.summary = summary
    meeting.key_topics = key_topics
    meeting.sentiment = sentiment
    meeting.notable_quotes = notable_quotes
    meeting.coach_score = coach_score
    meeting.report_error = None
    await db.commit()
    # add_meeting_cost above updated estimated_cost_usd via a raw UPDATE,
    # which bypasses this in-memory object — refresh to pick up the true
    # post-increment total for the response.
    await db.refresh(meeting, ["estimated_cost_usd"])

    digest = await list_report_action_items(db, meeting.id)

    return ReportResult(
        title=title,
        summary=summary,
        key_topics=key_topics,
        sentiment=sentiment,
        notable_quotes=notable_quotes,
        coach_score=coach_score,
        estimated_cost_usd=meeting.estimated_cost_usd,
        action_items=digest,
        talk_ratio=ratio if has_channel_data else None,
        speaker_share=share,
    )
