# Provider quota metadata audit — 2026-12-06

This audit was performed against the provider's public documentation and the current `models.yaml`. It deliberately does **not** claim that public plan examples are the actual limits of the API keys configured by an Assembly user.

## Safe changes made in this branch

- Gemini `gemini-3.8-flash`: filled the published model input context limit as `1,048,576`. RPM, RPD, and TPM remain unknown because Google applies them per project and tier, and AI Studio exposes the active values for the selected project.
- OpenRouter free variants: kept the documented `20 RPM`, changed `RPD` to `null` because the daily cap is conditional (50/day below $10 lifetime credits purchased; 1,000/day at/above $10), and changed `TPM` from `unlimited` to `null` because there is no universal token-throughput cap for all free model providers. The two configured free variants both publish a 262,144-token context. The old `quota_last_verified` date was intentionally **not** refreshed because the key's credit tier and effective limits have not been checked.
- Mistral `mistral-small-latest`: filled the model context as `262,144`; the current official alias maps to Mistral Small 4 (v26.03). Account rate limits remain unknown.
- No provider's `quota_last_verified` date was advanced based only on public documentation.

## Provider-by-provider findings

| Provider | Publicly verifiable now | Still required before marking quota metadata fresh |
|---|---|---|
| Google Gemini | `gemini-3.8-flash` input context: 1,048,576 tokens. Google says RPM/TPM/RPD depend on model, project, and usage tier. | AI Studio → Rate Limits for the exact project/key used by Assembly: RPM, TPM, RPD, and usage tier. |
| Groq | The rate-limit page says its table is a high-level summary and directs users to the organization Limits page for exact values. The current Supported Models page and rate-limit summary do not agree on all Developer-plan numbers for GPT-OSS, so I did not overwrite the October account observations. | Console → organization Settings → Limits. Capture actual per-model RPM, RPD, TPM, TPD, and effective per-request context cap for the exact organization. |
| Cerebras | Official docs publish separate Free Trial and Developer limits. For Free Trial, GPT-OSS 120B is 5 RPM / 30K uncached TPM / 90K total TPM / 1M TPD and 65K context; Qwen 3.8 27B is 300 RPM / 150K uncached TPM / 750K total TPM and 64K context. Developer limits differ: GPT-OSS 120B is 1K RPM / 500K uncached TPM / 1.5M total TPM and 131K context; Qwen is 300 RPM / 150K uncached TPM / 750K total TPM and 128K context. Org/project overrides can change these values. | Cloud Console → Limits for the actual project. Confirm whether the account is still on Free Trial or has moved to Developer/Pay-as-you-go. Assembly's present schema cannot fully represent Cerebras' separate uncached/total TPM buckets or GPT-OSS TPD; do not flatten these into a misleading single figure without deciding how the limiter should interpret them. |
| OpenRouter | Free model variants have 20 RPM. Their shared daily allowance is 50 requests below $10 lifetime credits purchased, and 1,000/day at/above $10. `GET /api/v1/key` returns `free_model_daily_requests.limit`. No universal free-variant TPM is published. Current configured free model pages publish 262,144-token context. | Read only the `free_model_daily_requests.limit` and relevant account tier information from `GET /api/v1/key`. Do not share the API key or the full response. |
| Mistral | `mistral-small-latest` currently resolves to Mistral Small 4 (v26.03), with 256K context. Completion limits are listed per model in Admin Panel → API → Rate limits. Mistral's Free mode does not include API usage; API calls require a plan with API usage or prepaid credits. | Confirm account plan/API access, then capture the model's requests-per-second and tokens-per-minute values from Admin Panel → API → Rate limits. |
| NVIDIA NIM | The NVIDIA pages for the configured Llama 3.1 8B, Llama 3.1 70B, and Mixtral 8x7B models currently mark their Free Endpoints as deprecated. Model context descriptions do not prove that the configured hosted API endpoint remains available or carries the same limits. | Confirm the exact NVIDIA endpoint/entitlement still used by the `integrate.api.nvidia.com` backend, and record its live model-specific quotas and applicable context limit. A provider/model migration may be needed separately from quota metadata. |
| Hugging Face Inference Providers | Current docs say Free users have no included monthly Inference Provider credits; PRO users receive $2/month and Team/Enterprise organizations $2/seat/month. Usage is pass-through to the underlying inference provider, so there is no single common RPM/RPD/TPM for these two models. | Confirm the HF account/billing tier and the actual underlying provider serving each model. Capture provider/model limits and the effective context cap from that serving provider. |

## Manual evidence to send for the final update

Please send **sanitized screenshots or just the values** below. Hide API keys, bearer tokens, secret values, email addresses, organization IDs, project IDs, and any unrelated account details.

1. **Gemini:** AI Studio → Rate Limits, with the correct project selected. Include the usage tier and `gemini-3.8-flash` RPM, TPM, and RPD.
2. **Groq:** Console → Settings → Limits. Include the three configured models and their RPM/RPD/TPM (and TPD, if shown), plus the effective per-request context limit.
3. **Cerebras:** Cloud Console → Limits. Include plan/tier and the two configured models' RPM, uncached TPM, total TPM, TPH/TPD (if shown), and context.
4. **OpenRouter:** From the authenticated `GET https://openrouter.ai/api/v1/key` response, share only `free_model_daily_requests.limit` (and whether the account has purchased at least $10 in lifetime credits). Never share the key or the complete response.
5. **Mistral:** Admin Panel → API → Rate limits. Include plan/API access status and the `mistral-small-latest` requests-per-second and tokens-per-minute values.
6. **NVIDIA:** Confirm whether the existing hosted endpoint is still usable and provide its displayed model-specific limits. If the free endpoints are no longer available to your account, say so.
7. **Hugging Face:** Settings → Inference Providers / billing. Include the account plan and the actual inference provider selected for each configured model, with the provider's model limits.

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

RPM/RPD/TPM/TPD came from the user's **Default Project Limits** screenshot (dated 2026-12-06). The 29/30 shown in the UI is current usage against the 30 RPM limit. Context values came from the official model pages: [GPT-OSS 120B](https://console.groq.com/docs/model/openai/gpt-oss-120b), [GPT-OSS 20B](https://console.groq.com/docs/model/openai/gpt-oss-20b), and [Qwen 3.8 27B](https://console.groq.com/docs/model/qwen/qwen3.8-27b). The current catalog schema has no TPD property, so 200,000 TPD is retained in comments/audit documentation rather than added as an unsupported YAML field. `quota_last_verified` was refreshed to 2026-12-06.

### Mistral — verified from Admin Panel → API → Rate limits

The user's screenshot shows `mistral-small-2603` at **20,000 tokens/minute** and **1.00 request/second**, represented as 60 RPM. The official model card identifies `mistral-small-2603` as Mistral Small 4 and documents a 256K context window; it also lists `mistral-small-latest` as an alias: [Mistral Small 4 model card](https://docs.mistral.ai/models/model-cards/mistral-small-4-0-26-03).

The Admin limits screenshot does not show requests/day. Therefore `rpd` remains `null`; no daily request value or unlimited status is inferred. `quota_last_verified` records the date the visible RPS/TPM limits were checked, not a claim that every required field is known. Since RPD remains unknown, the existing readiness guard must continue to exclude this provider from routing.

### Additional screenshots received after the first dashboard batch

- **Gemini:** the later AI Studio screenshot explicitly shows the configured `Gemini 3.8 Flash` text-out model, with limits of **5 RPM, 250K TPM and 20 RPD** for the selected project. The earlier screenshot showing `Gemini 3.8 Live` was a different API category and was not used. The model context remains 1,048,576 from the official model documentation. These exact project values are now recorded in `models.yaml`, with `quota_last_verified: 2026-12-06`.
- **OpenRouter:** the later screenshot is the official Limits documentation page. It confirms that free variants have **20 RPM**, with **50 RPD** when lifetime credits purchased are below $10 and **1,000 RPD** when at least $10 has been purchased. It also confirms that `GET /api/v1/key` returns `free_model_daily_requests.limit`. This validates the catalog's conditional-policy comments, but does not reveal which value applies to the user's key. Keep `rpd: null` until only that response field or the applicable account tier is checked. The earlier activity screenshot is usage data, not a quota.
- **Cerebras, NVIDIA and Hugging Face:** no account-dashboard screenshots were included in this update. Their quota fields remain unchanged.

