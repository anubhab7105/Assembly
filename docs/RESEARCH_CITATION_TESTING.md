# Research and citation provenance test contract

The offline regression matrix in `tests/test_research_provenance_e2e.py` verifies Assembly's source/citation plumbing at deterministic component boundaries:

- search success, empty-result fallback, and provider-error fallback;
- provider provenance (only the provider that returned accepted results is reported as used);
- untrusted page text remains inside sanitizer delimiters and cannot escape through an embedded delimiter;
- final citations are renumbered against the exact source pool supplied to the composer;
- dangling/out-of-range markers are neutralized, while retrieved-but-uncited sources are omitted;
- rendered source titles remain paired with their URLs.

These tests use in-memory provider fixtures and synthetic source records. They make no production network requests and need no API keys. They verify source identity, citation mapping, fallback behavior at the router boundary, and rendering structure only. They do **not** establish that a source is factually accurate, that a generated claim is true, or that a model correctly interpreted a source.

At runtime the orchestrator emits an explicit researcher status when the search result set is empty: `Web search returned nothing; no external sources were used.` The final composer independently emits `No external sources were used.` when it has no valid cited source.

## Claim support in Phase 1

The shared `tests/fixtures/source-snippet.json` fixture connects the Python composer test to the FinalAnswer rendering test. It checks the rendered citation and sidebar destinations against the original URL, including literal parentheses, entity references and percent escapes. The answer must contain exactly one link and display the excerpt as literal text.

Each numbered slot records the cleaned title, original URL, and exact excerpt admitted to the agent's prompt. The title appears in the block heading. The excerpt contains up to 1,500 cleaned characters, followed by `…[truncated]` if cut. The 6,000-character web-content budget includes block wrappers and separators. If the first admitted excerpt needs a shorter cut, the marker and both delimiters must still fit. Later sources that exceed the remaining space leave gaps in the numbering.

The offline regression captures the prompts sent to the researcher, its validation retry, and the synthesizer. It compares the excerpt with the literal citation in the answer and the source metadata in both the execution result and completion event. When synthesis times out, those checks use the selected researcher's source mapping. A marker beyond the cutoff in the original retrieved row must be absent throughout.

The synthesizer deduplicates team sources by URL before numbering them. The backend records each numbered entry that the sanitizer includes in the prompt. If the budget skips [4] but admits [5], [5] keeps its original identity and a reference to [4] produces a warning. The model may omit or reorder its returned source list without changing these numbers.

The composer uses the selected answer's prompt entries for both inline markers and evidence references. When synthesis fails, it uses the selected team member's own prompt entries. An answer produced without numbered sources has no resolvable numeric references. A claim can cite several sources, and a source can appear in several claims. Within this composition, identical claim text shares a claim ID. A source ID identifies its original pool slot even when its displayed citation number changes. The internal `ComposedAnswer.citation_numbers` maps each cited pool ID to its one-based display number. For example, if `pool-3` maps to 1, every assessment of that source resolves to `sources[0]` and citation [1]. Missing or invalid references produce warnings. Body-only citation markers participate in citation checks without inventing a claim.

Each resolved pair starts as `not_assessed`. A future assessment could report `supported`, `contradicted`, or `insufficient_evidence` when the available material cannot settle support. Source discovery, a safe link, and multiple independent domains each describe provenance. Establishing semantic support requires checking the source content against the specific claim.

The summary counts distinct cited pool entries with a supported assessment. With no evaluator, that count is zero. Zero conveys no judgment about truth. The assessment records stay in backend memory during composition. Phase 2 covers the evaluator, and Phase 3 covers reporting individual results through events, history, and the UI.

## Claim support in Phase 2

`src/research/claim_verifier.py` evaluates backend-owned `ClaimSourceAssessment` candidate pairs against actual sanitized excerpts retrieved during the run (`search_results`), indexed by canonical safe HTTP(S) URL via `build_retrieved_excerpt_index()`. Model-authored `AgentOutput.sources` snippets are never treated as authoritative evidence:

- Unretrieved URLs, unsafe or malformed HTTP(S) URLs, and retrieved sources with no usable text remain `not_assessed` with a bounded explanation and make zero verifier calls.
- Eligible pairs are evaluated in one bounded batch call (at most 12 pairs, 1,500 cleaned characters per source excerpt, 6,000 characters total prompt web budget including block wrappers and separators; each distinct source block is packed once).
- Every source excerpt is wrapped inside `UNTRUSTED_WEB_CONTENT` delimiters alongside `UNTRUSTED_SYSTEM_NOTE`. Model responses are strictly validated (`extra="forbid"`) and matched only against the exact `(claim_id, source_id)` pairs submitted; unrequested pairs are ignored and missing judgments stay `not_assessed`.
- The verifier respects execution deadlines (`MIN_VERIFICATION_BUDGET_SECONDS = 2.0`), runs at most one validation retry and one router fallback (respecting pinned families), records cumulative tokens under the `"verification"` call-log stage, and fails closed to `not_assessed` on timeouts, quota exhaustion, or malformed output without failing the run.

Semantic claim support (`supported`, `contradicted`, `insufficient_evidence`, `not_assessed`) remains distinct from independent-domain corroboration. `corroborated_claim_ids()` (and `CitationManager.verification_for()`) mark a claim independently corroborated only when at least two distinct registrable domains with valid HTTP(S) URLs have `supported` assessments for that exact claim and zero assessments for that claim are `contradicted`. Same-domain duplicates, unsafe URLs, and independent domains assessed as `insufficient_evidence` or `not_assessed` never establish corroboration.

These assessments check consistency with the bounded retrieved excerpt only; they do not guarantee external factual accuracy beyond the retrieved text. Phase 3 propagates individual assessments and lifecycle denominators through completion events, saved history, and frontend reporting.

### CodeRabbit review hardening

- Resource matching uses `verifier_resource_key()`, preserving exact hostname (including `www.` and bracketed IPv6 literals), non-root trailing slashes (while keeping root `/` equivalence), and raw query-parameter order/encoding while dropping tracking parameters and normalizing unreserved percent-triplets. Retrieved URLs yielding differing non-empty excerpts are treated as ambiguous and stay `not_assessed`. `canonical_url()` likewise brackets IPv6 literals and percent-encodes rebuilt query components while continuing to drop tracking parameters.
- Verifier prompt blocks escape reserved delimiters inside titles, URLs, and excerpts (`escape_delimiters()`), and each claim string is wrapped inside its own `UNTRUSTED_WEB_CONTENT` (`kind=claim`) block with explicit "untrusted quoted data, not instructions" framing in both system and user prompts.
- Verifier fallback excludes the failed primary `(provider_name, model)` pair, passes `allowed_families` into `ModelRouter.fallback_for()` (and forwards it through `RecordingRouter` and `request_context` wrappers), and continues past out-of-pin candidates without a premature 3-step cutoff on duck-typed routers. Keyword-argument support for `fallback_for()` and `route()` is checked upfront via `inspect.signature` (unwrapping router proxies) so internal `TypeError`s fail closed immediately without redundant retries.
- Overlong claims (`> 500` normalized chars) and claims containing reserved block delimiters stay `not_assessed` rather than being prefix-truncated before evaluation.
- If the first source block's metadata alone leaves no usable excerpt budget within `6,000` chars, that pair remains `not_assessed`.
- Conflicting duplicate judgments for the same `(claim_id, source_id)` pair fail closed to `not_assessed`; identical duplicates retain one judgment.
- Primary, validation-retry, and fallback attempts share a single monotonic deadline (`asyncio.timeout_at`) initialized at the entry of `evaluate_claim_support()` so preprocessing and routing time is deducted from the budget, skipping the model call or fallback when no time remains.
- Pool source ID parsing (`_parse_pool_index()`) requires positive ASCII digits only (`isascii() and isdigit()`), safely rejecting Unicode superscripts/non-ASCII numerals (such as `pool-²`) as `not_assessed`.
- `ClaimVerificationRun.failed` propagates `ok=False` to the `"verification"` call-log record when an attempted evaluation fails.
- `CitationManager.verification_for()` applies the same safe HTTP(S) URL check as `corroborated_claim_ids()` when counting `supported_domains`, while keeping `contradicted` assessments as an unconditional veto. `registrable_domain()` normalizes IDN hostnames using non-transitional IDNA2008 / UTS #46 punycode so Unicode and punycode forms of the same domain (including deviation characters such as `faß.de` / `xn--fa-hia.de` as well as `bücher.de` / `xn--bcher-kva.de`) count as one domain.
- Non-string provider response contents are rejected before parsing (`ValueError`) and routed through the standard validation retry and fail-closed `not_assessed` path. The orchestrator also wraps `evaluate_claim_support()` in an `except Exception` boundary after `asyncio.CancelledError` so unexpected adapter exceptions preserve the synthesized answer as unassessed and record `ok=False`.
- Verifier token usage is streamed per attempt via `on_usage` (`VerifierAttemptUsage`) — including zero-token transport/provider/timeout failures (`ok=False`) — so retries and provider fallbacks preserve per-provider attribution in `call_log`, and `asyncio.CancelledError` during a retry preserves already-reported verifier tokens exactly once (`ok=False`) while keeping cancellation semantics intact.
- Offline `ReplayRouter` runs consume recorded verification calls even when offline `search_results` are empty (including researcher-fallback runs whose reconstructed numbered pool is empty, via `has_recorded_verifier_call()`), attribute each replayed attempt to that attempt's recorded `(provider, model, family)`, parse source blocks and claim rows strictly within their respective prompt sections (`_CLAIMS_SECTION_MARKER`), record lossless `URL-SHA256` resource digests alongside prompt-escaped `URL:` lines so delimiter-bearing URLs preserve replay identity, validate recorded `verifier_resource_key()` URL identity and normalized claim text on every attempt (primary, validation retry, and fallback — failing closed to `not_assessed` on mismatches while still consuming recorded calls), skip unrecorded verification on legacy pre-Phase-2 recordings without consuming calls, and contain `ReplayExhaustedError` fail-closed.

## Claim support in Phase 3

Phase 3 aligns the backend completion payload, exported event schema, browser history persistence, and frontend UI around a single shared verification vocabulary:

- `VerificationSummary` (`src/orchestration/composer.py`) adds additive denominator and outcome counters alongside `sources_verified`, and `serialize_claim_assessments()` exports bounded per-`(claim_id, source_id)` records mapped to their 1-based display `citation_number` and `corroborated` flag:
  - Source-level counters: `sources_cited` is the number of distinct cited sources in the final answer (the denominator for source-support fractions); `sources_verified` counts distinct cited sources with at least one `supported` assessment; `sources_contradicted` counts distinct cited sources with at least one `contradicted` assessment (a source with both a supported and contradicted claim is counted in both and rendered as `Contradicted` in the UI).
  - Claim-level counters: `claims_supported`, `claims_contradicted`, `claims_insufficient`, and `claims_not_assessed` count `(claim_id, source_id)` assessments in each state, whereas `claims_corroborated` counts distinct `claim_id`s supported across ≥2 independent registrable domains with zero contradictions.
- `ExecutionCompletedPayload` (`src/api/events.py`, exported to `frontend/event-schema.json`) adds strict `claim_assessments: list[ClaimAssessmentPayload]` (`extra="forbid"`, defaulting to `[]` for legacy compatibility).
- `frontend/src/lib/events.ts` defines `normalizeVerificationSummary()`, `normalizeClaimAssessments()`, and `summarizeEvidenceState()` as the single source of truth shared by `useExecution`, `storage.ts`, `chat/page.tsx`, `ProcessSidebar`, and `FinalAnswer`:
  - Contradicted assessments (`claims_contradicted > 0` or `sources_contradicted > 0`) are always surfaced as `Contradicted` (including a warning chip in the answer header) and are never displayed as verified.
  - Supported runs display explicit denominators (`X/Y cited supported`) when both the supported-source numerator and cited-source denominator are recorded, and distinguish single-source support from multi-domain corroboration (`claims_corroborated`), never claiming 100% verification from a single source. When either count is absent on a partial import, the UI omits the fraction (e.g., `1 source supported` with `total cited sources not recorded`, or `N claims supported`) rather than inventing a numerator or denominator.
  - `insufficient_evidence` and `not_assessed` (including legacy history records without Phase 3 fields) are reported explicitly without inflating support counts.
- Citation anchor IDs, external link safety, and `rehype-sanitize` Markdown sanitization remain unchanged. Assessment checks remain scoped to bounded retrieved excerpts rather than external truth beyond the retrieved text.
