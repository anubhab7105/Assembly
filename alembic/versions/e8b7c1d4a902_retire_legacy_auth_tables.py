"""retire legacy authentication and conversation tables

Revision ID: e8b7c1d4a902
Revises: c41a9e2f7b3d
Create Date: 2026-12-03

The current app has no account/conversation/message model.  The original
baseline is historical and remains untouched.  This migration is deliberately
fail-closed: it removes legacy tables only when they contain no rows and no
remaining foreign-key dependencies.  It does not discard historical data.
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "e8b7c1d4a902"
down_revision: str | None = "c41a9e2f7b3d"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

LEGACY_TABLES = ("messages", "conversations", "users")


def _inspector() -> sa.Inspector:
    return sa.inspect(op.get_bind())


def _existing_legacy_tables(inspector: sa.Inspector) -> list[str]:
    existing = set(inspector.get_table_names())
    return [table for table in LEGACY_TABLES if table in existing]


def _assert_legacy_tables_empty(inspector: sa.Inspector, tables: list[str]) -> None:
    connection = op.get_bind()
    populated = []
    for table in tables:
        count = connection.execute(
            sa.text(f'SELECT COUNT(*) FROM "{table}"')
        ).scalar_one()
        if count:
            populated.append(f"{table} ({count} rows)")

    if populated:
        names = ", ".join(populated)
        raise RuntimeError(
            "Refusing to remove legacy authentication tables because they "
            f"contain data: {names}. Export/back up the data and obtain "
            "maintainer approval before retrying this migration."
        )


def _assert_no_external_foreign_keys(
    inspector: sa.Inspector, tables: list[str]
) -> None:
    legacy = set(tables)
    dependencies = []
    for table in inspector.get_table_names():
        if table in legacy:
            continue
        for foreign_key in inspector.get_foreign_keys(table):
            if foreign_key.get("referred_table") in legacy:
                dependencies.append(
                    f"{table}.{','.join(foreign_key.get('constrained_columns') or [])}"
                    f" -> {foreign_key['referred_table']}"
                )

    if dependencies:
        raise RuntimeError(
            "Refusing to remove legacy authentication tables because other "
            "tables still reference them: "
            + "; ".join(dependencies)
            + ". Resolve the dependency in a separately reviewed migration."
        )


def upgrade() -> None:
    inspector = _inspector()
    tables = _existing_legacy_tables(inspector)
    if not tables:
        return

    _assert_legacy_tables_empty(inspector, tables)
    _assert_no_external_foreign_keys(inspector, tables)

    # Drop only indexes/tables owned by the legacy schema.  Drop children
    # before parents to satisfy SQLite and databases enforcing foreign keys.
    indexes = {
        "messages": ("ix_messages_conversation_id",),
        "conversations": ("ix_conversations_user_id",),
        "users": ("ix_users_email",),
    }
    for table in tables:
        existing_indexes = {item["name"] for item in inspector.get_indexes(table)}
        for index in indexes.get(table, ()):
            if index in existing_indexes:
                op.drop_index(index, table_name=table)

    for table in tables:
        op.drop_table(table)


def downgrade() -> None:
    # The upgrade permits dropping these tables only when empty.  Recreate
    # their historical empty schema; no user data is fabricated or restored.
    inspector = _inspector()
    existing = set(inspector.get_table_names())

    if "users" not in existing:
        op.create_table(
            "users",
            sa.Column("id", sa.String(), nullable=False),
            sa.Column("email", sa.String(), nullable=False),
            sa.Column("name", sa.String(), nullable=False),
            sa.Column("hashed_password", sa.String(), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_users_email", "users", ["email"], unique=True)

    if "conversations" not in existing:
        op.create_table(
            "conversations",
            sa.Column("id", sa.String(), nullable=False),
            sa.Column("user_id", sa.String(), nullable=False),
            sa.Column("title", sa.String(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["user_id"], ["users.id"]),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index(
            "ix_conversations_user_id",
            "conversations",
            ["user_id"],
            unique=False,
        )

    if "messages" not in existing:
        op.create_table(
            "messages",
            sa.Column("id", sa.String(), nullable=False),
            sa.Column("conversation_id", sa.String(), nullable=False),
            sa.Column("role", sa.String(), nullable=False),
            sa.Column("content", sa.Text(), nullable=False),
            sa.Column("sources", sa.JSON(), nullable=True),
            sa.Column("execution_id", sa.String(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["conversation_id"], ["conversations.id"]),
            sa.ForeignKeyConstraint(["execution_id"], ["executions.id"]),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index(
            "ix_messages_conversation_id",
            "messages",
            ["conversation_id"],
            unique=False,
        )
