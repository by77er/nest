# nest-runner

The agent runner: runs unmodified Claude Code brains on a brain host (`docs/compute/brain-hosts/`), outside every VM. Sandbox hosts keep it enabled for one release only, for a Worker rolled back to the previous release (`dev/deploy.md`). Design:
`docs/agents/runner/`. Contracts: `docs/interfaces/host-internal/` (nestd-runner, runner-hooks,
runner-mcp, runner-claude) and `docs/interfaces/control-host/session/`.

| Module | What |
|---|---|
| `supervisor` | nestd socket client: `agent_start`, `agent_stop`, `fence`, host token, lease mirror; connection generations (events about brains of an earlier connection are dropped); undecodable commands skipped. nestd gone or lease lapsed ⇒ kill every brain |
| `agent` | Per brain: register first, then (cancellable, with timeouts) write prompt + MCP config, rebuild a resumed session file from R2 segments, `claude auth status` (must be `oauth_token`), spawn with the exact argv and a clean env; refuse any built-in outside `HOST_SAFE_BUILTINS` (at start, and in `system/init.tools`); drive stream-json through a separate stdin writer (turns, interrupt → SIGINT to the pid → SIGKILL to the group); check `system/init.apiKeySource == "none"`; apply what `brain` decides |
| `brain` | The sans-IO core of one brain: a turn is one user message on stdin, and a `result` ends it with `turn_completed` + `idle` (its id, usage and `context_tokens`), except while its last `Stop` hook blocked; idle grace → close stdin, then SIGKILL to the group if it hasn't exited after the exit grace (30 s; from a graceful stop's running turn's end); a turn arriving during an idle exit resumes Claude Code; a compact turn's own process ([compaction](../../docs/agents/compaction/)) |
| `mirror` | The inbox mirror's delivery side: which mirrored inbox messages the `PostToolUse` and `Stop` hooks have handed the model, at most once each |
| `session` | One WebSocket per agent to AgentDO: hello/resume (per-brain `instance_id`), reliable seq/acks with resend (inbound: `classify`; a gap, or a reliable message it can't read, closes the connection unacked and is reported to nestd; reconnect backoff 100 ms to 5 s, starting over only after a connection that stayed up 30 s), event batching with state coalescing, session-file segments, platform tool relay (timed-out calls abandoned); on close keeps flushing up to 30 s until everything is acked and durable |
| `tailer` | Native session JSONL → whole-line segments by byte offset; base reset on shrink/inode change; same-length secret redaction |
| `hooks` | `hook.dgram` (tracking → state events), `hook.sock` (peer-bound to the brain's process tree; PreToolUse/PermissionRequest rules, Stop inbox mirror with a per-chain loop guard, SessionStart transcript rebase limited to `<config_dir>/projects/`; no repo file is read), spool drain |
| `mcp` | `mcp.sock` bridge for `nest mcp` (peer-bound): hands tools (for any agent with a bound sandbox, whatever its template), `publish_file` (with a sandbox and `hello_ack.files`) + AgentDO's platform tools; hands → the sandbox's gateway, `publish_file` → `files`, rest → session relay; cancellation |
| `files` | [Sandbox files](../../docs/agents/runner/#sandbox-files): `publish_file` (`FileGet` from the guest, then `file_upload` chunks through the session loop, restarted from 0 on a reconnect, retryable refusals sent again with the same call) and inbox delivery (download with size and sha256 checks, then `FilePut` with `no_clobber`; anything already at the path counts as delivered; failures become `[file] … couldn't be put in your sandbox` lines) for `run_turn` (the actor holds later commands until the turn's files are in) and the mirror (a message goes out once its files are done) |
| `hands` | Hands over the [gateway contract](../../docs/interfaces/gateway/) through `nest-hands-client`: one WebSocket per call, binding first. The target, refusal and retry rules are in [runner: hands](../../docs/agents/runner/#hands). Beyond them: N parallel first calls share one resolve; a request made while the session channel is down is sent after the next `hello_ack`; an unreachable target includes an HTTP 5xx or 401/403 from in front of the gateway (Cloudflare's edge with no connector, or Access refusing the credential), and a 5xx waits 2 s before the re-resolve (a reconnecting tunnel answers 530 for a few seconds); every sleep is capped at 10 s and at what is left of the budget; `cancel` then hangup; a 4401 close mid-call is a refusal and drops the target |
| `rules` | Permission-rule matching (`Tool`, `Tool(glob)`, `mcp__nest__*`) |
| `stream` | stream-json → canonical `AgentEvent`s |

Run: `nest-runner` (paths from `nest_protocol::host::paths`; override with `NEST_RUNNER_*`, see
`config.rs`). Timer overrides (`NEST_RUNNER_*_MS`) are clamped to a range each (`config::TIMERS`:
the idle grace 1 s to 1 h, the interrupt and exit graces 1 s to 10 min, batching and tailing 10 ms
to 10 s), with a warning; one that isn't a
number is ignored. A brain's deadlines are added with `checked_add`: a grace too long to represent
never comes, rather than panicking the actor.

## Behavior worth knowing

- **Inbox delivery** (through the `PostToolUse` or `Stop` hook; inbox messages never go to stdin) is
  reported to AgentDO (`inbox_delivered`), so the mirror is pruned and a restarted brain doesn't see it again.
- **Timed-out platform calls** return `outcome_unknown` to the model and send `cancel_call`: an
  unacked `tool_call` is replaced in place (same seq, so the in-order lineage has no gap) and a fresh
  cancel follows, so AgentDO never runs it late.
- Error codes: [`docs/interfaces/host-internal/nestd-runner/`](../../docs/interfaces/host-internal/nestd-runner/).

## Tests

`cargo test -p nest-runner` (units, plus `tests/lifecycle.rs`: duplicate start, fence during startup,
kill with a full stdin, lease/forbidden-tool refusal, abandoned platform calls) and
`cargo test -p nest-cli` (end-to-end: runner + real `nest` binary + `crates/nest-cli/tests/fake_claude.py`
+ fake nestd + mock AgentDO + fake guest). The real `claude` binary is never invoked.

## Known gaps

- **Brain isolation:** brains run as the runner's user in their own process group (killed with
  `killpg`), not as per-agent systemd `DynamicUser` units with `cgroup.kill`; brains on one host can
  read each other's environment through `/proc`. Socket group ownership (`nest-agents`) is left to
  the unit files.
- **Hook datagrams aren't peer-checked** (tracking only); sync hooks and the MCP bridge are.
- **`rate_limit_event`** from the stream is parsed but not mapped to events (rate limits are still
  reported from `system/api_retry` and `StopFailure`).
- **The runner holds no vsock path and no binding of its own:** `agent_start.hands` names the sandbox only (the brain's own epoch is `agent_start.epoch`; the sandbox epoch comes from each binding's claims), and every target is fetched from AgentDO. The edge credential (`HandsTarget.edge`, the Access service token from BrokerDO, present only for a host with a tunnel) rides along to the client untouched.
- **Permission rules** are accident prevention: Bash prefix globs are easy to sidestep.
- The guest hands `call_id` uses Claude Code's `tool_use` id from MCP `_meta` when present
  (unverified that Claude Code sends it), else a generated `hc_…`.
