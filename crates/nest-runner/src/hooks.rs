//! Hook intake: async tracking datagrams (→ state events) and synchronous decisions answered
//! from local state only (the `AgentCache` and the inbox mirror).

use std::io::BufRead;
use std::sync::Arc;
use std::time::Duration;

use nest_protocol::control::{ApprovalOutcome, RuleDecision};
use nest_protocol::host::hook::{
    HookDatagram, HookDecisionRequest, HookDecisionResponse, HookOutput, HookSpecificOutput, PermissionDecision,
    PermissionRequestDecision, TopLevelDecision,
};
use nest_protocol::model::{AgentEventBody, AgentState, MessageId};
use serde_json::Value;
use tokio::net::{UnixDatagram, UnixListener};

use crate::framing;
use crate::rules;
use crate::mirror;
use crate::runtime::{Agent, AgentCmd, CheckFailed, Runtime};

/// Serve async tracking datagrams forever.
pub async fn serve_dgram(rt: Arc<Runtime>, sock: UnixDatagram) {
    let mut buf = vec![0u8; nest_protocol::host::hook::MAX_DATAGRAM + 4096];
    loop {
        let n = match sock.recv(&mut buf).await {
            Ok(n) => n,
            Err(e) => {
                tracing::warn!("hook dgram recv: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        match serde_json::from_slice::<HookDatagram>(&buf[..n]) {
            Ok(d) => {
                if let Some(a) = rt.agent(&d.agent) {
                    track(&a, &d.input);
                }
            }
            Err(e) => tracing::debug!("bad hook datagram: {e}"),
        }
    }
}

/// Serve sync decision hooks forever (one request frame, one response frame per connection).
/// The declared agent must match the brain the peer process descends from.
pub async fn serve_sync(rt: Arc<Runtime>, listener: UnixListener) {
    loop {
        let Ok((mut stream, _)) = listener.accept().await else { continue };
        let rt = rt.clone();
        tokio::spawn(async move {
            let req: HookDecisionRequest = match framing::read_host(&mut stream).await {
                Ok(Some(r)) => r,
                _ => return,
            };
            let peer = stream.peer_cred().ok().and_then(|c| c.pid());
            let Some(agent) = peer_agent(&rt, peer, &req.agent).await else {
                tracing::warn!(agent = %req.agent, ?peer, "hook from a process that isn't that agent's brain; using the fallback");
                let _ = framing::write_host(&mut stream, &HookDecisionResponse { output: fallback(&req.input), text: None }).await;
                return;
            };
            let answer = decide(&rt, &req).await;
            let written = framing::write_host(&mut stream, &HookDecisionResponse { output: answer.output.clone(), text: answer.text.clone() }).await.is_ok();
            answer.settle(&agent, written);
        });
    }
}

/// The agent whose Claude Code process `peer` (a pid from `SO_PEERCRED`) descends from, if it is
/// the one `declared`. Retries briefly: right after a spawn the pid may not be recorded yet.
pub async fn peer_agent(rt: &Runtime, peer: Option<i32>, declared: &nest_protocol::model::AgentId) -> Option<Arc<Agent>> {
    let pid = peer?;
    for _ in 0..10 {
        if let Some(a) = rt.agent_for_pid(pid) {
            return (&a.id == declared).then_some(a);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    None
}

/// Drain `nest-hook-spool.jsonl` (datagrams `nest hook` couldn't send).
pub fn drain_spool(agent: &Agent) {
    let path = agent.config_dir.join("nest-hook-spool.jsonl");
    let draining = path.with_extension("jsonl.draining");
    if std::fs::rename(&path, &draining).is_err() {
        return;
    }
    if let Ok(f) = std::fs::File::open(&draining) {
        for line in std::io::BufReader::new(f).lines().map_while(Result::ok) {
            if let Ok(d) = serde_json::from_str::<HookDatagram>(&line) {
                track(agent, &d.input);
            }
        }
    }
    let _ = std::fs::remove_file(&draining);
}

/// Hook input → state event (tracking only, never blocks anything).
pub fn track(agent: &Agent, input: &Value) {
    let event = input.get("hook_event_name").and_then(Value::as_str).unwrap_or_default();
    let (state, detail) = match event {
        "UserPromptSubmit" | "PostToolUse" | "PostToolUseFailure" | "PreToolUse" | "PostCompact" => (AgentState::Working, None),
        "PermissionRequest" => (AgentState::WaitingPermission, None),
        "Notification" => (AgentState::NeedsAttention, input.get("message").and_then(Value::as_str).map(String::from)),
        "PreCompact" => (AgentState::Compacting, None),
        "StopFailure" => {
            let err = input.get("error").map(|e| e.to_string()).unwrap_or_default();
            if err.contains("rate_limit") { (AgentState::QuotaParked, Some(err)) } else { (AgentState::Errored, Some(err)) }
        }
        "SessionEnd" => (AgentState::Detached, input.get("reason").and_then(Value::as_str).map(String::from)),
        "SessionStart" => (AgentState::Ready, input.get("source").and_then(Value::as_str).map(String::from)),
        "Stop" => (AgentState::Idle, None),
        "SubagentStart" | "SubagentStop" => {
            let kind = input.get("agent_type").and_then(Value::as_str).unwrap_or("subagent");
            (AgentState::Working, Some(format!("{}: {kind}", if event == "SubagentStart" { "subagent started" } else { "subagent stopped" })))
        }
        "Elicitation" => (AgentState::WaitingInput, input.get("message").and_then(Value::as_str).map(String::from)),
        _ => return,
    };
    agent.emit(AgentEventBody::StateChanged { state, detail });
}

fn fallback(input: &Value) -> HookOutput {
    let event = input.get("hook_event_name").and_then(Value::as_str).unwrap_or_default();
    nest_protocol::host::hook::fallback_output(event).unwrap_or_default()
}

/// A sync hook's answer, and the inbox messages it hands the model: confirmed to AgentDO
/// (`inbox_delivered`) once the answer is written, pending again if it isn't.
#[derive(Default)]
pub struct Answer {
    pub output: HookOutput,
    /// Printed by `nest hook` as it is, instead of `output` (a `PreCompact`'s instructions).
    pub text: Option<String>,
    handed: Vec<MessageId>,
    /// A `Stop` answer that blocks: the actor was told a continuation is owed.
    stop_blocked: bool,
}

impl From<HookOutput> for Answer {
    fn from(output: HookOutput) -> Self {
        Answer { output, ..Default::default() }
    }
}

impl Answer {
    pub fn settle(self, agent: &Agent, written: bool) {
        if written {
            for id in self.handed {
                agent.emit(AgentEventBody::InboxDelivered { message: id });
            }
            return;
        }
        agent.inner.lock().unwrap().mirror.release(&self.handed);
        if self.stop_blocked {
            // Claude Code got no `block`, so the turn ends after all.
            agent.command(AgentCmd::StopHook { blocked: false });
            agent.emit(AgentEventBody::StateChanged { state: AgentState::Idle, detail: None });
        }
    }
}

/// Answer a sync hook from local state, except a call a rule holds, which waits for AgentDO's
/// `approval_check` (bounded by `Config::approval_check_timeout`).
pub async fn decide(rt: &Runtime, req: &HookDecisionRequest) -> Answer {
    let event = req.input.get("hook_event_name").and_then(Value::as_str).unwrap_or_default();
    let Some(agent) = rt.agent(&req.agent) else { return fallback(&req.input).into() };
    // A Stop is idle only if it lets the turn end; `stop` decides.
    if event != "Stop" {
        track(&agent, &req.input);
    }
    let output = match event {
        "PreToolUse" => {
            let (decision, reason) = permission(&agent, &req.input, rt.cfg.approval_check_timeout).await;
            HookOutput {
                hook_specific_output: Some(HookSpecificOutput::PreToolUse {
                    permission_decision: Some(decision),
                    permission_decision_reason: reason,
                    updated_input: None,
                    additional_context: None,
                }),
                ..Default::default()
            }
        }
        "PermissionRequest" => {
            let (decision, reason) = permission(&agent, &req.input, rt.cfg.approval_check_timeout).await;
            let decision = match decision {
                PermissionDecision::Allow => PermissionRequestDecision::Allow { updated_input: None },
                _ => PermissionRequestDecision::Deny { message: reason, interrupt: None },
            };
            HookOutput { hook_specific_output: Some(HookSpecificOutput::PermissionRequest { decision }), ..Default::default() }
        }
        // A subagent's tool call (its input names `agent_id`) gets nothing: the context would reach
        // the subagent, not the main loop (checked on Claude Code 2.1.316), yet count as delivered.
        "PostToolUse" if req.input.get("agent_id").is_none() => {
            crate::files::prefetch_inbox(&agent, &rt.cfg);
            return tool_boundary(&agent);
        }
        "Stop" => {
            crate::files::prefetch_inbox(&agent, &rt.cfg);
            return stop(&agent, &req.input);
        }
        "SessionStart" => session_start(&agent, &req.input),
        // The launch's instructions become the compaction's (Claude Code reads the hook's stdout).
        "PreCompact" => return Answer { text: agent.inner.lock().unwrap().compact_instructions.clone(), ..Default::default() },
        _ => HookOutput::default(),
    };
    output.into()
}

/// PreToolUse / PermissionRequest: the first matching rule; `ask` holds the call for the operator
/// (`held`). Answered from the `AgentCache`, except an `ask`, which waits for AgentDO's check.
async fn permission(agent: &Agent, input: &Value, check_timeout: Duration) -> (PermissionDecision, Option<String>) {
    let tool = input.get("tool_name").and_then(Value::as_str).unwrap_or_default();
    let tool_input = input.get("tool_input").cloned().unwrap_or(Value::Null);
    let (rules, version) = match agent.inner.lock().unwrap().cache.as_ref() {
        Some(c) => (c.rules.clone(), c.version),
        None => return (PermissionDecision::Deny, Some("nest policy not loaded yet; retry shortly".into())),
    };
    let v = rules::evaluate(&rules, tool, &tool_input);
    match v.decision {
        RuleDecision::Allow => (PermissionDecision::Allow, v.reason),
        RuleDecision::Deny => (PermissionDecision::Deny, Some(v.reason.unwrap_or_else(|| format!("{tool} is not permitted")))),
        RuleDecision::Ask => {
            let checked = if agent.checks_approvals() {
                agent.check_approval(agent.next_call_id(), tool, tool_input.clone(), version, check_timeout).await
            } else {
                Err(CheckFailed::Unsupported)
            };
            // Only an AgentDO that can't check (the previous release's) gets an escalation, a plain
            // question: a check that timed out never does, or a slow control plane would bring back
            // questions whose answer can't let the call through.
            if checked == Err(CheckFailed::Unsupported) {
                let call = agent.escalate(tool, tool_input);
                return (PermissionDecision::Deny, Some(format!("pending approval (request {call}); end your turn and wait for the answer")));
            }
            held(tool, checked)
        }
    }
}

/// The answer to a call a rule holds, from AgentDO's check: only an approval spent on this very
/// call lets it through; anything else denies it. Pure.
pub fn held(tool: &str, checked: Result<ApprovalOutcome, CheckFailed>) -> (PermissionDecision, Option<String>) {
    match checked {
        Ok(ApprovalOutcome::Approved { ask }) => (PermissionDecision::Allow, Some(format!("approved by the operator ({ask}), for this one call"))),
        Ok(ApprovalOutcome::Pending { ask }) => (
            PermissionDecision::Deny,
            Some(format!(
                "{tool} with these arguments needs the operator's approval ({ask}); end your turn: the decision arrives as your next \
                 input, and once approved, the same call with exactly the same arguments runs once"
            )),
        ),
        Ok(ApprovalOutcome::Error { error }) => (PermissionDecision::Deny, Some(format!("not checked: {}", error.message))),
        Err(_) => (
            PermissionDecision::Deny,
            Some(format!(
                "{tool} wasn't run: nest couldn't be reached to check its approval. Don't retry it now; go on with other work, \
                 or end your turn, and try it again later"
            )),
        ),
    }
}

/// PostToolUse: hand pending inbox-mirror messages to the model with the tool's result.
fn tool_boundary(agent: &Agent) -> Answer {
    let pending = {
        let inner = &mut *agent.inner.lock().unwrap();
        inner.mirror.take(inner.cache.as_ref())
    };
    if pending.is_empty() {
        return Answer::default();
    }
    let additional_context = Some(mirror::render(&pending));
    let output = HookOutput { hook_specific_output: Some(HookSpecificOutput::PostToolUse { additional_context }), ..Default::default() };
    Answer { output, text: None, handed: pending.into_iter().map(|m| m.id).collect(), stop_blocked: false }
}

/// Stop: hand pending inbox-mirror messages to the model as `decision: block`. The actor learns
/// whether this stop blocked before Claude Code can act on the answer.
fn stop(agent: &Agent, input: &Value) -> Answer {
    let active = input.get("stop_hook_active").and_then(Value::as_bool).unwrap_or(false);
    let pending = {
        let inner = &mut *agent.inner.lock().unwrap();
        inner.mirror.take_at_stop(inner.cache.as_ref(), active)
    };
    agent.command(AgentCmd::StopHook { blocked: !pending.is_empty() });
    if pending.is_empty() {
        track(agent, input);
        return Answer::default();
    }
    let output = HookOutput { decision: Some(TopLevelDecision::Block), reason: Some(mirror::render(&pending)), ..Default::default() };
    Answer { output, text: None, handed: pending.into_iter().map(|m| m.id).collect(), stop_blocked: true }
}

/// SessionStart: rebase the tailer on the reported transcript path. Nothing is added to the
/// model's context: a repo's guidance (`AGENTS.md`, `CLAUDE.md`, skills) is the client's to ask
/// for, and the agent reads it through hands itself.
fn session_start(agent: &Agent, input: &Value) -> HookOutput {
    if let Some(p) = input.get("transcript_path").and_then(Value::as_str) {
        match valid_transcript(agent, p) {
            Some(path) => agent.set_transcript(path),
            None => tracing::warn!(agent = %agent.id, path = p, "ignoring a transcript_path outside the agent's config dir"),
        }
    }
    HookOutput::default()
}

/// A transcript path the tailer may follow: absolute, no `..`, under `<config_dir>/projects/`.
pub fn valid_transcript(agent: &Agent, p: &str) -> Option<std::path::PathBuf> {
    let path = std::path::Path::new(p);
    let clean = path.is_absolute() && path.components().all(|c| !matches!(c, std::path::Component::ParentDir));
    (clean && path.starts_with(agent.config_dir.join("projects")) && path.extension().is_some_and(|e| e == "jsonl"))
        .then(|| path.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use crate::config::Config;
    use crate::runtime::{AgentCmd, Outbound};
    use nest_protocol::control::{AgentCache, InboxMessage, ToolRule};
    use nest_protocol::model::{AgentEvent, AgentId, Epoch};
    use tokio::sync::mpsc;

    fn setup() -> (Arc<Runtime>, Arc<Agent>, mpsc::UnboundedReceiver<Outbound>, mpsc::UnboundedReceiver<AgentCmd>) {
        let rt = Runtime::new(Config::default());
        let (ctx, crx) = mpsc::unbounded_channel();
        let (otx, orx) = mpsc::unbounded_channel();
        let a = Agent::new(AgentId("agt_h".into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        assert!(rt.register(a.clone(), rt.fence_gen()).is_ok());
        (rt, a, orx, crx)
    }

    fn req(input: Value) -> HookDecisionRequest {
        HookDecisionRequest { v: 1, agent: AgentId("agt_h".into()), input }
    }

    fn cache(inbox: Vec<InboxMessage>) -> AgentCache {
        AgentCache {
            version: 1,
            rules: vec![
                ToolRule { pattern: "mcp__nest__Bash(git push --force*)".into(), decision: RuleDecision::Deny, reason: Some("no force".into()) },
                ToolRule { pattern: "mcp__nest__*".into(), decision: RuleDecision::Allow, reason: None },
            ],
            inbox,
            max_stop_continuations: 1,
        }
    }

    fn pre(output: &HookOutput) -> PermissionDecision {
        match &output.hook_specific_output {
            Some(HookSpecificOutput::PreToolUse { permission_decision: Some(d), .. }) => *d,
            o => panic!("{o:?}"),
        }
    }

    #[tokio::test]
    async fn pre_tool_use_rules_and_escalation() {
        let (rt, a, mut out, _c) = setup();
        let o = decide(&rt, &req(json!({"hook_event_name": "PreToolUse", "tool_name": "mcp__nest__Bash", "tool_input": {"command": "ls"}}))).await.output;
        assert_eq!(pre(&o), PermissionDecision::Deny, "no cache yet → deny");
        a.set_cache(cache(vec![]));
        let o = decide(&rt, &req(json!({"hook_event_name": "PreToolUse", "tool_name": "mcp__nest__Bash", "tool_input": {"command": "ls"}}))).await.output;
        assert_eq!(pre(&o), PermissionDecision::Allow);
        let o = decide(&rt, &req(json!({"hook_event_name": "PreToolUse", "tool_name": "mcp__nest__Bash", "tool_input": {"command": "git push --force"}}))).await.output;
        assert_eq!(pre(&o), PermissionDecision::Deny);
        // No rule for WebFetch → ask → escalation event + deny with "pending approval".
        let o = decide(&rt, &req(json!({"hook_event_name": "PreToolUse", "tool_name": "WebFetch", "tool_input": {"url": "https://x"}}))).await.output;
        assert_eq!(pre(&o), PermissionDecision::Deny);
        let mut saw_escalation = false;
        while let Ok(m) = out.try_recv() {
            if let Outbound::Event(AgentEvent { body: AgentEventBody::Escalation { tool, input, call }, .. }) = m {
                assert_eq!(tool, "WebFetch");
                assert_eq!(input["url"], "https://x");
                assert!(call.0.starts_with("cal_"));
                saw_escalation = true;
            }
        }
        assert!(saw_escalation);
        // An older cache version is ignored.
        let mut old = cache(vec![]);
        old.version = 0;
        old.rules.clear();
        a.set_cache(old);
        let o = decide(&rt, &req(json!({"hook_event_name": "PreToolUse", "tool_name": "mcp__nest__Read", "tool_input": {"file_path": "/x"}}))).await.output;
        assert_eq!(pre(&o), PermissionDecision::Allow);
    }

    /// The model's call a rule holds, as the `PreToolUse` hook sends it.
    fn web_fetch() -> HookDecisionRequest {
        req(json!({"hook_event_name": "PreToolUse", "tool_name": "WebFetch", "tool_input": {"url": "https://x", "prompt": "p"}}))
    }

    /// The `approval_check` the hook sent, answered by "AgentDO" with `answer`; and every other
    /// outbound message seen meanwhile.
    async fn answer_check(a: &Agent, out: &mut mpsc::UnboundedReceiver<Outbound>, answer: Option<ApprovalOutcome>) -> (nest_protocol::model::CallId, Vec<Outbound>) {
        let mut others = Vec::new();
        loop {
            let next = tokio::time::timeout(std::time::Duration::from_secs(5), out.recv()).await;
            match next.expect("an approval_check within 5 s").expect("an outbound message") {
                Outbound::ApprovalCheck { request, call, tool, input, cache_version } => {
                    assert_eq!((tool.as_str(), &input), ("WebFetch", &json!({"url": "https://x", "prompt": "p"})));
                    // The version of the cache whose rules held it: AgentDO refuses it against newer rules.
                    assert_eq!(cache_version, a.inner.lock().unwrap().cache.as_ref().unwrap().version);
                    a.resolve_check(&request, answer);
                    return (call, others);
                }
                o => others.push(o),
            }
        }
    }

    fn escalations(out: &mut mpsc::UnboundedReceiver<Outbound>, seen: Vec<Outbound>) -> usize {
        let mut all = seen;
        while let Ok(o) = out.try_recv() {
            all.push(o);
        }
        all.iter().filter(|o| matches!(o, Outbound::Event(AgentEvent { body: AgentEventBody::Escalation { .. }, .. }))).count()
    }

    /// With an AgentDO that checks approvals, a call a rule holds runs only on an approval AgentDO
    /// spent on it; pending or refused, it is denied, and nothing escalates. The `None` row is the
    /// check answered unsupported (an AgentDO of the previous release): that one escalates, as that
    /// release expects. A check that times out is the next test's.
    #[tokio::test]
    async fn a_held_call_runs_only_on_an_approval_spent_on_it() {
        let (rt, a, mut out, _c) = setup();
        a.set_cache(cache(vec![]));
        a.rule_approvals.store(true, std::sync::atomic::Ordering::SeqCst);
        let ask = |s: &str| nest_protocol::model::AskId(s.into());
        let cases = [
            (Some(ApprovalOutcome::Approved { ask: ask("ask_ok") }), PermissionDecision::Allow, 0),
            (Some(ApprovalOutcome::Pending { ask: ask("ask_wait") }), PermissionDecision::Deny, 0),
            (
                Some(ApprovalOutcome::Error {
                    error: nest_protocol::model::ErrorBody { code: "stale_epoch".into(), message: "stale".into(), retryable: false },
                }),
                PermissionDecision::Deny,
                0,
            ),
            (None, PermissionDecision::Deny, 1),
        ];
        for (answer, want, escalated) in cases {
            let hook = { let rt = rt.clone(); tokio::spawn(async move { decide(&rt, &web_fetch()).await.output }) };
            let (call, seen) = answer_check(&a, &mut out, answer.clone()).await;
            assert!(call.0.starts_with("cal_"));
            let o = hook.await.unwrap();
            assert_eq!(pre(&o), want, "{answer:?}");
            if let Some(ApprovalOutcome::Pending { .. }) = &answer {
                let Some(HookSpecificOutput::PreToolUse { permission_decision_reason: Some(r), .. }) = &o.hook_specific_output else { panic!() };
                assert!(r.contains("ask_wait"), "{r}");
            }
            assert_eq!(escalations(&mut out, seen), escalated, "{answer:?}");
        }
        // Not checking approvals (no `hello_ack` said so): escalated, never checked.
        a.rule_approvals.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(pre(&decide(&rt, &web_fetch()).await.output), PermissionDecision::Deny);
        let mut seen = Vec::new();
        while let Ok(o) = out.try_recv() {
            assert!(!matches!(o, Outbound::ApprovalCheck { .. }), "checked with an AgentDO that doesn't take checks");
            seen.push(o);
        }
        assert_eq!(escalations(&mut out, seen), 1);
    }

    /// No answer in time: denied, and the waiter is gone, so a late approval is ignored.
    #[tokio::test]
    async fn an_unanswered_check_denies_and_a_late_answer_is_ignored() {
        let rt = Runtime::new(Config { approval_check_timeout: std::time::Duration::from_millis(100), ..Config::default() });
        let (ctx, _c) = mpsc::unbounded_channel();
        let (otx, mut out) = mpsc::unbounded_channel();
        let a = Agent::new(AgentId("agt_h".into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        assert!(rt.register(a.clone(), rt.fence_gen()).is_ok());
        a.set_cache(cache(vec![]));
        a.rule_approvals.store(true, std::sync::atomic::Ordering::SeqCst);
        let o = decide(&rt, &web_fetch()).await.output;
        assert_eq!(pre(&o), PermissionDecision::Deny);
        let mut request = None;
        while let Ok(o) = out.try_recv() {
            match o {
                Outbound::ApprovalCheck { request: r, .. } => request = Some(r),
                // A slow control plane must not bring back the plain question that can't let the call through.
                Outbound::Event(AgentEvent { body: AgentEventBody::Escalation { .. }, .. }) => panic!("a timed-out check escalated"),
                _ => {}
            }
        }
        assert!(a.pending_checks.lock().unwrap().is_empty(), "the timed-out check is forgotten");
        let late = request.expect("a check was sent");
        a.resolve_check(&late, Some(ApprovalOutcome::Approved { ask: nest_protocol::model::AskId("ask_late".into()) }));
        // The late approval let nothing through: the model's retry is checked afresh, and is held.
        let hook = { let rt = rt.clone(); tokio::spawn(async move { decide(&rt, &web_fetch()).await.output }) };
        let fresh = loop {
            let next = tokio::time::timeout(std::time::Duration::from_secs(5), out.recv()).await;
            if let Outbound::ApprovalCheck { request, .. } = next.expect("a fresh check within 5 s").expect("an outbound message") {
                break request;
            }
        };
        assert_ne!(fresh, late);
        a.resolve_check(&fresh, Some(ApprovalOutcome::Pending { ask: nest_protocol::model::AskId("ask_again".into()) }));
        assert_eq!(pre(&hook.await.unwrap()), PermissionDecision::Deny);
    }

    #[test]
    fn only_an_approval_lets_a_held_call_through() {
        let ask = nest_protocol::model::AskId("ask_x".into());
        assert_eq!(held("WebFetch", Ok(ApprovalOutcome::Approved { ask: ask.clone() })).0, PermissionDecision::Allow);
        assert_eq!(held("WebFetch", Ok(ApprovalOutcome::Pending { ask })).0, PermissionDecision::Deny);
        let error = nest_protocol::model::ErrorBody { code: "stale_epoch".into(), message: "m".into(), retryable: false };
        assert_eq!(held("WebFetch", Ok(ApprovalOutcome::Error { error })).0, PermissionDecision::Deny);
        assert_eq!(held("WebFetch", Err(CheckFailed::Timeout)).0, PermissionDecision::Deny);
        assert_eq!(held("WebFetch", Err(CheckFailed::Unsupported)).0, PermissionDecision::Deny);
    }

    #[tokio::test]
    async fn permission_request_maps_behavior() {
        let (rt, a, _o, _c) = setup();
        a.set_cache(cache(vec![]));
        let o = decide(&rt, &req(json!({"hook_event_name": "PermissionRequest", "tool_name": "mcp__nest__Bash", "tool_input": {"command": "ls"}}))).await.output;
        assert!(matches!(
            o.hook_specific_output,
            Some(HookSpecificOutput::PermissionRequest { decision: PermissionRequestDecision::Allow { .. } })
        ));
    }

    /// PreCompact answers with the launch's instructions as plain text (Claude Code reads the hook's
    /// stdout as the compaction's instructions), and with nothing when there are none.
    #[tokio::test]
    async fn pre_compact_prints_the_instructions() {
        let (rt, a, _o, _c) = setup();
        let input = json!({"hook_event_name": "PreCompact", "trigger": "auto", "custom_instructions": null});
        let none = decide(&rt, &req(input.clone())).await;
        assert_eq!((none.output, none.text), (HookOutput::default(), None));
        a.inner.lock().unwrap().compact_instructions = Some("Keep the plan.".into());
        let some = decide(&rt, &req(input)).await;
        assert_eq!((some.output, some.text.as_deref()), (HookOutput::default(), Some("Keep the plan.")));
    }

    #[tokio::test]
    async fn unknown_agent_gets_fallback() {
        let rt = Runtime::new(Config::default());
        let o = decide(&rt, &req(json!({"hook_event_name": "PreToolUse", "tool_name": "x"}))).await.output;
        assert_eq!(pre(&o), PermissionDecision::Deny);
        let o = decide(&rt, &req(json!({"hook_event_name": "Stop"}))).await.output;
        assert_eq!(o, HookOutput::default());
    }

    /// SessionStart follows the reported transcript and adds nothing to the model's context, and
    /// it reads nothing through hands, even for an agent bound to a sandbox: a repo's guidance is
    /// the client's to ask for.
    #[tokio::test]
    async fn session_start_rebases_the_transcript_and_reads_nothing() {
        let rt = Runtime::new(Config::default());
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, mut orx) = mpsc::unbounded_channel();
        let binding = nest_protocol::control::HandsBinding { sandbox: nest_protocol::model::SandboxId("sbx_h".into()), epoch: None };
        let a = Agent::new(AgentId("agt_h".into()), Epoch(1), std::env::temp_dir(), Some(binding), vec![], 0, ctx, otx);
        assert!(rt.register(a.clone(), rt.fence_gen()).is_ok());
        let path = a.config_dir.join("projects/-w/s.jsonl");
        let input = json!({"hook_event_name": "SessionStart", "source": "startup", "transcript_path": path});
        let answer = tokio::time::timeout(std::time::Duration::from_secs(1), decide(&rt, &req(input))).await.expect("answered at once");
        assert_eq!(answer.output, HookOutput::default());
        assert_eq!(a.inner.lock().unwrap().transcript.as_ref(), Some(&path));
        while let Ok(o) = orx.try_recv() {
            assert!(!matches!(o, Outbound::HandsResolve(_) | Outbound::ToolCall { .. }), "SessionStart reached for the network: {o:?}");
        }
    }

    #[test]
    fn transcript_paths_must_stay_in_the_config_dir() {
        let (_rt, a, _o, _c) = setup();
        let base = a.config_dir.join("projects");
        let ok = base.join("-x/u.jsonl");
        assert_eq!(valid_transcript(&a, ok.to_str().unwrap()), Some(ok.clone()));
        assert_eq!(valid_transcript(&a, "/etc/shadow"), None);
        assert_eq!(valid_transcript(&a, base.join("../../etc/x.jsonl").to_str().unwrap()), None);
        assert_eq!(valid_transcript(&a, base.join("-x/u.txt").to_str().unwrap()), None);
        assert_eq!(valid_transcript(&a, "projects/-x/u.jsonl"), None);
    }
}
