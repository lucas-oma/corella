"""app/services/llm/openrouter.py against a stubbed transport (no network,
no real key). Each test hands the client a handler that sees the exact
request the client built and returns a canned OpenRouter response."""

import json

import httpx
import pytest

from app.services.llm import openrouter
from app.services.llm.base import LLMError, LLMMessage

_MESSAGES = [LLMMessage(role="system", content="Be brief."), LLMMessage(role="user", content="Hola")]


def _ok(text="{\"ok\": true}", *, finish_reason="stop", usage=None):
    return httpx.Response(
        200,
        json={
            "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": finish_reason}],
            "usage": usage if usage is not None else {"prompt_tokens": 12, "completion_tokens": 5, "cost": 0.00042},
        },
    )


@pytest.fixture(autouse=True)
def _fresh_reasoning_cache():
    openrouter._working_rung.clear()
    yield
    openrouter._working_rung.clear()


@pytest.fixture
def stub(monkeypatch):
    """stub(handler) routes the client's httpx calls to handler; returns the
    list of request bodies it received."""
    seen: list[dict] = []
    real_client = httpx.AsyncClient

    def _install(handler):
        def _transport(request: httpx.Request) -> httpx.Response:
            seen.append({"url": str(request.url), "headers": dict(request.headers), "body": json.loads(request.content)})
            return handler(request, len(seen))

        monkeypatch.setattr(
            openrouter.httpx,
            "AsyncClient",
            lambda **kw: real_client(transport=httpx.MockTransport(_transport), **kw),
        )
        return seen

    return _install


@pytest.mark.asyncio
async def test_success_parses_text_tokens_and_reported_cost(stub):
    seen = stub(lambda req, n: _ok())

    res = await openrouter.complete("google/gemini-3.6-flash", _MESSAGES, "sk-or-test", 260)

    assert res.text == '{"ok": true}'
    assert (res.input_tokens, res.output_tokens) == (12, 5)
    assert res.cost_usd == pytest.approx(0.00042)
    req = seen[0]
    assert req["url"] == openrouter.API_URL
    assert req["headers"]["authorization"] == "Bearer sk-or-test"
    assert req["headers"]["x-title"] == "Corella"
    assert req["body"]["model"] == "google/gemini-3.6-flash"
    assert req["body"]["max_tokens"] == 260
    assert req["body"]["reasoning"] == {"effort": "none"}
    assert [m["role"] for m in req["body"]["messages"]] == ["system", "user"]


@pytest.mark.asyncio
async def test_missing_cost_is_none_not_zero(stub):
    stub(lambda req, n: _ok(usage={"prompt_tokens": 1, "completion_tokens": 1}))
    res = await openrouter.complete("x/y", _MESSAGES, "k", 50)
    assert res.cost_usd is None


_MANDATORY = {"error": {"message": "Reasoning is mandatory for this endpoint and cannot be disabled.", "code": 400}}


@pytest.mark.asyncio
async def test_mandatory_reasoning_falls_back_to_minimal_and_remembers_it(stub):
    """The live behaviour of google/gemini-3.6-flash: 'none' is rejected,
    'minimal' works. The second call goes straight to 'minimal'."""

    def handler(req, n):
        body = json.loads(req.content)
        if body["reasoning"] == {"effort": "none"}:
            return httpx.Response(400, json=_MANDATORY)
        return _ok()

    seen = stub(handler)
    await openrouter.complete("vendor/thinker", _MESSAGES, "k", 260)
    assert [r["body"]["reasoning"] for r in seen] == [{"effort": "none"}, {"effort": "minimal", "exclude": True}]

    await openrouter.complete("vendor/thinker", _MESSAGES, "k", 260)
    assert len(seen) == 3
    assert seen[2]["body"]["reasoning"] == {"effort": "minimal", "exclude": True}


@pytest.mark.asyncio
async def test_ladder_reaches_low_when_minimal_is_unsupported(stub):
    def handler(req, n):
        effort = json.loads(req.content)["reasoning"]["effort"]
        if effort == "none":
            return httpx.Response(400, json=_MANDATORY)
        if effort == "minimal":
            return httpx.Response(400, json={"error": {"message": "Unsupported reasoning effort: minimal"}})
        return _ok()

    seen = stub(handler)
    res = await openrouter.complete("vendor/argon", _MESSAGES, "k", 260)
    assert res.text
    assert [r["body"]["reasoning"]["effort"] for r in seen] == ["none", "minimal", "low"]


@pytest.mark.asyncio
async def test_ladder_gives_up_after_last_rung(stub):
    seen = stub(lambda req, n: httpx.Response(400, json=_MANDATORY))
    with pytest.raises(LLMError, match="mandatory"):
        await openrouter.complete("vendor/stubborn", _MESSAGES, "k", 260)
    assert len(seen) == 3


@pytest.mark.asyncio
async def test_error_message_drops_openrouter_user_id(stub):
    """Live OpenRouter errors include the account's user_id. It must not
    reach report_error (shown in the UI) or logs."""
    stub(
        lambda req, n: httpx.Response(
            400,
            json={"error": {"message": "nope/nope is not a valid model ID", "code": 400}, "user_id": "user_SECRET123"},
        )
    )
    with pytest.raises(LLMError) as exc:
        await openrouter.complete("nope/nope", _MESSAGES, "k", 50)
    assert "is not a valid model ID" in str(exc.value)
    assert "user_SECRET123" not in str(exc.value)


@pytest.mark.asyncio
async def test_other_400_is_not_retried(stub):
    seen = stub(lambda req, n: httpx.Response(400, json={"error": {"message": "bad model id"}}))
    with pytest.raises(LLMError, match="400"):
        await openrouter.complete("nope/nope", _MESSAGES, "k", 50)
    assert len(seen) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "message"),
    [(401, "authentication failed"), (402, "insufficient credits"), (429, "rate limited")],
)
async def test_error_statuses_map_to_clear_messages(stub, status, message):
    stub(lambda req, n: httpx.Response(status, json={"error": {"message": "x"}}))
    with pytest.raises(LLMError, match=message):
        await openrouter.complete("x/y", _MESSAGES, "k", 50)


@pytest.mark.asyncio
async def test_empty_content_at_token_limit_raises(stub):
    stub(lambda req, n: _ok(text="", finish_reason="length"))
    with pytest.raises(LLMError, match="whole token budget"):
        await openrouter.complete("x/y", _MESSAGES, "k", 50)


@pytest.mark.asyncio
async def test_200_with_upstream_error_raises(stub):
    stub(
        lambda req, n: httpx.Response(
            200,
            json={"choices": [{"message": {"content": ""}, "finish_reason": "error", "error": {"message": "upstream down"}}]},
        )
    )
    with pytest.raises(LLMError, match="upstream down"):
        await openrouter.complete("x/y", _MESSAGES, "k", 50)


@pytest.mark.asyncio
async def test_missing_key_raises_without_a_request(stub):
    seen = stub(lambda req, n: _ok())
    with pytest.raises(LLMError, match="No OpenRouter API key"):
        await openrouter.complete("x/y", _MESSAGES, None, 50)
    assert seen == []
