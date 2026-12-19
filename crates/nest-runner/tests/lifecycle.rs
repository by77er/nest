//! Brain lifecycle regressions (no real Claude Code: a shell script that never reads stdin).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use nest_protocol::control::{self, LaunchConfig, SystemPrompt, TurnInput};
use nest_protocol::host::runner::{AgentStart, ExitReason, RunnerCommand, RunnerEvent};
use nest_protocol::model::{AgentId, TurnId, TurnInputKind};
use nest_runner::runtime::AgentCmd;
use nest_runner::{Config, Runtime};

const FAKE: &str = r#"#!/bin/sh
D=$(dirname "$0")
case "$1" in
  auth) [ -f "$D/slowauth" ] && sleep 2; echo '{"authMethod":"oauth_token"}'; exit 0;;
  --version) echo "2.1.296 (Claude Code)"; exit 0;;
esac
echo "$$" >> "$D/pids"
exec sleep 300
"#;

struct Env {
    dir: tempfile::TempDir,
    rt: Arc<Runtime>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

fn env() -> Env {
    env_with(|_| {})
}

fn env_with(tune: impl FnOnce(&mut Config)) -> Env {
    let dir = tempfile::tempdir().unwrap();
    let fake = dir.path().join("claude");
    // Never `std::fs::write`: a parallel test's fork could hold it open and fail its exec (ETXTBSY).
    nest_runner::test_support::install_executable(&fake, FAKE);
    std::fs::create_dir_all(dir.path().join("empty")).unwrap();
    let mut cfg = Config { claude_bin: fake, cwd: dir.path().join("empty"), ..Config::default() };
    tune(&mut cfg);
    let rt = Runtime::new(cfg);
    *rt.lease.lock().unwrap() = Some(now_ms() + 600_000);
    Env { dir, rt }
}

fn start_cmd(dir: &Path, agent: &str, tools: &[&str]) -> RunnerCommand {
    let s = control::AgentStart {
        agent: AgentId(agent.into()),
        role: None,
        workstream: None,
        epoch: Some(nest_protocol::model::Epoch(1)),
        resume: None,
        hands: None,
        launch: LaunchConfig {
            model: None,
            effort: None,
            builtin_tools: tools.iter().map(|s| s.to_string()).collect(),
            system_prompt: SystemPrompt::Replace { text: "x".into() },
            compaction: None,
            max_turns: None,
        },
        oauth_token: "tok-0123456789abcdef".into(),
        session_ws_url: "ws://127.0.0.1:1/x".into(),
    };
    RunnerCommand::AgentStart(Box::new(AgentStart { start: s, config_dir: dir.join(agent).display().to_string() }))
}

fn pids(dir: &Path) -> Vec<i32> {
    std::fs::read_to_string(dir.join("pids")).unwrap_or_default().lines().filter_map(|l| l.trim().parse().ok()).collect()
}

fn alive(pid: i32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| !s.split(") ").nth(1).is_some_and(|r| r.starts_with('Z')))
}

/// Drain reported events (generation-tagged) for a moment.
async fn events(rt: &Runtime, wait: Duration) -> Vec<RunnerEvent> {
    let mut rx = rt.to_nestd_rx.lock().await;
    let mut out = Vec::new();
    let end = tokio::time::Instant::now() + wait;
    while let Ok(Some((_, ev))) = tokio::time::timeout_at(end, rx.recv()).await {
        out.push(ev);
    }
    out
}

/// Polls `f` for up to 15 s (a margin: the fake brain starts in milliseconds). A timeout shows
/// what the runner reported meanwhile, e.g. an exit saying why the brain never came.
async fn wait_for(rt: &Runtime, what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..300 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let evs = events(rt, Duration::from_millis(200)).await;
    panic!("timed out waiting for {what}: {evs:?}");
}

fn exited(evs: &[RunnerEvent]) -> Vec<ExitReason> {
    evs.iter()
        .filter_map(|e| match e {
            RunnerEvent::AgentExited { reason, epoch, .. } => {
                // Every exit names the agent epoch it ran under (AgentDO ignores older starts' exits).
                assert_eq!(*epoch, Some(nest_protocol::model::Epoch(1)), "exit without its agent epoch");
                Some(*reason)
            }
            _ => None,
        })
        .collect()
}

/// No re-issue: a start for an agent whose brain is still registered (AgentDO never sends one
/// while it hasn't released that brain, so it is one on its way out) ends it first and never runs
/// beside it or adopts it; the old brain's exit names its own epoch.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_never_runs_beside_or_adopts_a_registered_brain() {
    let e = env();
    let id = AgentId("agt_dup".into());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_dup", 1));
    wait_for(&e.rt, "first brain", || pids(e.dir.path()).len() == 1).await;
    let first = e.rt.agent(&id).expect("registered");
    let pid = pids(e.dir.path())[0];
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_dup", 2));
    wait_for(&e.rt, "the first brain gone", || !alive(pid)).await;
    wait_for(&e.rt, "a new brain registered", || e.rt.agent(&id).is_some_and(|a| !Arc::ptr_eq(&a, &first))).await;
    assert_eq!(first.epoch, nest_protocol::model::Epoch(1), "never adopted");
    assert!(pids(e.dir.path()).iter().filter(|p| alive(**p)).count() <= 1, "never two at once");
    let evs = events(&e.rt, Duration::from_millis(500)).await;
    assert!(exits_at(&evs).iter().any(|x| x.1 == Some(1)), "{evs:?}");
    e.rt.kill_all(ExitReason::Fenced);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fence_during_startup_cancels_it() {
    let e = env();
    std::fs::write(e.dir.path().join("slowauth"), "").unwrap();
    let id = AgentId("agt_slow".into());
    nest_runner::supervisor::handle(&e.rt, start_cmd(e.dir.path(), "agt_slow", &[]));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(e.rt.agent(&id).is_some(), "registered before the slow auth step");
    nest_runner::supervisor::handle(&e.rt, RunnerCommand::Fence { agents: vec![], reason: "test".into() });
    let evs = events(&e.rt, Duration::from_secs(3)).await;
    assert_eq!(exited(&evs), [ExitReason::Fenced], "{evs:?}");
    assert!(e.rt.agent(&id).is_none());
    assert!(pids(e.dir.path()).is_empty(), "Claude Code was never spawned");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_brain_with_full_stdin_is_still_killed() {
    let e = env();
    let id = AgentId("agt_full".into());
    nest_runner::supervisor::handle(&e.rt, start_cmd(e.dir.path(), "agt_full", &[]));
    wait_for(&e.rt, "brain", || pids(e.dir.path()).len() == 1).await;
    let a = e.rt.agent(&id).unwrap();
    for i in 0..4 {
        a.command(AgentCmd::RunTurn { turn: TurnId(format!("trn_{i}")), input: TurnInput { kind: TurnInputKind::User, text: "x".repeat(1 << 20), files: vec![] } });
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    nest_runner::supervisor::handle(&e.rt, RunnerCommand::Fence { agents: vec![], reason: "test".into() });
    let pid = pids(e.dir.path())[0];
    wait_for(&e.rt, "brain killed despite a full stdin", || !alive(pid)).await;
    wait_for(&e.rt, "deregistered", || e.rt.agent(&id).is_none()).await;
    let evs = events(&e.rt, Duration::from_millis(500)).await;
    assert!(exited(&evs).contains(&ExitReason::Fenced), "{evs:?}");
}

/// Audit R-B3: a Claude Code that ignores EOF (the fake one sleeps on) is killed once the exit
/// grace after the idle close is over, and the brain exits `idle`: it used to stay forever.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_brain_that_ignores_eof_is_killed_after_the_exit_grace() {
    let e = env_with(|c| {
        c.idle_grace = Duration::from_millis(200);
        c.exit_grace = Duration::from_millis(300);
    });
    let id = AgentId("agt_eof".into());
    nest_runner::supervisor::handle(&e.rt, start_cmd(e.dir.path(), "agt_eof", &[]));
    wait_for(&e.rt, "brain", || pids(e.dir.path()).len() == 1).await;
    let pid = pids(e.dir.path())[0];
    // However the test ends, the fake doesn't outlive it.
    struct Killed(i32);
    impl Drop for Killed {
        fn drop(&mut self) {
            let _ = nix::sys::signal::kill(nix::unistd::Pid::from_raw(self.0), nix::sys::signal::Signal::SIGKILL);
        }
    }
    let _guard = Killed(pid);
    wait_for(&e.rt, "brain killed after its idle close", || !alive(pid)).await;
    wait_for(&e.rt, "deregistered", || e.rt.agent(&id).is_none()).await;
    let evs = events(&e.rt, Duration::from_millis(500)).await;
    assert!(exited(&evs).contains(&ExitReason::Idle), "{evs:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refuses_without_lease_and_with_host_tools() {
    let e = env();
    nest_runner::supervisor::handle(&e.rt, start_cmd(e.dir.path(), "agt_tools", &["WebSearch", "Bash"]));
    let evs = events(&e.rt, Duration::from_millis(500)).await;
    assert!(evs.iter().any(|ev| matches!(ev, RunnerEvent::Error { error, .. } if error.code == "forbidden_tool")), "{evs:?}");
    assert_eq!(exited(&evs), [ExitReason::Crashed]);
    // An allowlist, not a denylist: a built-in the runner has not reviewed is refused too.
    nest_runner::supervisor::handle(&e.rt, start_cmd(e.dir.path(), "agt_new_tool", &["TodoWrite", "SomeNewBuiltin"]));
    let evs = events(&e.rt, Duration::from_millis(500)).await;
    assert!(evs.iter().any(|ev| matches!(ev, RunnerEvent::Error { error, .. } if error.code == "forbidden_tool" && error.message.contains("SomeNewBuiltin"))), "{evs:?}");
    assert!(pids(e.dir.path()).is_empty(), "Claude Code was never spawned");
    *e.rt.lease.lock().unwrap() = Some(now_ms() - 1);
    nest_runner::supervisor::handle(&e.rt, start_cmd(e.dir.path(), "agt_nolease", &[]));
    let evs = events(&e.rt, Duration::from_millis(500)).await;
    assert!(evs.iter().any(|ev| matches!(ev, RunnerEvent::Error { error, .. } if error.code == "no_lease")), "{evs:?}");
    assert!(pids(e.dir.path()).is_empty());
}

/// A start without an agent epoch (a control plane from before #30) is refused, not run under
/// the sandbox's epoch or 0.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_without_an_agent_epoch_is_refused() {
    let e = env();
    let mut cmd = start_cmd(e.dir.path(), "agt_noepoch", &[]);
    let RunnerCommand::AgentStart(s) = &mut cmd else { unreachable!() };
    s.start.epoch = None;
    nest_runner::supervisor::handle(&e.rt, cmd);
    let evs = events(&e.rt, Duration::from_millis(500)).await;
    assert!(evs.iter().any(|ev| matches!(ev, RunnerEvent::Error { error, .. } if error.code == "invalid_message")), "{evs:?}");
    assert_eq!(exits_at(&evs), [(ExitReason::Crashed, Some(0))]);
    assert!(pids(e.dir.path()).is_empty(), "Claude Code was never spawned");
}

#[tokio::test]
async fn timed_out_platform_calls_are_abandoned_and_not_retryable() {
    use nest_runner::runtime::{Agent, Outbound};
    let (ctx, _crx) = tokio::sync::mpsc::unbounded_channel();
    let (otx, mut orx) = tokio::sync::mpsc::unbounded_channel();
    let a = Agent::new(AgentId("agt_p".into()), nest_protocol::model::Epoch(1), PathBuf::from("/tmp"), None, vec![], 0, ctx, otx);
    let r = a.platform_call("notify", serde_json::json!({"text": "x"}), Duration::from_millis(50)).await;
    let v = serde_json::to_value(&r).unwrap();
    assert_eq!(v["isError"], true, "{v}");
    assert!(v.to_string().contains("may or may not have taken effect"), "{v}");
    let mut sent = None;
    let mut abandoned = None;
    while let Ok(m) = orx.try_recv() {
        match m {
            Outbound::ToolCall { call, .. } => sent = Some(call),
            Outbound::AbandonCall(call) => abandoned = Some(call),
            _ => {}
        }
    }
    assert!(sent.is_some() && sent == abandoned);
}

/// A brain told to stop is never adopted by a later start: the start ends it and a new brain
/// registers (a fresh instance), instead of the stopping one taking the new epoch.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_for_a_stopping_brain_replaces_it_instead_of_adopting_it() {
    let e = env();
    let id = AgentId("agt_stopping".into());
    nest_runner::supervisor::handle(&e.rt, start_cmd(e.dir.path(), "agt_stopping", &[]));
    wait_for(&e.rt, "first brain", || pids(e.dir.path()).len() == 1).await;
    let first = e.rt.agent(&id).expect("registered");
    let pid = pids(e.dir.path())[0];
    nest_runner::supervisor::handle(
        &e.rt,
        RunnerCommand::AgentStop { agent: id.clone(), mode: nest_protocol::host::runner::StopMode::Graceful, reason: "stop".into(), epoch: None },
    );
    assert!(first.is_stopping());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_stopping", 2));
    wait_for(&e.rt, "the stopping brain gone", || !alive(pid)).await;
    wait_for(&e.rt, "a new brain registered", || e.rt.agent(&id).is_some_and(|a| !Arc::ptr_eq(&a, &first))).await;
    let evs = events(&e.rt, Duration::from_millis(300)).await;
    assert!(!evs.iter().any(|ev| matches!(ev, RunnerEvent::Error { error, .. } if error.code == "already_running")), "{evs:?}");
}

fn start_at(dir: &Path, agent: &str, epoch: u64) -> RunnerCommand {
    match start_cmd(dir, agent, &[]) {
        RunnerCommand::AgentStart(mut s) => {
            s.start.epoch = Some(nest_protocol::model::Epoch(epoch));
            RunnerCommand::AgentStart(s)
        }
        _ => unreachable!(),
    }
}

fn kill_at(agent: &AgentId, epoch: u64) -> RunnerCommand {
    RunnerCommand::AgentStop {
        agent: agent.clone(),
        mode: nest_protocol::host::runner::StopMode::Kill,
        reason: "moving".into(),
        epoch: Some(nest_protocol::model::Epoch(epoch)),
    }
}

fn exits_at(evs: &[RunnerEvent]) -> Vec<(ExitReason, Option<u64>)> {
    evs.iter()
        .filter_map(|e| match e {
            RunnerEvent::AgentExited { reason, epoch, .. } => Some((*reason, epoch.map(|e| e.0))),
            _ => None,
        })
        .collect()
}

/// Fourth review M2: a kill names its agent epoch and leaves a tombstone, so a start at or below it
/// that hasn't registered yet (here: one waiting for its stopping predecessor to go away) never
/// runs; its exit says so, at its epoch.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_kill_before_its_start_registers_means_it_never_runs() {
    let e = env();
    let id = AgentId("agt_tomb".into());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_tomb", 1));
    wait_for(&e.rt, "first brain", || pids(e.dir.path()).len() == 1).await;
    let first_pid = pids(e.dir.path())[0];
    // Stopping; the start at epoch 2 waits for it, and the kill for epoch 2 lands meanwhile.
    nest_runner::supervisor::handle(
        &e.rt,
        RunnerCommand::AgentStop { agent: id.clone(), mode: nest_protocol::host::runner::StopMode::Graceful, reason: "stop".into(), epoch: None },
    );
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_tomb", 2));
    nest_runner::supervisor::handle(&e.rt, kill_at(&id, 2));
    wait_for(&e.rt, "the first brain gone", || !alive(first_pid)).await;
    let evs = events(&e.rt, Duration::from_millis(1500)).await;
    let exits = exits_at(&evs);
    let refused = exits.iter().position(|x| *x == (ExitReason::Fenced, Some(2)));
    let older = exits.iter().position(|x| x.1 == Some(1));
    assert!(refused.is_some(), "the refused start reports its exit at its epoch: {evs:?}");
    assert!(older.is_some() && older < refused, "only once the older brain has gone: {evs:?}");
    assert_eq!(pids(e.dir.path()).len(), 1, "no Claude Code for the killed epoch");
    assert!(e.rt.agent(&id).is_none());
    // A start that arrives after the kill is refused the same way.
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_tomb", 2));
    let evs = events(&e.rt, Duration::from_millis(500)).await;
    assert_eq!(exits_at(&evs), vec![(ExitReason::Fenced, Some(2))]);
    assert!(e.rt.tombstoned(&id, nest_protocol::model::Epoch(2)));
}

/// A kill for an older epoch never ends a newer brain; one at its epoch does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_kill_spares_a_newer_brain() {
    let e = env();
    let id = AgentId("agt_newer".into());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_newer", 2));
    wait_for(&e.rt, "brain", || pids(e.dir.path()).len() == 1).await;
    let pid = pids(e.dir.path())[0];
    nest_runner::supervisor::handle(&e.rt, kill_at(&id, 1));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(alive(pid), "a kill for epoch 1 ended the brain at epoch 2");
    nest_runner::supervisor::handle(&e.rt, kill_at(&id, 2));
    wait_for(&e.rt, "brain killed", || !alive(pid)).await;
    let evs = events(&e.rt, Duration::from_millis(800)).await;
    assert!(exits_at(&evs).contains(&(ExitReason::Stopped, Some(2))), "{evs:?}");
}

/// Amendment A3 (a): a fence of every brain (lease lapse, nestd gone) also drops a start that is
/// still waiting to register: it never runs, and its exit says so at its epoch.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_fence_of_every_brain_drops_a_waiting_start() {
    let e = env();
    let id = AgentId("agt_lapse".into());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_lapse", 1));
    wait_for(&e.rt, "first brain", || pids(e.dir.path()).len() == 1).await;
    let first_pid = pids(e.dir.path())[0];
    // Stopping, so the start at epoch 2 waits for it; then the lease lapses.
    nest_runner::supervisor::handle(
        &e.rt,
        RunnerCommand::AgentStop { agent: id.clone(), mode: nest_protocol::host::runner::StopMode::Graceful, reason: "stop".into(), epoch: None },
    );
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_lapse", 2));
    nest_runner::supervisor::handle(&e.rt, RunnerCommand::Fence { agents: vec![], reason: "host lease expired".into() });
    wait_for(&e.rt, "the first brain gone", || !alive(first_pid)).await;
    let evs = events(&e.rt, Duration::from_millis(1500)).await;
    assert!(exits_at(&evs).contains(&(ExitReason::Fenced, Some(2))), "{evs:?}");
    assert_eq!(pids(e.dir.path()).len(), 1, "the waiting start ran after the fence");
    assert!(e.rt.agent(&id).is_none());
}

/// D8 / A4: a start refused before it registers (a forbidden built-in) supersedes the older brain:
/// that brain is ended, and the refusal's exit is reported only once it has gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_start_ends_the_older_brain_before_its_exit() {
    let e = env();
    let id = AgentId("agt_forbid".into());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_forbid", 1));
    wait_for(&e.rt, "first brain", || pids(e.dir.path()).len() == 1).await;
    let pid = pids(e.dir.path())[0];
    let bad = match start_cmd(e.dir.path(), "agt_forbid", &["Bash"]) {
        RunnerCommand::AgentStart(mut s) => {
            s.start.epoch = Some(nest_protocol::model::Epoch(2));
            RunnerCommand::AgentStart(s)
        }
        _ => unreachable!(),
    };
    nest_runner::supervisor::handle(&e.rt, bad);
    wait_for(&e.rt, "the older brain ended", || !alive(pid)).await;
    let evs = events(&e.rt, Duration::from_millis(1500)).await;
    let exits = exits_at(&evs);
    let refused = exits.iter().position(|x| *x == (ExitReason::Crashed, Some(2)));
    let older = exits.iter().position(|x| x.1 == Some(1));
    assert!(refused.is_some() && older.is_some() && older < refused, "{evs:?}");
    assert!(e.rt.agent(&id).is_none());
}

/// D11: a graceful stop that names an epoch never stops a newer brain.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_graceful_stop_for_an_older_epoch_spares_a_newer_brain() {
    let e = env();
    let id = AgentId("agt_grace".into());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_grace", 2));
    wait_for(&e.rt, "brain", || pids(e.dir.path()).len() == 1).await;
    nest_runner::supervisor::handle(
        &e.rt,
        RunnerCommand::AgentStop { agent: id.clone(), mode: nest_protocol::host::runner::StopMode::Graceful, reason: "old".into(), epoch: Some(nest_protocol::model::Epoch(1)) },
    );
    assert!(!e.rt.agent(&id).expect("registered").is_stopping(), "a stop for epoch 1 reached the brain at 2");
    nest_runner::supervisor::handle(
        &e.rt,
        RunnerCommand::AgentStop { agent: id.clone(), mode: nest_protocol::host::runner::StopMode::Graceful, reason: "now".into(), epoch: Some(nest_protocol::model::Epoch(2)) },
    );
    assert!(e.rt.agent(&id).expect("registered").is_stopping());
    e.rt.kill_all(ExitReason::Fenced);
}

/// N18: a start older than the registered brain never ends it; it is refused at its own epoch.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_older_start_never_ends_a_newer_brain() {
    let e = env();
    let id = AgentId("agt_old".into());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_old", 2));
    wait_for(&e.rt, "brain", || pids(e.dir.path()).len() == 1).await;
    let pid = pids(e.dir.path())[0];
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_old", 1));
    let evs = events(&e.rt, Duration::from_millis(800)).await;
    assert!(exits_at(&evs).contains(&(ExitReason::Fenced, Some(1))), "{evs:?}");
    assert!(alive(pid), "the newer brain was ended");
    assert_eq!(e.rt.agent(&id).expect("registered").epoch, nest_protocol::model::Epoch(2));
    e.rt.kill_all(ExitReason::Fenced);
}

/// N22: the same start again is a no-op: no exit reported, the brain runs on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_duplicate_start_is_a_no_op() {
    let e = env();
    let id = AgentId("agt_same".into());
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_same", 2));
    wait_for(&e.rt, "brain", || pids(e.dir.path()).len() == 1).await;
    let pid = pids(e.dir.path())[0];
    nest_runner::supervisor::handle(&e.rt, start_at(e.dir.path(), "agt_same", 2));
    let evs = events(&e.rt, Duration::from_millis(800)).await;
    assert!(exits_at(&evs).is_empty(), "{evs:?}");
    assert!(alive(pid));
    assert!(e.rt.agent(&id).is_some());
    e.rt.kill_all(ExitReason::Fenced);
}
