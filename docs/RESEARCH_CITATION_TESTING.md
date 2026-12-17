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

The synthesizer deduplicates team sources by URL before numbering them. The backend records each numbered entry that the sanitizer includes in the prompt. If the budget skips [4] but admits [5], [5] keeps its original identity and a reference to [4] produces a warning. The model may omit or reorder its returned source list without changing these numbers.

The composer uses the selected answer's prompt entries for both inline markers and evidence references. When synthesis fails, it uses the selected team member's own prompt entries. An answer produced without numbered sources has no resolvable numeric references. A claim can cite several sources, and a source can appear in several claims. Within this composition, identical claim text shares a claim ID. A source ID identifies its original pool slot even when its displayed citation number changes. The internal `ComposedAnswer.citation_numbers` maps each cited pool ID to its one-based display number. For example, if `pool-3` maps to 1, every assessment of that source resolves to `sources[0]` and citation [1]. Missing or invalid references produce warnings. Body-only citation markers participate in citation checks without inventing a claim.

Each resolved pair starts as `not_assessed`. A future assessment could report `supported`, `contradicted`, or `insufficient_evidence` when the available material cannot settle support. Source discovery, a safe link, and multiple independent domains each describe provenance. Establishing semantic support requires checking the source content against the specific claim.

The summary counts distinct cited pool entries with a supported assessment. With no evaluator, that count is zero. Zero conveys no judgment about truth. The assessment records stay in backend memory during composition. Phase 2 covers the evaluator, and Phase 3 covers reporting individual results through events, history, and the UI.
