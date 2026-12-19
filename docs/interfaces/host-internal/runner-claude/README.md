# runner ↔ Claude Code

> **Implemented contract.** `--tools` is the template's `launch.builtin_tools` as given; the seeded `worker` template leaves out `Agent` and `TodoWrite`, as the design does ([CatalogDO](../../../control-plane/durable-objects/catalog/)). The design adds `--system-prompt-snapshot off` and `DISABLE_UPDATES=1`, and checks a [pinned version](#version); see [pending contract changes](../../README.md#pending-contract-changes).

Unmodified Claude Code, documented flags only. Reference artifacts in `protocol/claude-code/`; builders in `nest_protocol::host::claude` (golden-tested).

## Command line

```bash
cd /var/lib/nest/empty && exec claude -p --input-format stream-json --output-format stream-json --verbose \
  --restricted --tools "<launch.builtin_tools, comma-joined; empty in the captain template>" \
  --strict-mcp-config --mcp-config <config_dir>/nest-mcp.json \
  --permission-mode dontAsk --permission-prompts none \
  --allowedTools "mcp__nest__*,<builtin_tools…>" \
  --disable-slash-commands --max-turns <launch.max_turns, else 10000> \
  [--settings '{"autoCompactEnabled":<auto>,"autoCompactWindow":<window_tokens>}'] \
  --append-system-prompt-file <config_dir>/nest-system-prompt.md   # launch.system_prompt.mode=append (the worker template)
  # --system-prompt-file <config_dir>/nest-system-prompt.md        # mode=replace (the captain template)
  [--model <m>] [--effort <e>] \
  (--session-id <uuid> | --resume <transcript path> [--fork-session])
```

`--settings` is passed only when `launch.compaction` sets `auto` or `window_tokens`, with only those keys; `--disable-slash-commands` and `--max-turns` are left out only in a [compact turn's](../../../agents/compaction/#idle-compaction) process. `--max-turns` is the [turn limit](../../../agents/runner/), a backstop: `launch.max_turns`, which the control plane always sends (absent, from a Worker of the previous release, or 0: `claude::DEFAULT_MAX_TURNS`, the same 10,000); `--max-budget-usd` isn't passed (why: [runner](../../../agents/runner/)). Never `--bare` (ignores OAuth) or `--safe-mode` (drops MCP servers). The seeded worker's built-ins: `TaskCreate, TaskGet, TaskUpdate, TaskList, WebSearch, WebFetch`; the probes below also name `Agent` and `TodoWrite`. **Observed on 2.1.301** (`e2e/claude-verify`, with a real turn): `system/init.tools` lists `Task` (for `Agent`), the four task tools, `WebSearch` and `WebFetch`; `TodoWrite` is missing even when named, which is why the seeded worker leaves it out. A captain's `--tools ""` gives no built-ins. The runner logs `system/init.tools`.

**Built-ins are an allowlist** (`nest_runner::agent::HOST_SAFE_BUILTINS`): `Agent`, `Task`, `TaskCreate`, `TaskGet`, `TaskUpdate`, `TaskList`, `TodoWrite`, `WebSearch`, `WebFetch`, `ListMcpResourcesTool`, `ReadMcpResourceTool`. A `launch.builtin_tools` naming anything else fails the start, and if `system/init.tools` reports anything else besides `mcp__*` tools the brain is killed (`--restricted` re-enables tools named individually in `--tools`), so a built-in Claude Code adds later is refused until reviewed.

**Process:** Claude Code runs in its own process group (with `nest mcp` and hooks). SIGINT goes to the Claude Code pid only; SIGKILL to the group. Startup subprocesses (`auth status`, `--version`) run in the empty cwd with timeouts and are killed if abandoned.

## Version

**Designed:** the host release pins one Claude Code version and the SHA-256 of its binary. Before spawning, the runner checks `claude --version` against the version and hashes the binary it will exec; a mismatch refuses the start with `claude_version` ([nestd-runner](../nestd-runner/)). `DISABLE_UPDATES=1` and `DISABLE_AUTOUPDATER=1` keep the binary from changing underneath. A new pin needs the `e2e/claude-verify` probes, the hands fidelity eval and resuming the previous baseline's sessions to pass ([runner](../../../agents/runner/)). Observations below name the version they were made on.

## Environment (complete; nothing inherited)

`PATH`, `HOME=<config_dir>`, `LANG=C.UTF-8`, `TZ=UTC`, `TMPDIR=/tmp` (private), `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` (hooks and MCP never see the token), `CLAUDE_CODE_MCP_ALLOWLIST_ENV=1`, `DISABLE_AUTOUPDATER=1`, `NEST_AGENT_ID`, `NEST_HOOK_DGRAM`, `NEST_HOOK_SOCK`, `NEST_HOOK_SPOOL`. Built by `claude::env(agent, config_dir, oauth_token, &RunnerSockets)`; the MCP config by `claude::mcp_config(agent, &RunnerSockets)` and the transcript path by `claude::transcript_path(config_dir, cwd, uuid)`. `paths::RunnerSockets::default()` is the production layout; tests and dev runs override it. **No `ANTHROPIC_*`, no proxy variables** (brains aren't proxied).

**Observed on 2.1.300:**
- The scrub keeps `NEST_*` for hooks and the MCP server; it strips the token and `CLAUDE_CONFIG_DIR` from hooks.
- **The scrub needs bubblewrap on Linux:** with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` and no `bwrap`, Claude Code won't start, not even `claude auth status`. Hosts install `bubblewrap`, or managed settings set `sandbox.bwrapPath`.
- **The scrub forces `--permission-mode default`** (instead of `dontAsk`, with a warning on stderr); nest's allow rules and hooks still behave the same (checked on 2.1.301, [below](#stream-json-subset)).
- **`system/init` arrives only after the first user message.** Before it, stdout carries only the `SessionStart` hook lines, so the runner never waits for `system/init` before writing the first turn.
- **Transcript path:** every character that isn't an ASCII letter or digit becomes `-`, and a name over 200 characters is cut and suffixed with a hash (`claude::project_dir`).

## Managed settings

`/etc/claude-code/managed-settings.json` (`protocol/claude-code/managed-settings.json`):

```json
{ "forceLoginMethod": "claudeai", "allowedProviders": ["anthropic"], "allowManagedHooksOnly": true,
  "autoMemoryEnabled": false, "permissions": {"disableBypassPermissionsMode": "disable"},
  "hooks": { "PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": "/usr/lib/nest/nest hook --sync --event PreToolUse", "timeout": 10, "onFailure": "block"}]}], "…": "see file" } }
```

`onFailure` requires Claude Code ≥ 2.1.295. **Checked on 2.1.301:** `CLAUDE_CODE_OAUTH_TOKEN` is accepted under `forceLoginMethod: "claudeai"`, `claude auth status` reports `authMethod: "oauth_token"` and the `configDirectory`, and `system/init.apiKeySource` is `"none"`.

## Auth check (before any turn)

1. `system/init.apiKeySource` must be `"none"`.
2. `claude auth status` (same env) must report `authMethod: "oauth_token"`.

Otherwise the runner kills the agent and reports `auth_check{ok:false}`. This also catches `--bare` becoming the default for `-p`.

## stream-json subset

**stdin** (`host::claude::StreamIn`):
- `{"type":"user","message":{"role":"user","content":[{"type":"text","text":…}]},"parent_tool_use_id":null}`
- `/compact` as a user message's text, only in a compact turn's process (slash commands on)
- `{"type":"control_request","request_id":…,"request":{"subtype":"interrupt"[,"cancel_queued":true]}}`

**stdout** (`host::claude::StreamOut`; everything else parses as `Other`):

| Line | Used for |
|---|---|
| `system/init` | `session_id`, `claude_code_version`, `apiKeySource`, `tools`, `capabilities` (`interrupt_receipt_v1`, `interrupt_cancel_queued_v1`) |
| `assistant` / `user` | `AgentEvent` tool calls, results, text; a main-loop `assistant`'s `message.usage` is the context so far (input, cache and output tokens: `turn_completed.context_tokens`) |
| `system/api_retry` | `error: "rate_limit"` → `AgentEventBody::RateLimited` |
| `rate_limit_event` | quota signals (`status`, `rateLimitType`, `utilization`, `resetsAt`) |
| `result` | turn end: `subtype`, `is_error`, `stop_reason`, `usage`, `total_cost_usd`. Any subtype but `success` ends the turn even after a blocked `Stop`; `error_max_turns` (the turn limit) is reported as the turn's `stop_reason` |
| `system/compact_boundary` | a compaction: `compact_metadata.post_tokens` is the context after it (`turn_completed.context_tokens`) |
| `control_response` | interrupt receipt (`still_queued`) |

Shapes checked against `@anthropic-ai/claude-agent-sdk` 0.3.296 type definitions. The `user` input shape omits `session_id`; a turn sent that way completes (checked on 2.1.301).

**Also checked on 2.1.301** (`e2e/claude-verify`):
- **Permissions:** under the `default` permission mode the env scrub forces, nest's allow rules and `PreToolUse` hooks let `mcp__nest__*` calls run without prompts.
- **Resume:** with `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`, `--resume` after a SIGKILL mid tool call continues the turn without input. The runner never sets it: AgentDO's recovery turn is the one way a turn continues ([sessions](../../../agents/sessions/)).
- **`defer`:** a `defer` answer ends the run with `stop_reason: "tool_deferred"`, and `--resume` fires `PreToolUse` again for the same `tool_use_id`.
- **Compaction:** `SessionStart` fires with `source: "compact"` after `/compact`, which needs slash commands enabled.

### Compaction (checked on 2.1.325)

Probes with haiku and nest's flags, 2026-12-15 ([compaction](../../../agents/compaction/)):
- **`--settings` under `--restricted`:** inline JSON is loaded; with `autoCompactWindow: 100000` a session compacted at about 77.5k tokens (the window less about 20k), before its next request. Headless, Claude Code compacts only that way (reactively): never while idle (its `idleCompaction` timer is armed only for interactive sessions, read from the 2.1.325 bundle), and not at all when nothing older than the last exchange can be summarized.
- **`PreCompact` stdout** of a successful sync hook reaches the summary as instructions (a marker in it appeared in the summary), for `/compact` and auto-compaction alike.
- **`/compact` in `-p` stream-json** (not documented for `-p`): with `--disable-slash-commands`, a user message starting with `/compact` gets `/compact isn't available in this environment.` and never reaches the model; with slash commands on, it compacts with no model turn (a `compact_boundary` system line with `compact_metadata.post_tokens`, then a `result` with `num_turns: 0`, zero `usage` and `stop_reason: null`, kept in `protocol/claude-code/stream-out.jsonl`). A leading space makes it a plain prompt. With them on, the model's context is unchanged (no skill listing).
- **Resume:** `--resume` after a compaction loads the compacted context, and the next request reads the prompt cache, also when it was written by a process started with the other slash-command setting.

### Turn limit (documented; not yet checked)

[CLI reference](https://code.claude.com/docs/en/cli-reference) and [agent loop](https://code.claude.com/docs/en/agent-sdk/agent-loop#turns-and-budget): with `--input-format stream-json`, `--max-turns` counts each model call with tool calls plus the final reply, starts over for each user message, and ends the turn with a `result` of subtype `error_max_turns` (no `result` text; `stop_reason` is the last response's); a streaming-input session stays alive for the next message. `--max-budget-usd`'s total instead runs across the messages of a process, and once reached ends each later one with `error_max_budget_usd`. **Unverified on the binary:** `e2e/claude-verify` item 14 runs a limit of 1 against a turn that needs two model calls, then a second turn in the same process; it hasn't run with a token yet, and it records whether `is_error` is set and whether `Stop` fires (the runner ends the turn on any non-`success` subtype, either way), and whether a `PostToolUse` context given after the limited call reaches the model then, in a later turn, or never.

### Hooks (checked on 2.1.316)

`e2e/claude-verify` items 11 and 12, haiku, 2026-10-31, one user message per turn on stdin; evidence in [`e2e/claude-verify/observed/2.1.316-hooks.json`](../../../../e2e/claude-verify/observed/2.1.316-hooks.json).

- **`PostToolUse` `additionalContext` reaches the model mid-turn** (sync hook, as managed settings wire it), after `mcp__nest__*` and built-in tools alike: the model acted on a token in it within the same turn (one `result` per turn); a control turn without context never produced the token. The context isn't on stdout: the transcript holds it as a `hook_additional_context` attachment.
- **In a subagent,** `PostToolUse` fires for the subagent's own call (input has `agent_id` and `agent_type`) and its context goes to the subagent, not the main loop; the haiku subagent ignored it as an injected instruction (two runs of two). The runner therefore hands out nothing to a `PostToolUse` whose input has `agent_id`.
- **`Stop` `block`:** a `{"decision":"block","reason":…}` answer gives **no intermediate `result`**. The reason arrives as a `user` line (`Stop hook feedback:` plus the reason) and the model acts on it; `Stop` fires again at the continuation's end with `stop_hook_active: true`, and the turn's one `result` comes after that.
- **`system/init` comes once per turn,** before the turn's first assistant line (three turns, three `init` lines), not once per process. The runner treats a repeat as a no-op (the auth check reports once).

## Sources

Every flag and variable used here is documented by Anthropic. Anything not confirmed against the real binary is marked **unverified** above.

| What | Source |
|---|---|
| `-p`, `--input-format`/`--output-format stream-json`, `--verbose`, `--restricted`, `--tools`, `--strict-mcp-config`, `--mcp-config`, `--permission-mode`, `--permission-prompts`, `--allowedTools`, `--disable-slash-commands`, `--max-turns`, `--system-prompt-file`, `--append-system-prompt-file`, `--model`, `--effort`, `--session-id`, `--resume`, `--fork-session`, `--bare`, `--safe-mode` | [CLI reference](https://code.claude.com/docs/en/cli-reference) |
| Headless mode, interrupt (SIGINT / control request), `system/init` capabilities, `system/api_retry` | [Headless](https://code.claude.com/docs/en/headless) |
| `CLAUDE_CODE_OAUTH_TOKEN`, `claude setup-token`, credential precedence, `forceLoginMethod`, `allowedProviders` | [Authentication](https://code.claude.com/docs/en/authentication) |
| `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, `CLAUDE_CODE_MCP_ALLOWLIST_ENV`, `CLAUDE_CODE_SHELL_PREFIX` | [Environment variables](https://code.claude.com/docs/en/env-vars) |
| Hook events, `async`, `timeout`, `onFailure`, decision output, `PreCompact` stdout as compaction instructions | [Hooks](https://code.claude.com/docs/en/hooks) |
| `--settings`, `autoCompactEnabled`, `autoCompactWindow` | [Settings](https://code.claude.com/docs/en/settings) |
| Personal-use terms for subscription OAuth | [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) |
