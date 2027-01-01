# Assembly — Workflow

> **Contributor note (October 2026):** Part A describes the intended execution lifecycle. The build/shipping notes in Part B include historical planning context and may not describe the current release process. For current setup and validation commands, follow the root [README](../README.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).



*v1.2 · November 28, 2026 · Companion to [`docs/PRD.md`](PRD.md) (v1.4) and [`docs/TECH_STACK.md`](TECH_STACK.md). Written against the v1.1 workflow; key storage and model selection were corrected in the 2026-11-28 documentation sweep.*

This document has two parts: **Part A** is how one execution runs inside Assembly. **Part B** is how you build and ship it for the hackathon.

---

# Part A — Execution workflow

## 1. Pipeline overview

```text
USER: question + time budget (3 / 5 / 10 / 15 min)
   │
   ▼
[0] CAPACITY CHECK ── reads keys, families, quotas ──► "what can we afford?"
   │
   ▼
[1] PLANNER ── type, complexity, needs_research ──► team plan
   │
   ▼
[2] TEAM FORMATION ── roles + model families (distinct) ──► temporary team
   │
   ▼
[3] INDEPENDENT SOLVE (parallel, agents cannot see each other)
   │
   ▼
[4] PUBLISH to shared workspace (structured JSON)
   │
   ▼
[5] CONSENSUS CHECK ── score, open disagreements, new-info rate
   │            │
   │            └── too agreeable too early? ──► [5b] ADVERSARIAL ROUND
   ▼
 consensus? ── yes ──────────────────────────────────┐
   │ no, time left                                    │
   ▼                                                  │
[6] DEBATE / RESEARCH / VERIFY round ──► back to [5]  │
   │ no, time nearly up                               │
   └──────────────────────────────────────────────────┤
                                                      ▼
[7] SYNTHESIS ── final answer + uncertainty note + sources
   │
   ▼
USER: answer + sources (+ optional Insight Mode)
```

## 2. Execution states

```text
CREATED → CAPACITY_CHECK → PLANNING → TEAM_READY → SOLVING
        → EVALUATING ⇄ DEBATING → SYNTHESIZING → COMPLETED
                    ↘ (any state) → CANCELLED | FAILED_PARTIAL
```

| State | Meaning | Exit condition |
|---|---|---|
| CAPACITY_CHECK | Count usable keys, families and remaining quota | Plan feasible, or user offered a smaller plan |
| PLANNING | One cheap call classifies the question | Valid plan JSON (one retry on bad JSON) |
| SOLVING | Parallel independent solves | All agents done or timed out |
| EVALUATING | Compute consensus score and open disagreements | Decision: finalize, debate, or adversarial |
| DEBATING | One targeted round | Round finished or round timeout |
| SYNTHESIZING | Final answer built | Answer validated |
| FAILED_PARTIAL | No usable solver succeeded after retries/fallbacks | Emits `execution.failed_partial` (`status: failed_partial`, `missing_roles`, `warnings`, empty `answer`) |

> Note: When at least one valid solver succeeds but a non-solver role (critic or optional researcher) fails, the run still finishes as `COMPLETED` with `degraded: true`, `missing_roles`, sanitized `warnings`, and confidence capped below `High`.

Every state change is published as a progress event (section 8).

## 3. Planner output

```json
{
  "problem_type": "technical_comparison",
  "complexity": "medium",
  "needs_research": true,
  "needs_code_execution": false,
  "suggested_roles": ["solver", "solver", "researcher", "critic"],
  "estimated_rounds": 2
}
```

Rules: low complexity gets 2 agents and one critique pass; high complexity gets research and verification rounds. The plan is a suggestion; the capacity planner (next section) has the final say.

## 4. Capacity-aware planning

Free keys cannot support unlimited calls. Before starting, compute what is affordable.

```text
for each key:
    calls_now   = min(rpm_limit × minutes_in_budget, rpd_remaining)
total_calls     = sum(calls_now over keys) × 0.7        # keep a 30% safety margin
cost(plan)      = agents × (1 solve) + rounds × agents × (1 critique)
                  + searches + 1 synthesis + 1 planner
choose the largest plan with cost(plan) ≤ total_calls
if none fits the chosen tier: tell the user, offer the best smaller tier
```

Time reserve: keep `synth_reserve = max(25 s, 12% of budget)` for final synthesis. Never start a round if `remaining < estimated_round_time + synth_reserve`.

Estimated call counts (replace with measured numbers after your first benchmark):

| Tier | Agents | Rounds | Approx. calls |
|---|---|---|---|
| 3 min | 2–3 | 1 | 8–12 |
| 5 min | 3–4 | 2 | 15–22 |
| 10 min | 4–5 | 2–4 | 25–40 |
| 15 min | 5–6 | 3–5 | 40–60 |

## 5. Agents and their contract

Every agent returns validated JSON:

```json
{
  "agent_id": "agent_03",
  "position": "short statement of the answer or claim",
  "reasoning_summary": "brief, not full chain-of-thought",
  "confidence": 0.78,
  "evidence": [{"claim": "...", "source_id": "s2"}],
  "supports": ["agent_01"],
  "disagrees_with": ["agent_02"],
  "remaining_uncertainty": ["..."]
}
```

| Role | Job | Model family guidance |
|---|---|---|
| Solver | Solve independently, show assumptions | Different family per solver |
| Researcher | Search, collect and rank sources, attach evidence | Long-context model |
| Critic | Find flaws; ask "what could everyone be wrong about?" | Family **different** from the answer it reviews |
| Synthesizer | Write the final answer from the team's completed positions | Strongest available |

Validation: schema check → one retry with the error message → fallback to another family. `supports` and `disagrees_with` may contain only valid agent IDs (already implemented in your Fix B).

## 6. Consensus and stopping

Starting formula (tune the weights on your benchmark):

```text
score = 0.30 × agreement          # pairwise agreement among independent agents
      + 0.20 × calibrated_conf    # mean confidence, discounted if agents are often wrong
      + 0.25 × evidence_quality   # claims with credible sources and independent verification
      + 0.15 × (1 − contradiction_ratio)
      + 0.10 × stability          # position unchanged over the last round
```

| Decision | Condition |
|---|---|
| **Finalize** | score ≥ 0.85 **and** new_info_rate < 0.15 **and** no critical contradiction |
| **Adversarial round** | score ≥ 0.85 reached in round 1 **or** all agents agree with no external evidence |
| **Debate another round** | open disagreement or missing evidence **and** time remains for a round plus synthesis |
| **Force finalize** | remaining time < round estimate + synth_reserve, or quota nearly exhausted |

Final answer wording:
- score ≥ 0.80: state the answer normally.
- 0.50–0.79: state the answer and list the main remaining uncertainty.
- below 0.50: present the leading answer **and** the main alternative, and say consensus was not reached.

> Confidence **label** bands (0.80 / 0.50) are separate from the Finalize
> decision threshold above (0.85), which still governs when debate stops.
> On direct reasoning/coding/math runs with no external sources requested
> or retrieved, `effective_consensus_score` blends calibrated confidence
> (0.55), agreement (0.30), and contradiction-freedom (0.15) instead of
> letting the 0.25 evidence weight cap a unanimous team near 0.70; a team
> whose own confidence is below 0.50 stays in Low. See
> `docs/decisions.md` (2026-12-10).

### Reported metrics

`consensus.updated` carries the engine's own values. The UI shows them as they are and never estimates one from other data. All values are ratios from 0 to 1, shown as percentages.

| Metric (field) | Definition | Denominator |
|---|---|---|
| Agreement (`factors.agreement`) | Supporting stances between model families. If no family takes a stance, the largest group sharing one position. | Ordered family pairs that took a stance; otherwise all families |
| Confidence (`factors.calibrated_confidence`) | Mean calibrated confidence. The High/Medium/Low label is separate and is based mainly on the overall score. | Agents with a valid answer |
| Evidence quality (`factors.evidence_quality`) | Mean per-agent evidence score, from the number of claims and sources (formula below). It does not show that a source was checked or supports a claim. | Agents with a valid answer |
| Contradictions (`factors.contradiction_ratio`) | Family pairs in disagreement. Not the share of unresolved disagreement records. | All ordered family pairs |
| Stability (`factors.stability`) | 1 − new-information rate | Same as new info |
| New info (`new_info_rate`) | Agents whose position is new or changed since the last evaluation; always 1 at the first evaluation. Not a source count. | Agents whose call succeeded this round |

- `weights` holds the configured weights. `score_basis` is `weighted` for the formula above, or `no_sources` when the final score is the `effective_consensus_score` blend, which leaves evidence out.
  It is missing for runs recorded before this field existed; the UI then says that it was not recorded.
- `factors` is `null` when there was no valid answer to score.
- Evidence score per agent: `min(1, min(1, claims / 3) + min(0.2, 0.05 × (claims linked to a source + attached sources)))`.

Critique activity is counted separately from disagreements and rounds. `critique.activity` reports one round and `kind` (`debate` or `adversarial`):

- `attempted`: agents asked to review at least one other agent's answer. Retries inside one agent call are not counted again.
- `completed`: reviews that returned a valid answer.
- `failed`: reviews that raised an error, timed out, or returned the error placeholder.
- `independent_reruns`: agents with no peer answer to review, which re-ran alone. These are not critiques.

The event is sent when the calls start, as calls end, and with the final counts; each one replaces the one before. If a run is stopped in between, calls that had already ended keep their outcome and the rest have none. Stop calls `POST /api/run/{run_id}/cancel` and keeps the stream open for up to 3 seconds, so outcomes that were still on their way also arrive. If the page is closed or the connection drops, only what had already arrived is kept. `execution.completed.critique_activity` lists the final counts for every round: `[]` means no critique round ran, and a missing value means it was not recorded. Saved runs without these fields show "Not recorded".

### Anti-echo checks

1. First pass is independent (agents never see each other's answer).
2. Claims need evidence; unsupported claims reduce `evidence_quality`.
3. Critic must use a different family from the position it attacks.
4. Adversarial prompt: "Assume the current consensus is wrong. Give the strongest counterargument and what would prove it."
5. Agents from the same family count as **one** vote when computing agreement.
6. A failed call is excluded from stabilization (your Fix D) so it cannot fake agreement.

## 7. Failure handling

| Failure | Detection | Action |
|---|---|---|
| Rate limit (429) | HTTP status | Back off with jitter; mark key cooling down; route to another key or family |
| Daily quota exhausted | Quota tracker or provider message | Remove key for the run; replan with the remaining keys |
| Invalid key | 401/403 | Tell the user which provider failed; continue without it |
| Provider outage or timeout | Timeout | Cancel that agent; replace with another family; keep going |
| Bad JSON from agent | Validator | Retry once; then fallback model |
| Two agents strongly disagree | Pairwise disagreement high | Create a verification task: search or code test, then re-evaluate |
| Fewer usable model families | Capacity check / router diversity gate | At the routing gate, count distinct families with at least one usable solver- or critic-capable model; a researcher-only family does not count. Three or more counted families give OK; exactly two gives WARN (proceed with a visible warning); fewer than two gives BLOCKED (no supported single-family fallback). Usable models must also collectively cover both solver and critic roles; missing either role blocks the gate regardless of family count. |
| Desktop client disconnects | WebSocket close | Keep running; desktop client re-attaches by execution ID (`after_seq` replay, `src/api/executions.py`) |
| Web client disconnects | SSE close | Cancel the run (stateless cancel, `src/api/run.py`); use the recorded replay as the demo fallback |
| User presses Stop on a streamed run | `POST /api/run/{run_id}/cancel` | Cancel the run and keep its stream open for up to 3 seconds, so the last events still arrive (`src/api/run.py`, `frontend/src/lib/live-run.ts`) |
| Backend process restarts | Process exit/restart | In-flight web SSE runs end because run registry, limiter counters, and concurrency slots are process-local; there is no re-attach/resume, so start a new run. Local desktop/dev in-flight runs cancel; completed history stays in SQLite. |
| Deadline reached | Timer | Stop new work; synthesize from current positions; state uncertainty |

### Supported deployment topology and restart behavior

Assembly supports exactly **one backend worker process** in every mode (local dev, desktop sidecar, and optional self-hosted `APP_MODE=web`). Per-IP rate-limit history, global/per-IP execution counters, and the active web run registry are intentionally process-local; no Redis or shared store is used. Multi-worker launch configurations are unsupported and fail closed at startup (`src/core/worker_topology.py` and `gunicorn.conf.py`), so limits cannot silently multiply across workers and one worker cannot lose track of another worker's run. On graceful shutdown, the 5-second drain timeout closes long-lived SSE streams, and the lifespan hook cancels active web run tasks and clears the registry; on a crash or forced kill, that ephemeral state disappears with the process. In both cases active web SSE streams end without resume, and rate-limit counters reset on restart. See [deploy.md](deploy.md) sections 2.1–2.2.

## 8. Progress events (backend → UI)

The canonical backend event names and payload fields are defined in `src/api/events.py`. The table describes the `data` payload. The enclosing event also has `event_type`, `execution_id`, `seq` and `timestamp`. Live events carry the envelope `state`, the execution lifecycle state at emission (section 2). Persisted events do not retain that envelope field: WebSocket replay omits `state`, and the REST event log returns it as `null`. The `agent.status` payload additionally has its own `data.state` associated with the reported role or agent activity. Read these as separate fields, even when their values coincide.

| Event | Payload (summary) |
|---|---|
| `execution.started` | `tier_minutes`, `deadline_seconds` |
| `plan.ready` | `problem_type`, `complexity`, `agent_count` |
| `plan.adjusted` | `reason`, `added` and `removed` (adjustment summaries), `final_roles` (role names after adjustment) |
| `team.ready` | `roles`: each with `agent_id`, `agent_type`, `model`, `provider_name`, `role_description`, `family` |
| `agent.status` | `role`, `agent_id`, `activity`, `state` |
| `round.started` | `round`, `goal` |
| `round.finished` | `round`, `outcome` |
| `round.stagnated` | `round`, `reason`, `delta` (round-change metrics) |
| `disagreement.opened` | `description`, `agents` (agent IDs), `round` |
| `disagreement.resolved` | `description`, `agents` (agent IDs), `round` |
| `source.found` | `title`, `domain`, `url`, `snippet` for a discovered source |
| `source.verified` (historical only) | `title`, `domain`, `url`, `snippet`; accepted for compatibility, not emitted by new runs |
| `consensus.updated` | `score`, `factors`, `weights`, `score_basis`, `new_info_rate`, `decision`, `reason`, `round` |
| `critique.activity` | `round`, `kind`, `attempted`, `completed`, `failed`, `independent_reruns` |
| `quota.warning` | `provider`, `remaining`, `detail` |
| `timer.tick` | `seconds_remaining` |
| `synthesis.started` | Empty payload |
| `execution.completed` | `status` (`completed` \| `failed`), `answer`, `sources` (final cited-source list), `confidence_label`, `consensus_score`, `agent_count`, `providers_used`, `tokens_used`, `debate_rounds`, `elapsed_seconds`, `resolved_disagreement_count`, `verification`, `critique_activity`, `degraded`, `warnings`, `missing_roles` |
| `execution.failed_partial` | `status` (`failed_partial` \| `failed`), `reason`, `missing_roles`, `warnings`, empty `answer` when no solver succeeds |
| `execution.cancelled` | `status` (`cancelled`), `reason` |

New Phase 1 runs emit `source.found` on discovery. A discovered source may be absent from the final cited-source list in `execution.completed`. Citation inclusion alone does not establish semantic support for a claim. In Phase 2, post-synthesis claim-support evaluation (`src/research/claim_verifier.py`) checks cited claim-source pairs against bounded sanitized retrieved excerpts (`search_results`) before final composition, populating `verification.sources_verified` with the count of distinct cited sources assessed as `supported`. Unretrieved, unsafe, empty, or failed evaluations remain `not_assessed`, and `source.verified` remains historical-only and unemitted.

The event contract still accepts `source.verified` for compatibility with historical runs. New runs do not emit it. The frontend ignores it because a historical verification event does not establish that a source supports a specific claim.

Insight Mode is Optional and not built: there is no extra stream or toggle — the timeline above is always visible. (PRD §11.4.)

## 9. Key (BYOK) flow

**Experimental desktop shell**
```text
Settings and Models key management is gated off until #93 integrates the OS keyring
Chat only reads readable keys already saved in the WebView browser profile (IndexedDB/localStorage); encrypted and older records stay locked and unchanged
Preflight and run requests send those keys from the WebView to the local backend over loopback
Local backend uses the submitted keys to authenticate with the selected provider
```

The experimental Tauri shell doesn't offer the web Settings key controls yet, so saving, unlocking, and migrating keys work only in the web workspace. Its Settings save path does not use the Windows Credential Manager adapter as its primary key store. By default, new key values are not encrypted by Assembly; anyone with access to the browser profile/OS account or same-origin JavaScript may be able to read them. In the web workspace, a passphrase added in Settings encrypts them, and each tab is then unlocked separately until it is locked, refreshed or closed. Encrypted records from older versions can be migrated there once with the previous passphrase or forgotten and re-added.

**Hosted website** (`POST /api/run`, SSE, stateless)
```text
Browser profile stores new keys locally in IndexedDB with a localStorage fallback; new records are not encrypted by Assembly unless the user adds a passphrase
/chat and Settings load the saved keys; with a passphrase, the tab asks for it before the keys can be used
Preflight requests send all saved model-provider keys to the hosted backend over HTTPS, independently of model selection; key-test requests send only the provider key being tested; run requests send all saved model-provider keys; the optional Tavily key is included only when Web Sources is active
Backend uses the keys transiently for that request/run; the Assembly application does not persist them to its database or disk
Search-provider logs record query lengths, not the raw query text; application logs avoid raw request bodies and key values are masked
A disconnect cancels the run; there is no re-attach and no web history on the server
```

Browser-stored keys are not protected by the operating system keychain, and by default they are not encrypted by Assembly. Same-origin JavaScript, including injected code in an XSS incident, can read saved keys while the workspace is open, or, with a passphrase, while they are unlocked. Hosting providers may process network traffic and keep their own operational logs under their policies.

## 10. Worked example (5-minute tier, medium question)

Question: "Is React better than Vue for a large cybersecurity platform?"

| Time | Step |
|---|---|
| 0:00 | Capacity check: Gemini, Groq, Cerebras available → plan for 4 agents, 2 rounds |
| 0:05 | Planner: technical comparison, medium, needs research |
| 0:15 | Solvers A (Gemini), B (Llama), C (Qwen) solve independently; Researcher searches ecosystem evidence |
| 1:15 | Positions published; consensus 0.62; disagreement on state-management scaling |
| 1:20 | Debate round: Critic (GPT-OSS) challenges claims; Researcher finds two supporting sources |
| 2:40 | Consensus 0.81; disagreement resolved; one open uncertainty on hiring market |
| 2:45 | Adversarial prompt: "assume the consensus is wrong" → counterargument weak |
| 3:30 | Consensus 0.88, new info low → finalize |
| 3:35 | Synthesis with sources and a note on remaining uncertainty |
| 4:10 | Answer delivered (under the 5:00 limit) |

---

# Part B — Build workflow (hackathon)

## 11. Phases and checklists

**Phase 0 — Make the MVP real (first)**
- [ ] Create free keys: Gemini, Groq, Cerebras (or OpenRouter), optionally Mistral
- [ ] Run one full question end to end
- [ ] Fix whatever breaks (expect JSON and rate-limit issues)

**Phase 1 — Reliability and capacity**
- [ ] Router uses model-family diversity (2 available families minimum; 3 recommended)
- [ ] Quota tracker and 429 cooldown
- [ ] Capacity-aware planner and tier fallback message
- [ ] Key-masking log filter and key-leak test
- [ ] Adversarial round trigger

**Phase 2 — Benchmark**
- [ ] 30–50 questions with expected answers or a rubric
- [ ] `run_single.py` (best single free model) and `run_assembly.py`
- [ ] Optional majority-vote baseline
- [ ] Blind grading script and a results table

**Phase 3 — Frontend**
- [ ] Next.js + TypeScript + Tailwind project
- [ ] Key Setup wizard with Test buttons
- [ ] Chat, time selector, progress view, answer view, history
- [ ] Desktop WebSocket client with `after_seq` re-attach; web SSE client with cancel-on-disconnect

**Phase 4 — Windows app**
- [ ] Next.js static export
- [ ] Backend bundled with PyInstaller
- [ ] Tauri shell starts the backend on a random local port with a token
- [ ] Keys in Credential Manager
- [ ] Installer builds and installs on a clean machine

**Phase 5 — Demo polish**
- [ ] Recorded replay fallback
- [ ] Benchmark results slide
- [ ] 10 full rehearsals; fix every failure you see

**Phase 6 — Website R1 (stateless; only if time allows or required)**
- [ ] Per-request keys over HTTPS, no login, no server storage (D8)
- [ ] Long-running backend host; one full 5-minute run tested on the host
- [ ] Never rely on an untested host for the live demo (see the PRD section 12.4 ladder)

## 12. Daily working loop

1. Pick one checklist item.
2. Write or update a test (use the mock provider).
3. Implement; run the app with real keys on one question.
4. Log what happened: calls used, time, consensus, failures.
5. Commit with a clear message; keep `main` always runnable.

## 13. Benchmark workflow

```text
questions.jsonl → run_single.py (best single free model) ─┐
                → run_assembly.py (tier: 5 min)           ├→ answers.csv → grade.py (blind) → results.md
                → run_vote.py (optional)                  ─┘
```

Grading rules: shuffle and hide system names; auto-check answers where possible; fixed rubric otherwise; record calls and time per run; report failures honestly.

## 14. Demo-day checklist

- [ ] Keys from at least 3 families added and tested that morning
- [ ] Provider dashboards checked for remaining daily quota
- [ ] Demo rung chosen from the PRD section 12.4 ladder (deployed R1 only if tested on the host; otherwise local stack, R2 app, or replay)
- [ ] Recorded replay ready and tested
- [ ] 3 rehearsed questions (one with a known single-model failure)
- [ ] Benchmark slide ready
- [ ] Backup: laptop charger, offline copy of slides, phone hotspot
- [ ] One-sentence pitch memorized: *"Ask once; a temporary expert team solves, challenges and verifies until the answer is strong enough."*

