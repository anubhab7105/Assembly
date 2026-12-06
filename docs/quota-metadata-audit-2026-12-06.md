# Provider quota metadata audit — 2026-12-06

This audit was performed against the provider's public documentation and the current `models.yaml`. It deliberately does **not** claim that public plan examples are the actual limits of the API keys configured by an Assembly user.

## Current catalog outcome

- **Gemini `gemini-3.8-flash`:** the selected AI Studio project's dashboard screenshot provides 5 RPM, 20 RPD, and 250,000 TPM. The official model documentation provides the 1,048,576-token context. The provider and model values are recorded with `quota_last_verified: 2026-12-06`.
- **Groq:** the Default Project Limits screenshot provides 30 RPM, 1,000 RPD, 8,000 TPM, and 200,000 TPD for each of the three configured models. Official model cards provide the context values. All four quota counters and contexts are represented in `models.yaml`; TPD uses the catalog's optional `tpd` field.
- **OpenRouter free variants:** retained the documented 20 RPM, but set RPD and TPM to `null`: the daily allowance depends on the user's lifetime credits and the key endpoint exposes the actual allowance, while no universal free-variant TPM is published. The configured free model pages publish 262,144-token context. The old `quota_last_verified` date is intentionally retained because the key's effective tier and limits have not been checked.
- **Mistral `mistral-small-latest`:** records 60 RPM (1 request/second), 20,000 TPM, and the 262,144-token context documented by the Mistral Small 4 model card. RPD remains `null` because the dashboard screenshot does not show a daily limit; the provider therefore remains excluded from routing.
- **Cerebras, NVIDIA, and Hugging Face:** no account-specific evidence was received for the configured endpoints/models. Their unknown fields and freshness metadata remain unfilled, so they remain excluded from routing.
- A verification date is advanced only when the corresponding account/project dashboard evidence was checked. Public documentation alone does not refresh account-specific quota freshness.

## Provider-by-provider findings

| Provider | Publicly verifiable now | Still required before marking quota metadata fresh |
|---|---|---|
| Google Gemini | The selected AI Studio project screenshot confirms `gemini-3.8-flash` at 5 RPM, 20 RPD, and 250,000 TPM; the official model card supplies 1,048,576 input context. | No missing quota field in the captured project screenshot. Recheck the same project's dashboard before the 14-day freshness window expires. |
| Groq | The Default Project Limits screenshot confirms 30 RPM, 1,000 RPD, 8,000 TPM, and 200,000 TPD for each configured model; official model cards supply the context values. | No missing required quota field in the captured project screenshot. Recheck the same project's dashboard before the 14-day freshness window expires. |
| Cerebras | Official docs publish separate Free Trial and Developer limits. For Free Trial, GPT-OSS 120B is 5 RPM / 30K uncached TPM / 90K total TPM / 1M TPD and 65K context; Qwen 3.8 27B is 300 RPM / 150K uncached TPM / 750K total TPM and 64K context. Developer limits differ: GPT-OSS 120B is 1K RPM / 500K uncached TPM / 1.5M total TPM and 131K context; Qwen is 300 RPM / 150K uncached TPM / 750K total TPM and 128K context. Org/project overrides can change these values. | Cloud Console → Limits for the actual project. Confirm whether the account is still on Free Trial or has moved to Developer/Pay-as-you-go. Assembly can represent one optional TPD value, but it cannot represent Cerebras' separate uncached and total TPM windows; do not flatten those TPM buckets into a misleading single value. Do not copy public tier limits into the catalog until the actual project tier and overrides are confirmed. |
| OpenRouter | Free model variants have 20 RPM. Their shared daily allowance is 50 requests below $10 lifetime credits purchased, and 1,000/day at/above $10. `GET /api/v1/key` returns `free_model_daily_requests.limit`. No universal free-variant TPM is published. Current configured free model pages publish 262,144-token context. | Read only the `free_model_daily_requests.limit` and relevant account tier information from `GET /api/v1/key`. Do not share the API key or the full response. |
| Mistral | The user's Admin Panel screenshot shows `mistral-small-2603` at 1 request/second (60 RPM) and 20,000 TPM. The official Mistral Small 4 model card documents 256K context and lists `mistral-small-latest` as an alias. | RPD is not shown. Keep it `null` and the provider unroutable unless the dashboard exposes a verified daily limit (or explicitly confirms no daily limit). |
| NVIDIA NIM | The NVIDIA pages for the configured Llama 3.1 8B, Llama 3.1 70B, and Mixtral 8x7B models currently mark their Free Endpoints as deprecated. Model context descriptions do not prove that the configured hosted API endpoint remains available or carries the same limits. | Confirm the exact NVIDIA endpoint/entitlement still used by the `integrate.api.nvidia.com` backend, and record its live model-specific quotas and applicable context limit. A provider/model migration may be needed separately from quota metadata. |
| Hugging Face Inference Providers | Current docs say Free users have no included monthly Inference Provider credits; PRO users receive $2/month and Team/Enterprise organizations $2/seat/month. Usage is pass-through to the underlying inference provider, so there is no single common RPM/RPD/TPM for these two models. | Confirm the HF account/billing tier and the actual underlying provider serving each model. Capture provider/model limits and the effective context cap from that serving provider. |

## Remaining evidence required

The outstanding items are below. Send only sanitized screenshots or the specified values; hide API keys, bearer tokens, secret values, email addresses, organization IDs, project IDs, and unrelated account details.

1. **OpenRouter:** From the authenticated `GET https://openrouter.ai/api/v1/key` response, share only `free_model_daily_requests.limit` and whether lifetime credits purchased are below or at/above $10. Never share the key or the complete response.
2. **Cerebras:** Cloud Console → Limits. Include the actual project plan/tier and both configured models' RPM, uncached TPM, total TPM, TPH/TPD (if shown), and context. The current schema/limiter should not flatten distinct uncached and total TPM buckets into one value.
3. **Mistral:** The current screenshot does not expose RPD. Confirm a numeric daily request limit or an explicit indication that no daily limit is enforced; otherwise leave RPD unknown.
4. **NVIDIA:** Confirm whether the existing `integrate.api.nvidia.com` endpoint remains available to the configured account and provide its current model-specific limits. The public Free Endpoints deprecation alone does not prove the separate endpoint's account status.
5. **Hugging Face:** Settings → Inference Providers / billing. Include the account plan and actual inference provider selected for each configured model, with that serving provider's limits.

A successful API-key test or HTTP 200 response is not evidence of numeric quotas. The final edit should only refresh `quota_last_verified` after the dashboard values, effective model limits, and provider plan are reconciled. Any unsupported field should remain `null`, which keeps that provider excluded from routing under the existing 14-day freshness policy.

## Official sources reviewed

- [Gemini 3.8 Flash model card](https://aistudio.google.com/docs/models/gemini-3.8-flash) — input/output token limits.
- [Gemini API rate limits](https://aistudio.google.com/docs/rate-limits) — per-project, model- and tier-dependent limits.
- [Groq rate limits](https://console.groq.com/docs/rate-limits) and [Supported Models](https://console.groq.com/docs/models) — public summaries and organization-specific limits.
- [Cerebras rate limits](https://inference-docs.cerebras.ai/support/rate-limits) and [Model Catalog](https://inference-docs.cerebras.ai/models/overview) — tier-specific quotas and context sizes.
- [OpenRouter limits](https://openrouter.ai/docs/api_reference/limits), [free model collection](https://openrouter.ai/collections/free-models/), [Gemma 4 free model](https://openrouter.ai/google/gemma-4-26b-a4b-it:free), and [Nemotron 3 Super free model](https://openrouter.ai/nvidia/nemotron-3-super-120b-a12b:free).
- [Mistral usage and rate limits](https://docs.mistral.ai/admin/billing-usage/usage-limits), [Mistral plan limits](https://docs.mistral.ai/admin/billing-usage/usage-limits/), and [Mistral Small 4 model card](https://docs.mistral.ai/models/model-cards/mistral-small-4-0-26-03).
- [NVIDIA Llama 3.1 8B](https://build.nvidia.com/meta/llama-3_1-8b-instruct), [Llama 3.1 70B](https://build.nvidia.com/meta/llama-3_1-70b-instruct), and [Mixtral 8x7B](https://build.nvidia.com/mistralai/mixtral-8x7b-instruct).
- [Hugging Face Inference Providers pricing and billing](https://huggingface.co/docs/inference-providers/pricing).


## 2026-12-06 dashboard screenshots received

The following corrections supersede the earlier provisional Groq and Mistral notes above.

### Groq — verified from Default Project → Limits

The user's authenticated Groq Console screenshot shows these project limits for all three configured models:

| Model | RPM | RPD | TPM | TPD | Context |
|---|---:|---:|---:|---:|---:|
| `openai/gpt-oss-120b` | 30 | 1,000 | 8,000 | 200,000 | 131,072 |
| `openai/gpt-oss-20b` | 30 | 1,000 | 8,000 | 200,000 | 131,072 |
| `qwen/qwen3.8-27b` | 30 | 1,000 | 8,000 | 200,000 | 131,042 |

RPM/RPD/TPM/TPD came from the user's **Default Project Limits** screenshot (dated 2026-12-06). The 29/30 shown in the UI is current usage against the 30 RPM limit. Context values came from the official model pages: [GPT-OSS 120B](https://console.groq.com/docs/model/openai/gpt-oss-120b), [GPT-OSS 20B](https://console.groq.com/docs/model/openai/gpt-oss-20b), and [Qwen 3.8 27B](https://console.groq.com/docs/model/qwen/qwen3.8-27b). The catalog supports optional `tpd`, and the quota limiter tracks daily token usage while the capacity planner includes `tpd_remaining` in its estimate. Each Groq model therefore records `tpd: 200000` from this dashboard evidence. TPD is optional and does not replace the four required fields (RPM, RPD, TPM, and context); `quota_last_verified` was refreshed to 2026-12-06.

### Mistral — verified from Admin Panel → API → Rate limits

The user's screenshot shows `mistral-small-2603` at **20,000 tokens/minute** and **1.00 request/second**, represented as 60 RPM. The official model card identifies `mistral-small-2603` as Mistral Small 4 and documents a 256K context window; it also lists `mistral-small-latest` as an alias: [Mistral Small 4 model card](https://docs.mistral.ai/models/model-cards/mistral-small-4-0-26-03).

The Admin limits screenshot does not show requests/day. Therefore `rpd` remains `null`; no daily request value or unlimited status is inferred. `quota_last_verified` records the date the visible RPS/TPM limits were checked, not a claim that every required field is known. Since RPD remains unknown, the existing readiness guard must continue to exclude this provider from routing.

### Additional screenshots received after the first dashboard batch

- **Gemini:** the later AI Studio screenshot explicitly shows the configured `Gemini 3.8 Flash` text-out model, with limits of **5 RPM, 250K TPM and 20 RPD** for the selected project. The earlier screenshot showing `Gemini 3.8 Live` was a different API category and was not used. The model context remains 1,048,576 from the official model documentation. These exact project values are now recorded in `models.yaml`, with `quota_last_verified: 2026-12-06`.
- **OpenRouter:** the later screenshot is the official Limits documentation page. It confirms that free variants have **20 RPM**, with **50 RPD** when lifetime credits purchased are below $10 and **1,000 RPD** when at least $10 has been purchased. It also confirms that `GET /api/v1/key` returns `free_model_daily_requests.limit`. This validates the catalog's conditional-policy comments, but does not reveal which value applies to the user's key. Keep `rpd: null` until only that response field or the applicable account tier is checked. The earlier activity screenshot is usage data, not a quota.
- **Cerebras, NVIDIA and Hugging Face:** no account-dashboard screenshots were included in this update. Their quota fields remain unchanged.

