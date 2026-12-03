"""meetings.report_error + first-report post-call recovery.

The LLM call is the only thing stubbed (no real provider, no credits to
spend); everything else — the DB, the report route, generate_report's
persistence — runs for real against the test Postgres.
"""

from uuid import uuid4

import pytest

import app.api.meetings as meetings_api
import app.services.copilot.report as report_service
from app.models.call_type import CallType
from app.models.meeting import Meeting, TranscriptSegment
from app.models.provider_credential import LLMProvider
from app.services.copilot.report import ReportError, generate_report
from app.services.llm.base import LLMError, LLMResponse
from app.services.llm.resolve import ResolvedProvider

_PROVIDER = ResolvedProvider(
    provider=LLMProvider.OPENAI, model="gpt-4o-mini", api_key="sk-test", base_url=None
)
_GOOD_JSON = '{"title": "Recovered call", "summary": "It worked.", "key_topics": [], "action_items": []}'


async def _meeting_with_transcript(db, make_user, *, summary=None) -> Meeting:
    user = await make_user()
    call_type = CallType(
        organization_id=user.active_organization_id,
        name="Report error test",
        slug=f"report-error-{uuid4()}",
    )
    db.add(call_type)
    await db.commit()
    meeting = Meeting(
        owner_id=user.id,
        organization_id=user.active_organization_id,
        title="Call",
        call_type_id=call_type.id,
        summary=summary,
    )
    db.add(meeting)
    await db.commit()
    db.add(TranscriptSegment(meeting_id=meeting.id, start_ms=0, end_ms=1000, text="Hola, ¿cómo estás?"))
    await db.commit()
    return await db.get(Meeting, meeting.id, populate_existing=True)


def _stub_llm(monkeypatch, *, text=None, error=None):
    async def _complete(*args, **kwargs):
        if error is not None:
            raise LLMError(error)
        return LLMResponse(text=text, input_tokens=10, output_tokens=10)

    monkeypatch.setattr(report_service, "complete", _complete)


@pytest.mark.asyncio
async def test_llm_failure_is_persisted(db, make_user, monkeypatch):
    meeting = await _meeting_with_transcript(db, make_user)
    _stub_llm(monkeypatch, error="insufficient credits")

    with pytest.raises(ReportError):
        await generate_report(db, meeting, _PROVIDER)

    fresh = await db.get(Meeting, meeting.id, populate_existing=True)
    assert fresh.report_error is not None
    assert "insufficient credits" in fresh.report_error
    assert fresh.summary is None


@pytest.mark.asyncio
async def test_success_clears_previous_error(db, make_user, monkeypatch):
    meeting = await _meeting_with_transcript(db, make_user)
    meeting.report_error = "Report generation failed: insufficient credits"
    await db.commit()
    _stub_llm(monkeypatch, text=_GOOD_JSON)

    await generate_report(db, meeting, _PROVIDER)

    fresh = await db.get(Meeting, meeting.id, populate_existing=True)
    assert fresh.report_error is None
    assert fresh.summary == "It worked."


@pytest.mark.asyncio
async def test_manual_first_report_fires_post_call(db, make_user, auth_headers, app_client, monkeypatch):
    meeting = await _meeting_with_transcript(db, make_user)
    owner = meeting.owner
    _stub_llm(monkeypatch, text=_GOOD_JSON)
    monkeypatch.setattr(meetings_api, "resolve_provider", _async_return(_PROVIDER))
    fired: list = []
    monkeypatch.setattr(meetings_api, "fire_post_call", _record(fired))

    res = await app_client.post(f"/api/meetings/{meeting.id}/report", headers=auth_headers(owner))

    assert res.status_code == 200, res.text
    assert fired == [meeting.id]


@pytest.mark.asyncio
async def test_manual_regenerate_does_not_fire_post_call(
    db, make_user, auth_headers, app_client, monkeypatch
):
    meeting = await _meeting_with_transcript(db, make_user, summary="Existing report.")
    owner = meeting.owner
    _stub_llm(monkeypatch, text=_GOOD_JSON)
    monkeypatch.setattr(meetings_api, "resolve_provider", _async_return(_PROVIDER))
    fired: list = []
    monkeypatch.setattr(meetings_api, "fire_post_call", _record(fired))

    res = await app_client.post(f"/api/meetings/{meeting.id}/report", headers=auth_headers(owner))

    assert res.status_code == 200, res.text
    assert fired == []


@pytest.mark.asyncio
async def test_manual_failure_returns_422_and_persists(db, make_user, auth_headers, app_client, monkeypatch):
    meeting = await _meeting_with_transcript(db, make_user)
    owner = meeting.owner
    _stub_llm(monkeypatch, error="insufficient credits")
    monkeypatch.setattr(meetings_api, "resolve_provider", _async_return(_PROVIDER))
    fired: list = []
    monkeypatch.setattr(meetings_api, "fire_post_call", _record(fired))

    res = await app_client.post(f"/api/meetings/{meeting.id}/report", headers=auth_headers(owner))
    assert res.status_code == 422
    assert fired == []

    detail = await app_client.get(f"/api/meetings/{meeting.id}", headers=auth_headers(owner))
    assert "insufficient credits" in detail.json()["report_error"]


def _async_return(value):
    async def _fn(*args, **kwargs):
        return value

    return _fn


def _record(sink: list):
    async def _fn(db, meeting, report):
        sink.append(meeting.id)

    return _fn
