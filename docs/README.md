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
- [Research behaviour](research-behavior.md) — research gate and failure handling.
- [Research citation testing](RESEARCH_CITATION_TESTING.md) — offline provenance test contract and its limits.
- [Documentation drift](doc-drift.md) — current open and resolved discrepancies, with issue and PR status as checked on 2027-01-01.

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
- [Legacy authentication table retirement](legacy-auth-table-retirement.md) — point-in-time safety review; no destructive migration was approved by that review.
- [Provider quota metadata audit (2026-12-06)](quota-metadata-audit-2026-12-06.md) — dated evidence; check current provider dashboards and `models.yaml` before relying on limits.

## Demo material

- [Demo script](demo-script.md) — narration and timing.
- [Slides outline](slides-outline.md) — slide content; benchmark numbers are placeholders until [#18](https://github.com/anubhab7105/Assembly/issues/18) lands.

## Documentation status

Not every table or recommendation in older design documents is a statement about
the currently implemented product. Provider model IDs and quotas change
frequently and must be checked before use. The [drift tracker](doc-drift.md)
was rechecked on 2027-01-01. It records open discrepancies and marks corrections
resolved only after their documentation changes have merged and been checked
against the implementation.
