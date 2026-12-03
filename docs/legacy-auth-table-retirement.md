# ALEMBIC-01 — Legacy authentication table retirement

## Repository evidence (reviewed 2026-12-03)

The current application no longer implements accounts or server-side
conversation/message storage:

- `src/database/models.py` defines execution, agent, event, source, and
  quota models; it does not define `User`, `Conversation`, or `Message`.
- `src/database/base.py` documents the database as desktop/dev local storage.
  Web mode is stateless and does not create a database engine.
- `alembic/env.py` explicitly rejects Alembic in web mode.
- `docs/decisions.md` records the 2026-10-09 stateless-web decision, including
  removal of authentication endpoints, conversation endpoints, and the
  `User/Conversation/Message` tables.
- The baseline migration `db244319c60b` still creates `users`,
  `conversations`, and `messages`. It also gives `executions` foreign keys
  to `users` and `conversations`, which no longer exist in the current
  SQLAlchemy model.
- `c41a9e2f7b3d` is the current head before this change and alters only
  `quota_usage`.

The repository search covered model declarations, API imports/routes,
migration files, bootstrap, tests, and documentation. The current code search
found no runtime use of the legacy tables; historical migration and decision
documentation are the intentional remaining references.

## Deployment and data-safety limits

This repository is public and documents a local-first launcher. The repository
does not provide an inventory of user-managed SQLite files, their contents,
backup state, or whether an older checkout has been upgraded. Issue #118 had
no maintainer comments confirming that all supported environments were
checked. Therefore this change does **not** claim that every deployed or
user-managed database has been inspected.

The new migration fails closed when any legacy table contains rows or when a
non-legacy table still references one of them. Operators must back up the
SQLite database before running migrations and review/export legacy data first.
No backup is made automatically because Alembic cannot safely choose a
backup location or retention policy for each user's local database.

## Migration behavior

- The historical baseline is unchanged.
- The forward migration drops only `messages`, `conversations`, and
  `users`, in child-to-parent order.
- It refuses to drop any of those tables if one contains data.
- It refuses to drop them if any other table has a foreign key to them.
- Current `executions`, `agent_runs`, `execution_events`, `quota_usage`,
  and unrelated tables are not dropped or rebuilt.
- Downgrade recreates the historical empty legacy table structures. It cannot
  restore data; the upgrade is allowed only when these tables are empty.

## Supported deployment considerations

- The documented local launcher applies Alembic migrations to the local
  development database. Back up that database before upgrading.
- Web mode has no database and rejects Alembic.
- The Tauri desktop application is documented as experimental and not an
  independently supported release. Any extant user-managed SQLite database
  must be backed up and inspected before applying this migration.

## Validation status

The migration includes focused tests for empty-schema upgrade/downgrade,
preservation of current tables/data, refusal when legacy data exists, and
refusal when a live foreign-key dependency exists. GitHub Actions should run
these tests on the pull request. No live deployment database was accessed.
