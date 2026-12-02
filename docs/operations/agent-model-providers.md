# Agent model providers

Configure the local runtime's environment or its working directory's `.env`.
For BYOK, set both `CESTUS_AGENT_<PROVIDER>_MODEL` to the exact provider model ID
and `CESTUS_AGENT_<PROVIDER>_API_KEY` to your own key. Supported names:
`OPENAI`, `ANTHROPIC`, `GOOGLE` (Gemini), `MISTRAL`, `OPENROUTER`,
`FIREWORKS`, `BASETEN` (Model APIs), `NEBIUS` (Token Factory), and
`NOUS_PORTAL` (Portal API key). Use a tool-capable model for tool turns.
These adapters pin the vendor endpoints and do not fall back to other models,
credentials, or providers. Older `CESTUS_AGENT_NOUS_*` settings continue to
serve the legacy one-shot Nous path unless an explicit `NOUS_PORTAL` model
is configured.

For a mounted sourced investigation on Mistral, configure only the Mistral
turn provider in that runtime. To compare models, run each investigation in a
separate runtime configured with its exact `CESTUS_AGENT_MISTRAL_MODEL`.
Keep the same model configuration when resuming a run: its approvals bind to
that model and endpoint, and do not carry over to another model.

- ChatGPT: sign in with the official Codex CLI. Set
  `CESTUS_AGENT_CHATGPT_MODEL=gpt-6-astra`. The agent currently shares the
  qualified Codex app-server boundary (Codex CLI 0.153.4). If necessary, set
  `CESTUS_AGENT_CHATGPT_BIN` and `CESTUS_AGENT_CHATGPT_AUTH_HOME` for the
  qualified executable and private auth directory.
- Claude: on Linux, sign in with your first-party Pro or Max subscription in
  Claude Code. Set `CESTUS_AGENT_CLAUDE_MODEL` to an exact Claude model ID.
  You can set `CESTUS_AGENT_CLAUDE_BIN` and `CESTUS_AGENT_CLAUDE_AUTH_HOME`
  if not using `claude` on PATH and `~/.claude`. Cestus requires a CLI with
  `--safe-mode` and verified first-party session metadata; managed policy,
  unsupported accounts, and API-key logins fail closed. Use your own local
  Claude Code login; do not redistribute or host this connection for other users
  without reviewing [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance)
  and [third-party subscription limits](https://code.claude.com/docs/en/agent-sdk/overview).

Local provider readiness does not grant approval to disclose workspace
content. Each turn must be authorized for the exact disclosure, including any
tool result sent back to a provider. Model tool calls are proposals: Cestus's
existing tool gateway, ledger and human approval gates decide what runs.
Subscription subprocesses receive only the approved conversation; they do not
receive access to the investigation workspace or Cestus tools. This work does
not enable a background scheduler, automatic ontology acceptance, PRR sends,
or report publication.
