# Compaction controls (2026-12-15)

[Compaction](../../docs/agents/compaction/README.md): `LaunchConfig.compaction` (window, auto, instructions, idle), the runner's `compact` turns and `turn_completed.context_tokens`.

- **Not a one-way deploy, and no ordering constraint.** No new Durable Object class or table. AgentDO gains two deadline keys, `compact` and `compact_wait`, and an optional stored field, `runner_compact`; the stored launch may hold `compaction`.
- **Worker first, hosts after (the usual order).** Every new field is optional and every new behaviour is gated on the runner's hello `compact`, so any mix works:
  - **New Worker, old runner:** no `compact` in its hello, so AgentDO queues it no compact turn and drops one already queued instead of sending it. The old runner ignores `launch.compaction` (no `--settings`, no instructions: its `PreCompact` hook is asynchronous) and reports no `context_tokens`, so idle compaction never arms for it.
  - **New runner, old Worker:** the Worker sends no compact turn and strips the hello flag and `context_tokens` (zod objects ignore unknown keys). A launch it passes through with `compaction` (it sends the stored launch as is) is honoured.
- **A `wrangler rollback`:**
  - The `compact` and `compact_wait` deadlines have no handler in the previous release and are dropped: one idle compaction is skipped, or a queued one waits for its brain (as any turn), nothing else.
  - A compact turn already queued (an agent whose brain was waking; an operator's stop drops it) is sent by the previous Worker to whatever runner connects. A runner of this release runs it, reporting its `turn_started.input_kind` as `user`, which that Worker reads; the client then gets an `agent.turn_completed` with empty text. **Residual:** if that brain instead starts on a host of the previous release, its runner can't read `kind: compact` and the session channel stalls until the roll-forward. It needs a rollback while a compact turn is queued and a brain start on an old host in the same window.
  - **Residual:** a compaction running when the previous Worker takes over and whose brain then dies is recovered by that Worker as a `recovery` turn with an empty prompt: one model turn nobody asked for.
  - Stored launches keep `compaction`; the previous restart route refuses the field (400).
  - **Templates:** the previous CatalogDO parses a template's launch non-strictly, which strips `compaction`: an agent spawned from a template during the rollback gets none, and a template the previous release rewrites (a capability delete pruning it) loses the field for good. Set it again after the roll-forward.
- **Shim to drop next release:** the runner reports `turn_started.input_kind: compact` (this release says `user`). The `compact` hello flag stays until every runner sends it.
