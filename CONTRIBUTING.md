# Contributing to Assembly

Thanks for considering a contribution. Assembly is experimental, and contributions that improve reproducibility, reliability, privacy, accessibility, or documentation are especially useful. Please keep changes focused and make them easy to review.

## Before you start

1. Read the [README](README.md) and [architecture notes](docs/architecture.md).
2. Search existing issues and pull requests to avoid duplicating work.
3. If you find a legitimate, reproducible bug, regression, documentation gap, or actionable improvement, please report it through GitHub Issues. You are welcome to report an issue even when you do not intend to implement the fix; a clear issue report is a valuable contribution in itself.
4. For a new feature, major refactor, provider integration, or architectural change, open an issue first and describe the problem and intended approach.
5. Never include real API keys, personal data, production logs, or other secrets in a commit, test fixture, issue, screenshot, or pull request. For a suspected vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Issue Reporting, Verification, Assignment, and Claiming

**Reporting legitimate issues is encouraged. Starting implementation always requires maintainer verification and explicit assignment first.**

### Reporting an issue

- Use GitHub Issues to report legitimate bugs, regressions, documentation gaps, and actionable improvements. Search existing issues first so that you do not create a duplicate.
- Include enough context for maintainers to assess the report: what happened, what you expected, steps to reproduce where applicable, and relevant environment details. Remove secrets and personal information from logs, screenshots, and examples.
- You do not need to be ready to fix an issue to report it. The project values accurate issue reports because they help maintainers understand and prioritize problems.
- Do not publish suspected security vulnerabilities in a public issue. Follow [SECURITY.md](SECURITY.md) instead.
- You may say that you would like to work on an issue you create, but creating the issue, proposing a solution, or expressing interest does not reserve the issue or grant permission to implement it.

Maintainers will review new reports to check whether they are legitimate, sufficiently clear, in scope, and not duplicates. They may ask for more information, adjust the scope, defer the work, or close the report. **Only after a maintainer has verified the issue, approved the proposed scope, and explicitly assigned it to your GitHub account may you begin implementation.**

### Requesting assignment and starting work

This process applies to every issue, whether it was created by you or already existed:

1. Comment on the issue asking a maintainer to assign it to you. Briefly describe what you intend to do and mention any relevant experience or questions. If you already stated your intent when creating the issue, you may refer to that request.
2. Wait for a maintainer to verify the issue, approve the work and assign the issue to your GitHub account.
3. **Start implementation only after GitHub shows the issue assigned to you by a maintainer.** Do not begin coding, writing tests or documentation for the task, create a draft pull request, or submit a pull request before the assignment is confirmed.
4. If the issue is already assigned to someone else, or a pull request is already addressing it, do not start parallel work. Ask the maintainer before doing anything that could overlap.
5. If you cannot continue, tell the maintainer so the assignment can be released for another contributor.

Opening an issue, requesting assignment, receiving a reaction or informal acknowledgement, or seeing a **help wanted** or **good first issue** label is not an assignment. Do not self-assign or treat an unanswered request as approval.

Pull requests for issue work started without the required maintainer assignment may be closed without review to prevent duplicated effort and preserve a fair process. Maintainers will review contributions against the same policy; submitting a completed change does not retroactively grant an assignment.

### Active Issue Limits and Fair Allocation

To give more contributors a fair opportunity to participate and to keep assigned work moving, contributors are generally expected to focus on one active issue at a time.

- Complete your currently assigned issue and have its pull request merged before requesting another assignment.
- Avoid requesting or holding several issues at once when work on earlier assignments is still incomplete.
- Maintainers may decline or defer additional assignment requests when a contributor already has multiple active or unfinished assignments, so that available work remains accessible to others.
- Exceptions may be approved by maintainers when parallel work is justified, such as for small, closely related, or time-sensitive tasks.

This is a default contribution guideline, not an absolute restriction. Maintainers will consider the scope of the work and the contributor's capacity while applying it consistently and fairly across the community.

## Questions and discussions

Use GitHub Discussions (once enabled for this repository) for setup questions, architecture discussions, design ideas, and general contributor conversation. Use GitHub Issues for reproducible bugs and actionable work with a clear scope and acceptance criteria. Search existing issues before opening a new one, and keep security vulnerability reports private by following [SECURITY.md](SECURITY.md).

## Fork and branch

After the repository is public, use the standard fork workflow:

```bash
# Fork anubhab7105/Assembly on GitHub, then clone your fork
git clone https://github.com/<your-github-name>/Assembly.git
cd Assembly
git remote add upstream https://github.com/anubhab7105/Assembly.git
git fetch upstream
git switch -c docs/describe-your-change
```

Use a short descriptive branch name such as `fix/stream-cancellation`, `feat/provider-validation`, `test/replay-fallback`, or `docs/local-setup`. Branch from the current `main`. Keep unrelated changes in separate branches and commits.

## Install dependencies

Use Python 3.11+ and Node.js 20+.

```bash
# Repository root: create and activate .venv first
python -m pip install --upgrade pip
python -m pip install -r requirements-dev.txt
cp .env.example .env
```

Set a unique random value for `QUOTA_SALT` in your local `.env`. Do not commit `.env` or real provider credentials.

Then install frontend dependencies:

```bash
cd frontend
npm ci --legacy-peer-deps
```

For local UI work, run the backend from the repository root in one terminal and the frontend from `frontend/` in another. See the [README quick start](README.md#quick-start) for the exact commands.

## Run checks

Run the checks relevant to your change before opening a pull request. The GitHub Actions workflow is the final shared baseline. It has two jobs:

- **`build-and-test`** (frontend): Gitleaks secret scan, `npm ci --legacy-peer-deps`, `npm run audit:high`, `npm run audit:test`, `npm run security:csp:test`, ESLint, `npx tsc --noEmit`, production build, targeted Vitest suites (confidence display, privacy dialog, theme toggle, sidebar history), `npm test`, and Playwright.
- **`backend-test`**: installs `requirements.txt` + `requirements-dev.txt`, runs the Python dependency audit **gate** (`python scripts/audit_python.py`), checks Ruff lint/format and the committed execution event schema, then applies SQLite migrations and runs the offline pytest suite with coverage. The Cobertura XML report is uploaded as a workflow artifact, including when tests fail.

### Backend (from the repository root)

Install development dependencies before running the Python test suite.

```bash
python -m pip install -r requirements-dev.txt
alembic upgrade head
pytest
```

To generate the same reporting-only backend coverage baseline used in CI:

```bash
pytest --cov=src --cov-config=.coveragerc --cov-report=term-missing --cov-report=xml:coverage.xml
```

Coverage is limited to `src/`; tests, generated/vendor content, Python caches, and build output are excluded. The XML uses repository-relative paths. The command does not enforce a minimum percentage: the first report establishes a baseline only. The default suite remains offline and does not require provider credentials.

For Python files you changed, format and lint those files:

```bash
ruff format path/to/changed_file.py
ruff check path/to/changed_file.py
```

Replace the example path with each Python file you changed. Prefer focused checks while working; the repository may still contain older code outside your change that needs separate cleanup.

### Frontend (from `frontend/`)

```bash
npm run audit:high
npm run lint
npx tsc --noEmit
npx playwright install chromium
npx playwright test
npm run build
```

Use Prettier for formatting changed frontend files, following the surrounding style:

```bash
npx prettier --write path/to/changed_file.tsx
```

The repository uses Playwright browser tests. When your change affects key setup, navigation, streaming, cancellation, privacy notices, or responsive UI, add or update a regression test. Capture screenshots for visible changes when they help reviewers reproduce the result.

### Testing principles

- Prefer deterministic, offline tests with mock/replay providers.
- Do not make ordinary tests depend on live provider keys or external API calls.
- Any test that must contact a real provider must be explicitly marked `@pytest.mark.live` and must not run by default.
- Add regression coverage for bugs, failure paths, cancellation, retries, and security-sensitive behavior where applicable.
- If a check cannot be run locally, say so in the pull request and provide the reason. Do not report a check as passing unless it actually passed.

## Code and documentation expectations

- Keep the scope small and explain the user-visible or developer-visible effect.
- Preserve existing public API and configuration behavior unless the change deliberately updates it.
- Keep model IDs, families, role support, and quota data in `models.yaml`; verify provider limits instead of guessing.
- Do not log or persist provider secrets. Do not add secrets to fixtures or captured output.
- Update relevant documentation and `.env.example` when configuration, setup, routes, storage, or behavior changes.
- Add database migrations when the schema changes. Explain upgrade/backward-compatibility considerations.
- Use accessible controls, clear empty/error/loading states, and responsive layouts.
- Avoid adding dependencies or changing orchestration, provider routing, quota enforcement, or key storage without explaining why in the issue/PR.

## Pull request checklist

Before submitting, make sure your pull request includes:

- A concise summary of what changed and why.
- A link to the issue or discussion, if one exists.
- Test commands run and their actual results, plus any checks skipped and why.
- Regression tests for bug fixes and meaningful new behavior.
- Screenshots or a short recording for user-visible UI changes, including viewport/device context where useful.
- Documentation updates for changed behavior, configuration, APIs, or setup.
- Confirmation that no real credentials, private data, or generated artifacts are included.

Open a pull request against `main`, fill in the pull-request template, and keep the PR focused. Maintainers may ask for changes, tests, or a smaller scope. A green check is necessary but does not replace human review.

## Automated review and merge requirements

Assembly uses CodeRabbit and Codex as complementary automated reviewers. Both reviews are expected to be completed against the latest pull request revision before a PR is approved for merging.

Contributors are expected to:

- Address all outstanding actionable findings from CodeRabbit and Codex.
- When a finding is incorrect, duplicated, outside the PR's scope, or otherwise not applicable, provide a brief technical explanation rather than leaving it unresolved without context.
- After making changes in response to review feedback, rerun both reviews so they evaluate the updated revision.
- Keep all required CI checks passing and clearly explain any checks that could not be run.

A pull request will not be approved for merging while either automated review has outstanding actionable findings. An explanation may establish that a finding is not applicable, but maintainers retain final judgment on whether that explanation is sufficient.

Automated reviews supplement rather than replace human review. A clean automated review and passing CI checks do not guarantee correctness; maintainers will still perform a final review and make the approval and merge decision.

If either review tool is unavailable or cannot meaningfully review a particular change, notify a maintainer. A maintainer may explicitly determine an alternative review path for that PR.

## Maintainer workflow

The repository owner should protect `main` in GitHub Settings and require pull requests plus the CI status checks `build-and-test` and `backend-test` before merging. Disable force pushes and direct pushes where practical. Once the repository is public, enable private vulnerability reporting under **Settings → Security and quality → Advanced Security** and confirm notifications for security reports. These are repository settings and must be verified in GitHub itself; adding documentation alone does not turn them on.

### Execution event schema

After changing `src/api/events.py`, regenerate the frontend contract with:

```sh
python scripts/export_event_schema.py
```

Check the committed artifact without modifying it:

```sh
python scripts/export_event_schema.py --check
```

Backend CI runs this offline check. A stale or missing artifact fails with a
regeneration command; stale content also produces a diff. `--out PATH` selects
another artifact for either generation or checking. Generation always writes
UTF-8 with LF newlines, including on Windows. The check also accepts CRLF
from Git checkouts without modifying the artifact; other formatting and schema
drift still fail.
