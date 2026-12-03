import httpx

from app.services.llm.base import LLMError, LLMMessage, LLMResponse

API_URL = "https://openrouter.ai/api/v1/chat/completions"

# Reasoning settings, tried in order. The live copilot asks for at most ~260
# output tokens, and reasoning tokens count against that budget. Verified live
# (Dec 2026, 260-token copilot prompt):
# - deepseek/deepseek-v4.1-flash only answers with effort "none". Every other
#   setting (minimal, low, reasoning max_tokens=1) spent all 260 tokens on
#   reasoning and returned no text.
# - google/gemini-3.6-flash and anthropic/claude-sonnet-5.5 reject "none" with
#   400 "Reasoning is mandatory", but answer normally at "minimal".
# "low" is the last resort for models that take neither (OpenRouter documents
# some that accept only low/medium/high).
_REASONING_LADDER: list[dict] = [
    {"effort": "none"},
    {"effort": "minimal", "exclude": True},
    {"effort": "low", "exclude": True},
]

# model id -> index into _REASONING_LADDER that last worked, so a model with
# mandatory reasoning doesn't pay a rejected round trip on every copilot cycle.
# Per process, never persisted: a restart just re-learns it on the first call.
_working_rung: dict[str, int] = {}


def _reasoning_rejected(response: httpx.Response) -> bool:
    """A 400 about the reasoning setting itself (mandatory, or that effort
    level unsupported), as opposed to any other bad request."""
    if response.status_code != 400:
        return False
    message = _error_message(response).lower()
    return "reasoning" in message or "effort" in message


def _error_message(response: httpx.Response) -> str:
    """Just OpenRouter's human-readable error message. The raw body also
    carries the account's OpenRouter user_id, which must not end up in
    report_error (shown in the UI) or in logs."""
    try:
        error = response.json().get("error")
    except ValueError:
        return response.text[:500]
    if isinstance(error, dict) and error.get("message"):
        return str(error["message"])[:500]
    return response.text[:500] if error is None else str(error)[:500]


async def _post(client: httpx.AsyncClient, api_key: str, payload: dict) -> httpx.Response:
    try:
        return await client.post(
            API_URL,
            headers={
                "Authorization": f"Bearer {api_key}",
                # App attribution on OpenRouter's dashboard — the app name
                # only, never anything about the user or the meeting.
                "X-Title": "Corella",
            },
            json=payload,
        )
    except httpx.RequestError as e:
        raise LLMError(f"OpenRouter connection error: {e}") from e


def _cost(data: dict, usage: dict) -> float | None:
    """OpenRouter reports what the call was actually billed (`usage.cost`,
    some responses put it top-level) — exact for any of its hundreds of
    models, unlike the static table in pricing.py."""
    raw = usage.get("cost", data.get("cost"))
    return float(raw) if isinstance(raw, int | float) else None


async def complete(
    model: str, messages: list[LLMMessage], api_key: str | None, max_tokens: int
) -> LLMResponse:
    """OpenRouter's OpenAI-compatible Chat Completions endpoint, hand-rolled
    over httpx like openai.py. `model` is an OpenRouter id in `vendor/model`
    form, e.g. `google/gemini-3.6-flash` or `deepseek/deepseek-v4.1-flash`.
    """
    if not api_key:
        raise LLMError("No OpenRouter API key configured")

    payload = {
        "model": model,
        "messages": [{"role": m.role, "content": m.content} for m in messages],
        "max_tokens": max_tokens,
    }

    async with httpx.AsyncClient(timeout=30.0) as client:
        rung = _working_rung.get(model, 0)
        while True:
            response = await _post(client, api_key, {**payload, "reasoning": _REASONING_LADDER[rung]})
            if _reasoning_rejected(response) and rung + 1 < len(_REASONING_LADDER):
                rung += 1
                continue
            break
        if response.status_code < 400:
            _working_rung[model] = rung

    if response.status_code == 401:
        raise LLMError("OpenRouter authentication failed")
    if response.status_code == 402:
        raise LLMError("OpenRouter: insufficient credits")
    if response.status_code == 429:
        raise LLMError("OpenRouter rate limited")
    if response.status_code >= 400:
        raise LLMError(f"OpenRouter API error ({response.status_code}): {_error_message(response)}")

    try:
        data = response.json()
        choice = data["choices"][0]
        text = (choice["message"].get("content") or "").strip()
    except (KeyError, IndexError, TypeError, ValueError) as e:
        raise LLMError(f"Unexpected OpenRouter response shape: {e}") from e

    # OpenRouter can return 200 with an error object instead of choices
    # content (e.g. the upstream provider failed mid-request).
    if not text:
        if choice.get("finish_reason") == "length":
            raise LLMError("OpenRouter: the model used its whole token budget before answering")
        error = data.get("error") or choice.get("error")
        if error:
            detail = error.get("message") if isinstance(error, dict) else error
            raise LLMError(f"OpenRouter upstream error: {str(detail)[:500]}")
        raise LLMError("OpenRouter returned an empty response")

    usage = data.get("usage") or {}
    return LLMResponse(
        text=text,
        input_tokens=usage.get("prompt_tokens"),
        output_tokens=usage.get("completion_tokens"),
        cost_usd=_cost(data, usage),
    )
