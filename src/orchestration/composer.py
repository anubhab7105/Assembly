"""
Assembly — Final composer (docs/WORKFLOW.md section 6, final-answer wording).

Deterministic post-processing of the synthesizer output. No LLM calls:
everything here is a pure function of the team outputs, the consensus
score, and the cited sources, so it is cheap to unit-test.

- Confidence bands (WORKFLOW section 6, recalibrated 2026-12-10):
  score >= 0.80 → High (state the answer normally),
  0.50–0.79 → Moderate (answer + main remaining uncertainty),
  below 0.50 → Low (leading answer + main alternative + no-consensus note).
- The numbered Sources list contains ONLY sources referenced by evidence
  in the final answer ([n] markers in the text or numeric evidence
  source_ids). Every [n] marker left in the text is guaranteed to map to
  a real source; orphan markers become [?] with a warning.
- `VerificationSummary` records what the team actually did: agents,
  families, rounds, disagreements resolved, sources verified.
"""

import re
from dataclasses import dataclass, field
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field

from src.agents.base_agent import AgentOutput, SourceRef, is_successful_output

# Score bands for confidence labeling:
#   score >= 0.80 → High, 0.50–0.79 → Moderate, < 0.50 → Low.
HIGH_BAND = 0.80
MODERATE_BAND = 0.50

LABEL_HIGH = "High"
LABEL_MODERATE = "Moderate"
LABEL_LOW = "Low"

#: Markers like [2] that are part of a Markdown link ([2](url)) are links,
#: not citations — never touch those.
CITATION_RE = re.compile(r"\[(\d+)\](?!\()")

#: Evidence source_ids that count as references: "2" or "[2]".
EVIDENCE_REF_RE = re.compile(r"(?:\[([0-9]+)\]|([0-9]+))")

#: Prefix of the attribution footer synthesize() appends; the composer
#: lifts it off the body and re-attaches it after its own sections.
FOOTER_MARKER = "\n\n---\n🤖 This answer was assembled by "

MAX_NOTE_CHARS = 500
MAX_POSITION_QUOTE_CHARS = 500


def confidence_label_for_score(score: float) -> str:
    """High / Moderate / Low per the WORKFLOW section 6 bands."""
    clamped = min(1.0, max(0.0, score))
    if clamped >= HIGH_BAND:
        return LABEL_HIGH
    if clamped >= MODERATE_BAND:
        return LABEL_MODERATE
    return LABEL_LOW


def attribution_footer(agent_count: int, providers_used: list[str] | None) -> str:
    """Standard agent-attribution footer (shared with SynthesizerAgent)."""
    providers = providers_used or []
    provider_names = {
        "gemini": "Gemini",
        "groq": "Groq",
        "cerebras": "Cerebras",
        "openrouter": "OpenRouter",
        "huggingface": "Hugging Face",
    }
    display_names = [provider_names.get(p, p.title()) for p in providers]
    providers_str = ", ".join(display_names) if display_names else "multiple providers"
    return (
        f"\n\n---\n🤖 This answer was assembled by {agent_count} "
        f"AI agents powered by {providers_str}."
    )


def split_footer(text: str) -> tuple[str, str]:
    """Split a trailing attribution footer off the answer body.

    Returns (body, footer). The footer is empty when the marker is absent
    (e.g. direct unit-test inputs), in which case the caller rebuilds it.
    """
    index = text.rfind(FOOTER_MARKER)
    if index == -1:
        return text, ""
    return text[:index].rstrip(), text[index:]


def collect_citation_indices(text: str) -> list[int]:
    """1-based [n] citation indices in order of first appearance."""
    seen: list[int] = []
    for match in CITATION_RE.finditer(text or ""):
        index = int(match.group(1))
        if index not in seen:
            seen.append(index)
    return seen


def evidence_index(raw: str) -> int | None:
    match = EVIDENCE_REF_RE.fullmatch(raw.strip())
    if not match:
        return None
    try:
        return int(match.group(1) or match.group(2))
    except ValueError:
        return None


def evidence_referenced_indices(evidence: list) -> list[int]:
    """Resolved syntax only. Pool bounds are checked during composition."""
    indices: list[int] = []
    for item in evidence or []:
        raw = item.get("source_id", "") if isinstance(item, dict) else item.source_id
        index = evidence_index(str(raw or ""))
        if index is not None and index not in indices:
            indices.append(index)
    return indices


def renumber_citations(
    text: str, valid_old_indices: list[int]
) -> tuple[str, list[str]]:
    """Remap surviving [n] markers to a dense 1..K numbering.

    Markers pointing outside the surviving set become [?] so no dangling
    reference remains. Returns (rewritten text, warnings).
    """
    mapping = {old: new for new, old in enumerate(valid_old_indices, start=1)}
    warnings: list[str] = []

    def _replace(match: re.Match) -> str:
        old = int(match.group(1))
        if old in mapping:
            return f"[{mapping[old]}]"
        warnings.append(
            f"Citation [{old}] had no matching source and was flagged as [?]."
        )
        return "[?]"

    return CITATION_RE.sub(_replace, text or ""), warnings


def safe_source_url(url: str) -> str:
    """Return a renderable HTTP(S) URL, or an empty string for unsafe input.

    Source metadata can originate in model output. Never turn arbitrary
    schemes, credential-bearing URLs, malformed ports, or control/space
    characters into Markdown links.
    """
    value = (url or "").strip()
    if not value or "\\" in value or any(ord(char) <= 0x20 for char in value):
        return ""
    try:
        parts = urlsplit(value)
        if (
            parts.scheme.lower() not in {"http", "https"}
            or not parts.hostname
            or parts.username is not None
            or parts.password is not None
        ):
            return ""
        _ = parts.port
    except ValueError:
        return ""
    return value


def _literal_snippet(snippet: str) -> str:
    """Render one line of retrieved text as a CommonMark code span."""
    text = " ".join(snippet.split())
    if not text:
        return ""
    # A longer delimiter cannot close inside the excerpt. The parser strips
    # the padding spaces, which separate the delimiter from literal backticks.
    longest = max((len(run) for run in re.findall(r"`+", text)), default=0)
    delimiter = "`" * (longest + 1)
    return f"{delimiter} {text} {delimiter}"


def format_source_entry(number: int, source: SourceRef) -> str:
    """One numbered Markdown source line with a safe optional link."""
    title_text = " ".join((source.title or "").split()) or "Untitled source"
    # Titles are model-provided text too: escape Markdown link delimiters so
    # a hostile title cannot replace the destination or inject another link.
    slash = chr(92)
    title = (
        title_text.replace(slash, slash * 2)
        .replace("`", slash + "`")
        .replace("[", slash + "[")
        .replace("]", slash + "]")
    )
    url = safe_source_url(source.url)
    snippet = _literal_snippet(source.snippet)
    if url:
        # CommonMark consumes these escapes when parsing the destination.
        destination = url.replace("&", r"\&").replace("(", r"\(").replace(")", r"\)")
        line = f"{number}. [{title}]({destination})"
    else:
        line = f"{number}. {title}"
    if snippet:
        line += f" — {snippet}"
    return line


def build_uncertainty_note(
    uncertainties: list[str],
    open_disagreements: list[dict],
    average_confidence: float,
) -> str:
    """Bulleted 'what is uncertain' note; never empty when called."""
    lines = [str(item).strip() for item in uncertainties or [] if str(item).strip()]
    for item in open_disagreements or []:
        agent_id = item.get("agent_id", "?")
        family = item.get("family", "?")
        targets = item.get("disagrees_with", [])
        position = str(item.get("position", ""))[:MAX_NOTE_CHARS]
        lines.append(f"{agent_id} ({family}) disputes {targets}: {position}")
    if not lines:
        lines.append(
            f"Team confidence averaged {average_confidence:.0%} with limited "
            "supporting evidence."
        )
    return "\n".join(f"- {line}" for line in lines)


def build_alternatives_note(agent_outputs: list[AgentOutput]) -> str:
    """Strongest non-leading position, or an honest no-alternative note."""
    tallies: dict[str, dict] = {}
    for output in agent_outputs or []:
        position = (output.position or "").strip()
        if not position:
            continue
        entry = tallies.setdefault(position, {"holders": [], "confidence": 0.0})
        entry["holders"].append(output.agent_id or "?")
        entry["confidence"] += output.confidence or 0.0
    if len(tallies) < 2:
        return (
            "No distinct alternative emerged; the low score reflects limited "
            "confidence and evidence rather than open disagreement."
        )
    ranked = sorted(
        tallies.items(),
        key=lambda kv: (len(kv[1]["holders"]), kv[1]["confidence"]),
        reverse=True,
    )
    alternative, info = ranked[1]
    holders = ", ".join(info["holders"])
    total = sum(len(info_["holders"]) for _, info_ in ranked)
    return (
        f"Alternative (held by {len(info['holders'])} of {total} "
        f"agents — {holders}): {alternative[:MAX_POSITION_QUOTE_CHARS]}"
    )


@dataclass(frozen=True)
class VerificationSummary:
    """What the team actually did, in numbers."""

    agents: int = 0
    families: int = 0
    rounds: int = 0
    disagreements_resolved: int = 0
    sources_verified: int = 0
    citations_checked: int = 0
    citations_dropped: int = 0
    research_degraded: bool = False
    research_failures: int = 0
    circuit_breaker_trips: tuple[str, ...] = ()
    external_sources_used: bool = False
    sources_cited: int = 0
    sources_contradicted: int = 0
    claims_supported: int = 0
    claims_contradicted: int = 0
    claims_insufficient: int = 0
    claims_not_assessed: int = 0
    claims_corroborated: int = 0

    def to_dict(self) -> dict:
        return {
            "agents": self.agents,
            "families": self.families,
            "rounds": self.rounds,
            "disagreements_resolved": self.disagreements_resolved,
            "sources_verified": self.sources_verified,
            "citations_checked": self.citations_checked,
            "citations_dropped": self.citations_dropped,
            "research_degraded": self.research_degraded,
            "research_failures": self.research_failures,
            "circuit_breaker_trips": list(self.circuit_breaker_trips),
            "external_sources_used": self.external_sources_used,
            "sources_cited": self.sources_cited,
            "sources_contradicted": self.sources_contradicted,
            "claims_supported": self.claims_supported,
            "claims_contradicted": self.claims_contradicted,
            "claims_insufficient": self.claims_insufficient,
            "claims_not_assessed": self.claims_not_assessed,
            "claims_corroborated": self.claims_corroborated,
        }


AssessmentStatus = Literal[
    "not_assessed", "insufficient_evidence", "supported", "contradicted"
]
MAX_ASSESSMENT_CLAIM_CHARS = 500
MAX_ASSESSMENT_REASON_CHARS = 200


class ClaimSourceAssessment(BaseModel):
    """Backend-owned assessment of one claim against one candidate pool entry."""

    model_config = ConfigDict(frozen=True, extra="forbid")
    claim_id: str
    claim: str
    source_id: str
    status: AssessmentStatus = "not_assessed"
    reason: str = Field(
        default="Semantic support has not been assessed.",
        max_length=MAX_ASSESSMENT_REASON_CHARS,
    )


def _normalize_sources_pool(
    sources_pool: list[SourceRef] | dict[int, SourceRef],
) -> dict[int, SourceRef]:
    return (
        sources_pool
        if isinstance(sources_pool, dict)
        else dict(enumerate(sources_pool or [], 1))
    )


def extract_claim_source_candidates(
    synth_position: str,
    synth_evidence: list | None,
    sources_pool: list[SourceRef] | dict[int, SourceRef],
) -> tuple[list[ClaimSourceAssessment], list[int], list[int], int]:
    """Build default unassessed claim-source pairs from answer and evidence refs."""
    pool = _normalize_sources_pool(sources_pool)
    body, _old_footer = split_footer(synth_position or "")
    body = body.strip()

    referenced: list[int] = []
    for index in collect_citation_indices(body) + evidence_referenced_indices(
        synth_evidence
    ):
        if index not in referenced:
            referenced.append(index)
    valid_old = [index for index in referenced if index in pool]

    candidates: list[ClaimSourceAssessment] = []
    claim_ids: dict[str, str] = {}
    seen: set[tuple[str, int]] = set()
    malformed = 0
    for item in synth_evidence or []:
        claim = item.get("claim", "") if isinstance(item, dict) else item.claim
        ref = item.get("source_id", "") if isinstance(item, dict) else item.source_id
        index = evidence_index(str(ref or ""))
        if index is None or not claim.strip():
            malformed += 1
            continue
        if index not in valid_old or (claim, index) in seen:
            continue
        seen.add((claim, index))
        claim_id = claim_ids.setdefault(claim, f"claim-{len(claim_ids) + 1}")
        candidates.append(
            ClaimSourceAssessment(
                claim_id=claim_id, claim=claim, source_id=f"pool-{index}"
            )
        )
    return candidates, referenced, valid_old, malformed


def corroborated_claim_ids(
    assessments: list[ClaimSourceAssessment],
    sources_pool: list[SourceRef] | dict[int, SourceRef],
) -> frozenset[str]:
    """Return claim IDs supported by >=2 distinct domains with no contradictions."""
    from src.research.citation_manager import host_of, registrable_domain

    pool = _normalize_sources_pool(sources_pool)
    contradicted: set[str] = set()
    supported_domains: dict[str, set[str]] = {}
    for assessment in assessments:
        if assessment.status == "contradicted":
            contradicted.add(assessment.claim_id)
            continue
        if assessment.status != "supported":
            continue
        if not assessment.source_id.startswith("pool-"):
            continue
        raw_index = assessment.source_id.removeprefix("pool-")
        if not (raw_index.isascii() and raw_index.isdigit()):
            continue
        source = pool.get(int(raw_index))
        if source is None:
            continue
        safe_url = safe_source_url(source.url)
        if not safe_url:
            continue
        domain = registrable_domain(host_of(safe_url))
        if domain:
            supported_domains.setdefault(assessment.claim_id, set()).add(domain)

    return frozenset(
        claim_id
        for claim_id, domains in supported_domains.items()
        if claim_id not in contradicted and len(domains) >= 2
    )


@dataclass(frozen=True)
class ComposedAnswer:
    """Final user-facing answer bundle."""

    answer_markdown: str
    confidence_label: str
    uncertainty_note: str  # "" at High band
    alternatives_note: str  # "" at/above 0.60
    sources: list[SourceRef] = field(default_factory=list)
    verification: VerificationSummary = field(default_factory=VerificationSummary)
    warnings: list[str] = field(default_factory=list)
    score: float = 0.0
    assessments: list[ClaimSourceAssessment] = field(default_factory=list)
    # Stable pool ID -> 1-based citation in sources and answer_markdown.
    citation_numbers: dict[str, int] = field(default_factory=dict)
    corroborated_claims: frozenset[str] = field(default_factory=frozenset)


def compose_final_answer(
    agent_outputs: list[AgentOutput],
    consensus_score: float,
    open_disagreements: list[dict],
    sources_pool: list[SourceRef] | dict[int, SourceRef],
    debate_rounds: int,
    disagreements_resolved: int = 0,
    agent_count: int | None = None,
    providers_used: list[str] | None = None,
    synth_position: str = "",
    synth_uncertainty: list[str] | None = None,
    synth_evidence: list | None = None,
    research_degraded: bool = False,
    research_failures: int = 0,
    circuit_breaker_trips: list[str] | tuple[str, ...] | None = None,
    family_degraded: bool = False,
    missing_roles: list[str] | tuple[str, ...] | None = None,
    role_degraded: bool = False,
    claim_assessments: list[ClaimSourceAssessment] | None = None,
) -> ComposedAnswer:
    """Assemble the final Markdown answer with validated citations.

    Args:
        agent_outputs: the team's final outputs (for counts, confidence,
            and the alternatives analysis).
        consensus_score: final consensus score; drives the label and
            which notes appear.
        open_disagreements: consensus report's open disagreements.
        sources_pool: the selected answer's numbered sources (a list for dense slots);
            only [n]-referenced ones survive into the answer.
        debate_rounds: rounds run (verification summary).
        disagreements_resolved: disagreements opened then resolved.
        agent_count: team size for the footer (defaults to len(outputs)).
        providers_used: provider names for the footer.
        synth_position: synthesizer answer text (may carry its footer).
        synth_uncertainty: synthesizer remaining_uncertainty items.
        synth_evidence: synthesizer evidence items (source_ids count as refs).
        research_degraded: the researcher role produced no usable output;
            the answer carries an explicit reduced-research caveat.
        research_failures: researcher-role call failures this run.
        circuit_breaker_trips: "model on role" labels that tripped.
        family_degraded: true when the team's outputs lacked cross-family
            diversity (single model family), capping High to Moderate.
    """
    valid_outputs = [o for o in (agent_outputs or []) if is_successful_output(o)]
    score = min(1.0, max(0.0, consensus_score or 0.0))
    label = confidence_label_for_score(score)
    if (
        family_degraded or role_degraded or bool(missing_roles)
    ) and label == LABEL_HIGH:
        label = "Moderate"
    pool = _normalize_sources_pool(sources_pool)

    body, _old_footer = split_footer(synth_position or "")
    body = body.strip()

    # References in order of first appearance: text markers first, then
    # numeric evidence source_ids (both count as "referenced by evidence").
    base_assessments, referenced, valid_old, malformed = (
        extract_claim_source_candidates(synth_position, synth_evidence, pool)
    )
    dropped = [index for index in referenced if index not in valid_old]

    rewritten_body, rewrite_warnings = renumber_citations(body, valid_old)
    warnings = list(rewrite_warnings)
    if dropped:
        warnings.append(
            f"Dropped {len(dropped)} citation(s) with no matching source: "
            + ", ".join(f"[{index}]" for index in dropped)
            + "."
        )
    final_sources = [pool[index] for index in valid_old]
    citation_numbers = {
        f"pool-{index}": number for number, index in enumerate(valid_old, start=1)
    }

    # Source identity uses the original pool slot, independent of display numbering.
    overrides: dict[tuple[str, str], ClaimSourceAssessment] = {}
    for item in claim_assessments or []:
        overrides.setdefault((item.claim_id, item.source_id), item)

    assessments: list[ClaimSourceAssessment] = []
    for base in base_assessments:
        override = overrides.get((base.claim_id, base.source_id))
        if override is not None and override.claim == base.claim:
            assessments.append(
                ClaimSourceAssessment(
                    claim_id=base.claim_id,
                    claim=base.claim,
                    source_id=base.source_id,
                    status=override.status,
                    reason=override.reason,
                )
            )
        else:
            assessments.append(base)
    corroborated = corroborated_claim_ids(assessments, pool)
    if malformed:
        warnings.append(
            f"{malformed} evidence item(s) lacked a claim or valid source reference."
        )

    uncertainties = [str(item) for item in (synth_uncertainty or [])]
    if research_degraded:
        uncertainties.append(
            "Web research was degraded: the researcher role produced no "
            "usable output this run, so factual claims lack independent "
            "research verification — treat them with extra caution."
        )
        warnings.append(
            "Research degraded: no usable researcher output "
            f"({max(0, research_failures)} failed researcher call(s)); "
            "the answer reports reduced research."
        )
    missing_role_list = [str(r) for r in (missing_roles or []) if str(r).strip()]
    non_research_missing = [
        r for r in missing_role_list if not (research_degraded and r == "researcher")
    ]
    if non_research_missing:
        roles_str = ", ".join(non_research_missing)
        uncertainties.append(
            f"Incomplete team: unavailable role(s): {roles_str}. "
            "This best-effort answer was produced from the remaining valid contributions."
        )
        warnings.append(
            f"Degraded execution: unavailable role(s): {roles_str}; "
            "answer reflects partial team coverage."
        )
    if label == LABEL_HIGH and not uncertainties:
        uncertainty_note = ""
    elif label == LABEL_HIGH:
        uncertainty_note = "\n".join(f"- {line}" for line in uncertainties)
    else:
        confidences = [o.confidence or 0.0 for o in valid_outputs]
        average = sum(confidences) / len(confidences) if confidences else 0.0
        uncertainty_note = build_uncertainty_note(
            uncertainties, open_disagreements or [], average
        )

    if score < MODERATE_BAND:
        alternatives_note = build_alternatives_note(valid_outputs)
    else:
        alternatives_note = ""

    families = {o.family for o in valid_outputs if o.family}
    resolved = max(0, disagreements_resolved or 0)
    external_sources_used = bool(final_sources)
    verification = VerificationSummary(
        agents=len(valid_outputs),
        families=len(families),
        rounds=max(0, debate_rounds or 0),
        disagreements_resolved=resolved,
        sources_verified=len(
            {a.source_id for a in assessments if a.status == "supported"}
        ),
        citations_checked=len(referenced),
        citations_dropped=len(dropped),
        research_degraded=bool(research_degraded),
        research_failures=max(0, int(research_failures or 0)),
        circuit_breaker_trips=tuple(circuit_breaker_trips or ()),
        external_sources_used=external_sources_used,
        sources_cited=len(final_sources),
        sources_contradicted=len(
            {a.source_id for a in assessments if a.status == "contradicted"}
        ),
        claims_supported=sum(1 for a in assessments if a.status == "supported"),
        claims_contradicted=sum(1 for a in assessments if a.status == "contradicted"),
        claims_insufficient=sum(
            1 for a in assessments if a.status == "insufficient_evidence"
        ),
        claims_not_assessed=sum(1 for a in assessments if a.status == "not_assessed"),
        claims_corroborated=len(corroborated),
    )

    sections = [rewritten_body] if rewritten_body else []
    sections.append(f"**Confidence: {label}** — team consensus {score:.0%}.")
    if uncertainty_note:
        sections.append("### What is uncertain\n" + uncertainty_note)
    if alternatives_note:
        sections.append("### Main alternative\n" + alternatives_note)
    if final_sources:
        lines = [
            format_source_entry(number, source)
            for number, source in enumerate(final_sources, start=1)
        ]
        sections.append("### Sources\n" + "\n".join(lines))
    else:
        # Say so explicitly: silence about sources reads as an omission,
        # not as honesty. (Pool empty means nothing was even retrieved.)
        sections.append("### Sources\nNo external sources were used.")

    if agent_count is None:
        agent_count = len(agent_outputs or [])
    answer_markdown = "\n\n".join(sections) + attribution_footer(
        agent_count, providers_used
    )

    # Post-condition: every surviving [n] marker maps to a real source.
    orphans = [
        index
        for index in collect_citation_indices(answer_markdown)
        if not 1 <= index <= len(final_sources)
    ]
    if orphans:
        warnings.append(
            "Internal error: unmapped citations remain: "
            + ", ".join(f"[{index}]" for index in orphans)
            + "."
        )

    return ComposedAnswer(
        answer_markdown=answer_markdown,
        confidence_label=label,
        uncertainty_note=uncertainty_note,
        alternatives_note=alternatives_note,
        sources=final_sources,
        assessments=assessments,
        citation_numbers=citation_numbers,
        corroborated_claims=corroborated,
        verification=verification,
        warnings=warnings,
        score=score,
    )


def serialize_claim_assessments(composed: ComposedAnswer) -> list[dict]:
    """Serialize claim-source assessments into bounded wire-safe dicts."""
    serialized: list[dict] = []
    for assessment in composed.assessments:
        claim_text = " ".join(assessment.claim.split())
        if len(claim_text) > MAX_ASSESSMENT_CLAIM_CHARS:
            claim_text = claim_text[: MAX_ASSESSMENT_CLAIM_CHARS - 1].rstrip() + "…"
        reason_text = " ".join(assessment.reason.split())
        if len(reason_text) > MAX_ASSESSMENT_REASON_CHARS:
            reason_text = reason_text[: MAX_ASSESSMENT_REASON_CHARS - 1].rstrip() + "…"
        serialized.append(
            {
                "claim_id": assessment.claim_id,
                "claim": claim_text,
                "source_id": assessment.source_id,
                "citation_number": composed.citation_numbers.get(assessment.source_id),
                "status": assessment.status,
                "reason": reason_text,
                "corroborated": assessment.claim_id in composed.corroborated_claims,
            }
        )
    return serialized
