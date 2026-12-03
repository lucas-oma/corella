"""openrouter LLM provider: add 'openrouter' to the LLMProvider-bound enums

Revision ID: 0028
Revises: 0027
Create Date: 2026-12-03

Three Postgres enums are bound to LLMProvider: provider_credential_provider,
user_preferred_llm_provider and call_profile_llm_provider.
llm_usage_events.provider is already a plain string (0013) and needs nothing.
ADD VALUE runs in the migration's transaction, the same as 0013; the new value
isn't used within that transaction.
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0028"
down_revision: str | None = "0027"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None

_ENUMS = ("provider_credential_provider", "user_preferred_llm_provider", "call_profile_llm_provider")


def upgrade() -> None:
    for enum_name in _ENUMS:
        op.execute(sa.text(f"ALTER TYPE {enum_name} ADD VALUE IF NOT EXISTS 'openrouter'"))


def downgrade() -> None:
    # Postgres has no DROP VALUE, so 'openrouter' stays defined. Remove every
    # row that uses it instead, so the downgraded code (whose LLMProvider has
    # no OPENROUTER) never reads a value it can't map.
    op.execute(sa.text("DELETE FROM provider_credentials WHERE provider = 'openrouter'"))
    op.execute(
        sa.text(
            "UPDATE users SET preferred_llm_provider = NULL, preferred_llm_model = NULL "
            "WHERE preferred_llm_provider = 'openrouter'"
        )
    )
    op.execute(sa.text("UPDATE call_profiles SET llm_provider = 'anthropic' WHERE llm_provider = 'openrouter'"))
