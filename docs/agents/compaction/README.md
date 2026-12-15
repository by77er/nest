# Compaction

**Built (2026-12-15).** An agent's launch says how Claude Code compacts its context: when, with what instructions, and whether nest compacts an idle session before its prompt cache expires. Everything is optional; a launch without `compaction` gets Claude Code's defaults and no idle compaction.

```yaml
launch:
  compaction:
    auto: true               # Claude Code's auto-compaction (autoCompactEnabled); absent: its default (on)
    window_tokens: 200000    # the context size auto-compaction plans for (autoCompactWindow), 100k to 1M
    instructions: "Keep the task list, every open question and the files touched."   # at most 4,000 characters
    idle: {after_s: 3300, min_tokens: 50000}   # compact an idle session; both optional (these are the defaults)
```

Set in a template, a spawn's overrides, or by an owner's restart (`POST /v1/agents/<id>/start {restart: true, launch: {compaction}}`: a value replaces the whole `compaction`, `null` clears it: [API](../../control-plane/api/#restarting-on-another-model)). Checked with the rest of the launch (`launchProblem`, `COMPACTION` in `lib/spec.ts`); out of bounds is refused (400).

## Window and auto-compaction

The runner passes `auto` and `window_tokens` as inline `--settings {"autoCompactEnabled":…,"autoCompactWindow":…}`, only when one is set ([runner-claude](../../interfaces/host-internal/runner-claude/#compaction-checked-on-21325)). Both are documented settings, and `--settings` is loaded under `--restricted`. Claude Code compacts when the context nears the window (observed on 2.1.325: at about the window minus 20k tokens), before its next request; it caps the window at the model's own.

## Instructions

Claude Code takes a successful `PreCompact` hook's stdout as instructions for the summary ([hooks](https://code.claude.com/docs/en/hooks), at most 10,000 characters). nest's managed `PreCompact` hook is synchronous: the runner answers it with the launch's `instructions`, which `nest hook` prints as they are ([runner-hooks](../../interfaces/host-internal/runner-hooks/)). They apply to every compaction: auto, idle and Claude Code's reactive one.

## Idle compaction

Claude Code never compacts an idle headless session on its own (its idle compaction needs an interactive session), and an idle brain exits after 120 s. A long session that resumes after its prompt cache expired pays to write the whole context to the cache again. With `idle`, nest compacts it while the cache is still warm (the hour a subscription's cache lasts), so the next turn starts from a small, cached summary.

- **Armed at a turn's end:** the runner reports the context the turn ended with (`turn_completed.context_tokens`: the last main-loop request's input, cache and output tokens, or a compaction's `post_tokens`). If it is at least `min_tokens`, AgentDO arms its `compact` deadline `after_s` later; otherwise, and at the end of a compact turn, it clears it.
- **At its time:** if the agent hasn't ended, no turn runs and none is queued, and its runner's last hello said `compact`, AgentDO queues a `compact` turn (`run_turn{input: {kind: "compact", text: ""}}`), which wakes the brain if it exited. A turn that arrived meanwhile ends and re-arms it.
- **The runner** runs a compact turn in a Claude Code process of its own: `--resume` without `--disable-slash-commands`, `/compact` its only input, stdin closed when the turn ends. A turn queued behind it starts a new process, with slash commands disabled again. So no text from anyone else ever reaches a process in which slash commands work ([runner](../runner/#lifecycle)).
- **Unseen by clients:** a compact turn sends no `agent.turn_completed`. The trace shows it like any turn, with an empty prompt; its `turn_started.input_kind` is `user` in this release (the previous Worker can't read `compact` there) and `compact` from the next.
- **Cut short** (a new runner process, a kill): it isn't redone. The session is as it was, and the next idle period compacts it.

**Why a process of its own:** `/compact` runs only with slash commands enabled (observed on 2.1.325: with `--disable-slash-commands` it answers `/compact isn't available in this environment.`). With them enabled, a user message starting with `/` runs a command or a skill, so a turn's text could. Turning them on only for a process whose only input is nest's own `/compact` keeps that out of reach. The compacted session's prompt cache is shared across the two kinds of process (checked: the compaction read the cache another process wrote).

## Mixed versions

A runner says `compact: true` in its hello. A runner of the previous release doesn't: AgentDO queues it no compact turn, and drops one already queued instead of sending it (it would read it as a prompt). Such a runner ignores `launch.compaction` (it passes no `--settings`), and its `PreCompact` hook is asynchronous. Rollout: [dev/rollout/2026-12-15-compaction.md](../../../dev/rollout/2026-12-15-compaction.md).
