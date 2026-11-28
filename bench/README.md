# Assembly Benchmark — `bench/`

Draft question set for testing the core hypothesis: a temporary team that
reasons independently, cross-examines, and verifies beats the best single
free-tier model on the same question.

## Files

- `questions.jsonl` — 40 draft questions, one JSON object per line.
- `pilot_questions.jsonl` — 5-question pilot subset used for early live runs.
- `README.md` — this file.
- `bench_common.py` — shared question loading, JSONL result writing, resume
  support, quota-aware model calls, and key-safe redaction helpers.
- `run_single.py` — asks one configurable free-tier model once per question.
- `run_vote.py` — asks 3 routed models from distinct families once each, then
  uses majority vote; when all answers differ, voter 1 is asked once to pick.
- `run_assembly.py` — runs the full Assembly orchestrator at a configurable
  tier (`3`, `5`, `10`, or `15` minutes; default `5`).
- `verify_questions.py` — verifies draft answers and removes the
  `NEEDS HUMAN VERIFICATION` marker per line.
- `plan_schedule.py` — plans a run schedule across providers and tiers.
- `grade.py` — writes graded CSV output and a manual rubric spot-check CSV.
- `analyze.py` — writes the report; `--demo` produces clearly labelled synthetic
  output, and it refuses the final `REPORT.md` unless the data is live and
  verified.

## Running

```powershell
python bench/verify_questions.py
python bench/run_single.py --run-id single-demo --limit 5
python bench/run_vote.py --run-id vote-demo --limit 5
python bench/run_assembly.py --run-id assembly-demo --tier 5 --limit 5
python bench/grade.py single-demo vote-demo assembly-demo --output-run-id demo
python bench/analyze.py --output-run-id demo
```

Each runner writes `bench/results/<run_id>.jsonl` and resumes by skipping
question IDs already present in that file. Result records include `answer`,
`calls`, `tokens`, `seconds`, `consensus_score`, and `errors`.

Keys come from the local key store selected by app mode (`dev` can load
`.env.dev`; `desktop` uses the OS keyring). The scripts print provider/model
names only, never key values.

## Recording privacy and retention

Benchmark recordings may contain sensitive user data, including prompts,
questions, model responses, and attachment context.

- Keep real benchmark recordings local. Do not commit them, attach them to
  public issues or pull requests, or share them publicly.
- The repository root `recordings/` directory is ignored by Git.
- Committed benchmark fixtures and demo data must contain only synthetic,
  non-sensitive information. Never use real user conversations as fixtures.
- Limit access to real recordings to people who need them for benchmark
  evaluation.
- Delete recordings when they are no longer needed, subject to applicable
  retention requirements.

Before committing benchmark changes, verify that no real recordings are
staged or tracked. Also inspect any custom recording path supplied through
`scripts/record_run.py --out` and review tracked benchmark result files:

```powershell
git ls-files recordings/
git ls-files 'bench/results/*.jsonl'
git status --short
```

## Pinning model families (`--pin-team`, `--pin-families`)

Pins are **enforced**, not advisory. The router, planner, team formation,
synthesizer, and every retry/fallback path stay inside the pinned families:

- Up-front validation aborts before the first LLM call when the pins cannot
  serve planner, solver, critic, or synthesizer on live providers
  (a missing researcher pin warns only — research need is per-question).
- A role with no usable pinned model raises `PinViolationError` (loud)
  instead of substituting an outside family; the planner then falls back to
  its zero-call heuristic. The bench records a `PinViolation` error and
  moves on — no sleep can fix a structural gap.
- Every retry path is pin-aware, not just team formation: agent
  validation-error retries walk past outside-pin fallbacks, the
  synthesizer re-raises instead of retrying out-of-pin, the planner
  retries on its original pinned model, and rebuilt retry agents keep
  their pins. An out-of-pin model cannot be selected — it can only be
  skipped, with failures degrading honestly inside the pins.
- Quota-transient gaps still sleep-and-retry (a cooling pinned provider
  comes back); structural gaps abort fast.
- Pin guidance: include a **critic-eligible family outside the solver
  families** (the critic must review from a different family), e.g.
  `--pin-families gpt-oss,qwen,nemotron`, not `gpt-oss,qwen` (qwen models
  offer no critic role, so the critic cannot be pinned there).

## Schema (one JSON object per line)

| Field | Type | Notes |
|---|---|---|
| `id` | string | Unique, e.g. `ms-01`, `logic-01`, `code-01`, `res-01` |
| `category` | string | `math_science` \| `logic_reasoning` \| `coding` \| `research` |
| `question` | string | Self-contained prompt, includes test cases where relevant |
| `answer_type` | string | `exact` \| `numeric` \| `rubric` |
| `reference_answer` | string | Draft answer. **Every value is prefixed `NEEDS HUMAN VERIFICATION`** — do not treat as ground truth until reviewed |
| `rubric` | array of strings \| null | Present (non-null) for `rubric` type; `null` otherwise |
| `difficulty` | string | `easy` \| `medium` \| `hard` |

## Counts

- 10× `math_science` (`ms-01`–`ms-10`): `numeric`/`exact`. Traps: average-speed harmonic mean, negation-vs-exponent precedence, conditional probability (1/3 not 1/2), digit-counting double-count, pH with water autoionization, ice-melt displacement, modular last digit, train+tunnel distance, vacuum free-fall, 1-is-not-prime.
- 10× `logic_reasoning` (`logic-01`–`logic-10`): all `exact`. Traps: bat-and-ball, lily-pad halving, passing-2nd-place, pigeonhole socks, fencepost off-by-one, mislabeled-boxes single-sample, rate invariance, knights/knaves, 3-switches-1-bulb, syllogism validity.
- 10× `coding` (`code-01`–`code-10`): all `exact` with testable expectations embedded in `question` (function signature + input/output cases: 32-bit overflow, FizzBuzz, palindrome normalization, Fibonacci base cases, merge, bracket stack, distinct second-largest, nested flatten, Gregorian leap rule, order-preserving dedupe).
- 10× `research` (`res-01`–`res-10`): all `rubric` with a short 4-criterion rubric each. Cover Tauri/Electron, citation hallucination, SQLite/Postgres, limit-verification methodology, prompt-injection defense, consensus-vs-vote, source comparison, BYOK handling, benchmark design, adversarial debate.

## Grading

- `exact`: normalize (trim, case-fold, collapse whitespace/punctuation per
  question; accept listed equivalents, e.g. `2nd` ≡ `2`).
- `numeric`: parse float; accept tolerance where the question states a range
  (e.g. `ms-05` accepts 6.9–7.0).
- `rubric`: label answers A/B/C in random order per question, hide system
  names from the judge, and ask a judge model from a different family than the
  answerer when the live key set can provide one. Output is strict JSON with a
  score and per-criterion pass/fail list.
- Manual check: `grade.py` also writes
  `bench/results/graded_<run_id>_spotcheck.csv` with at least 20% of rubric
  answer rows selected for human audit.

`grade.py` outputs `bench/results/graded_<run_id>.csv` and prints win/tie/loss
counts plus mean score by system and by category.

## Judge bias risks

- LLM judges can prefer their own style, verbosity, or model-family habits even
  when labels hide system names.
- A judge from the same family as an answerer may share blind spots; the grader
  tries to choose a different family and records a warning when it cannot.
- Rubric wording can steer the judge toward surface coverage over correctness.
- Randomized A/B/C labels reduce position bias but do not eliminate it.
- The spot-check CSV is required for demo claims: manually inspect at least the
  selected 20% before putting win rates on a slide.

## Verification status

⚠️ **DRAFT — all 40 `reference_answer` values are marked
`NEEDS HUMAN VERIFICATION`.** A human reviewer must check every answer
(and every coding expectation and rubric) before this set is used for
scoring or slides. Suggested review pass:

1. Solve each question independently of the draft.
2. Run each `coding` case in Python.
3. Fix the draft, remove nothing else — keep the marker until that line is signed off, then delete just the marker for that line.

## Adding questions

- Keep lines self-contained (no external context needed).
- Prefer questions small single models commonly get wrong (see trap notes above).
- Keep `id` prefix per category and keep the 10/10/10/10 balance unless
  deliberately rebalancing (update this README + counts if so).
- Validate: `python -c "import json; [json.loads(l) for l in open('bench/questions.jsonl')]; print('ok')"`
