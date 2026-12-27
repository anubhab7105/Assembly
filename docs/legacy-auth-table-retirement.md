# ALEMBIC-01 — Investigation: legacy authentication tables

**Reviewed:** 2026-12-03  
**Outcome:** Runtime usage is obsolete, but schema retirement is not yet approved. No destructive migration is included.

## Repository evidence

The current application no longer implements accounts or server-side conversation/message storage:

- `src/database/models.py` defines execution, agent, event, source, and quota models. It does not define `User`, `Conversation`, or `Message`.
- `src/database/base.py` documents the database as desktop/dev local storage. Web mode is stateless and does not create a database engine.
- `alembic/env.py` explicitly rejects Alembic in web mode.
- `src/api/executions.py` documents that the persisted execution endpoints are for desktop/dev local history and that there are no accounts or `user_id` ownership checks.
- `docs/decisions.md` records the 2026-10-09 stateless-web decision: remove authentication endpoints, conversation endpoints, and the `User/Conversation/Message` tables; retain Alembic for desktop SQLite.
- `alembic/versions/db244319c60b_baseline.py` creates `users`, `conversations`, and `messages`. It also gives `executions` non-null `user_id` and `conversation_id` columns with foreign keys to the legacy tables.
- Two later migrations follow it: `alembic/versions/c41a9e2f7b3d_quota_model_scope.py` changes `quota_usage`, and `alembic/versions/e7b2c4a91d05_agent_run_assignment_columns.py` adds columns to `agent_runs`. Neither retires the legacy schema.

The code/reference review searched current database models, API modules, Alembic revisions, application startup/bootstrap, tests, and documentation. No current model or runtime route was found that reads or writes the `users`, `conversations`, or `messages` tables. Remaining matches are in the historical baseline, historical decision/progress documentation, and explanatory references.

## Environments considered

- **Web:** stateless and does not use a database; Alembic refuses to run in web mode.
- **Local launcher / dev:** `scripts/bootstrap_local.py` runs `alembic upgrade head` against the local configured database. This is a user-managed local database and may contain execution history.
- **Desktop:** documentation describes Tauri as experimental and not independently supported. Existing local SQLite files may still exist from earlier checkouts or experiments.

The repository does not provide an inventory of user-managed SQLite databases, their table contents, backup state, or migration history. No live or user-managed database was inspected as part of this repository review.

## Why no drop migration is included

Removing only the three named tables is not a self-contained change: the historical baseline also makes `executions.user_id` and `executions.conversation_id` non-null foreign keys to `users` and `conversations`. Those links must be addressed in a forward migration before the referenced tables can be retired. A correct migration must also preserve existing execution rows and determine whether the old ownership/conversation identifiers contain data that users or maintainers expect to retain.

The issue has no maintainer comments confirming that supported deployments were checked or that removal is approved. There is also no documented backup/recovery procedure for the per-user SQLite files. A migration that assumes those databases are empty, or silently discards legacy identifiers, would not meet the issue's safety requirements.

Therefore:

- The historical baseline is unchanged.
- No migration drops or rewrites `users`, `conversations`, or `messages`.
- No migration changes `executions`, `execution_events`, or `quota_usage`.
- No claim is made that all existing databases are empty or backed up.

## Required before retirement can proceed

1. Maintainers confirm which local/desktop/dev database states are supported and whether any existing data in the legacy tables or execution ownership columns must be retained.
2. Maintainers define the backup/export and recovery expectation for user-managed SQLite files.
3. A representative copy of each supported legacy schema is inspected, including row counts and foreign-key state.
4. Only after that review, add a new forward migration (never rewrite the baseline) with upgrade/downgrade tests proving execution history and quota data are preserved.

Until those checks are complete, the correct behavior is to leave the legacy tables intact. Issue #118 should remain open pending the maintainer confirmation above.
