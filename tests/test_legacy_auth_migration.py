"""Regression tests for the legacy authentication table migration."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

MIGRATION_PATH = (
    Path(__file__).resolve().parents[1]
    / "alembic"
    / "versions"
    / "e8b7c1d4a902_retire_legacy_auth_tables.py"
)
SPEC = importlib.util.spec_from_file_location("retire_legacy_auth", MIGRATION_PATH)
assert SPEC is not None and SPEC.loader is not None
migration = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(migration)


@pytest.fixture
def database(monkeypatch):
    engine = sa.create_engine("sqlite://")
    connection = engine.connect()
    context = MigrationContext.configure(connection)
    operations = Operations(context)
    monkeypatch.setattr(migration, "op", operations)
    yield connection
    connection.close()
    engine.dispose()


def create_legacy_schema(connection):
    connection.exec_driver_sql(
        "CREATE TABLE users (id VARCHAR PRIMARY KEY, email VARCHAR NOT NULL, "
        "name VARCHAR NOT NULL, hashed_password VARCHAR NOT NULL, "
        "created_at DATETIME, updated_at DATETIME)"
    )
    connection.exec_driver_sql(
        "CREATE UNIQUE INDEX ix_users_email ON users (email)"
    )
    connection.exec_driver_sql(
        "CREATE TABLE conversations (id VARCHAR PRIMARY KEY, user_id VARCHAR "
        "NOT NULL REFERENCES users(id), title VARCHAR, created_at DATETIME, "
        "updated_at DATETIME)"
    )
    connection.exec_driver_sql(
        "CREATE INDEX ix_conversations_user_id ON conversations (user_id)"
    )
    connection.exec_driver_sql(
        "CREATE TABLE messages (id VARCHAR PRIMARY KEY, conversation_id VARCHAR "
        "NOT NULL REFERENCES conversations(id), role VARCHAR NOT NULL, "
        "content TEXT NOT NULL, sources JSON, execution_id VARCHAR REFERENCES "
        "executions(id), created_at DATETIME)"
    )
    connection.exec_driver_sql(
        "CREATE INDEX ix_messages_conversation_id ON messages (conversation_id)"
    )


def create_current_schema(connection):
    connection.exec_driver_sql(
        "CREATE TABLE executions (id VARCHAR PRIMARY KEY, question TEXT NOT NULL)"
    )
    connection.exec_driver_sql(
        "CREATE TABLE quota_usage (provider VARCHAR PRIMARY KEY, count INTEGER)"
    )


def test_upgrade_downgrade_preserves_current_schema_and_data(database):
    create_legacy_schema(database)
    create_current_schema(database)
    database.exec_driver_sql(
        "INSERT INTO executions (id, question) VALUES ('run-1', 'keep me')"
    )
    database.exec_driver_sql(
        "INSERT INTO quota_usage (provider, count) VALUES ('provider-a', 7)"
    )

    migration.upgrade()

    inspector = sa.inspect(database)
    assert not {"users", "conversations", "messages"} & set(inspector.get_table_names())
    assert {"executions", "quota_usage"} <= set(inspector.get_table_names())
    assert database.exec_driver_sql(
        "SELECT question FROM executions WHERE id='run-1'"
    ).scalar_one() == "keep me"
    assert database.exec_driver_sql(
        "SELECT count FROM quota_usage WHERE provider='provider-a'"
    ).scalar_one() == 7

    migration.downgrade()

    inspector = sa.inspect(database)
    assert {"users", "conversations", "messages"} <= set(inspector.get_table_names())
    assert database.exec_driver_sql("SELECT COUNT(*) FROM users").scalar_one() == 0


def test_upgrade_refuses_to_drop_legacy_data(database):
    create_legacy_schema(database)
    database.exec_driver_sql(
        "INSERT INTO users (id, email, name, hashed_password) "
        "VALUES ('u1', 'u@example.test', 'User', 'hash')"
    )

    with pytest.raises(RuntimeError, match="contain data"):
        migration.upgrade()

    assert "users" in sa.inspect(database).get_table_names()


def test_upgrade_refuses_external_foreign_key_dependencies(database):
    create_legacy_schema(database)
    database.exec_driver_sql(
        "CREATE TABLE external_references (id INTEGER PRIMARY KEY, "
        "user_id VARCHAR REFERENCES users(id))"
    )

    with pytest.raises(RuntimeError, match="still reference them"):
        migration.upgrade()

    assert "users" in sa.inspect(database).get_table_names()


def test_upgrade_is_safe_when_legacy_tables_are_absent(database):
    create_current_schema(database)

    migration.upgrade()

    assert {"executions", "quota_usage"} <= set(
        sa.inspect(database).get_table_names()
    )
