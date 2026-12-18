# Assembly documentation

This folder contains architecture, product, security, and engineering notes for
contributors. For local setup, begin with the root [README](../README.md). For
contribution steps and test commands, read
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Current references

These describe the implementation as it exists today. When they conflict, verify
against the code and configuration: `frontend/package.json`,
`requirements.txt`, `src/`, `frontend/src/`, `models.yaml`, and the active GitHub
Actions workflow.

- [Architecture](architecture.md) — component map, execution phases, API boundaries, configuration, and storage caveats.
- [Execution workflow](WORKFLOW.md) — how a run progresses through planning, solving, consensus, challenge rounds, and synthesis.
- [Product requirements](PRD.md) — current PRD (v1.4); the source of product intent.
- [Security](security.md) — threat mitigations and key-handling rules.
- [Threat model](threat-model.md) — current STRIDE analysis for stateless web and local desktop modes.
- [Privacy](privacy.md) — consent copy and what the server sees and stores.
- [CSP](csp.md) — content-security policy and deployment verification.
- [Attachments](attachments.md) — supported text attachment behaviour and limits.
- [Tech stack notes](TECH_STACK.md) — implementation choices; contains historical design recommendations.
- [Project notes](project.md) — current architecture summary plus the historical Phase-1 log.

## Runbooks and procedures

- [Hosted web rehearsal](hosted-rehearsal.md) — required real-host rehearsal before a demo or deploy.
- [Deployment](deploy.md) — hosting configuration.
- [Windows release guide](windows-release.md) — **experimental** desktop build procedure; not independently supported and tracked by [#19](https://github.com/anubhab7105/Assembly/issues/19).
- [Dependency audits](dependency-audits.md) — audit tooling and expectations.

## Logs (append-only)

- [Decision log](decisions.md) — design decisions and their recorded consequences.
- [Progress log](progress.md) — historical engineering notes and work in progress.

## Historical / point-in-time

These are kept for traceability. They describe earlier states and are not current
behaviour.

- [PRD v1.0 (2026-10-08)](Assembly%20%E2%80%94%20Product%20Requirements%20Document%20v1.0.md) — superseded by [PRD.md](PRD.md) v1.4.
- [Backend audit (2026-10-08)](audit.md) — pre-D8 audit; describes deleted auth/JWT code.
- [Live-test report (2026-10-10)](live-test-report.md) — point-in-time report.
- [Early-finish analysis](early-finish-analysis.md) — point-in-time analysis.
- [Fix backlog](fix-backlog.md) — undated task list; several items are now implemented.
- [PRD gap report](prd-gap-report.md) — earlier gap analysis; recheck before relying on it.
- [Documentation drift](doc-drift.md) — open/resolved drift tracker, rechecked 2026-12-17 (#16 resolved 2026-12-01; #82 encryption wording superseded by PR #156, aligned in #199).

## Demo material

- [Demo script](demo-script.md) — narration and timing.
- [Slides outline](slides-outline.md) — slide content; benchmark numbers are placeholders until [#18](https://github.com/anubhab7105/Assembly/issues/18) lands.
- [Research behaviour](research-behavior.md) — research and citation expectations.
- [Research citation testing](RESEARCH_CITATION_TESTING.md) — in-memory fixture tests for citation handling.

## Documentation status

Not every table or recommendation in older design documents is a statement about
the currently implemented product. Provider model IDs and quotas change
frequently and must be checked before use. Items owned by another issue are
listed in [doc-drift.md](doc-drift.md) rather than silently deleted.
