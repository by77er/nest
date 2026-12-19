# Turn limit backstop (2026-12-19)

[Runner](../../docs/agents/runner/README.md): the runner passes `--max-turns` (`launch.max_turns`, which AgentDO now always sends: a launch's own, 100 to 10,000, else `DEFAULT_MAX_TURNS`, 10,000; the runner's `claude::DEFAULT_MAX_TURNS`, the same number, covers a previous Worker that sends none) to every Claude Code process but a compact turn's, and ends a turn on any non-`success` `result`, reporting `error_max_turns` as its `stop_reason`.

- **Not a one-way deploy, and no ordering constraint.** No Durable Object class, table or deadline. The one wire change is the optional `LaunchConfig.max_turns`, which a stored launch and a template may now hold.
- **Worker first, hosts after (the usual order); any mix works:**
  - **New Worker, old runner:** the old runner ignores `launch.max_turns` and passes no `--max-turns`: its brains run without a turn limit, as today, until the host is replaced.
  - **New runner, old Worker:** the Worker sends no `max_turns`, so the runner uses its own default, the same 10,000. Every brain started by a new runner gets the limit.
- **A `wrangler rollback`:** the previous Worker parses a launch non-strictly, which strips `max_turns`: an agent it starts runs on the runner's default, and a template or an agent's stored spec it rewrites (a capability delete pruning a template, a restart storing a launch) loses the field for good: that agent goes back to the default. Set it again after the roll-forward. Its `turn_completed` handling takes `stop_reason: "error_max_turns"` like any string.
- **No shim:** `max_turns` stays optional for good (absent means the default).
- **Before promoting the host release:** run `e2e/claude-verify/run.py --only 14` with a token against the pinned Claude Code ([e2e](../../e2e/README.md)). The limit's behaviour under stream-json input is documented but unchecked on the binary: if the second turn in the same process doesn't succeed, a limited brain would stop answering, so hold the host release and fix the runner first. Worker-only, the change is inert on old hosts.
