# Turn limit backstop (2026-12-19)

[Runner](../../docs/agents/runner/README.md): the runner passes `--max-turns` (a launch's optional `max_turns`, else `claude::DEFAULT_MAX_TURNS`, 10,000) to every Claude Code process but a compact turn's, and ends a turn on any non-`success` `result`, reporting `error_max_turns` as its `stop_reason`.

- **Not a one-way deploy, and no ordering constraint.** No Durable Object class, table or deadline. The one wire change is the optional `LaunchConfig.max_turns`, which a stored launch and a template may now hold.
- **Worker first, hosts after (the usual order); any mix works:**
  - **New Worker, old runner:** the old runner ignores `launch.max_turns` and passes no `--max-turns`: its brains run without a turn limit, as today, until the host is replaced.
  - **New runner, old Worker:** the Worker sends no `max_turns`, so the runner uses its default. Every brain started by a new runner gets the limit.
- **A `wrangler rollback`:** the previous Worker parses a launch non-strictly, which strips `max_turns`: an agent it starts runs on the runner's default, and a template it rewrites (a capability delete pruning it) loses the field for good. Set it again after the roll-forward. Its `turn_completed` handling takes `stop_reason: "error_max_turns"` like any string.
- **No shim:** `max_turns` stays optional for good (absent means the default).
