"""Assembly — Application Configuration (stateless web + local desktop).

Web mode stores nothing server-side: no database file, no disk writes.
Desktop/dev modes keep a local SQLite file for run history.
"""

import secrets
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings

BASE_DIR = Path(__file__).resolve().parent.parent.parent

DESKTOP_TOKEN = secrets.token_hex(32)


class Settings(BaseSettings):
    """Central configuration loaded from .env file at process startup.

    Mutating the process environment later does not update this instance.
    Runtime provider-key writes belong to EnvKeyStore, which reads the live
    process environment. Other Settings values remain startup snapshots.
    """
    """Central configuration loaded from .env file at process startup.

    Mutating the process environment later does not update this instance.
    Runtime provider-key writes belong to EnvKeyStore, which reads the live
    process environment. Other Settings values remain startup snapshots.
    """

    # ── Application ──────────────────────────────────────────────────
    app_name: str = "Assembly"
    app_env: str = "development"
    debug: bool = True
    host: str = "0.0.0.0"
    port: int = 8000
    # Key backend selector: web (per-request keys, stateless) |
    # desktop (OS keyring + local SQLite) | dev (env keys + local SQLite).
    app_mode: Literal["web", "desktop", "dev"] = "dev"
    desktop_token: str = DESKTOP_TOKEN

    # ── Frontend / CORS allow-list ───────────────────────────────────
    # Comma-separated origins also accepted via CORS_ALLOW_LIST.
    frontend_url: str = ""
    cors_allow_list: str = ""

    # ── Stateless run registry (web) ─────────────────────────────────
    run_ttl_seconds: int = 3600
    max_concurrent_runs: int = 20
    sse_heartbeat_seconds: int = 15

    # ── Abuse protection (no accounts) ───────────────────────────────
    max_body_bytes: int = 1024 * 1024
    # /api/run carries inline UTF-8 attachments up to 50 MiB combined plus JSON escaping/metadata.
    max_run_body_bytes: int = 105 * 1024 * 1024
    max_question_chars: int = 2000
    rate_limit_run_per_min_per_ip: int = 5
    rate_limit_preflight_per_min_per_ip: int = 10
    rate_limit_key_test_per_min_per_ip: int = 10
    # Validation failures (422/413) count here, never against the run
    # budget above: looser on purpose so a typo never blocks a real run.
    rate_limit_invalid_per_min_per_ip: int = 30

    # ── Client IP behind proxies ───────────────────────────────────────
    # How many trusted proxy hops sit in front of this server. The
    # forwarded chain is used ONLY when this is greater than 0; with the
    # default 0 any X-Forwarded-For/Forwarded header is ignored outright
    # so spoofed headers cannot fake a client IP (and rate-limit bucket).
    trusted_proxy_count: int = 0

    # ── Quota salt (dedicated HMAC salt for key fingerprinting) ──────
    quota_salt: SecretStr = Field(default=SecretStr(""))

    # ── AI Provider API Keys (dev mode only) ─────────────────────────
    gemini_api_key: SecretStr = Field(default=SecretStr(""))
    groq_api_key: SecretStr = Field(default=SecretStr(""))
    cerebras_api_key: SecretStr = Field(default=SecretStr(""))
    openrouter_api_key: SecretStr = Field(default=SecretStr(""))
    mistral_api_key: SecretStr = Field(default=SecretStr(""))
    nvidia_api_key: SecretStr = Field(default=SecretStr(""))
    huggingface_api_key: SecretStr = Field(default=SecretStr(""))

    # ── Research / Web Search ────────────────────────────────────────
    tavily_api_key: SecretStr = Field(default=SecretStr(""))
    # Web mode ignores the server-side Tavily key unless this is true
    # (BYOK: search keys arrive per request; see search_keys on RunRequest).
    allow_server_search_key: bool = False

    # ── Budget Defaults ──────────────────────────────────────────────
    max_tokens_per_execution: int = 100_000
    max_searches_per_execution: int = 20

    # ── Reasoning-token reserve for pre-send tpm leases ────────────────
    # Reasoning/thinking tokens bill against per-minute token windows but
    # are only reported AFTER the call, so the quota lease reserves this
    # measured average up front (fail-safe direction: over-reserving only
    # waits, under-reserving trips 429s). Measured on live runs:
    # OpenRouter nemotron critic calls reported 294–1196 reasoning tokens;
    # Gemini reported 0. Re-measure with the per-stage stats when the
    # benchmark grows the sample.
    tokens_reasoning_reserve: int = 700

    # ── Per-stage measured token usage (replaces the AVG_TOKENS_PER_CALL=2000
    # guess from feat/per-model-limits) ─────────────────────────────────
    # Measured on a real 5-minute-tier run (see source_run_id/date below).
    # Values are total tokens per LLM call (input + output as reported by
    # the provider; reasoning tokens are included in output/total when the
    # provider reports them, e.g. OpenRouter nemotron reported 294–1196
    # reasoning tokens per critic call; Gemini reported 0).
    # Breakdown (avg in/out/total, successful calls only):
    #   planner:   325/73/398    (n=1, gemini-3.8-flash)
    #   solve:     513/613/1126  (n=2: solver 440/443/883, critic 586/782/1368)
    #   debate:    876/607/1484  (n=3: 791/412/1203, 791/379/1170, 1047/1031/2078)
    #   synthesis: 1043/1202/2245 (n=1, gemini-3.8-flash)
    # Averages drive capacity math (tpm/tpd → calls); p90 drives worst-case
    # preflight. n=1 run (small sample — re-measure after the benchmark).
    # Source run: question "Is React better than Vue for a large
    # cybersecurity platform?", 3 agents (solver/critic/researcher),
    # researcher (groq gpt-oss-20b) failed all calls with
    # "Tool choice is none, but model called a tool" (0 tokens, excluded
    # from averages); no adversarial round triggered (consensus never hit
    # the early-agreement tripwire), so adversarial reuses debate values.
    token_stats_source_run_id: str = "debug-5m-001"
    token_stats_source_date: str = "2026-10-09"
    tokens_planner_avg: int = 398
    tokens_planner_p90: int = 398
    tokens_solve_avg: int = 1126
    tokens_solve_p90: int = 1368
    tokens_debate_avg: int = 1484
    tokens_debate_p90: int = 2078
    tokens_adversarial_avg: int = 1484
    tokens_adversarial_p90: int = 2078
    tokens_synthesis_avg: int = 2245
    tokens_synthesis_p90: int = 2245

    # ── Consensus scoring (docs/WORKFLOW.md section 6) ───────────────
    consensus_w_agreement: float = 0.30
    consensus_w_confidence: float = 0.20
    consensus_w_evidence: float = 0.25
    consensus_w_contradiction: float = 0.15
    consensus_w_stability: float = 0.10
    consensus_finalize_threshold: float = 0.85
    consensus_new_info_threshold: float = 0.15
    consensus_contradiction_limit: float = 0.20
    consensus_evidence_floor: float = 0.50

    # ── Debate stagnation guard (FR-5, WORKFLOW section 6) ────────────
    # RoundDelta thresholds: a debate round with no position change, no
    # confidence shift above epsilon, no new evidence/sources, no
    # disagreement open/resolve, and no contradiction change is stagnant.
    stagnation_conf_epsilon: float = 0.05
    stagnation_contradiction_epsilon: float = 0.05
    stagnation_enabled: bool = True

    model_config = {
        "env_file": str(BASE_DIR / ".env"),
        "env_file_encoding": "utf-8",
        "extra": "ignore",
    }

    @property
    def is_web(self) -> bool:
        return self.app_mode == "web"

    @property
    def effective_database_url(self) -> str:
        """Desktop/dev SQLite URL. Web mode has no database — raises."""
        if self.is_web:
            raise RuntimeError("Web mode is stateless: no database URL.")
        import os
        import tempfile

        import platformdirs

        data_dir = Path(platformdirs.user_data_dir("Assembly", "Assembly"))
        try:
            data_dir.mkdir(parents=True, exist_ok=True)
        except OSError:
            # Containers often run as a user with no writable home
            # (e.g. Render/Docker non-root). Fall back to the system temp
            # dir so local-history boot never kills startup.
            data_dir = Path(tempfile.gettempdir()) / "assembly"
            data_dir.mkdir(parents=True, exist_ok=True)
            if not os.access(data_dir, os.W_OK):
                raise
        return f"sqlite:///{data_dir / 'assembly.db'}"

    @property
    def is_production(self) -> bool:
        return self.app_env == "production"

    @property
    def cors_origins(self) -> list[str]:
        """Allowed CORS origins.

        Explicit CORS_ALLOW_LIST (or frontend_url) always wins. Otherwise
        the development default allows the local Next.js dev servers only.
        Production serves no implicit default: ``require_cors_allow_list``
        (called at startup) refuses to boot web/production without one.
        """
        origins: list[str] = []
        if self.frontend_url:
            origins.append(self.frontend_url.rstrip("/") or self.frontend_url)
        if self.cors_allow_list:
            origins.extend(
                o.strip().rstrip("/")
                for o in self.cors_allow_list.split(",")
                if o.strip()
            )
        # Dedupe, preserve order.
        seen: set[str] = set()
        out: list[str] = []
        for o in origins:
            if o and o not in seen:
                seen.add(o)
                out.append(o)
        if out:
            return out
        if self.is_production:
            return []
        # Desktop serves a Tauri webview (custom scheme origin), so it
        # keeps the open local default; dev servers get the loopback pair.
        if self.app_mode == "desktop":
            return ["*"]
        if self.is_web:
            return []
        return ["http://localhost:3000", "http://127.0.0.1:3000"]

    def has_provider(self, provider: str) -> bool:
        """Check if an API key is configured for a provider (dev only)."""
        key_map = {
            "gemini": self.gemini_api_key,
            "groq": self.groq_api_key,
            "cerebras": self.cerebras_api_key,
            "openrouter": self.openrouter_api_key,
            "mistral": self.mistral_api_key,
            "nvidia": self.nvidia_api_key,
            "huggingface": self.huggingface_api_key,
        }
        raw = key_map.get(provider)
        key = raw.get_secret_value() if isinstance(raw, SecretStr) else (raw or "")
        placeholders = (
            "sk-your",
            "your-",
            "gsk_your",
            "hf_your",
            "csk_your",
            "xpl_your",
            "nvapi-your",
        )
        return bool(key) and not any(key.startswith(p) for p in placeholders)


# ── Singleton ────────────────────────────────────────────────────────
settings = Settings()
