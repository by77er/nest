# Compaction

**Built (2026-12-15).** An agent's launch says how Claude Code compacts its context: when, with what instructions, and whether nest compacts an idle session before its prompt cache expires. Everything is optional; a launch without `compaction` gets Claude Code's defaults and no idle compaction.

```yaml
launch:
  compaction:
    auto: true               # Claude Code's auto-compaction (autoCompactEnabled); absent: its default (on)
    window_tokens: 200000    # the context size auto-compaction plans for (autoCompactWindow), 100k to 1M
    instructions: "Keep the task list, every open question and the files touched."   # at most 4,000 characters, not a JSON object
    idle: {after_s: 3300, min_tokens: 50000}   # compact an idle session; both optional (these are the defaults)
```

Set in a template, a spawn's overrides, or by an owner's restart (`POST /v1/agents/<id>/start {restart: true, launch: {compaction}}`: a value replaces the whole `compaction`, `null` clears it: [API](../../control-plane/api/#restarting-on-another-model)). Checked with the rest of the launch (`launchProblem`, `COMPACTION` in `lib/spec.ts`); out of bounds is refused (400), and so is an unknown field where a caller writes it (a template, an operator's spawn, a restart), so a misspelt one is never dropped silently.

## Window and auto-compaction

The runner passes `auto` and `window_tokens` as inline `--settings {"autoCompactEnabled":…,"autoCompactWindow":…}`, only when one is set ([runner-claude](../../interfaces/host-internal/runner-claude/#compaction-checked-on-21325)). Both are documented settings, and `--settings` is loaded under `--restricted`. Claude Code compacts when the context nears the window (observed on 2.1.325: at about the window minus 20k tokens), before its next request; it caps the window at the model's own.

## Instructions

Claude Code takes a successful `PreCompact` hook's stdout as instructions for the summary ([hooks](https://code.claude.com/docs/en/hooks), at most 10,000 characters). nest's managed `PreCompact` hook is synchronous: the runner answers it with the launch's `instructions`, which `nest hook` prints as they are ([runner-hooks](../../interfaces/host-internal/runner-hooks/)). They apply to every compaction: auto, idle and Claude Code's reactive one. Text shaped as a JSON object (`{…}`) is refused: Claude Code would read it as the hook's JSON output.

## Idle compaction

Claude Code doesn't compact an idle headless session on its own (observed on 2.1.325: its `idleCompaction` timer is armed only in interactive sessions, never under `-p`; its docs don't say), and an idle brain exits after 120 s. A long session that resumes after its prompt cache expired pays to write the whole context to the cache again. With `idle`, nest compacts it while the cache is still warm, so the next turn starts from a small, cached summary.

**The cache's hour** applies only within a subscription's included usage; on usage credits it is 5 minutes ([prompt caching](https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets)), and then an idle compaction at the default 55 minutes always starts cold. Within the hour, the default leaves 5 minutes for the wake, the brain's start and `/compact`'s request.

- **Armed at a turn's end:** the runner reports the context the turn ended with (`turn_completed.context_tokens`: the last main-loop request's input, cache and output tokens, or a compaction's `post_tokens`). If it is at least `min_tokens`, AgentDO arms its `compact` deadline `after_s` later; if less, and at the end of a compact turn, it clears it. A turn that reports no context (it made no model request: an API error, an interrupt before the first response) leaves the deadline as it was.
- **At its time:** if the agent hasn't ended or been stopped (an operator's stop also clears the deadline), no turn runs and none is queued, and its runner's last hello said `compact`, AgentDO queues a `compact` turn (`run_turn{input: {kind: "compact", text: ""}}`), which wakes the brain if it exited. A turn that arrived meanwhile ends and re-arms it.
- **Never in the way:** when its turn comes to be sent, a compact turn is dropped instead if another turn is queued behind it, or if it was queued more than 5 minutes ago (its brain was slow to come, so the cache it was for has likely gone; `COMPACT_STALE_MS`). A compaction uses no hands: a brain started for one doesn't wake the agent's sandbox (its runner's hands resolve is answered `sandbox_not_ready` meanwhile; a real turn or message that arrives then wakes it, and the resolve retried 2 s later succeeds), and the agent doesn't count as working for the sandbox meanwhile.
- **The runner** runs a compact turn in a Claude Code process of its own: `--resume` without `--disable-slash-commands`, `/compact` its only input, stdin closed when the turn ends. The inbox mirror hands it no messages (they wait for the next turn), and a turn queued behind it starts a new process, with slash commands disabled again. So no text from anyone else ever reaches a process in which slash commands work ([runner](../runner/#lifecycle)). One still running 10 minutes after `/compact` was written is interrupted (`COMPACT_LIMIT`).
- **A message waits for it:** a turn or message that arrives while a compaction runs waits for it to end (at most `COMPACT_LIMIT`, plus the interrupt's and the process's exit), then runs as the next turn.
- **Quiet for clients:** a compact turn sends no `agent.turn_completed` and no `agent.error`, and never makes the agent busy: an operator's stop or a `when: "idle"` restart drops a queued one, and the restart cuts a running one. It is listed by `GET /v1/agents/<id>/turns` (`kind: compact`). The trace shows it like any turn, with an empty prompt; its `turn_started.input_kind` is `user` in this release (the previous Worker can't read `compact` there) and `compact` from the next.
- **Cut short or dropped** (its brain's exit or loss, a new runner process, the checks above): it isn't redone. It ends with its brain's release (or at the next runner process's hello), and no brain restarts for it; the session is as it was, and the next turn's end arms idle compaction again.

**What it costs:** a brain exits after 120 s idle, so an idle compaction nearly always starts one, and in a quiet cell its start can launch a brain host (which then stays up for its idle grace). That costs more than the cache it saves for an agent that seldom comes back within the hour: set `idle` for agents whose next message usually comes after a pause longer than the cache's TTL but within the day. A compaction still waiting for a brain 5 minutes on (no brain host with room) is dropped with that start, so it keeps no brain host wanted. A start that fails for good makes the agent `errored` and tells its client (`agent.error`), as its next message would have.

**Why a process of its own:** `/compact` runs only with slash commands enabled (observed on 2.1.325: with `--disable-slash-commands` it answers `/compact isn't available in this environment.`). With them enabled, a user message starting with `/` runs a command or a skill, so a turn's text could. Turning them on only for a process whose only input is nest's own `/compact` keeps that out of reach. The compacted session's prompt cache is shared across the two kinds of process (checked: the compaction read the cache another process wrote).

## Mixed versions

A runner says `compact: true` in its hello. A runner of the previous release doesn't: AgentDO queues it no compact turn, and drops one already queued instead of sending it (it would read it as a prompt). Such a runner ignores `launch.compaction` (it passes no `--settings`), and its `PreCompact` hook is asynchronous. Rollout: [dev/rollout/2026-12-15-compaction.md](../../../dev/rollout/2026-12-15-compaction.md).
