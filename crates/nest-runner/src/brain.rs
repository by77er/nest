//! One brain's decisions, with no I/O: which turn runs, when it ends, interrupts, the idle exit,
//! why the process ended, and turns that arrive while it exits. The actor in [`crate::agent`]
//! feeds it inputs and applies the effects it returns.
//!
//! AgentDO is the only source of turns, and a turn is one user message on stdin (inbox messages
//! reach the model through hooks, [`crate::mirror`]). So a `result` ends the running turn, except
//! while the turn's last `Stop` hook blocked (a continuation is owed; Claude Code 2.1.316 emits no
//! `result` before it) and the turn isn't being interrupted; an error `result` (`is_error`, or any
//! subtype but `success`: each of those ends Claude Code's loop) always ends it. A `result` with no
//! turn running is ignored. One the per-turn backstop ended (`error_max_turns`: the launch's turn
//! limit, docs/agents/runner/) ends the turn like any other, reported with that as its `stop_reason`;
//! the process stays up for the next turn.
//!
//! A `compact` turn (docs/agents/compaction/) runs in a process of its own, the only kind started
//! with slash commands on: its one message is `/compact`, and the process is closed as soon as the
//! turn ends. Any other turn runs only in a process with them off, so no turn's text is ever read as
//! a command or skill. A turn that needs the other kind of process waits for this one to exit, as
//! a turn arriving during an idle close does, and runs in the `--resume`d one.

use std::time::Duration;

use nest_protocol::control::TurnInput;
use nest_protocol::host::claude::ResultMessage;
use nest_protocol::host::runner::{ExitReason, StopMode};
use nest_protocol::model::{AgentEventBody, AgentState, ErrorBody, TurnId, TurnInputKind};
use tokio::time::Instant;

use crate::stream;

/// The `result` subtype of a turn the launch's turn limit (`--max-turns`) ended.
pub const MAX_TURNS_SUBTYPE: &str = "error_max_turns";

#[derive(Clone, Debug)]
pub enum Input {
    RunTurn { turn: TurnId, input: TurnInput },
    /// AgentDO's `interrupt` for `turn`, or (`None`) an interrupting inbox message: whatever runs.
    Interrupt { turn: Option<TurnId> },
    /// The `Stop` hook answered: `blocked` means the turn goes on with inbox messages.
    StopHook { blocked: bool },
    Result(ResultMessage),
    /// Tokens now in the context: the last main-loop request's input and output, or what a
    /// compaction left.
    Context(u64),
    /// A main-loop model call (an `assistant` line of the main loop; `Some` id: its message id, which
    /// each content block of one response repeats). Counted against the turn limit.
    ModelCall(Option<String>),
    /// `system/init` said whether the stream-json interrupt is supported.
    InterruptSupported(bool),
    Stop(StopMode),
    Kill(ExitReason),
    /// A deadline from [`Brain::next_deadline`] may have passed.
    Tick,
    /// The process exited; `killed` is a kill reason recorded outside the actor
    /// ([`crate::runtime::Agent::kill_now`]), whose own `Kill` input may not have arrived yet.
    Exited { killed: Option<ExitReason> },
    /// The answer to [`Effect::Respawn`].
    Respawned { ok: bool },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    /// The turn's text as a user message on stdin.
    WriteTurn { turn: TurnId, text: String },
    /// The stream-json interrupt control request on stdin.
    WriteInterrupt,
    /// Finish queued writes, then EOF (Claude Code finishes and exits).
    CloseStdin,
    AbortStdin,
    /// SIGINT to Claude Code alone.
    Sigint,
    /// SIGKILL to Claude Code's process group.
    KillGroup,
    CancelHands,
    Emit { body: AgentEventBody, turn: Option<TurnId> },
    /// Start Claude Code again on the same session, with slash commands on only for a compact
    /// turn's process (`commands`); answer with [`Input::Respawned`].
    Respawn { commands: bool },
    /// Report the exit and stop.
    Exit(ExitReason),
}

#[derive(Clone, Copy, Debug)]
pub struct Timers {
    /// Close stdin this long after the last turn ended (or the start) with no turn since.
    pub idle_grace: Duration,
    /// After an interrupt request: SIGINT this long after it, SIGKILL as long again after that.
    pub interrupt_grace: Duration,
    /// After stdin is closed with no turn running (an idle close; a graceful stop, from its running
    /// turn's end): SIGKILL the process group if Claude Code hasn't exited this long after, so a
    /// process that ignores EOF can't keep the brain (and a turn stashed for its respawn) waiting
    /// for ever.
    pub exit_grace: Duration,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum InterruptStage {
    /// The control request went out; SIGINT at the deadline (none: a grace too long to reach).
    Requested(Option<Instant>),
    /// SIGINT went out; SIGKILL at the deadline (likewise).
    Signalled(Option<Instant>),
}

/// A compact turn still running this long after `/compact` was written is interrupted (as an operator's
/// interrupt would be): nothing else bounds it, and while it runs AgentDO sends no other turn.
pub const COMPACT_LIMIT: Duration = Duration::from_secs(600);

/// The deadline `grace` after `now`, or none for a grace too long to represent (it never comes):
/// `Instant + Duration` panics on overflow, which would kill the actor.
fn after(now: Instant, grace: Duration) -> Option<Instant> {
    now.checked_add(grace)
}

#[derive(Debug)]
struct Turn {
    id: TurnId,
    /// The last `Stop` hook of this turn answered `block`: a continuation is owed.
    stop_blocked: bool,
    interrupt: Option<InterruptStage>,
    context_tokens: Option<u64>,
    /// Main-loop model calls so far, and the last one's message id.
    model_calls: u32,
    last_call: Option<String>,
}

#[derive(Debug)]
enum Ending {
    Running,
    /// stdin closed for idleness; a turn arriving meanwhile waits for a `--resume`d process.
    IdleClose { stash: Vec<(TurnId, TurnInput)> },
    /// The process exited idle with a turn stashed; waiting for [`Input::Respawned`].
    Respawning { stash: Vec<(TurnId, TurnInput)> },
    /// Stopped or killed: the first such reason is the exit's, whatever idleness said.
    Requested(ExitReason),
}

#[derive(Debug)]
pub struct Brain {
    timers: Timers,
    turn: Option<Turn>,
    idle_at: Option<Instant>,
    /// stdin was closed: the process is killed if it hasn't exited by then.
    exit_at: Option<Instant>,
    ending: Ending,
    interrupt_supported: bool,
    /// This process was started with slash commands on: it runs one compact turn, then exits.
    commands: bool,
    /// The compact turn running is interrupted at this time ([`COMPACT_LIMIT`]).
    compact_by: Option<Instant>,
    /// The turn limit this process runs with (`--max-turns`): once a turn's model calls reach it, the
    /// model gets no more inbox messages (it would never answer them; AgentDO queues them as the next turn).
    turn_limit: u32,
}

/// Whether `input` runs in a process with slash commands on.
fn needs_commands(input: &TurnInput) -> bool {
    input.kind == TurnInputKind::Compact
}

impl Brain {
    /// A brain just spawned: the idle clock runs from the start, so a brain that never gets a
    /// turn still exits and its host can retire.
    pub fn new(timers: Timers, now: Instant) -> Self {
        Brain {
            timers,
            turn: None,
            idle_at: after(now, timers.idle_grace),
            exit_at: None,
            ending: Ending::Running,
            interrupt_supported: false,
            commands: false,
            compact_by: None,
            turn_limit: u32::MAX,
        }
    }

    /// The process's turn limit (`claude::max_turns` of its launch).
    pub fn with_turn_limit(mut self, limit: u32) -> Self {
        self.turn_limit = limit;
        self
    }

    /// The turn running now.
    pub fn turn(&self) -> Option<&TurnId> {
        self.turn.as_ref().map(|t| &t.id)
    }

    /// Whether the inbox mirror may hand messages to the model now: a turn runs and is not being
    /// interrupted or ended, in a process with slash commands off (nothing but `/compact` ever reaches
    /// one with them on; a message waits for the next turn), and is short of its last model call under
    /// the turn limit (a message handed out at the last one would be confirmed and never answered).
    /// It closes one call early: a hook reaches the mirror by another route than the call's stdout
    /// line, so the hook after call N can come before the actor has counted N, and the count can lag
    /// by one (a lag of a whole model call more isn't covered).
    pub fn takes_inbox(&self) -> bool {
        !self.commands
            && matches!(self.ending, Ending::Running)
            && self.turn.as_ref().is_some_and(|t| t.interrupt.is_none() && t.model_calls.saturating_add(1) < self.turn_limit)
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        let interrupt = self.turn.as_ref().and_then(|t| t.interrupt).and_then(|s| match s {
            InterruptStage::Requested(at) | InterruptStage::Signalled(at) => at,
        });
        [interrupt, self.idle_at, self.exit_at, self.compact_by].into_iter().flatten().min()
    }

    pub fn step(&mut self, input: Input, now: Instant) -> Vec<Effect> {
        match input {
            Input::RunTurn { turn, input } => self.run_turn(turn, input, now),
            Input::Interrupt { turn } => self.interrupt(turn, now),
            Input::StopHook { blocked } => {
                if let Some(t) = &mut self.turn {
                    t.stop_blocked = blocked;
                }
                vec![]
            }
            Input::Result(r) => self.result(&r, now),
            Input::Context(n) => {
                if let Some(t) = &mut self.turn {
                    t.context_tokens = Some(n);
                }
                vec![]
            }
            Input::ModelCall(id) => {
                if let Some(t) = &mut self.turn
                    && (id.is_none() || id != t.last_call)
                {
                    t.model_calls = t.model_calls.saturating_add(1);
                    t.last_call = id;
                }
                vec![]
            }
            Input::InterruptSupported(s) => {
                self.interrupt_supported = s;
                vec![]
            }
            Input::Stop(StopMode::Graceful) => {
                let mut fx = self.request_end(ExitReason::Stopped);
                fx.push(Effect::CloseStdin);
                // A running turn finishes first (a graceful stop's contract): the exit clock starts
                // at its `result`.
                if self.turn.is_none() {
                    self.exit_by(now);
                }
                fx
            }
            Input::Stop(StopMode::Kill) => self.kill(ExitReason::Stopped),
            Input::Kill(reason) => self.kill(reason),
            Input::Tick => self.tick(now),
            Input::Exited { killed } => self.exited(killed),
            Input::Respawned { ok } => self.respawned(ok, now),
        }
    }

    fn run_turn(&mut self, turn: TurnId, input: TurnInput, now: Instant) -> Vec<Effect> {
        match &mut self.ending {
            Ending::IdleClose { stash } | Ending::Respawning { stash } => {
                stash.push((turn, input));
                return vec![];
            }
            Ending::Requested(reason) => return vec![not_delivered(turn, *reason)],
            Ending::Running => {}
        }
        if let Some(current) = &self.turn {
            if current.id == turn {
                return vec![]; // the same turn again
            }
            // AgentDO sends a turn only once the previous one completed: never written, so it
            // can't merge into the running one.
            let message = format!("turn {} arrived while {} runs; not written", turn.0, current.id.0);
            return vec![error(turn, "turn_overlap", message, false)];
        }
        if needs_commands(&input) != self.commands {
            // The other kind of process: this one ends first (nothing runs in it), and the turn runs
            // in the one started after it.
            self.ending = Ending::IdleClose { stash: vec![(turn, input)] };
            self.idle_at = None;
            self.exit_by(now);
            return vec![Effect::CloseStdin];
        }
        self.turn = Some(Turn { id: turn.clone(), stop_blocked: false, interrupt: None, context_tokens: None, model_calls: 0, last_call: None });
        self.idle_at = None;
        let text = if self.commands { "/compact".to_string() } else { input.text };
        if self.commands {
            self.compact_by = after(now, COMPACT_LIMIT);
        }
        // Reported as `user` this release: the previous Worker's AgentDO reads `input_kind` as a closed enum,
        // so after a rollback `compact` would stall the channel. The next release reports `compact`.
        let input_kind = if input.kind == TurnInputKind::Compact { TurnInputKind::User } else { input.kind };
        vec![
            Effect::Emit { body: AgentEventBody::TurnStarted { input_kind }, turn: Some(turn.clone()) },
            Effect::Emit { body: AgentEventBody::StateChanged { state: AgentState::Working, detail: None }, turn: Some(turn.clone()) },
            Effect::WriteTurn { turn, text },
        ]
    }

    /// Interrupt the running turn (if `turn` names it): the control request when Claude Code
    /// supports it, else SIGINT at once.
    fn interrupt(&mut self, turn: Option<TurnId>, now: Instant) -> Vec<Effect> {
        let grace = self.timers.interrupt_grace;
        let Some(t) = &mut self.turn else { return vec![] };
        if turn.is_some_and(|id| id != t.id) || t.interrupt.is_some() {
            return vec![];
        }
        if self.interrupt_supported {
            t.interrupt = Some(InterruptStage::Requested(after(now, grace)));
            vec![Effect::WriteInterrupt]
        } else {
            t.interrupt = Some(InterruptStage::Signalled(after(now, grace)));
            vec![Effect::Sigint, Effect::CancelHands]
        }
    }

    fn result(&mut self, r: &ResultMessage, now: Instant) -> Vec<Effect> {
        let Some(t) = &self.turn else { return vec![] };
        // Any subtype but `success` ended Claude Code's loop, whatever `is_error` says: no continuation follows.
        let ended_loop = r.is_error || r.subtype != "success";
        if t.stop_blocked && !ended_loop && t.interrupt.is_none() {
            return vec![];
        }
        let (turn, context_tokens) = self.turn.take().map(|t| (Some(t.id), t.context_tokens)).unwrap_or_default();
        self.compact_by = None;
        self.idle_at = after(now, self.timers.idle_grace);
        // Ending (stopped, or killed with its final result still being read) while this turn ran:
        // stdin is closed, and now nothing runs.
        if matches!(self.ending, Ending::Requested(_)) {
            self.exit_by(now);
        }
        let usage = stream::usage_from(&r.usage, Some(r.total_cost_usd));
        // The turn limit's `result` carries the last response's `stop_reason` (`tool_use`): reported as
        // what ended the turn, so the trace shows the backstop fired.
        let stop_reason = if r.subtype == MAX_TURNS_SUBTYPE {
            r.subtype.clone()
        } else {
            r.stop_reason.clone().unwrap_or_else(|| r.subtype.clone())
        };
        let mut fx = vec![
            Effect::Emit { body: AgentEventBody::TurnCompleted { stop_reason, usage: Some(usage), context_tokens }, turn: turn.clone() },
            Effect::Emit { body: AgentEventBody::StateChanged { state: AgentState::Idle, detail: None }, turn },
        ];
        // A compact turn's process runs nothing else: it closes now.
        if self.commands && matches!(self.ending, Ending::Running) {
            self.ending = Ending::IdleClose { stash: Vec::new() };
            self.idle_at = None;
            self.exit_by(now);
            fx.push(Effect::CloseStdin);
        }
        fx
    }

    /// stdin is being closed: the process must exit within the exit grace (an earlier deadline
    /// stays).
    fn exit_by(&mut self, now: Instant) {
        if let Some(at) = after(now, self.timers.exit_grace) {
            self.exit_at = Some(self.exit_at.map_or(at, |e| e.min(at)));
        }
    }

    fn tick(&mut self, now: Instant) -> Vec<Effect> {
        // stdin closed and still no exit: kill the process group. Why the brain ends is unchanged
        // (an idle close with a stashed turn still respawns; a stop still reports `stopped`).
        if self.exit_at.is_some_and(|at| at <= now) {
            self.exit_at = None;
            return vec![Effect::AbortStdin, Effect::CancelHands, Effect::KillGroup];
        }
        if self.compact_by.is_some_and(|at| at <= now) {
            self.compact_by = None;
            if self.turn.as_ref().is_some_and(|t| t.interrupt.is_none()) {
                return self.interrupt(None, now);
            }
        }
        let grace = self.timers.interrupt_grace;
        if let Some(t) = &mut self.turn {
            match t.interrupt {
                Some(InterruptStage::Requested(at)) if at.is_some_and(|at| at <= now) => {
                    t.interrupt = Some(InterruptStage::Signalled(after(now, grace)));
                    return vec![Effect::Sigint, Effect::CancelHands];
                }
                Some(InterruptStage::Signalled(at)) if at.is_some_and(|at| at <= now) => {
                    t.interrupt = None;
                    return self.kill(ExitReason::Crashed);
                }
                _ => {}
            }
        }
        if self.idle_at.is_some_and(|at| at <= now) {
            self.idle_at = None;
            if self.turn.is_none() && matches!(self.ending, Ending::Running) {
                self.ending = Ending::IdleClose { stash: Vec::new() };
                self.exit_by(now);
                return vec![Effect::CloseStdin];
            }
        }
        vec![]
    }

    /// Stop or kill: the first explicit reason sticks; a turn waiting for a respawn never gets one.
    fn request_end(&mut self, reason: ExitReason) -> Vec<Effect> {
        if matches!(self.ending, Ending::Requested(_)) {
            return vec![];
        }
        match std::mem::replace(&mut self.ending, Ending::Requested(reason)) {
            Ending::IdleClose { stash } | Ending::Respawning { stash } => dropped(stash, reason),
            _ => vec![],
        }
    }

    fn kill(&mut self, reason: ExitReason) -> Vec<Effect> {
        let mut fx = self.request_end(reason);
        fx.extend([Effect::AbortStdin, Effect::CancelHands, Effect::KillGroup]);
        fx
    }

    fn exited(&mut self, killed: Option<ExitReason>) -> Vec<Effect> {
        self.exit_at = None;
        if let Some(r) = killed {
            let mut fx = self.request_end(r);
            fx.extend(self.finish());
            return fx;
        }
        if let Ending::IdleClose { stash } = &mut self.ending
            && let Some((_, first)) = stash.first()
        {
            let commands = needs_commands(first);
            self.ending = Ending::Respawning { stash: std::mem::take(stash) };
            return vec![Effect::Respawn { commands }];
        }
        self.finish()
    }

    fn respawned(&mut self, ok: bool, now: Instant) -> Vec<Effect> {
        let Ending::Respawning { stash } = &mut self.ending else { return vec![] };
        let stash = std::mem::take(stash);
        if !ok {
            self.ending = Ending::Requested(ExitReason::Crashed);
            let mut fx = dropped(stash, ExitReason::Crashed);
            fx.extend(self.finish());
            return fx;
        }
        let commands = stash.first().is_some_and(|(_, i)| needs_commands(i));
        *self = Brain { interrupt_supported: self.interrupt_supported, commands, turn_limit: self.turn_limit, ..Brain::new(self.timers, now) };
        stash.into_iter().flat_map(|(turn, input)| self.run_turn(turn, input, now)).collect()
    }

    /// The exit's reason: a requested one, else idleness, else a crash.
    fn finish(&mut self) -> Vec<Effect> {
        let reason = match &self.ending {
            Ending::Requested(r) => *r,
            Ending::IdleClose { .. } | Ending::Respawning { .. } => ExitReason::Idle,
            Ending::Running => ExitReason::Crashed,
        };
        self.turn = None;
        self.idle_at = None;
        vec![Effect::Exit(reason)]
    }
}

/// Stashed turns that will never run: each gets an error event (AgentDO keeps it queued).
fn dropped(stash: Vec<(TurnId, TurnInput)>, why: ExitReason) -> Vec<Effect> {
    stash.into_iter().map(|(turn, _)| not_delivered(turn, why)).collect()
}

fn not_delivered(turn: TurnId, why: ExitReason) -> Effect {
    error(turn, "agent_stopping", format!("turn not delivered: the brain is {}", why.as_str()), true)
}

fn error(turn: TurnId, code: &str, message: String, retryable: bool) -> Effect {
    Effect::Emit { body: AgentEventBody::Error { error: ErrorBody { code: code.into(), message, retryable } }, turn: Some(turn) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nest_protocol::model::TurnInputKind;

    const GRACE: Duration = Duration::from_secs(120);
    const INT: Duration = Duration::from_secs(10);
    const EXIT: Duration = Duration::from_secs(30);

    fn brain() -> (Brain, Instant) {
        let now = Instant::now();
        (Brain::new(Timers { idle_grace: GRACE, interrupt_grace: INT, exit_grace: EXIT }, now), now)
    }

    fn run(id: &str) -> Input {
        Input::RunTurn { turn: TurnId(id.into()), input: TurnInput { kind: TurnInputKind::User, text: format!("go {id}"), files: vec![] } }
    }

    fn result(is_error: bool) -> Input {
        Input::Result(
            serde_json::from_value(serde_json::json!({"type": "result", "subtype": if is_error { "error_during_execution" } else { "success" },
                "is_error": is_error, "num_turns": 1, "duration_ms": 1, "total_cost_usd": 0.5,
                "usage": {"input_tokens": 3, "output_tokens": 1}, "stop_reason": "end_turn", "session_id": "s"}))
            .unwrap(),
        )
    }

    /// `(turn, kind)` of every event, and the other effects by name.
    fn shape(fx: &[Effect]) -> Vec<String> {
        fx.iter()
            .map(|e| match e {
                Effect::Emit { body, turn } => {
                    let kind = match body {
                        AgentEventBody::TurnStarted { .. } => "turn_started",
                        AgentEventBody::TurnCompleted { .. } => "turn_completed",
                        AgentEventBody::StateChanged { state: AgentState::Idle, .. } => "idle",
                        AgentEventBody::StateChanged { state: AgentState::Working, .. } => "working",
                        AgentEventBody::Error { error } => return format!("error {} {}", error.code, turn.as_ref().map(|t| t.0.as_str()).unwrap_or("-")),
                        _ => "other",
                    };
                    format!("{kind} {}", turn.as_ref().map(|t| t.0.as_str()).unwrap_or("-"))
                }
                Effect::WriteTurn { turn, .. } => format!("write {}", turn.0),
                Effect::Exit(r) => format!("exit {}", r.as_str()),
                other => format!("{other:?}"),
            })
            .collect()
    }

    #[test]
    fn a_turn_is_one_message_and_its_result_ends_it() {
        let (mut b, now) = brain();
        assert_eq!(shape(&b.step(run("t1"), now)), ["turn_started t1", "working t1", "write t1"]);
        assert!(b.takes_inbox());
        assert_eq!(shape(&b.step(result(false), now)), ["turn_completed t1", "idle t1"]);
        assert_eq!((b.turn(), b.takes_inbox()), (None, false));
        match &b.step(run("t2"), now)[..] {
            [_, _, Effect::WriteTurn { text, .. }] => assert_eq!(text, "go t2"),
            fx => panic!("{fx:?}"),
        }
    }

    #[test]
    fn a_result_after_a_stop_hook_block_is_not_the_end_of_the_turn() {
        let (mut b, now) = brain();
        b.step(run("t1"), now);
        b.step(Input::StopHook { blocked: true }, now);
        // Claude Code 2.1.316 emits no `result` before a blocked stop's continuation; one that
        // came anyway would be intermediate.
        assert_eq!(b.step(result(false), now), []);
        assert_eq!(b.turn().map(|t| t.0.as_str()), Some("t1"));
        b.step(Input::StopHook { blocked: false }, now);
        assert_eq!(shape(&b.step(result(false), now)), ["turn_completed t1", "idle t1"]);
        // A stray `result` with no turn running completes nothing, not the next turn either.
        assert_eq!(b.step(result(false), now), []);
        b.step(run("t2"), now);
        assert_eq!(shape(&b.step(result(false), now)), ["turn_completed t2", "idle t2"]);
    }

    #[test]
    fn an_error_result_ends_the_turn_even_with_a_continuation_owed() {
        let (mut b, now) = brain();
        b.step(run("t1"), now);
        b.step(Input::StopHook { blocked: true }, now);
        assert_eq!(shape(&b.step(result(true), now)), ["turn_completed t1", "idle t1"]);
    }

    fn limit_result(is_error: bool) -> Input {
        subtype_result("error_max_turns", is_error)
    }

    fn subtype_result(subtype: &str, is_error: bool) -> Input {
        Input::Result(
            serde_json::from_value(serde_json::json!({"type": "result", "subtype": subtype, "is_error": is_error,
                "num_turns": 10001, "duration_ms": 1, "total_cost_usd": 0.5, "usage": {"input_tokens": 3, "output_tokens": 1},
                "stop_reason": "tool_use", "session_id": "s"}))
            .unwrap(),
        )
    }

    fn stop_reason(fx: &[Effect]) -> Option<&str> {
        fx.iter().find_map(|e| match e {
            Effect::Emit { body: AgentEventBody::TurnCompleted { stop_reason, .. }, .. } => Some(stop_reason.as_str()),
            _ => None,
        })
    }

    /// The per-turn backstop: Claude Code ends a runaway turn with an `error_max_turns` result and
    /// keeps the process up. The turn completes (never retried), says why, and the next turn runs in
    /// the same process.
    #[test]
    fn the_turn_limit_ends_the_turn_cleanly_and_says_so() {
        for is_error in [true, false] {
            let (mut b, now) = brain();
            b.step(run("t1"), now);
            let fx = b.step(limit_result(is_error), now);
            assert_eq!(shape(&fx), ["turn_completed t1", "idle t1"]);
            assert_eq!(stop_reason(&fx), Some("error_max_turns"));
            assert!(!fx.iter().any(|e| matches!(e, Effect::CloseStdin | Effect::Exit(_) | Effect::KillGroup)), "{fx:?}");
            assert_eq!(shape(&b.step(run("t2"), now)), ["turn_started t2", "working t2", "write t2"]);
            // Other results keep their own stop reason.
            assert_eq!(stop_reason(&b.step(result(false), now)), Some("end_turn"));
        }
    }

    /// Once a turn is one model call short of its limit, no inbox message is handed out: at the last
    /// call the limit would end the turn before the model answered it, and the hook after that call
    /// can come before its line is counted. AgentDO queues the message as the next turn. Each response
    /// counts once (its content blocks repeat its id); a new turn starts the count again.
    #[test]
    fn no_inbox_from_the_call_before_the_last_allowed_one() {
        let now = Instant::now();
        let mut b = Brain::new(Timers { idle_grace: GRACE, interrupt_grace: INT, exit_grace: EXIT }, now).with_turn_limit(3);
        b.step(run("t1"), now);
        b.step(Input::ModelCall(Some("msg_1".into())), now);
        b.step(Input::ModelCall(Some("msg_1".into())), now);
        assert!(b.takes_inbox(), "one call of three");
        b.step(Input::ModelCall(Some("msg_2".into())), now);
        assert!(!b.takes_inbox(), "two of three: the hook after the third may beat its line");
        b.step(limit_result(true), now);
        b.step(run("t2"), now);
        assert!(b.takes_inbox(), "a new turn's own count");
        // Lines without an id count one each.
        b.step(Input::ModelCall(None), now);
        assert!(b.takes_inbox());
        b.step(Input::ModelCall(None), now);
        assert!(!b.takes_inbox());
        // No limit set (a brain built without one): no cut-off.
        let (mut u, now) = brain();
        u.step(run("t1"), now);
        for _ in 0..1000 {
            u.step(Input::ModelCall(None), now);
        }
        assert!(u.takes_inbox());
    }

    /// The limit can be hit in a continuation a blocked `Stop` owed: that result still ends the
    /// turn, whatever its `is_error`, or the turn would never end.
    #[test]
    fn the_turn_limit_ends_the_turn_even_with_a_continuation_owed() {
        for is_error in [true, false] {
            let (mut b, now) = brain();
            b.step(run("t1"), now);
            b.step(Input::StopHook { blocked: true }, now);
            assert_eq!(shape(&b.step(limit_result(is_error), now)), ["turn_completed t1", "idle t1"]);
            assert_eq!(b.turn(), None);
        }
    }

    /// The rule is any subtype but `success`, not the turn limit's alone: Claude Code's loop ended
    /// either way, so no continuation is coming. Only a `success` after a blocked `Stop` waits.
    #[test]
    fn any_subtype_but_success_ends_the_turn_with_a_continuation_owed() {
        for subtype in ["error_during_execution", "error_max_budget_usd", "error_something_new"] {
            let (mut b, now) = brain();
            b.step(run("t1"), now);
            b.step(Input::StopHook { blocked: true }, now);
            assert_eq!(shape(&b.step(subtype_result(subtype, false), now)), ["turn_completed t1", "idle t1"], "{subtype}");
            assert_eq!(b.turn(), None);
        }
        let (mut b, now) = brain();
        b.step(run("t1"), now);
        b.step(Input::StopHook { blocked: true }, now);
        assert!(shape(&b.step(subtype_result("success", false), now)).is_empty(), "a success with a continuation owed waits for it");
        assert!(b.turn().is_some());
    }

    #[test]
    fn an_interrupt_with_no_turn_running_does_nothing() {
        let (mut b, now) = brain();
        assert_eq!(b.step(Input::Interrupt { turn: None }, now), []);
        assert_eq!(b.turn(), None);
    }

    #[test]
    fn an_interrupt_for_another_turn_is_ignored_and_one_for_this_turn_escalates() {
        let (mut b, now) = brain();
        b.step(Input::InterruptSupported(true), now);
        b.step(run("t1"), now);
        assert_eq!(b.step(Input::Interrupt { turn: Some(TurnId("t0".into())) }, now), []);
        assert_eq!(b.step(Input::Interrupt { turn: Some(TurnId("t1".into())) }, now), [Effect::WriteInterrupt]);
        assert!(!b.takes_inbox(), "a turn being interrupted takes no more inbox");
        assert_eq!(b.step(Input::Interrupt { turn: None }, now), [], "once");
        assert_eq!(b.next_deadline(), Some(now + INT));
        let early = Duration::from_millis(1);
        assert_eq!(b.step(Input::Tick, now + INT - early), [], "no SIGINT before the grace");
        assert_eq!(b.step(Input::Tick, now + INT), [Effect::Sigint, Effect::CancelHands]);
        assert_eq!(b.next_deadline(), Some(now + INT * 2), "SIGKILL a grace after the SIGINT");
        assert_eq!(b.step(Input::Tick, now + INT * 2 - early), [], "no SIGKILL before it");
        assert_eq!(shape(&b.step(Input::Tick, now + INT * 2)), ["AbortStdin", "CancelHands", "KillGroup"]);
        assert_eq!(shape(&b.step(Input::Exited { killed: None }, now)), ["exit crashed"]);
    }

    #[test]
    fn without_the_control_request_an_interrupt_is_a_sigint() {
        let (mut b, now) = brain();
        b.step(run("t1"), now);
        assert_eq!(b.step(Input::Interrupt { turn: None }, now), [Effect::Sigint, Effect::CancelHands]);
        assert_eq!(b.step(Input::Tick, now + INT - Duration::from_millis(1)), [], "no SIGKILL before the grace");
        // The interrupted turn's result ends it, a block notwithstanding.
        b.step(Input::StopHook { blocked: true }, now);
        assert_eq!(shape(&b.step(result(false), now)), ["turn_completed t1", "idle t1"]);
    }

    #[test]
    fn the_idle_clock_runs_from_the_start_and_stops_while_a_turn_runs() {
        let (mut b, now) = brain();
        assert_eq!(b.next_deadline(), Some(now + GRACE));
        b.step(run("t1"), now);
        assert_eq!(b.next_deadline(), None);
        b.step(result(false), now);
        let later = now + Duration::from_secs(5);
        assert_eq!(b.step(Input::Tick, later), []);
        assert_eq!(b.step(Input::Tick, now + GRACE), [Effect::CloseStdin]);
        assert_eq!(shape(&b.step(Input::Exited { killed: None }, now)), ["exit idle"]);
    }

    #[test]
    fn a_turn_during_an_idle_exit_resumes_the_process_and_runs_there() {
        let (mut b, now) = brain();
        b.step(Input::Tick, now + GRACE);
        assert_eq!(b.step(run("t1"), now), [], "stashed");
        assert_eq!(b.step(Input::Exited { killed: None }, now), [Effect::Respawn { commands: false }]);
        assert_eq!(shape(&b.step(Input::Respawned { ok: true }, now)), ["turn_started t1", "working t1", "write t1"]);
        // A failed resume reports the stashed turn and exits.
        let (mut b, now) = brain();
        b.step(Input::Tick, now + GRACE);
        b.step(run("t1"), now);
        b.step(Input::Exited { killed: None }, now);
        assert_eq!(shape(&b.step(Input::Respawned { ok: false }, now)), ["error agent_stopping t1", "exit crashed"]);
    }

    /// R5: an explicit stop or kill during an idle exit is the exit's reason, and a stashed turn
    /// never resumes the process against it.
    #[test]
    fn a_stop_or_kill_during_an_idle_exit_wins_over_idleness() {
        for (input, reason) in [(Input::Kill(ExitReason::Fenced), "fenced"), (Input::Stop(StopMode::Graceful), "stopped")] {
            let (mut b, now) = brain();
            b.step(Input::Tick, now + GRACE);
            b.step(run("t1"), now);
            assert_eq!(shape(&b.step(input, now))[0], "error agent_stopping t1", "the stashed turn is reported");
            assert_eq!(shape(&b.step(Input::Exited { killed: None }, now)), [format!("exit {reason}")]);
        }
        // A kill recorded outside the actor (its Kill input still queued) counts too.
        let (mut b, now) = brain();
        b.step(Input::Tick, now + GRACE);
        b.step(run("t1"), now);
        assert_eq!(shape(&b.step(Input::Exited { killed: Some(ExitReason::Stopped) }, now)), ["error agent_stopping t1", "exit stopped"]);
    }

    /// The idle clock still running when a graceful stop came (no turn ran) closes nothing more:
    /// the stop is the exit's reason, not idleness.
    #[test]
    fn an_idle_deadline_after_a_stop_is_not_an_idle_close() {
        let (mut b, now) = brain();
        let stop = now + GRACE - Duration::from_secs(1);
        assert_eq!(b.step(Input::Stop(StopMode::Graceful), stop), [Effect::CloseStdin]);
        assert_eq!(b.step(Input::Tick, now + GRACE), [], "the idle deadline closes nothing");
        assert_eq!(shape(&b.step(run("t1"), now + GRACE)), ["error agent_stopping t1"], "refused, not stashed for a respawn");
        assert_eq!(shape(&b.step(Input::Exited { killed: None }, now + GRACE)), ["exit stopped"]);
    }

    /// A resumed process is the same Claude Code: the interrupt control request still works on it.
    #[test]
    fn a_respawn_keeps_the_interrupt_request() {
        let (mut b, now) = brain();
        b.step(Input::InterruptSupported(true), now);
        b.step(Input::Tick, now + GRACE);
        b.step(run("t1"), now + GRACE);
        b.step(Input::Exited { killed: None }, now + GRACE);
        b.step(Input::Respawned { ok: true }, now + GRACE);
        assert_eq!(b.step(Input::Interrupt { turn: None }, now + GRACE), [Effect::WriteInterrupt]);
    }

    /// A grace too long to add to an instant (an unclamped override) never comes, and never panics
    /// the actor.
    #[test]
    fn a_grace_too_long_to_represent_never_comes() {
        let now = Instant::now();
        let max = Duration::MAX;
        let mut b = Brain::new(Timers { idle_grace: max, interrupt_grace: max, exit_grace: max }, now);
        assert_eq!(b.next_deadline(), None);
        b.step(Input::InterruptSupported(true), now);
        b.step(run("t1"), now);
        assert_eq!(b.step(Input::Interrupt { turn: None }, now), [Effect::WriteInterrupt]);
        assert_eq!(b.next_deadline(), None);
        assert_eq!(b.step(Input::Tick, now + GRACE), []);
        b.step(result(false), now);
        assert_eq!(b.next_deadline(), None);
        assert_eq!(b.step(Input::Stop(StopMode::Graceful), now), [Effect::CloseStdin]);
        assert_eq!(b.next_deadline(), None, "no exit deadline either");
        // Without the control request: SIGINT at once, then a SIGKILL that never comes.
        let mut b = Brain::new(Timers { idle_grace: max, interrupt_grace: max, exit_grace: max }, now);
        b.step(run("t1"), now);
        assert_eq!(b.step(Input::Interrupt { turn: None }, now), [Effect::Sigint, Effect::CancelHands]);
        assert_eq!(b.step(Input::Tick, now + GRACE), []);
    }

    #[test]
    fn the_first_requested_reason_sticks_and_later_turns_are_refused() {
        let (mut b, now) = brain();
        b.step(Input::Stop(StopMode::Graceful), now);
        b.step(Input::Kill(ExitReason::Fenced), now);
        assert_eq!(shape(&b.step(run("t1"), now)), ["error agent_stopping t1"]);
        assert_eq!(shape(&b.step(Input::Exited { killed: Some(ExitReason::Fenced) }, now)), ["exit stopped"]);
    }

    #[test]
    fn a_second_turn_while_one_runs_is_never_written() {
        let (mut b, now) = brain();
        b.step(run("t1"), now);
        assert_eq!(b.step(run("t1"), now), [], "a duplicate");
        assert_eq!(shape(&b.step(run("t2"), now)), ["error turn_overlap t2"]);
        assert_eq!(b.turn().map(|t| t.0.as_str()), Some("t1"));
    }

    fn kills_the_group(fx: &[Effect]) -> bool {
        fx == [Effect::AbortStdin, Effect::CancelHands, Effect::KillGroup]
    }

    /// Audit R-B3: an idle close sets an exit deadline; a process that ignores EOF is killed at
    /// it, and a turn stashed meanwhile is still run by the respawn (the brain ends as idle, not
    /// as a stop).
    #[test]
    fn an_idle_close_kills_a_process_that_ignores_eof_and_still_respawns() {
        let (mut b, now) = brain();
        assert_eq!(b.step(Input::Tick, now + GRACE), [Effect::CloseStdin]);
        assert_eq!(b.next_deadline(), Some(now + GRACE + EXIT), "the exit is due");
        assert_eq!(b.step(run("t1"), now + GRACE), [], "stashed");
        assert_eq!(b.step(Input::Tick, now + GRACE + EXIT - Duration::from_millis(1)), [], "not yet");
        assert!(kills_the_group(&b.step(Input::Tick, now + GRACE + EXIT)));
        assert_eq!(b.next_deadline(), None, "killed once");
        assert_eq!(b.step(Input::Tick, now + GRACE + EXIT * 2), []);
        assert_eq!(b.step(Input::Exited { killed: None }, now + GRACE + EXIT), [Effect::Respawn { commands: false }], "the stashed turn still runs");
    }

    /// A graceful stop lets a running turn finish (its contract): no deadline until the turn's
    /// `result`, however long it takes; from then, a process that ignores EOF is killed at the exit
    /// grace and the brain reports `stopped`. With no turn running the clock starts at once, and a
    /// process that exits in time clears it.
    #[test]
    fn a_graceful_stop_kills_a_process_that_ignores_eof_only_after_its_turn() {
        let (mut b, now) = brain();
        b.step(run("t1"), now);
        assert_eq!(b.step(Input::Stop(StopMode::Graceful), now), [Effect::CloseStdin]);
        assert_eq!(b.next_deadline(), None, "the turn runs on");
        let late = now + EXIT * 10;
        assert_eq!(b.step(Input::Tick, late), [], "nothing killed while the turn runs");
        let fx = b.step(result(false), late);
        assert_eq!(shape(&fx), ["turn_completed t1", "idle t1"]);
        assert_eq!(b.next_deadline(), Some(late + EXIT), "from the turn's end");
        assert!(kills_the_group(&b.step(Input::Tick, late + EXIT)));
        assert_eq!(shape(&b.step(Input::Exited { killed: None }, late + EXIT)), ["exit stopped"]);

        // A result while the turn's Stop hook blocked doesn't end it: no clock yet. An error result
        // ends it, and starts the clock.
        let (mut b, now) = brain();
        b.step(run("t1"), now);
        b.step(Input::StopHook { blocked: true }, now);
        b.step(Input::Stop(StopMode::Graceful), now);
        assert_eq!(b.step(result(false), now), []);
        assert_eq!(b.next_deadline(), None, "a continuation is owed: the turn runs on");
        assert_eq!(shape(&b.step(result(true), now))[..1], ["turn_completed t1".to_string()]);
        assert_eq!(b.next_deadline(), Some(now + EXIT));

        let (mut b, now) = brain();
        assert_eq!(b.step(Input::Stop(StopMode::Graceful), now), [Effect::CloseStdin]);
        assert_eq!(b.next_deadline(), Some(now + EXIT), "no turn: at once");
        assert!(kills_the_group(&b.step(Input::Tick, now + EXIT)));

        let (mut b, now) = brain();
        b.step(Input::Stop(StopMode::Graceful), now);
        assert_eq!(shape(&b.step(Input::Exited { killed: None }, now + Duration::from_secs(1))), ["exit stopped"]);
        assert_eq!(b.next_deadline(), None, "exited in time: nothing is due");
        assert_eq!(b.step(Input::Tick, now + EXIT), []);
    }

    /// A process that exits in time ends its deadline: a tick at it while the stashed turn's
    /// respawn is under way kills nothing (it would hit the new process).
    #[test]
    fn an_exit_in_time_ends_the_deadline_before_the_respawn() {
        let (mut b, now) = brain();
        b.step(Input::Tick, now + GRACE);
        b.step(run("t1"), now + GRACE);
        assert_eq!(b.step(Input::Exited { killed: None }, now + GRACE + Duration::from_secs(1)), [Effect::Respawn { commands: false }]);
        assert_eq!(b.next_deadline(), None, "nothing is due while it respawns");
        assert_eq!(b.step(Input::Tick, now + GRACE + EXIT), [], "the old deadline kills nothing");
    }

    /// A stop after an idle close keeps the earlier deadline.
    #[test]
    fn the_exit_deadline_is_never_postponed() {
        let (mut b, now) = brain();
        b.step(Input::Tick, now + GRACE);
        b.step(Input::Stop(StopMode::Graceful), now + GRACE + Duration::from_secs(10));
        assert_eq!(b.next_deadline(), Some(now + GRACE + EXIT), "the earlier deadline stays");
    }
    fn compact(id: &str) -> Input {
        Input::RunTurn { turn: TurnId(id.into()), input: TurnInput { kind: TurnInputKind::Compact, text: "ignored".into(), files: vec![] } }
    }

    /// A compact turn never runs in a process with slash commands off: that one ends, and the turn
    /// runs alone in a `--resume`d one with them on, which closes as soon as it ends.
    #[test]
    fn a_compact_turn_runs_alone_in_a_process_with_commands_on() {
        let (mut b, now) = brain();
        assert_eq!(b.step(compact("c1"), now), [Effect::CloseStdin], "nothing is written to this process");
        assert_eq!(b.next_deadline(), Some(now + EXIT));
        assert_eq!(b.step(Input::Exited { killed: None }, now), [Effect::Respawn { commands: true }]);
        match &b.step(Input::Respawned { ok: true }, now)[..] {
            [Effect::Emit { body: AgentEventBody::TurnStarted { input_kind }, .. }, _, Effect::WriteTurn { turn, text }] => {
                assert_eq!((turn.0.as_str(), text.as_str()), ("c1", "/compact"));
                // A previous Worker (after a rollback) can't read `compact` here: `user` until the next release.
                assert_eq!(*input_kind, TurnInputKind::User);
            }
            fx => panic!("{fx:?}"),
        }
        b.step(Input::Context(1_074), now);
        let fx = b.step(result(false), now);
        assert_eq!(shape(&fx), ["turn_completed c1", "idle c1", "CloseStdin"]);
        match &fx[0] {
            Effect::Emit { body: AgentEventBody::TurnCompleted { context_tokens, .. }, .. } => assert_eq!(*context_tokens, Some(1_074)),
            e => panic!("{e:?}"),
        }
        assert_eq!(shape(&b.step(Input::Exited { killed: None }, now)), ["exit idle"]);
    }

    /// A compact turn that runs past its limit is interrupted, and the inbox mirror never hands a
    /// message to its process.
    #[test]
    fn a_compact_turn_past_its_limit_is_interrupted_and_takes_no_inbox() {
        let (mut b, now) = brain();
        b.step(compact("c1"), now);
        b.step(Input::Exited { killed: None }, now);
        b.step(Input::Respawned { ok: true }, now);
        assert!(!b.takes_inbox(), "no message reaches a process with slash commands on");
        assert_eq!(b.next_deadline(), Some(now + COMPACT_LIMIT));
        assert_eq!(b.step(Input::Tick, now + COMPACT_LIMIT - Duration::from_millis(1)), []);
        assert_eq!(b.step(Input::Tick, now + COMPACT_LIMIT), [Effect::Sigint, Effect::CancelHands]);
        // Its result ends it as any interrupted turn's does, and the process closes.
        assert_eq!(shape(&b.step(result(false), now + COMPACT_LIMIT)), ["turn_completed c1", "idle c1", "CloseStdin"]);
        // A turn in an ordinary process takes the inbox.
        let (mut o, now) = brain();
        o.step(run("t1"), now);
        assert!(o.takes_inbox());
    }

    /// A turn that arrives while the compact turn's process closes runs in one with commands off.
    #[test]
    fn a_turn_after_a_compact_turn_runs_with_commands_off() {
        let (mut b, now) = brain();
        b.step(compact("c1"), now);
        b.step(Input::Exited { killed: None }, now);
        b.step(Input::Respawned { ok: true }, now);
        b.step(result(false), now);
        assert_eq!(b.step(run("t2"), now), [], "stashed until the compact process exits");
        assert_eq!(b.step(Input::Exited { killed: None }, now), [Effect::Respawn { commands: false }]);
        match &b.step(Input::Respawned { ok: true }, now)[..] {
            [_, _, Effect::WriteTurn { text, .. }] => assert_eq!(text, "go t2"),
            fx => panic!("{fx:?}"),
        }
        // And this process closes only when idle, as any other.
        assert_eq!(shape(&b.step(result(false), now)), ["turn_completed t2", "idle t2"]);
    }

    /// A stop while a compact turn waits for its process drops it (AgentDO keeps it queued).
    #[test]
    fn a_stop_drops_a_compact_turn_waiting_for_its_process() {
        let (mut b, now) = brain();
        b.step(compact("c1"), now);
        assert_eq!(shape(&b.step(Input::Stop(StopMode::Graceful), now)), ["error agent_stopping c1", "CloseStdin"]);
        assert_eq!(shape(&b.step(Input::Exited { killed: None }, now)), ["exit stopped"]);
    }

    /// A turn reports the context it left: the last count before its result.
    #[test]
    fn a_turn_reports_its_context() {
        let (mut b, now) = brain();
        b.step(Input::Context(5), now);
        b.step(run("t1"), now);
        b.step(Input::Context(90_000), now);
        b.step(Input::Context(12_000), now);
        match &b.step(result(false), now)[0] {
            Effect::Emit { body: AgentEventBody::TurnCompleted { context_tokens, .. }, .. } => assert_eq!(*context_tokens, Some(12_000)),
            e => panic!("{e:?}"),
        }
    }
}
