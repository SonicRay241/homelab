# assistant

OpenAI-compatible **Responses API** on top of a [pi](https://github.com/badlogic/pi-mono) agent
(`@mariozechner/pi-agent-core`) served by Bun. One process, multiple agents and users, per-user
memory per agent.

```
client ──Bearer sk-...──> assistant :8787
                           │  pi Agent (tools, loop)
                           ├─ BASEDIR/agent/ (SOUL.md + config.yaml; one /v1/models entry each)
                           ├─ Infisical (client keys: name = user id, value = key)
                           ├─ memory (MEMORY.md / USER.md per user per agent)
                           └─ OpenAI-compatible backend (per-agent override or .env)
```

## What it does

- `POST /v1/responses` with `stream: true|false`.
- `POST /v1/chat/completions` with `stream: true|false` for Chat Completions clients; the client
  replays the message list on every request, and a matching stored prefix restores hidden
  server-tool traffic without duplicating visible messages.
- **Server-side tools**: the pi agent executes tools inline and keeps looping until it answers.
  Server tools are exposed to the model as `server_<name>` (for example `server_memory`); the
  convention is also stated in the system prompt. Responses output includes their activity as
  `server_tool_call` (`call_id`, `name`, `arguments`) and `server_tool_result` (`call_id`,
  `output`, `is_error`) items; replay clients can echo them back and `convertInput` rebuilds the
  stored `toolCall`/`toolResult` messages. They are never emitted as `function_call` items. Echoed
  result output is capped at 16 KiB with a `…[truncated N chars]` marker; the stored transcript
  keeps the full result.
- **Client-side tools**: function tools in the request are returned as `function_call` output items
  (`call_id`, `name`, `arguments`) under their original names. The caller executes them and sends
  `function_call_output` items on the next request. A batch containing a client tool stops the
  server loop immediately; server tool calls in the same batch still execute, stay in the stored
  transcript, and appear as `server_tool_call`/`server_tool_result` output items. Client tool names
  starting with `server_` are rejected with `400` because that prefix is reserved for server tools.
- `previous_response_id` replays the stored pi transcript for the same user key hash and agent.
  Sessions persist in SQLite (`bun:sqlite`, table `session`) and survive restarts.
- Automatic compaction summarizes older turns when the estimated context crosses a configurable
  fraction of the context window, keeping recent turns verbatim for long-running chats.
- Server file/shell tools (`server_read`, `server_write`, `server_edit`, `server_bash`) run in a
  per-agent, per-user workspace (`BASEDIR/agent/<agent>/user-<key-hash>`).
- Continuity across conversations: `server_session_recent` returns this user's last N conversations
  with prose only (no tool traffic), and `server_session_search` searches the persisted history,
  falling back to fuzzy matching so typos and word order still find the right conversation id.
- Every agent's system prompt carries the same global block (`SERVER_TOOL_INSTRUCTIONS` in
  `src/tools.ts`), so no agent has to be told twice: `server_*` and `mcp__*` are the server's global
  tools for its own workspace and persistent state, while every unprefixed tool belongs to the
  end-user harness and runs on their machine. The block also tells the model to prefer the
  harness's tools by default and reach for a server tool only when the task needs one (persistent
  state, something outliving the chat, or a capability the harness lacks). It sits directly after
  `SOUL.md`, and continued conversations re-anchor on its first line when `SOUL.md` changes.
- Hermes-style persistent memory per user, with `MEMORY.md` (agent notes, 2200 chars) and
  `USER.md` (user profile, 1375 chars), injected as a frozen snapshot at conversation start.
- Multi-user via Infisical secrets: secret **name** is the user id, secret **value** is that user's
  client API key. The key set is refreshed atomically (`TOKEN_REFRESH_MS`); unknown keys get 401 and
  the API fails closed with 503 until at least one key is loaded. Memory and transcripts are
  isolated per user.
- Multi-agent: every `BASEDIR/agent/<id>/` directory with a `SOUL.md` is selectable. `/v1/models`
  lists those ids, and the request `model` field selects one. `.env` remains the required default
  backend; `BASEDIR/agent/<id>/config.yaml` can override the backend URL, key, or model per agent.
- Handoffs: `server_handoff_send` passes research/context to another agent (same user) or another
  user (global inbox readable from any of their agents); the recipient uses `server_handoff_inbox` /
  `server_handoff_read`. Handoffs live in `BASEDIR/handoffs.db` (table `handoff`), scoped by
  recipient user id (plus target agent for agent-to-agent rows), and are also available over HTTP.
- SOUL prompt, memory, and skills are scoped per agent (`BASEDIR/agent/<agent>/users/<user>/`).
- `SOUL.md` is read once per process and applied to every request, including continued conversations.
  Editing it takes effect after a server/container restart; the frozen memory snapshot of old
  conversations is kept as-is.

## Setup

All agent configuration and runtime state live under `BASEDIR` (default: the project root).
Set `BASEDIR=/data` in Docker and mount a volume there.

```bash
bun install
cp .env.example .env   # fill in backend + Infisical credentials
cp agent/default/config.example.yaml agent/default/config.yaml   # optional overrides
bun run start
```

### Docker

The image uses `oven/bun:1-debian` with `bash`, `git`, `curl`, `jq`, `ripgrep`, `python3`, and
Node/npm, so `server_bash` and `npx`-based MCP servers work. It installs production dependencies and
runs the server as the `bun` user with `BASEDIR=/data`. The entrypoint starts as root only long enough
to ensure `BASEDIR` is writable by `bun`, then drops privileges with `setpriv`. This repairs existing
root-owned volumes.

```bash
docker build -t pi-assistant .
docker run --rm -p 8787:8787 --env-file .env -v pi-assistant-data:/data pi-assistant
```

- Mount a named volume at `/data` (or a host directory the `bun` user can write). Root-owned
  volumes are fixed automatically at startup.
- Create an agent if the volume is empty, for example:
  `docker exec -u bun -it <container> bun run cli.ts new default`
- `bash`, `git`, `curl`, `jq`, `ripgrep`, `python3`, Node, and npm are installed; MCP configs can use
  `npx` or `bunx`. The image is Debian-based, so the shell tools behave like a normal Linux host.

In Infisical, create one secret per user in `INFISICAL_SECRET_PATH` (folder, e.g. `users`):
secret name `alice`, value `sk-...`; secret name `bob`, value `sk-...`.

OpenWebUI / any Responses-API client: base URL `http://<host>:8787/v1`, API key = one of the
Infisical secret values, model = an agent id from `/v1/models` (for example `default`). The
default agent's backend `MODEL`/`MODEL_ALIASES` are also accepted as `model` values for
compatibility, but only agent ids are listed.

### Open WebUI bridge

Open WebUI authenticates users itself, so it can call a separate prefix where it sends one shared
key and identifies the user by email:

- Set `ENABLE_FORWARD_USER_INFO_HEADERS=true` on Open WebUI (adds `X-OpenWebUI-User-Email` to
  requests to external connections).
- Base URL `http://<host>:8787/openwebui/v1`, API key = the shared key (the `owui-key` secret in
  Infisical path `/`).
- Infisical path `/owui-mapping` holds one secret per user: name = Open WebUI email, value = the
  assistant user id (same user id as the `users` secrets).
- The bridge accepts only `/openwebui/v1/responses`, `/openwebui/v1/models`, and the other
  `/v1/*` routes. Unknown or missing email headers get `401`; requests fail closed with `503` until
  the key and mapping load.
- Sessions, memory and workspaces are scoped to the mapped user id, so they match the user's
  direct-API usage.

The shared key and mapping are refreshed with `TOKEN_REFRESH_MS`; a failed refresh keeps the
previous values. The `owui-key` secret lives in path `/`, separate from the user keys in
`INFISICAL_SECRET_PATH`.

## Per-agent overrides

`BASEDIR/agent/<agent>/config.yaml` may override any of:

```yaml
apiUrl: https://other-backend.example/v1
apiKey: sk-other-backend
model: other:cloud
vision: true
maxTokens: 16384
maxInputTokens: 100000
compactionThreshold: 0.75
autoCompact: true
compactionKeepTurns: 5
compactionModel: ""
rawLogTurns: 250
memoryLimit: 2200
userLimit: 1375
allowedUsers:
  - alice
deniedUsers:
  - mallory
reasoningEffort: medium
allowedReasoningEfforts:
  - low
  - medium
  - high
shell: low
tools:
  allow:
    - memory
    - skill_*
  deny:
    - bash
  mcpDeny:
    - dokploy
```

Capability keys are re-read on every request, so tightening or loosening one takes effect
without a restart (a broken file keeps the last good scope and logs why):

- `shell` picks the shell tier for `server_bash`: `low` (default; PATH limited to scripting
  and HTTP tools — no `ssh`, `tailscale`, package managers), `high` (full PATH), or `off`
  (no `server_bash` at all). `low` is a PATH allowlist, not a sandbox: an absolute path can
  still be executed, so treat it as accident prevention, not isolation.
- `tools.allow` names the only tools the model is offered; empty means everything not denied.
  Names are written without the `server_` prefix (`memory`, `skill_read`); a trailing `*` is
  a prefix wildcard. An MCP server can be named by its short form (`dokploy`) to allow all of
  its tools, or by the full wire name (`mcp__dokploy_application_one`). `tools.deny` always
  wins. An entry matching nothing is reported as a misconfiguration, and logged, instead of
  being ignored.
- `tools.mcpDeny` lists MCP server names whose tools are hidden.
- A restricted agent's system prompt carries a `# Tools available in this conversation`
  block listing exactly the tools it has, and the block is rebuilt each turn so it never
  advertises a tool that was just turned off.
- `.env` is still required: `BASE_API_URL`, `API_KEY`, and `MODEL` are the defaults.
- Missing file or unset keys fall back to `.env`.
- The file is read once at startup for the backend/compatibility keys; restart to apply those.
  The capability keys (`shell`, `tools`) and the bot knobs (`botHistoryLimit`,
  `botContextHours`, `botCommandPrefix`) are re-read on every request / bot message.
- Unknown keys, non-string values, and empty values fail startup instead of being ignored.
- `maxTokens` is a positive integer and sets the output cap declared on the agent's model (and
  advertised as `max_output_tokens`); default `MAX_TOKENS`, which defaults to `CONTEXT_WINDOW`
  and is clamped to it. Clients cap generation at the advertised value, so the default no
  longer truncates long output at an arbitrary `8192`. A request that sends its own
  output cap still overrides it.
- `maxInputTokens` is a non-negative integer; `0` disables the input check for that agent.
- `vision` declares that the agent's model accepts image input (default `false`; no env switch).
  When `false`, images from clients or tools are dropped instead of being sent to the backend.
- `compactionThreshold` is in `[0,1]` (`0` disables compaction); `autoCompact` turns automatic
  compaction on or off for the agent; `compactionKeepTurns` is the number of recent user turns kept
  verbatim after a compaction (default `5`).
- `compactionModel` overrides the summarizer model for this agent (empty uses the chat model).
  `rawLogTurns` caps raw turns per conversation before already-summarized turns are archived to a
  markdown document (default `250`; `0` disables archival).
- `memoryLimit` / `userLimit` set the character budgets for this agent's `MEMORY.md` / `USER.md`
  (defaults `2200` / `1375`, positive integers). They apply to the store's enforcement, the usage
  counters, and the limit text in the system prompt and `server_memory` tool description.
- `allowedUsers` is an optional whitelist; when non-empty, only those Infisical user ids may use the
  agent. `deniedUsers` is a blacklist and always wins. Restricted agents are hidden from that
  user's `/v1/models` and return `403 user_not_allowed`.
- Overriding `model` changes that agent's backend model; it does not change the agent id listed in
  `/v1/models`. Env `MODEL_ALIASES` are accepted for the default agent but are not listed.
- `reasoningEffort` sets this agent's default effort and overrides `REASONING_EFFORT`.
  `allowedReasoningEfforts` lists the alternatives a request may select; the default is always
  accepted. Empty means only the default is allowed.
- The effort list is advertised on `/v1/models` as `supported_reasoning_levels` (with
  `{"effort":"none"}` when `off` is allowed) and `default_reasoning_level`, so clients that build a
  thinking picker from discovery (omp, for example) enable it. Rows also report `context_length`
  from `CONTEXT_WINDOW` and `max_output_tokens` from `MAX_TOKENS`. With no efforts configured the
  row omits the reasoning fields and clients treat the model as non-reasoning.
- `max` is the client-facing top tier and is sent to the backend as `xhigh`, the highest level
  pi understands.
- Discovery only applies when the client actually reads `/v1/models`. In omp, a provider that
  lists `models:` explicitly never runs discovery; delete that list and add
  `discovery: { type: openai-models-list }` (plus `api` and `baseUrl`), or declare
  `reasoning: true` and `thinking: { mode: effort, efforts: [low, medium, high], defaultLevel: medium }`
  on the model entry.
- `config.yaml` is gitignored because it can contain an API key; commit
  `config.example.yaml` instead.

## MCP tools

Each agent can expose tools from one or more MCP servers in
`BASEDIR/agent/<agent>/mcp.json` (or `.mcp.json`). The format is the standard
`mcpServers` JSON shape used by OMP/Claude:

```json
{
  "$schema": "https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/coding-agent/src/config/mcp-schema.json",
  "mcpServers": {
    "example-local": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-example"],
      "env": { "EXAMPLE_VAR": "value" },
      "cwd": "/path/to/project"
    }
  }
}
```

- Supported transports: `stdio`, `http` (Streamable HTTP), and `sse`.
- Per-server options: `enabled`, `timeout` (ms; `0` disables), `env`, `cwd`, `headers`.
- `cwd` is resolved relative to the agent directory when not absolute.
- `${VAR}` in commands, args, env values, cwd, URLs, and headers is expanded from the assistant
  process environment.
- Root `disabledServers` always wins; `enabledServers` overrides a server's `enabled: false`.
- MCP tools are exposed as `mcp__<server>_<tool>` (OpenAI-safe, capped at 64 chars). They are
  server-side tools, so `x-pi-trace` covers them too.
- `mcp.json` is re-read on every request and only changed files reconnect, so a server added,
  removed, or edited is live on the next turn — no restart. A failed connection is logged and
  skipped; an invalid config file disables MCP for that agent, and the agent still starts.
- `${secret:NAME}` and `${file:/path}` expand in the same fields as `${VAR}`: the agent's
  `secrets.json` (mode 0600) and a file on disk respectively, so tokens stay out of `mcp.json`.
- HTTP/SSE servers authenticate with OAuth 2.1 (dynamic client registration + PKCE, RFC 8707
  resource). The redirect URL is `MCP_OAUTH_CALLBACK` (default `http://127.0.0.1:53682/callback`);
  because that lands on the user's machine, login is driven by `server_mcp_login`.
- Tokens, client registration, and discovery state live in `<agentDir>/.oauth/<server>.json`
  (mode 0600). Refreshes are single-flight and proactive, so a rotating refresh token is never
  used twice. A 401 on a tool call retries once after reconnecting.
- `server_mcp_list`, `server_mcp_add`, `server_mcp_remove`, `server_mcp_login`, and
  `server_mcp_status` manage the agent's own servers, gated by `allowAgentMcp: true` and
  optionally `agentMcpAllowedUsers` (an agent-wide write affects every user of that agent).
- `mcp.json`/`.mcp.json` are gitignored; commit `mcp.example.json` instead.

### Per-user MCP

Users can have their own MCP servers in `BASEDIR/agent/<agent>/users/<user>/mcp/mcp.json`
(same JSON shape, gitignored). This is off by default: set `allowUserMcp: true` in the agent's
`config.yaml`, and optionally restrict who may use it with `userMcpAllowedUsers` (empty means every
user allowed to use the agent).

- When allowed, the model gets `server_mcp_list`, `server_mcp_add`, `server_mcp_remove`,
  `server_mcp_login`, and `server_mcp_status` to manage that user's own servers. Adding
  `http`/`sse` entries takes `url` and `headers`, so per-user auth tokens live in the user's own
  file rather than shared config.
- The user's config is re-read on each request; servers added or removed appear on the next turn
  (new conversations included) without restarting the assistant. Only changed files reconnect.
- Per-user servers are namespaced separately per user and never shown to other users.

## Agent CLI

`bun run cli.ts` (or `bun run cli`, `bun run agent`) manages agent directories under `BASEDIR`:

```bash
bun run cli list
bun run cli path
bun run cli new research --model research:cloud --allow alice
bun run cli show research
bun run cli set research maxTokens 16384
bun run cli set research maxInputTokens 100000
bun run cli set research apiKey sk-...
bun run cli set research reasoningEffort high
bun run cli set research vision true
bun run cli set research allowedReasoningEfforts low,high
bun run cli set research shell low
bun run cli set research tools.allow memory,skill_*
bun run cli set research tools.deny bash
bun run cli set research tools.mcpDeny dokploy
bun run cli allow research bob
bun run cli deny research mallory
bun run cli validate
bun run cli rename research advisor
bun run cli remove research --yes
```

`new` creates `SOUL.md`, `config.example.yaml`, and `mcp.example.json` (and `config.yaml` when
flags are given). `show` masks `apiKey`. `allow`/`deny` edit the YAML access lists and keep them
mutually exclusive. `validate` checks both `config.yaml` and the active `mcp.json`.
`rename` moves the agent directory and updates the stored agent id in that agent's session and
handoff databases; restart the server to pick it up. `SOUL.md` is left untouched unless
`--update-soul` is given, which replaces every occurrence of the old name with the new one.

## Agents and model selection

```
BASEDIR/agent/
  default/
    SOUL.md
    config.yaml            # optional, gitignored
    config.example.yaml
    mcp.json               # optional, gitignored
    mcp.example.json
  other/
    SOUL.md                # required marker
    config.yaml            # optional backend overrides
```

- `/v1/models` returns one entry per agent directory that contains `SOUL.md`, using the directory
  name as the model id. The env-configured default (`AGENT_ID` / `AGENT_DIR`) is always included.
  Rows also advertise the agent's reasoning ladder (`supported_reasoning_levels`,
  `default_reasoning_level`); standard OpenAI fields are unchanged.
- The request `model` field selects the agent. `model` omitted → the env default agent.
- Backend `MODEL`/`MODEL_ALIASES` are accepted for the default agent only; this keeps old clients
  working. Agent ids win if an id collides with an alias.
- Agent directories are discovered at startup; restart after adding, removing, or renaming one.
- Each agent applies its own `config.yaml` overrides (backend URL/key/model, `vision`,
  `maxTokens`, `maxInputTokens`, `compactionThreshold`, `autoCompact`, `compactionKeepTurns`,
  `compactionModel`, `rawLogTurns`, `memoryLimit`, `userLimit`, `allowedUsers`, `deniedUsers`),
  SOUL prompt, sessions, workspace, memory namespace, skill namespace, and `mcp.json` servers.
  Infisical, port, `BASEDIR`, and
  refresh settings remain process-wide.

## Environment

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `BASE_API_URL` | yes | – | OpenAI-compatible backend, e.g. `https://ollama.example/v1` |
| `API_KEY` | yes | – | Backend credential (never sent to clients) |
| `MODEL` | no | `beam:cloud` | Default backend model |
| `MODEL_ALIASES` | no | – | Extra accepted `model` values for the default agent (not listed in `/v1/models`) |
| `REASONING_EFFORT` | no | `off` | Default effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `INFISICAL_BASE_URL` | yes | – | Infisical instance URL |
| `INFISICAL_CLIENT_ID` / `INFISICAL_CLIENT_SECRET` | yes | – | Universal Auth machine identity |
| `INFISICAL_PROJECT_ID` | yes | – | Project holding the user secrets |
| `INFISICAL_ENV` | yes | – | Environment slug (`prod`, `dev`, …) |
| `INFISICAL_SECRET_PATH` | no | `/` | Folder holding the user secrets |
| `TOKEN_REFRESH_MS` | no | `60000` | Key refresh interval (min 1000) |
| `ASSISTANT_API_KEYS` | no | – | Local fallback merged with Infisical (`key:user`, JSON object, or `[{key,user}]`) |
| `ASSISTANT_API_KEY` / `ASSISTANT_USER` | no | `default` | Single-key local fallback |
| `PORT` / `BIND_HOST` | no | `8787` / `0.0.0.0` | Listen address |
| `BASEDIR` | no | `.` | Root for agent configs, memory, sessions, workspaces, handoffs |
| `AGENTS_DIR` | no | `agent` | Agent directory, relative to `BASEDIR` (or absolute) |
| `AGENTS` | no | – | Comma-separated agent ids to boot; empty boots every discovered agent |
| `AGENT_ID` | no | `default` | Env-configured default agent id |
| `AGENT_DIR` | no | `agent/<AGENT_ID>` | Default agent dir, relative to `BASEDIR` (or absolute) |
| `CONTEXT_WINDOW` / `MAX_TOKENS` | no | `128000` / `CONTEXT_WINDOW` | Model metadata |
| `MAX_INPUT_TOKENS` | no | `0` | Estimated input-token cap per request; `0` disables it |
| `COMPACTION_THRESHOLD` | no | `0.75` | Fraction of `CONTEXT_WINDOW` that triggers compaction; `0` disables |
| `AUTO_COMPACT` | no | `true` | Set to `false` to disable automatic compaction |
| `COMPACTION_KEEP_TURNS` | no | `5` | Recent conversation turns kept verbatim |
| `COMPACTION_MODEL` | no | – | Summarizer model; unset uses `MODEL` |
| `RAW_LOG_TURNS` | no | `250` | Raw turns per conversation before summarized turns are archived; `0` disables |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | – | OTLP/HTTP collector base URL; telemetry is off when unset |
| `OTEL_SERVICE_NAME` | no | `pi-assistant` | `service.name` resource attribute |
| `OTEL_SDK_DISABLED` | no | – | `1`/`true` turns telemetry off explicitly |

Local fallback keys must be at least 12 characters. They are useful for tests/offline work and are
always accepted alongside Infisical secrets.

## API

```bash
# list agents (model ids)
curl http://localhost:8787/v1/models -H "Authorization: Bearer $KEY"

# server-side loop (server tools available automatically)
curl http://localhost:8787/v1/responses \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"default","input":"Remember that my timezone is CET, then say ok."}'

# select a per-request reasoning effort (must be in allowedReasoningEfforts)
curl http://localhost:8787/v1/responses \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"default","input":"Solve this carefully.","reasoning":{"effort":"high"}}'
# Chat Completions-style clients may also send top-level `reasoning_effort`.

# client-side tool
curl http://localhost:8787/v1/responses \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"default","input":"Weather in Paris?","tools":[{"type":"function","name":"get_weather","description":"Weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}]}'

# return the tool result
curl http://localhost:8787/v1/responses \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"default","previous_response_id":"resp_...","input":[{"type":"function_call_output","call_id":"call_...","output":"Sunny, 22C"}]}'
```

### Compaction

`POST /v1/responses/compact` (and `/responses/compact`) follows the OpenAI compact API: it returns
`object: "response.compaction"` with `output` and `usage`, and an opaque `compaction` item carrying
the summary plus the retained tail. The tail is **not** stored as a snapshot; the item references
the conversation/entry and the endpoint returns the tail items to the upstream proxy for replay.

```bash
curl http://localhost:8787/v1/responses/compact \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"default","input":[{"role":"user","content":"..."}]}'
```

- Replay the compacted `output` (compaction item first, then tail items) as the next request's
  `input`; this server verifies the item's HMAC and drops items before it.
- `POST /v1/responses` also accepts the OpenAI server-side form
  `context_management: [{"type":"compaction","compact_threshold": N}]`, which overrides the
  `compactionThreshold` for that request.
- With `previous_response_id`, a compact call persists its entry on that conversation; without it the
  call is stateless and only returns the item.

### Chat Completions

`POST /v1/chat/completions` (and `/chat/completions`) accepts the standard chat shape and returns
`chat.completion` or, with `stream: true`, `chat.completion.chunk` events terminated by
`data: [DONE]`.

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"default","messages":[{"role":"user","content":"Say ok."}],"stream":true}'
```

- Supported: `messages` (text, `image_url` data URLs, assistant `tool_calls`, `tool` results),
  `tools`/`tool_choice`/`parallel_tool_calls`, `temperature`, `top_p`,
  `max_tokens`/`max_completion_tokens`, `reasoning_effort`, `store`, and
  `stream_options.include_usage`. `n` must be `1`.
- The client replays the visible message list each turn and the server never duplicates those
  messages; when the visible prefix matches a stored conversation, its server-tool traffic is
  restored into the model context. `store` still controls whether the turn is written to the
  session database for `server_session_search` and handoffs.
- Streaming emits one role chunk, text deltas as `delta.content`, model reasoning as
  `delta.reasoning_content` (when the backend returns it), client function calls as
  `delta.tool_calls`, then a finish chunk (`stop`, `tool_calls`, or `length`), an optional usage
  chunk, and `[DONE]`. Non-streaming messages carry the same reasoning as `reasoning_content`.
  Server tool calls never appear as `tool_calls`; with `x-pi-trace` they are appended to
  `delta.content` as trace text.

Also implemented: `POST /v1/responses/compact`, `GET /v1/responses/:id` (if `store` was not
`false`), `GET /v1/models/:id`,
`GET /v1/handoffs`, `GET /v1/handoffs/:id`, `POST /v1/handoffs/:id/consume`,
`GET /health` (`{ok,authReady,users,agents}`), CORS preflight. Errors use the OpenAI
`{error:{message,type,param,code}}` shape.
Streaming emits the Responses SSE sequence (`response.created`, `response.in_progress`,
`response.output_item.added`, `response.output_text.delta`,
`response.reasoning_summary_part.added` / `response.reasoning_summary_text.delta` /
`response.reasoning_summary_text.done` / `response.reasoning_summary_part.done`,
`response.function_call_arguments.*`, `response.completed` / `response.failed` /
`response.incomplete`, `error`). Model reasoning appears as a `reasoning` output item with
`summary: [{type: "summary_text", ...}]` in non-streaming responses.

### Server-tool traces

Server tools (`server_*`, `mcp__*`) execute inside the agent loop. Responses output carries their
call/result activity as `server_tool_call`/`server_tool_result` items (for lossless replay), while
Chat Completions output omits them. Set `x-pi-trace` on `POST /v1/responses` or
`POST /v1/chat/completions` to include a presentation-only trace in the assistant text (both
streaming and non-streaming):

| Header value | Behavior |
| --- | --- |
| omitted / `no` | Default. Server tool calls are omitted. |
| `text` | Append a fenced `text` code block with the tool name, arguments, and output. |
| `openwebui` | Append Open WebUI `<details type="tool_calls">` chips. |

Arguments and results are truncated to 500 characters. The trace is included in this response's
`output`/`output_text`, but not in the stored pi transcript; with `previous_response_id` it is not
replayed to the model. Unknown header values fall back to `no`.

```bash
curl http://localhost:8787/v1/responses \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -H 'x-pi-trace: openwebui' \
  -d '{"model":"default","input":"Read README.md and summarize it."}'
```

## Telemetry

OTEL is enabled by setting `OTEL_EXPORTER_OTLP_ENDPOINT` (for example
`http://otel-collector:4318`). Spans and metrics are exported over OTLP/HTTP; telemetry is a no-op
when the endpoint is unset or `OTEL_SDK_DISABLED` is true.

- Span per request: `{method} {route}` with `http.request.method`, `http.route`, `url.path`,
  `http.response.status_code`, `assistant.key_hash`, `assistant.username`, `assistant.agent`,
  `assistant.requested_model`, `gen_ai.request.model`, `gen_ai.usage.input_tokens|output_tokens|cached_input_tokens`,
  and `assistant.response_id`.
- `gen_ai.usage.input_tokens` is uncached input (`inputTokens - cachedTokens`, clamped at 0). Cached
  tokens are reported separately, so `input + cached + output` is the true total.
- Metrics: `assistant.requests`, `assistant.request.duration` (ms), and `assistant.tokens`
  (`gen_ai.token.type=input|output|cached`).
- Spans export in batches (default 5s); metrics every 15s. Both are flushed on `SIGTERM`.

## Memory

Paths: `BASEDIR/agent/<agent>/users/<user>/memories/{MEMORY.md,USER.md}`.

The model calls `server_memory` with `target` (`memory` or `user`), `action` (`add`, `patch`, `remove`,
`batch`), `content`, `old_text`, `operations`. Entries are separated by a line containing only `§`.
Writes are atomic and serialized; the limit is checked on the batch result, so one batch can free
space and add in the same call. Limits are per agent: `memoryLimit` / `userLimit` in `config.yaml`
override the built-in `2200` / `1375` character budgets for `MEMORY.md` / `USER.md`. Duplicate adds are no-ops, ambiguous `old_text` matches fail,
invisible/bidi Unicode and the delimiter are rejected. The system prompt snapshot is frozen for the
life of a conversation; tool results always show live entries and usage.

## Skills

Skills are reusable procedures stored as markdown, one file per skill:

```
BASEDIR/agent/<agent>/users/<user>/skill/<name>.md
```

`<name>` is the file stem: lowercase letters, digits, `-`, `_`, max 64 chars. The first `# heading`
is the title; the first non-heading line is the one-line description shown in the system prompt
index. Skill contents are not injected into the prompt, only the index, so the model reads a skill
when it needs it.

| Tool | Behavior |
| --- | --- |
| `server_skill_read` | Load a skill by name (contents, or `not found`). |
| `server_skill_write` | Create or replace a skill; content is the full markdown file. |
| `server_skill_search` | Case-insensitive content search; returns name, line, and a snippet. |
| `server_skill_delete` | Remove a skill. |
| `server_skill_import` | Save the skill attached to a handoff addressed to this user and agent. |

`MEMORY.md` may reference a skill as `skill:<name>`; the memory snapshot expands that marker with the
skill's description when the skill exists, so a note can point at a procedure without copying it.
Use `server_skill_read` to load the contents.

Skills are scoped to the agent and user like memory (`users/<user>/skill/`). To share one with
another agent or user, send a handoff with `skill: <name>`; the handoff stores the markdown in
`skillContent`, and the recipient saves it with `server_skill_import` (optionally renaming it).

## Sessions

One SQLite database per agent: `BASEDIR/agent/<agent>/sessions.db` (WAL mode), tables `session`,
`chat_log`, `compaction`, and `conversation` (archival offsets and document path).

- `session` has one row per API turn: `response_id`, `conversation_id`, `previous_response_id`,
  `user_hash`, `agent_id`, timestamp, the frozen base system prompt, the Responses payload, and a
  `checkpoint` flag. `chat_log` stores the messages that turn added, keyed by the `session_id`
  foreign key, with the turn timestamp, a per-turn sequence, and per-message search text.
- Turns store only their delta. Responses requests append the new messages after their
  `previous_response_id`; clients that replay the whole transcript (Chat Completions and Responses)
  match the longest stored visible prefix and write only the new suffix into the same conversation
  instead of copying it again. Replays splice the stored prefix into the model context, restoring
  server-tool traffic the client did not echo; a match whose session is no longer the newest in the
  conversation forks a fresh conversation seeded from that prefix. Compaction itself does not rewrite
  raw rows; archival prunes only turns already covered by a summary.
- `compaction` holds one row per applied summary: `conversation_id`, `covered_turns`, `keep_turns`,
  the summary text, summarized message count, and token estimates. The newest row for a conversation
  is applied between the system prompt and the verbatim tail.
- Queries are filtered by the short API-key hash (`user_hash`) and response id. The agent is
  implicit in the database file.
- `previous_response_id` works after a restart and is rejected if the id belongs to another user
  key hash or agent.
- `store: false` skips writing the new response, but earlier stored ids remain usable.
- `GET /v1/responses/:id` searches the agent databases for the requesting key hash.
- `server_session_search` searches only the current user's messages in the current agent database.
  It returns the best matching turn with its surrounding messages (`context`, ordered by timestamp
  and insertion order), plus `response_id`, conversation id, timestamp, and a snippet for other
  matches. Pass `response_id` or `conversation_id` to restrict the search to one stored response or
  conversation. Exact substring matching runs first; when it finds nothing, a fuzzy fallback scans
  the newest 5,000 user/assistant message rows, requires every query word to fuzzy-match a word in
  the message (one edit allowed for words of length 4+), and ranks hits by match quality, so typos
  and word order still land on the right conversation.
- `server_session_recent` returns the last N conversations (default 5, max 20) for the current user,
  newest first: `conversation_id`, `updated_at`, `messages` (user and assistant text only), and
  `truncated`/`document_path`. Tool calls, tool results, and reasoning are stripped, so the
  transcript is portable across harnesses with different tool sets. Each conversation is cut to its
  most recent ~4,000 characters; `document_path` links the workspace markdown holding turns that
  were archived after compaction. Pass `conversation_id` to load one conversation instead of the
  list. Together with `server_session_search` this is the cross-conversation continuity layer.
- The old full-snapshot schema (`messages` JSON per row) is migrated automatically on startup.
- Upgrading from the pre-compaction schema (master) is in place: missing `compaction`/`conversation`
  tables are created, conversation rows are backfilled, and `PRAGMA user_version` is set to `2`.
  Existing transcripts are left untouched until a new compaction/archival runs. Rolling back is
  schema-safe, but archived turns are removed from `chat_log` (their markdown documents remain).

## Handoffs

Handoffs move context between conversations that cannot see each other:

- **Agent to agent**: same user, another agent. Sessions are per agent, so this is how one agent
  tells another what it found.
- **User to user**: another user, any agent. The row has an empty `target_agent`, a global inbox the
  recipient reads from whichever agent they use next. A recipient agent that is asked to fetch a
  handoff by id can read it through `server_handoff_read`.

Both kinds live in one central `BASEDIR/handoffs.db` (table `handoff`) with a `kind` column
(`agent` / `user`), source and target user ids, source and target agents, a title, summary,
free-form context, an optional recent transcript, `source_response_id`, an optional attached skill
(`skill` + `skillContent`), and `pending` / `read` / `consumed` status.

Rows are addressed to a **user id plus agent**, not a key. One user may have several API keys; any
of them opens the same inbox. Agent-to-agent rows also store the user's current key hash, but the
user id is what authorizes delivery. Rows created before user ids were stored (legacy
`user_hash`-only schema) are migrated automatically and remain scoped by key hash.

Server tools:

| Tool | Behavior |
| --- | --- |
| `server_handoff_send` | Send context. Set exactly one of `target_agent` (same user, different agent) or `target_user` (another user; stored with an empty `target_agent` so any of their agents can read it). Targets are validated against the agents/users allowed for the calling key. Includes the last 20 source messages unless `include_transcript: false`. Add `skill: <name>` to attach one of the sender's skills; the recipient saves it with `server_skill_import`. |
| `server_handoff_inbox` | List handoffs for the current user (`pending` by default; `read`, `consumed`, `all`): rows addressed to this agent plus user-to-user rows in the global inbox. Entries include `kind`, `source_agent`, and `source_user`. |
| `server_handoff_read` | Load one handoff, mark it read, and consume it by default (`consume: false` to keep it). |

The target's system prompt shows the pending count at conversation start; the inbox tool is live,
so new handoffs appear without restarting. A user-to-user handoff goes to the recipient's global
inbox, so it works even when sender and recipient have no agent in common; the target user id must
exist in the auth registry (Infisical secret name or `ASSISTANT_API_KEYS` value). Rows created
before the global inbox that were pinned to one agent are migrated to it on startup.

HTTP for external harnesses (OpenCode, omp, scripts). The key identifies the recipient user; the
`target` query selects the recipient agent:

```bash
# inbox for one agent
curl "http://localhost:8787/v1/handoffs?target=coding&status=pending" \
  -H "Authorization: Bearer $KEY"

# full handoff (optionally as markdown for a prompt/context file)
curl "http://localhost:8787/v1/handoffs/$ID?target=coding&format=markdown" \
  -H "Authorization: Bearer $KEY"

# mark consumed after ingesting
curl -X POST "http://localhost:8787/v1/handoffs/$ID/consume?target=coding" \
  -H "Authorization: Bearer $KEY"
```

## Compaction

Auto-compaction runs before the model call when `autoCompact` is on and the estimated prompt
exceeds `COMPACTION_THRESHOLD × CONTEXT_WINDOW` (capped by `MAX_INPUT_TOKENS` when set). The context
for the model is ordered as:

1. The base system prompt (SOUL, tool instructions, memory/user markdown, skills, handoffs).
2. One reference-only compaction message with the handoff summary and pointers to
   `server_session_search`, handoff inbox/read, and skill search for recovering details.
3. The last `COMPACTION_KEEP_TURNS` user turns verbatim (assistant and tool messages included).

Each applied compaction is persisted in the `compaction` table as a new entry for the conversation:
the summary, `covered_turns`, `keep_turns`, summarized message count, and token estimates. Later
requests reuse the newest entry instead of re-summarizing; when the tail grows past the threshold
again, the previous summary and the newly covered turns are folded into one cumulative entry. The
raw transcript stays in `chat_log` until archival prunes it, so compaction alone leaves search and
replay unaffected. Branching from a turn that already has a child starts a new conversation seeded
from the fork point and carries the latest summary forward.

Raw logs are bounded per conversation: once a conversation exceeds `rawLogTurns`, turns already
covered by the latest compaction are rewritten into
`<workspace>/documents/<conversation-id>.md` and removed from `chat_log`. `server_session_search`
then no longer surfaces those turns; they survive only in the markdown document. The summary still
covers them, the raw tail stays verbatim, and replay offsets account for the archived prefix. The
archive path is recorded on the `conversation` row; `server_read` can load it from the workspace.

Compaction emits an `assistant.compaction` span event plus `assistant.compactions`,
`assistant.compaction.duration`, and `assistant.compaction.turns` metrics; archival emits
`assistant.archive`.

- The summarizer uses the same backend model and is asked to preserve decisions, constraints,
  file paths, open tasks, and references to handoffs/skills; a deterministic digest is used if the
  call fails.
- Set `autoCompact: false` in `config.yaml` to disable compaction for one agent, or
  `COMPACTION_THRESHOLD=0` / `AUTO_COMPACT=false` for the default.
- `compactionModel` defaults to the chat model; point it at a cheaper/smaller model only when its
  context window can hold the summarized turns.

## Workspace tools

Server tools run in `BASEDIR/agent/<agent>/user-<key-hash>/`:

| Tool | Behavior |
| --- | --- |
| `server_read` | Read a UTF-8 file, 1-based `offset`/`limit` lines |
| `server_write` | Write a UTF-8 file, creating parent directories |
| `server_edit` | Replace exact text (`old_string` unique unless `replace_all`) |
| `server_bash` | Run bash with the workspace as cwd and a minimal environment |

File tools reject paths that resolve outside the workspace. `server_bash` is a working directory,
not a filesystem sandbox: it can still reach other paths the process can read. Server secrets are
not passed in its environment.

## Bots

A bot instance connects a chat platform to the API as a separate process (`bot.ts`), not part of
the main server.

```
BOT_MODE=discord                 # adapter to use
BOT_TOKEN=...                    # platform bot token
BOT_AGENT=<agent id>             # which pi-assistant agent handles the chat
BOT_AGENT_API_URL=http://pi-assistant:8787
BOT_AGENT_API_KEY=...            # shared key; the API also accepts it as a client key
BOT_AGENT_USER=bot               # optional user id the shared key maps to
BOT_HISTORY_LIMIT=20             # previous messages loaded for context
OWNER_ID=<platform user id>      # runs admin commands; empty disables them
BOT_COMMAND_PREFIX=!             # prefix for admin commands
BOT_CONTEXT_HOURS=24             # per-channel context window in hours
BOT_STATE_FILE=                  # links/allowlist/conversations (default $BASEDIR/bot/<mode>.json)
BOT_WORKSPACE=                   # image/workspace root (default the bot key's pi-user workspace)
```

A second bot instance runs from the same compose file (`pi-assistant-bot-2`) with the same
variables under a `_2` suffix: `BOT_MODE_2`, `BOT_TOKEN_2`, `BOT_AGENT_2`, `BOT_AGENT_API_URL_2`,
`BOT_HISTORY_LIMIT_2`, `BOT_COMMAND_PREFIX_2`, `BOT_CONTEXT_HOURS_2`, `BOT_STATE_FILE_2`,
`BOT_WORKSPACE_2`. Shared values (`BOT_AGENT_API_KEY`, `OWNER_ID`, `INFISICAL_*`) are not
suffixed. Give each instance its own `BOT_STATE_FILE` (the compose default already differs:
`/data/bot/discord.json` vs `/data/bot/discord-2.json`) so links, allowlists and conversation
chains do not collide.

In a guild the bot only answers messages that **mention it**; one-to-one direct messages are always
answered, and group DMs keep the mention trigger (they are chats with other people in them).
This is what the adapter sets as `mentionsBot`/`isDm`/`isGroupDm` on inbound messages; the Discord
adapter tells the two apart by fetching the channel once for guild-less chats.

The bot sends each inbound message to `/v1/responses` with the agent's `bot_*` client tools and
executes them inline: `bot_history` reads the previous n messages of a chat, `bot_send` posts a
message (optionally with file attachments as text, base64, or a URL), `bot_edit` edits one, and
`bot_decide` tells the bot whether to reply to the original text, keep working first (with an
optional short progress note), signal wrap-up (the final answer is being written), or ignore it.
Only decisions and text reach the chat; reasoning, tool calls, and traces are stripped. Messages
arriving in the same chat while a turn is active are injected as steering into that turn instead
of starting another one.

Messages that arrive while a turn runs are merged: once the turn ends the bot waits briefly for
the burst to settle, then answers the whole batch in one turn, with the newest message as the
trigger. A gateway replay of an already-handled message id is ignored, and a chat can queue at
most 20 messages behind a running turn before the oldest are dropped.

Context is per channel: the prompt carries the channel's last `BOT_CONTEXT_HOURS` (24h) of messages
as the main conversation, trimmed to the newest ~8k characters (older lines are dropped and the
count is named), plus a non-authoritative note with the last `BOT_HISTORY_LIMIT` (20) messages
that the window did not already carry, labelled as possibly irrelevant. Another channel's history is
never included unless the agent fetches it with `bot_history`.

Per-chat conversation: each chat has a conversation key (its chat id by default) and the bot
continues that key's last response, so channels stay separate by default. `!conv <key>` shares a
key between chats to carry context across them, `!conv reset` returns to the chat id. An allowed
user with no `!link` runs as a temporary chat: turns are not persisted (`store: false`) and no
conversation chain is kept, while the same per-channel context window still applies.

Admin commands (owner only unless noted): `!help`, `!whoami`, `!link <pi-user>` (self-link),
`!link <platform-id> <pi-user>` (owner), `!unlink [platform-id]`, `!allow <platform-id> [guild-id]`,
`!deny <platform-id> [guild-id]`, `!allowlist`, `!conv <key>|reset`. `!allow` without a guild id is
global; with a guild id it allowlists the user only in that guild. An empty allowlist allows
everyone; otherwise the sender must be listed globally or for the message's guild.

Links drive attribution: a `!link <pi-user>`ed sender is asserted to the API as that pi user through a
trusted header on the bot's shared key, so telemetry (`assistant.username`), sessions, memory and
workspaces belong to the linked user — not the `BOT_AGENT_USER` service account. The API honors the
header only when the request authenticated as the bot key; other keys cannot assert an identity.
Unlinked (temp chat) senders keep the bot's identity and persist nothing.

The bot resolves each linked pi user to that user's own key hash the same way the Open WebUI bridge
does: it reads the API's Infisical env (`INFISICAL_*`, plus `ASSISTANT_API_KEYS` / `ASSISTANT_API_KEY`
static keys) and looks the user up in the key registry, so bot sessions, memory and workspaces are
shared with that user's direct API use. If the user has no key anywhere, both sides fall back to the
deterministic `bot:<user>` hash.

Status reactions (where the adapter supports them): the bot reacts 👀 to the triggering message while
it works, clears it when the reply is posted, and swaps it for ❌ if the turn fails. An adapter
implements this with the optional `react(chatId, messageId, emoji, remove)` method.

Typing indicator: once the agent signals wrap-up through `bot_decide`, the bot shows the chat's
typing indicator (renewed every 8s) until the final reply lands, so 👀 means "still working" and
typing means "answer incoming". An adapter implements this with the optional `typing(chatId)`
method. `!thread` (owner only) makes a chat start a thread off the triggering message and answer
there, with the thread as its own conversation key; an adapter implements this with the optional
`createThread(chatId, name, messageId)` method.

Replying to a message when pinging the bot adds that message as extra context: adapters set
`replyToMessageId` (Discord reads `message_reference`/`referenced_message`), and the runtime
resolves the target from fetched history first, then via the adapter's optional `message(chatId, id)`
lookup (one REST call on Discord). The prompt gets a `[replied-to message …]` block with the author
and text; an unresolvable target is noted without failing the turn. Any platform adapter can
implement this by setting `replyToMessageId` and optionally `message()`.

Images: an image attached to the triggering message is compressed to a max 1024px JPEG, saved in the
agent's workspace under `bot-images/<chat-id>/`, and inlined into the prompt (up to 4 per message).
The agent can read the saved files later with its `read` tool (image files return image content).
Images on earlier messages are not inlined; the prompt notes they exist and `bot_history` reports
their workspace paths on demand. Non-image attachments are saved to `bot-files/<chat-id>/` in the
same workspace when the message is handled, so a platform whose attachment URLs expire (Discord)
still lets the agent read them later; the prompt and `bot_history` both report the saved paths.
Set `BOT_WORKSPACE` to override where images are stored; by
default it is the workspace of the bot key's pi user under `agent/<BOT_AGENT>/user-<keyhash>`. The
agent's model must accept image input (`vision: true` in its `config.yaml`).

A new platform adapter implements `BotAdapter` in `src/bot/types.ts`; the shared runtime in
`src/bot/core.ts` is platform-agnostic. Discord requires the Message Content privileged intent to
be enabled in the Developer Portal.

## Notes / limits

- Transcripts and response ids persist in `BASEDIR/agent/<agent>/sessions.db`; memory files,
  skills, workspaces, and handoffs also survive restarts. Sessions are filtered by the short API-key hash,
  so rotating a user's key starts a fresh session namespace (handoffs are addressed to the user id,
  so a new key still reaches the same inbox). `store: false` skips persistence for that response.
- Auto-compaction runs before the model call and after the input-limit estimate; each applied
  compaction is persisted in `sessions.db` and reused until the context crosses the threshold again.
  The summary call uses the same backend model and is not counted as user-visible output tokens.
- `MAX_INPUT_TOKENS` / `maxInputTokens` rejects oversized requests with `400
  context_length_exceeded` before the model call. The estimate is approximate (4 chars/token,
  fixed 1000 tokens per image, tool schemas included), not a model tokenizer. The limit is checked
  against the incoming prompt (system prompt + history + new input + tools); server tool results
  produced during the loop are bounded and not re-checked.
- Model input is text-only. `input_image` parts are accepted only as `data:` URLs; remote image URLs
  are dropped (no server-side fetch).
- Server tools use the reserved `server_` prefix; a client tool with the same base name (for example
  `bash`) is a different tool and both are available. Client tool names starting with `server_` are
  rejected.
- Add server tools in `src/tools.ts` and wrap them with `namespaceServerTool` in `src/runner.ts`
  (`serverTools`). The wrapper exposes them as `server_<name>`, so a client `bash` and a server
  `bash` remain distinct. Server file/shell tools are scoped to the per-user workspace; add more
  only if you trust the model with their side effects.
- `bun test` covers memory semantics, Responses input conversion, the Infisical key registry,
  agent config overrides/access lists, agent discovery/resolution, server tool namespacing, token
  estimation, SQLite session persistence/search, compaction, workspace tools, handoffs, MCP
  config/bridge/tool naming, reasoning effort parsing/selection, server-tool trace modes, telemetry
  export, and the agent CLI; `bun run typecheck` for types. Tests live in `test/`.
- Client keys are hashed for lookup and never logged. Infisical failures keep the last known good
  key set; an empty initial load keeps the API at 503 instead of running open.
