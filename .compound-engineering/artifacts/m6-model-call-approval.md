# M6 model-call approval — not authorized

**No requests sent.** This packet covers the proposed county extraction batch only. It does not authorize a live run, provider fallback, retries, a model battery, or any separate specialist model turn.

## Exact county extraction requests

- Workspace: check-b scratch copy of `ws_i4_corridor` on T5600, 42 documents and 43,871 passages. Read-only ledger revision **1298**, event `evt_beb0f6ad1c3e40d080c1efeda655260c`, digest `sha256:fb4dab75f0219a8398a6c49f819b5cef60c2119928d6a7dc872ae19c50568b79`. No production workspace or graph used.
- Provider: **Mistral**, model `mistral-large-4-0`, `POST https://api.mistral.ai/v1/chat/completions`. Each body has a system and user message, `temperature: 0`, `reasoning_effort: "low"`, `max_tokens: 32768`, and a strict extraction JSON response schema. No tools. No accepted-entity hints were included; if a fresh production preview adds any, it is a different transfer and needs new approval.
- Exact bodies and per-call evidence index: `/srv/cestus/scratch-ces6-phase-helix-v022-tune-1797206275-both/m6-offline-approval-1298/` on T5600. Read `manifest.json` first; its SHA-256 is `d554d3a238456aaf9caae79255038a24c7145cecc448ec9eae45917ad4a35efa`. Each referenced file is the unmodified serialized request body with the full system prompt, user prompt (including passage text and locators), and response schema. The manifest records filenames, body hashes, passage indexes, and source/extraction hashes. Body files are mode 0600 in a mode 0700 directory. Do not copy them into Git or paste them into a PR.
- The offline renderer used the production document preview, external-evidence resolver, transfer-window builder, and provider serializer. It opened the scratch ledger read-only and replaced the provider's fetch with a capture that cannot make a network request. The inert credential was not written into the bodies. An independent readback validated every body hash, prompt hash, evidence/extraction ID, and passage index.

| County and exact payload files | Selected evidence ID | Calls | Passages | Estimated input cap | Output cap | Cost ceiling |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Seminole, `seminole-001.json`–`seminole-045.json` | `ev_ing_b7c81985d8c40ef45326988774188a5e39d5c4cc4a1779fac4be6323c9685129` | 45 | 1,080 | 791,280 | 1,474,560 | $3.6504720 |
| Orange, `orange-001.json` | `ev_ing_9c94cc648fc90cffb2c458e7fcf8f6abbbed6cbf566c7784ec1ede31c6b25cb4` | 1 | 9 | 13,042 | 32,768 | $0.0779422 |
| Osceola, `osceola-001.json` | `ev_ing_695e1ef675444a018f7682d78df18f14c878a6b77cc0351f8fb561344e4c54af` | 1 | 10 | 9,351 | 32,768 | $0.0753585 |
| **Total** | | **47** | **1,099** | **813,673** | **1,540,096** | **$3.8037727** |

These are conservative preview bounds, not tokenizer measurements or actual spend. The pinned estimates use $0.70/M input and $2.10/M output tokens. All three selected evidence sources passed the current human-reviewed `public_safe` export gate. No payload included evidence the resolver refused; the remaining evidence was not included. Policy eligibility is not a manual privacy audit: inspect the exact bodies locally for private-person identifiers before approval, and reject any body that is not exportable. Revalidate governance, selected bytes and exact body hashes at dispatch; a changed body requires a new approval.

## Not approved or rendered

- The M6 workbook mapping/diff, rebuild, and review write-through gates do not need a model. The ledger remains authoritative; extraction only proposes changes for explicit human review.
- The mounted investigation-planner and PRR advisory paths use deterministic local output. Timeline and contradiction also have a local path; the separate configured sourced-model path has an explicit transfer approval and cannot be assumed to render these same payloads. No sourced specialist transfer is proposed here. If M6 must use that path, its exact prompts depend on a fixed task/evidence scope and reviewed state that do not yet exist for this run.
- M4's scored dev and frozen held-out runs are still unrun. They are a separate M6 prerequisite, not part of this 47-call check-b batch. The five models in the M4 plan are `mistral-large-4`, `zai-glm-5-3-flash`, `zai-glm-5-3`, `zai-glm-5-4`, and `deepseek-v4-1-flash-1017`. They need their own exact approval packet; this document does not clear that gate.

**Disposition:** Await Drake's review of the exact bodies. The M6 proof has not run and is not ready to close: the rebuild gate is still **100.968 s vs <60 s**. Scratch equality indexes and WAL20 remain off by default.
