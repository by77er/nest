//! The session channel: one WebSocket per active agent to AgentDO.
//!
//! - Reliable messages (`events`, `tool_call`) get per-direction seqs and stay queued until
//!   AgentDO's cumulative `ack`; after a reconnect they're resent past `hello_ack.last_seq`.
//! - Inbound reliable messages are deduplicated by seq and acknowledged cumulatively.
//! - Session bytes go as `segment`s (ordered by offset); `hello_ack.durable_bytes` rewinds.
//! - Events are batched every `batch_interval` (or at 100), consecutive state changes coalesced.
//! - `Close` (the brain exited) flushes the session tail and events, then keeps the channel (and
//!   reconnects) until AgentDO has acked everything and the session bytes are durable, or
//!   [`CLOSE_FLUSH`] passes — so a brain exiting during an AgentDO blip still lands its last turns.
//! - A timed-out platform call is abandoned (`State::abandon`).

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use nest_protocol::control::{AgentToRunner, FileUploadOutcome, HandsOutcome, MAX_FILE_CHUNK_BYTES, RunnerHello, RunnerToAgent, ToolCall};
use nest_protocol::model::{self, AgentEvent, AgentEventBody, SessionId, Seq, error_codes};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::runtime::{Agent, AgentCmd, Outbound, Runtime, Upload};
use crate::tailer::Tailer;

/// Flush an event batch early at this size.
pub const MAX_BATCH: usize = 100;
/// A connection that lasted this long was healthy: the reconnect backoff starts over after it.
pub const HEALTHY: Duration = Duration::from_secs(30);

/// Where an inbound reliable message stands against what this lineage has taken (`last_in`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InSeq {
    /// Taken already: ack again, apply nothing.
    Duplicate,
    /// The next one: take it.
    Next,
    /// A message is missing before it: take nothing, ack nothing, reconnect (the hello asks for
    /// everything past `last_in`, in order).
    Gap { expected: u64 },
}

/// The receiver's rule for one reliable seq. The lineage's first message (nothing taken yet) is
/// the baseline whatever its seq: AgentDO keeps its seq counter across a lineage reset. Pure.
pub fn classify(last_in: u64, seq: u64) -> InSeq {
    if last_in == 0 {
        InSeq::Next
    } else if seq <= last_in {
        InSeq::Duplicate
    } else if seq == last_in + 1 {
        InSeq::Next
    } else {
        InSeq::Gap { expected: last_in + 1 }
    }
}

/// The `seq` of a message this runner can't parse, if it has one: a reliable message of a type
/// (or shape) this release doesn't know. Skipping it would let the next seq's cumulative ack tell
/// AgentDO it was processed.
fn unparsed_seq(text: &str) -> Option<u64> {
    serde_json::from_str::<serde_json::Value>(text).ok()?.get("seq")?.as_u64()
}

/// How long a closing session keeps trying to make everything durable.
pub const CLOSE_FLUSH: Duration = Duration::from_secs(30);

enum Step {
    Reconnect,
    Close,
}

/// Why a connection ended on a protocol error (it reconnects with a growing backoff).
#[derive(Debug)]
struct ProtocolError(String);

impl std::fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ProtocolError {}

pub struct Session {
    pub rt: Arc<Runtime>,
    pub agent: Arc<Agent>,
    pub url: String,
    pub tailer: Tailer,
    pub session: Option<SessionId>,
    /// Signalled once after the first successful `hello_ack`.
    pub opened: Option<oneshot::Sender<()>>,
    /// Random per brain process; lets AgentDO reset the channel lineage after a restart.
    pub instance_id: String,
}

#[derive(Default)]
struct State {
    /// The last seq given to an outbound reliable message.
    last_out: u64,
    unacked: VecDeque<(u64, RunnerToAgent)>,
    last_in: u64,
    batch: Vec<AgentEvent>,
    /// Session bytes AgentDO reported durable.
    durable: u64,
    /// `hands_resolve` requests made while disconnected, sent right after the next `hello_ack`.
    resolves: Vec<model::RequestId>,
    /// `approval_check`s made while disconnected: sent right after the next `hello_ack` if it says
    /// `rule_approvals`, else answered unsupported (the hook escalates instead).
    checks: Vec<RunnerToAgent>,
    /// This connection's `hello_ack` said `rule_approvals`.
    rule_approvals: bool,
    /// This connection's `hello_ack` said `files`: `file_upload` may go out.
    files: bool,
    /// Uploads to send, each with the offset of its next chunk; one chunk per turn of the loop,
    /// so a 25 MiB file never holds up acks and events.
    uploads: VecDeque<(Arc<Upload>, u64)>,
    /// Uploads sent whole, waiting for `file_uploaded`: a reconnect sends them again from 0.
    sent_uploads: Vec<Arc<Upload>>,
    /// Set by `Close`: give up at this instant.
    close_deadline: Option<tokio::time::Instant>,
    /// When the current connection's hello was acked (cleared before each connection).
    opened_at: Option<tokio::time::Instant>,
}

impl State {
    fn closing(&self) -> bool {
        self.close_deadline.is_some()
    }

    fn close_expired(&self) -> bool {
        self.close_deadline.is_some_and(|d| tokio::time::Instant::now() >= d)
    }

    fn close(&mut self) {
        self.close_deadline.get_or_insert(tokio::time::Instant::now() + CLOSE_FLUSH);
    }

    /// A new connection: every upload not answered yet starts over from offset 0, with its `call`
    /// (AgentDO answers a call that already produced a file with that file).
    fn restart_uploads(&mut self) {
        let sent = std::mem::take(&mut self.sent_uploads);
        let mut all: VecDeque<(Arc<Upload>, u64)> = sent.into_iter().map(|u| (u, 0)).collect();
        all.extend(self.uploads.drain(..).map(|(u, _)| (u, 0)));
        self.uploads = all;
    }

    /// Stop sending an upload (answered, or its waiter gone).
    fn forget_upload(&mut self, request: &model::RequestId) {
        self.uploads.retain(|(u, _)| &u.request != request);
        self.sent_uploads.retain(|u| &u.request != request);
    }

    /// The next `file_upload` chunk of the first upload, advancing it; `None` when there is none.
    fn next_chunk(&mut self) -> Option<RunnerToAgent> {
        let (u, offset) = self.uploads.front_mut()?;
        let size = u.data.len() as u64;
        let end = (*offset + MAX_FILE_CHUNK_BYTES as u64).min(size);
        let m = RunnerToAgent::FileUpload {
            request: u.request.clone(),
            call: u.call.clone(),
            name: u.name.clone(),
            size,
            media_type: u.media_type.clone(),
            sha256: u.sha256.clone(),
            offset: *offset,
            data_b64: base64::engine::general_purpose::STANDARD.encode(&u.data[*offset as usize..end as usize]),
            last: end == size,
        };
        if end == size {
            let (u, _) = self.uploads.pop_front().expect("just looked");
            self.sent_uploads.push(u);
        } else {
            *offset = end;
        }
        Some(m)
    }

    /// AgentDO has every reliable message up to `up_to` (an `ack`, or a `hello_ack`'s `last_seq`):
    /// those are never resent; the ones after it are.
    fn acked(&mut self, up_to: u64) {
        self.unacked.retain(|(s, _)| *s > up_to);
    }

    /// Give the next seq to a reliable message and keep it until AgentDO acks it.
    fn queue(&mut self, make: impl FnOnce(Seq) -> RunnerToAgent) -> &RunnerToAgent {
        self.last_out += 1;
        self.unacked.push_back((self.last_out, make(Seq(self.last_out))));
        &self.unacked.back().expect("just pushed").1
    }

    /// Abandon a timed-out platform call, keeping the seq lineage: an unacked copy becomes a
    /// `cancel_call` at its seq (a resend never runs it), and a fresh `cancel_call` covers one
    /// AgentDO already has. AgentDO handles cancels idempotently.
    fn abandon(&mut self, call: &model::CallId) -> RunnerToAgent {
        let reason = "timed out in the runner; the model was told the outcome is unknown".to_string();
        for (seq, m) in self.unacked.iter_mut() {
            if matches!(m, RunnerToAgent::ToolCall(tc) if &tc.call == call) {
                *m = RunnerToAgent::CancelCall { seq: Seq(*seq), call: call.clone(), reason: reason.clone() };
            }
        }
        self.queue(|seq| RunnerToAgent::CancelCall { seq, call: call.clone(), reason }).clone()
    }
}

impl Session {
    pub async fn run(mut self, mut out: mpsc::UnboundedReceiver<Outbound>) {
        let mut st = State::default();
        let mut backoff = Duration::from_millis(100);
        loop {
            st.opened_at = None;
            let r = self.connect_once(&mut st, &mut out).await;
            // The backoff starts over only after a connection that stayed up: a reconnect asked for
            // at once (AgentDO refused what was sent, a frame this release can't read) doesn't
            // turn into a reconnect loop at the first step's 100 ms.
            if st.opened_at.is_some_and(|t| t.elapsed() >= HEALTHY) {
                backoff = Duration::from_millis(100);
            }
            match r {
                Ok(Step::Close) => return,
                Ok(Step::Reconnect) => {}
                // A protocol error was logged where it was found.
                Err(e) if e.downcast_ref::<ProtocolError>().is_some() => {}
                Err(e) => tracing::warn!(agent = %self.agent.id, "session channel: {e:#}"),
            }
            if st.close_expired() {
                tracing::warn!(agent = %self.agent.id, unacked = st.unacked.len(), "giving up flushing the session channel");
                return;
            }
            // Keep absorbing outbound messages while disconnected so nothing is lost.
            let deadline = tokio::time::sleep(backoff);
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    _ = &mut deadline => break,
                    o = out.recv(), if !st.closing() => match o {
                        Some(o) => self.absorb(&mut st, o),
                        None => st.close(),
                    },
                }
            }
            backoff = (backoff * 2).min(Duration::from_secs(5));
        }
    }

    /// Handle an outbound message without a connection.
    fn absorb(&mut self, st: &mut State, o: Outbound) {
        match o {
            Outbound::Event(e) => push_event(&mut st.batch, e),
            Outbound::ToolCall { call, turn, name, arguments } => {
                st.queue(|seq| RunnerToAgent::ToolCall(ToolCall { seq, call, turn, name, arguments }));
            }
            Outbound::AbandonCall(call) => {
                st.abandon(&call);
            }
            Outbound::HandsResolve(req) => st.resolves.push(req),
            Outbound::ApprovalCheck { request, call, tool, input, cache_version } => {
                st.checks.push(RunnerToAgent::ApprovalCheck { request, call, tool, input, cache_version })
            }
            // Whether it can go out is the next `hello_ack`'s to say.
            Outbound::FileUpload(u) => st.uploads.push_back((u, 0)),
            Outbound::ForgetUpload(request) => st.forget_upload(&request),
            Outbound::ToolsListRequest(_) | Outbound::Reconnect => {}
            Outbound::SetTranscript(p) => self.tailer.set_path(p),
            Outbound::SetSession(s) => self.session = Some(s),
            Outbound::Close => st.close(),
        }
    }

    /// Everything sent is acked and the session tail is durable.
    fn drained(&self, st: &State) -> bool {
        st.batch.is_empty() && st.unacked.is_empty() && st.durable >= self.tailer.sent()
    }

    async fn connect_once(&mut self, st: &mut State, out: &mut mpsc::UnboundedReceiver<Outbound>) -> anyhow::Result<Step> {
        let token = {
            let mut rx = self.rt.host_token.subscribe();
            loop {
                if let Some(t) = rx.borrow().clone() {
                    break t;
                }
                if st.close_expired() {
                    return Ok(Step::Close);
                }
                tokio::select! {
                    r = rx.changed() => r?,
                    o = out.recv(), if !st.closing() => match o {
                        Some(o) => self.absorb(st, o),
                        None => st.close(),
                    },
                    _ = tokio::time::sleep(Duration::from_millis(500)), if st.closing() => {}
                }
            }
        };
        let mut req = self.url.as_str().into_client_request()?;
        req.headers_mut().insert("Authorization", format!("Bearer {}", token.0).parse()?);
        let (ws, _) = tokio_tungstenite::connect_async(req).await?;
        let (mut tx, mut rx) = ws.split();

        let hello = RunnerToAgent::Hello(RunnerHello {
            protocol_version: model::PROTOCOL_VERSION,
            agent: self.agent.id.clone(),
            host: self.rt.host(),
            instance_id: self.instance_id.clone(),
            epoch: self.agent.epoch,
            session: self.session.clone(),
            local_bytes: self.tailer.local_bytes(),
            last_seq: (st.last_in > 0).then_some(Seq(st.last_in)),
            tools_changed: true,
            // Inbox files are put in the sandbox (or a line says why not), and `publish_file` is
            // offered once a `hello_ack` says `files`.
            files: true,
            // A `compact` turn runs in a process of its own with slash commands on (`brain`).
            compact: true,
        });
        tx.send(text(&hello)?).await?;
        let ack = loop {
            match rx.next().await {
                Some(Ok(Message::Text(t))) => break serde_json::from_str::<AgentToRunner>(&t)?,
                Some(Ok(Message::Close(_))) | None => anyhow::bail!("closed before hello_ack"),
                Some(Ok(_)) => continue,
                Some(Err(e)) => return Err(e.into()),
            }
        };
        let (durable, peer_last, rule_approvals, files) = match ack {
            AgentToRunner::HelloAck { durable_bytes, last_seq, rule_approvals, files, .. } => (durable_bytes, last_seq.map(|s| s.0).unwrap_or(0), rule_approvals, files),
            AgentToRunner::Error { error } => {
                if error.code == error_codes::STALE_EPOCH {
                    self.agent.command(AgentCmd::StaleEpoch);
                }
                anyhow::bail!("session hello rejected: {} {}", error.code, error.message)
            }
            other => anyhow::bail!("expected hello_ack, got {other:?}"),
        };
        self.tailer.rewind(durable);
        st.durable = durable;
        st.acked(peer_last);
        for (_, m) in &st.unacked {
            tx.send(text(m)?).await?;
        }
        for request in std::mem::take(&mut st.resolves) {
            tx.send(text(&RunnerToAgent::HandsResolve { request })?).await?;
        }
        st.rule_approvals = rule_approvals;
        self.agent.rule_approvals.store(rule_approvals, std::sync::atomic::Ordering::SeqCst);
        for check in std::mem::take(&mut st.checks) {
            self.send_check(st, &mut tx, check).await?;
        }
        st.files = files;
        self.agent.set_files_accepted(files);
        st.restart_uploads();
        if !files {
            // An AgentDO that doesn't take files (a rollback): never sent, or it would refuse the
            // message as invalid and the runner would reconnect.
            for (u, _) in std::mem::take(&mut st.uploads) {
                self.agent.resolve_upload(&u.request, no_files());
            }
        }
        if let Some(o) = self.opened.take() {
            let _ = o.send(());
        }
        st.opened_at = Some(tokio::time::Instant::now());

        if st.closing() {
            self.flush_tail(&mut tx).await?;
            self.flush_events(st, &mut tx).await?;
        }

        let mut batch_tick = tokio::time::interval(self.rt.cfg.batch_interval);
        let mut tail_tick = tokio::time::interval(self.rt.cfg.tail_interval);
        loop {
            if st.closing() && (self.drained(st) || st.close_expired()) {
                let _ = tx.close().await;
                return Ok(Step::Close);
            }
            tokio::select! {
                m = rx.next() => match m {
                    Some(Ok(Message::Text(t))) => {
                        let msg: AgentToRunner = match serde_json::from_str(&t) {
                            Ok(m) => m,
                            Err(e) => match unparsed_seq(&t) {
                                // A reliable message this release can't read is never skipped: the
                                // next one's cumulative ack would say it was processed.
                                Some(seq) if seq > st.last_in => return Err(self.protocol_error(format!("can't read AgentDO's message {seq}: {e}")).into()),
                                Some(_) => continue, // one taken already
                                None => { tracing::warn!(agent = %self.agent.id, "skipping an AgentToRunner it can't read (no seq): {e}"); continue; }
                            },
                        };
                        match self.inbound(st, msg) {
                            Ok(Some(reply)) => tx.send(text(&reply)?).await?,
                            Ok(None) => {}
                            Err(e) => return Err(e.into()),
                        }
                    }
                    Some(Ok(Message::Ping(p))) => tx.send(Message::Pong(p)).await?,
                    Some(Ok(Message::Close(_))) | None => anyhow::bail!("session channel closed by peer"),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(e.into()),
                },
                o = out.recv(), if !st.closing() => {
                    let Some(o) = o else {
                        st.close();
                        continue;
                    };
                    match o {
                        Outbound::Event(e) => {
                            push_event(&mut st.batch, e);
                            if st.batch.len() >= MAX_BATCH {
                                self.flush_events(st, &mut tx).await?;
                            }
                        }
                        Outbound::ToolCall { call, turn, name, arguments } => {
                            send_reliable(st, &mut tx, |seq| RunnerToAgent::ToolCall(ToolCall { seq, call, turn, name, arguments })).await?;
                        }
                        Outbound::AbandonCall(call) => {
                            let m = st.abandon(&call);
                            tx.send(text(&m)?).await?;
                        }
                        Outbound::ToolsListRequest(request) => tx.send(text(&RunnerToAgent::ToolsListRequest { request })?).await?,
                        Outbound::HandsResolve(request) => tx.send(text(&RunnerToAgent::HandsResolve { request })?).await?,
                        Outbound::ApprovalCheck { request, call, tool, input, cache_version } => {
                            self.send_check(st, &mut tx, RunnerToAgent::ApprovalCheck { request, call, tool, input, cache_version }).await?;
                        }
                        Outbound::FileUpload(u) if st.files => st.uploads.push_back((u, 0)),
                        Outbound::FileUpload(u) => self.agent.resolve_upload(&u.request, no_files()),
                        Outbound::ForgetUpload(request) => st.forget_upload(&request),
                        Outbound::SetTranscript(p) => self.tailer.set_path(p),
                        Outbound::SetSession(s) => self.session = Some(s),
                        Outbound::Reconnect => {
                            let _ = tx.close().await;
                            return Ok(Step::Reconnect);
                        }
                        Outbound::Close => {
                            st.close();
                            self.flush_tail(&mut tx).await?;
                            self.flush_events(st, &mut tx).await?;
                        }
                    }
                }
                _ = std::future::ready(()), if st.files && !st.uploads.is_empty() => {
                    let waited = st.uploads.front().is_some_and(|(u, _)| self.agent.awaits_upload(&u.request));
                    if !waited {
                        let request = st.uploads.front().map(|(u, _)| u.request.clone()).expect("not empty");
                        st.forget_upload(&request);
                    } else if let Some(chunk) = st.next_chunk() {
                        tx.send(text(&chunk)?).await?;
                    }
                }
                _ = batch_tick.tick() => self.flush_events(st, &mut tx).await?,
                _ = tail_tick.tick() => self.flush_tail(&mut tx).await?,
            }
        }
    }

    /// Send an `approval_check` whose hook still waits, on a connection whose AgentDO takes them; on
    /// one that doesn't (a previous release's), answer it unsupported instead, so the hook escalates the call: that
    /// AgentDO would refuse the message as invalid and the runner would reconnect.
    async fn send_check<S>(&self, st: &State, tx: &mut S, check: RunnerToAgent) -> anyhow::Result<()>
    where
        S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
    {
        let RunnerToAgent::ApprovalCheck { request, .. } = &check else { return Ok(()) };
        // Its hook gave up (a check queued across a reconnect that outlasted the wait): never sent,
        // or AgentDO would spend an approval, or hold an ask, for a call already denied.
        if !self.agent.pending_checks.lock().unwrap().contains_key(request) {
            return Ok(());
        }
        if st.rule_approvals {
            tx.send(text(&check)?).await?;
        } else {
            self.agent.resolve_check(request, None);
        }
        Ok(())
    }

    /// A protocol error on the session channel: logged, and reported to nestd (the channel can't go
    /// on past it, so the brain is stuck until it is fixed: an upgrade, AgentDO quarantining it).
    fn protocol_error(&self, message: String) -> ProtocolError {
        tracing::error!(agent = %self.agent.id, "session channel: {message}; reconnecting");
        self.report(message.clone());
        ProtocolError(message)
    }

    /// Tell nestd the session channel can't go on as it is (it logs it beside the brain's events).
    fn report(&self, message: String) {
        self.rt.report_for(
            &self.agent,
            nest_protocol::host::runner::RunnerEvent::Error {
                agent: Some(self.agent.id.clone()),
                error: model::ErrorBody { code: error_codes::INVALID_MESSAGE.into(), message: format!("session channel: {message}"), retryable: true },
            },
        );
    }

    /// Handle one inbound message; returns an immediate reply (acks), or a protocol error (a gap)
    /// that ends the connection.
    fn inbound(&mut self, st: &mut State, msg: AgentToRunner) -> Result<Option<RunnerToAgent>, ProtocolError> {
        let reliable_seq = match &msg {
            AgentToRunner::RunTurn { seq, .. }
            | AgentToRunner::Inbox { seq, .. }
            | AgentToRunner::Interrupt { seq, .. }
            | AgentToRunner::CacheUpdate { seq, .. }
            | AgentToRunner::ToolResult { seq, .. } => Some(seq.0),
            _ => None,
        };
        if let Some(seq) = reliable_seq {
            match classify(st.last_in, seq) {
                InSeq::Duplicate => return Ok(Some(RunnerToAgent::Ack { up_to: Seq(st.last_in) })),
                InSeq::Gap { expected } => return Err(self.protocol_error(format!("message {seq} arrived, {expected} expected"))),
                InSeq::Next => st.last_in = seq,
            }
        }
        let a = &self.agent;
        match msg {
            AgentToRunner::RunTurn { turn, input, .. } => a.command(AgentCmd::RunTurn { turn, input }),
            AgentToRunner::Inbox { message, .. } => {
                // Its files start on their way into the sandbox now, so a hook finds them there.
                crate::files::prefetch_inbox(a, &self.rt.cfg);
                a.command(AgentCmd::Inbox(message))
            }
            AgentToRunner::Interrupt { turn, .. } => a.command(AgentCmd::Interrupt { turn }),
            AgentToRunner::CacheUpdate { cache, .. } => {
                a.set_cache(cache);
                crate::files::prefetch_inbox(a, &self.rt.cfg);
            }
            AgentToRunner::ToolResult { call, outcome, .. } => a.resolve_call(&call, outcome),
            AgentToRunner::ToolsList { request, tools } => a.resolve_tools(&request, tools),
            AgentToRunner::ToolsChanged {} => a.tools_changed(),
            // Only `outcome`: every AgentDO since #30 sends it (the other fields are the previous
            // release's shape).
            AgentToRunner::HandsResolved { request, outcome, .. } => {
                let outcome = outcome.map(|o| *o).unwrap_or_else(|| HandsOutcome::Error {
                    error: model::ErrorBody { code: error_codes::INVALID_MESSAGE.into(), message: "hands_resolved carried no outcome".into(), retryable: false },
                    retry_after_ms: None,
                });
                a.resolve_hands(&request, outcome);
            }
            AgentToRunner::ApprovalChecked { request, outcome } => a.resolve_check(&request, Some(outcome)),
            AgentToRunner::FileUploaded { request, outcome } => {
                st.forget_upload(&request);
                a.resolve_upload(&request, outcome);
            }
            AgentToRunner::Ack { up_to } => st.acked(up_to.0),
            AgentToRunner::SegmentAck { durable_bytes, .. } => {
                st.durable = st.durable.max(durable_bytes);
                self.tailer.confirm();
            }
            AgentToRunner::HelloAck { .. } => {}
            AgentToRunner::Error { error } => {
                tracing::warn!(agent = %a.id, code = %error.code, "AgentDO error: {}", error.message);
                if error.code == error_codes::STALE_EPOCH {
                    a.command(AgentCmd::StaleEpoch);
                } else if error.code == error_codes::INVALID_MESSAGE {
                    // AgentDO refused what was sent; reconnecting resends it, so this repeats until
                    // either side changes: reported to nestd (logged just above), and paced by the
                    // reconnect backoff.
                    self.report(format!("AgentDO refused a message: {}", error.message));
                    a.send_out(Outbound::Reconnect);
                }
            }
        }
        Ok(reliable_seq.map(|_| RunnerToAgent::Ack { up_to: Seq(st.last_in) }))
    }

    async fn flush_events<S>(&mut self, st: &mut State, tx: &mut S) -> anyhow::Result<()>
    where
        S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
    {
        if st.batch.is_empty() {
            return Ok(());
        }
        let events = std::mem::take(&mut st.batch);
        send_reliable(st, tx, |seq| RunnerToAgent::Events { seq, events }).await
    }

    async fn flush_tail<S>(&mut self, tx: &mut S) -> anyhow::Result<()>
    where
        S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
    {
        let Some(session) = self.session.clone() else { return Ok(()) };
        let chunks = match self.tailer.poll() {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!(agent = %self.agent.id, "tail {}: {e}", self.tailer.path().display());
                return Ok(());
            }
        };
        for c in chunks {
            let m = RunnerToAgent::Segment {
                session: session.clone(),
                offset: c.offset,
                base: c.base,
                total_bytes: c.total,
                data_b64: base64::engine::general_purpose::STANDARD.encode(&c.data),
            };
            tx.send(text(&m)?).await?;
        }
        Ok(())
    }
}

/// Queue, then send: a send that fails (the usual way a broken socket shows) leaves the message
/// queued, so the next connection resends it under the same seq and AgentDO never sees a gap.
async fn send_reliable<S>(st: &mut State, tx: &mut S, make: impl FnOnce(Seq) -> RunnerToAgent) -> anyhow::Result<()>
where
    S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    let frame = text(st.queue(make))?;
    tx.send(frame).await?;
    Ok(())
}

/// Append, coalescing consecutive state changes (only the latest state matters).
fn push_event(batch: &mut Vec<AgentEvent>, e: AgentEvent) {
    if matches!(e.body, AgentEventBody::StateChanged { .. })
        && let Some(last) = batch.last_mut()
        && matches!(last.body, AgentEventBody::StateChanged { .. })
        && last.turn == e.turn
    {
        *last = e;
        return;
    }
    batch.push(e);
}

/// The session's answer for an AgentDO that doesn't take `file_upload`.
fn no_files() -> FileUploadOutcome {
    FileUploadOutcome::Error {
        error: model::ErrorBody { code: error_codes::NOT_IMPLEMENTED.into(), message: "nest's control plane doesn't accept files from this agent now".into(), retryable: true },
    }
}

fn text<T: serde::Serialize>(m: &T) -> anyhow::Result<Message> {
    Ok(Message::Text(serde_json::to_string(m)?.into()))
}

/// Start the session task for an agent.
pub fn spawn(
    rt: Arc<Runtime>,
    agent: Arc<Agent>,
    url: String,
    transcript: PathBuf,
    session: Option<SessionId>,
    out: mpsc::UnboundedReceiver<Outbound>,
) -> oneshot::Receiver<()> {
    let (tx, rx) = oneshot::channel();
    let tailer = Tailer::new(transcript, agent.secrets.clone());
    let s = Session { rt, agent, url, tailer, session, opened: Some(tx), instance_id: format!("rin_{}", uuid::Uuid::new_v4().simple()) };
    tokio::spawn(s.run(out));
    rx
}

#[cfg(test)]
mod tests {
    use super::*;
    use nest_protocol::model::{AgentId, AgentState, Epoch};

    fn ev(seq: u64, body: AgentEventBody) -> AgentEvent {
        AgentEvent { agent: AgentId("agt_a".into()), epoch: Epoch(1), seq: Seq(seq), ts_ms: 0, turn: None, body }
    }

    #[test]
    fn coalesces_consecutive_state_changes() {
        let mut b = Vec::new();
        push_event(&mut b, ev(1, AgentEventBody::StateChanged { state: AgentState::Working, detail: None }));
        push_event(&mut b, ev(2, AgentEventBody::StateChanged { state: AgentState::Compacting, detail: None }));
        push_event(&mut b, ev(3, AgentEventBody::AssistantText { text: "x".into() }));
        push_event(&mut b, ev(4, AgentEventBody::StateChanged { state: AgentState::Idle, detail: None }));
        assert_eq!(b.iter().map(|e| e.seq.0).collect::<Vec<_>>(), [2, 3, 4]);
    }

    /// A sink whose every send fails, as a broken socket's does.
    struct BrokenSink;

    impl futures_util::Sink<Message> for BrokenSink {
        type Error = tokio_tungstenite::tungstenite::Error;
        fn poll_ready(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn start_send(self: std::pin::Pin<&mut Self>, _: Message) -> Result<(), Self::Error> {
            Err(tokio_tungstenite::tungstenite::Error::ConnectionClosed)
        }
        fn poll_flush(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn poll_close(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
    }

    /// R1: a batch whose send fails stays queued under its seq, so the next connection resends it
    /// and AgentDO sees no gap. Before, the seq was spent and the batch dropped: AgentDO answered
    /// every later batch with a gap, and the channel stayed wedged for the brain's life.
    #[tokio::test]
    async fn a_batch_whose_send_fails_is_resent_under_its_seq() {
        let rt = Runtime::new(crate::config::Config::default());
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, _orx) = mpsc::unbounded_channel();
        let agent = Agent::new(AgentId("agt_s".into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        let mut session = Session {
            rt,
            agent,
            url: String::new(),
            tailer: Tailer::new(std::env::temp_dir().join("nest-r1-none.jsonl"), vec![]),
            session: None,
            opened: None,
            instance_id: "rin_t".into(),
        };
        let mut st = State { batch: vec![ev(1, AgentEventBody::AssistantText { text: "x".into() })], ..State::default() };
        assert!(session.flush_events(&mut st, &mut BrokenSink).await.is_err());
        st.batch.push(ev(2, AgentEventBody::AssistantText { text: "y".into() }));
        assert!(session.flush_events(&mut st, &mut BrokenSink).await.is_err());
        let kept: Vec<(u64, usize)> = st
            .unacked
            .iter()
            .map(|(seq, m)| match m {
                RunnerToAgent::Events { seq: s, events } => {
                    assert_eq!(s.0, *seq);
                    (*seq, events.len())
                }
                m => panic!("{m:?}"),
            })
            .collect();
        assert_eq!(kept, [(1, 1), (2, 1)], "both batches wait for the next connection, seqs 1 and 2");
    }

    /// An ack covers its own seq: the acked message is never resent (nor waited for by a close's
    /// flush), the next one is.
    #[test]
    fn an_ack_covers_up_to_its_seq() {
        let ev = |seq| (seq, RunnerToAgent::Events { seq: Seq(seq), events: vec![] });
        let mut st = State { last_out: 3, unacked: VecDeque::from([ev(1), ev(2), ev(3)]), ..State::default() };
        st.acked(2);
        assert_eq!(st.unacked.iter().map(|(s, _)| *s).collect::<Vec<_>>(), [3]);
        st.acked(3);
        assert!(st.unacked.is_empty(), "everything acked: a close's flush is done");
    }

    #[test]
    fn abandoning_a_call_keeps_the_seq_lineage_contiguous() {
        let call = model::CallId("cal_t1-1".into());
        let tc = |seq| RunnerToAgent::ToolCall(ToolCall { seq: Seq(seq), call: call.clone(), turn: None, name: "notify".into(), arguments: serde_json::json!({}) });
        let mut st = State { last_out: 2, unacked: VecDeque::from([(1, tc(1)), (2, tc(2))]), ..State::default() };
        st.unacked[1].1 = RunnerToAgent::Events { seq: Seq(2), events: vec![] };
        let fresh = st.abandon(&call);
        // The unacked copy became a cancel at the same seq; a fresh cancel follows at the next seq.
        assert!(matches!(&st.unacked[0].1, RunnerToAgent::CancelCall { seq: Seq(1), call: c, .. } if c == &call));
        assert!(matches!(&fresh, RunnerToAgent::CancelCall { seq: Seq(3), .. }));
        let seqs: Vec<u64> = st.unacked.iter().map(|(s, _)| *s).collect();
        assert_eq!(seqs, vec![1, 2, 3]);
        assert_eq!(st.last_out, 3);
        assert!(!st.unacked.iter().any(|(_, m)| matches!(m, RunnerToAgent::ToolCall(_))));
    }
}

#[cfg(test)]
mod resolve_tests {
    use super::*;
    use crate::config::Config;
    use nest_protocol::control::HandsOutcome;
    use nest_protocol::control::HandsBinding;
    use nest_protocol::gateway::{GuestInfo, HandsTarget};
    use nest_protocol::model::{AgentId, Epoch, SandboxId, Secret};
    use tokio::net::TcpListener;

    /// A `hands_resolve` made while the session channel is still down (no host token yet) is
    /// queued and sent after `hello_ack`, and its answer reaches the waiter.
    #[tokio::test]
    async fn a_resolve_made_while_disconnected_is_sent_after_hello_ack() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/v1/agents/agt_q/session", listener.local_addr().unwrap());
        let target = HandsTarget {
            url: "ws://127.0.0.1:1".into(),
            sandbox: Some(SandboxId("sbx_q".into())),
            epoch: Some(Epoch(3)),
            binding: Secret("nbd_x.y".into()),
            guest: GuestInfo { protocol_version: 1, capabilities: vec![] },
            edge: None,
        };
        let t2 = target.clone();
        // AgentDO: hello → hello_ack, then answers the one hands_resolve it receives.
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let (mut wtx, mut wrx) = ws.split();
            let mut saw_resolve = false;
            while let Some(Ok(m)) = wrx.next().await {
                let Message::Text(t) = m else { continue };
                match serde_json::from_str::<RunnerToAgent>(&t).unwrap() {
                    RunnerToAgent::Hello(_) => {
                        let ack = AgentToRunner::HelloAck { protocol_version: 1, durable_bytes: 0, last_seq: None, rule_approvals: false, files: false };
                        wtx.send(Message::Text(serde_json::to_string(&ack).unwrap().into())).await.unwrap();
                    }
                    RunnerToAgent::HandsResolve { request } => {
                        saw_resolve = true;
                        let outcome = Some(Box::new(HandsOutcome::Ok { hands: t2.clone() }));
                        let m = AgentToRunner::HandsResolved { request, outcome, hands: None, error: None, retry_after_ms: None };
                        wtx.send(Message::Text(serde_json::to_string(&m).unwrap().into())).await.unwrap();
                        break;
                    }
                    _ => {}
                }
            }
            saw_resolve
        });
        let rt = Runtime::new(Config { batch_interval: Duration::from_millis(50), tail_interval: Duration::from_millis(50), ..Config::default() });
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, orx) = mpsc::unbounded_channel();
        let agent = Agent::new(
            AgentId("agt_q".into()),
            Epoch(3),
            std::env::temp_dir(),
            Some(HandsBinding { sandbox: SandboxId("sbx_q".into()), epoch: None }),
            vec![],
            0,
            ctx,
            otx,
        );
        let transcript = std::env::temp_dir().join(format!("nest-session-test-{}.jsonl", uuid::Uuid::new_v4().simple()));
        let _opened = spawn(rt.clone(), agent.clone(), url, transcript, None, orx);
        // Nothing is connected yet: there is no host token. The request waits in the channel.
        let waiter = {
            let a = agent.clone();
            tokio::spawn(async move { a.resolve_hands_target(Duration::from_secs(10)).await })
        };
        tokio::time::sleep(Duration::from_millis(200)).await;
        rt.host_token.send_replace(Some(Secret("tok".into())));
        match waiter.await.unwrap() {
            Ok(HandsOutcome::Ok { hands: t }) => assert_eq!(t, target),
            other => panic!("{other:?}"),
        }
        assert!(server.await.unwrap(), "AgentDO received the queued hands_resolve");
    }
    /// An `approval_check` made while the channel is down waits for the next `hello_ack`: sent if it
    /// says `rule_approvals` (and AgentDO's answer reaches the hook), answered unsupported and never
    /// sent if it doesn't (an AgentDO of the previous release would refuse it as invalid), and never
    /// sent once its hook has given up.
    #[tokio::test]
    async fn a_check_made_while_disconnected_goes_only_to_an_agentdo_that_takes_checks() {
        use nest_protocol::control::ApprovalOutcome;
        use nest_protocol::model::AskId;
        for (takes_checks, wait) in [(true, Duration::from_secs(10)), (false, Duration::from_secs(10)), (true, Duration::from_millis(50))] {
            let gave_up = wait < Duration::from_secs(1);
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}/v1/agents/agt_c/session", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (tcp, _) = listener.accept().await.unwrap();
                let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let (mut wtx, mut wrx) = ws.split();
                let mut checks = Vec::new();
                let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                loop {
                    let m = tokio::select! {
                        m = wrx.next() => m,
                        _ = tokio::time::sleep_until(deadline) => break,
                    };
                    let Some(Ok(Message::Text(t))) = m else { break };
                    match serde_json::from_str::<RunnerToAgent>(&t).unwrap() {
                        RunnerToAgent::Hello(_) => {
                            let ack = AgentToRunner::HelloAck { protocol_version: 1, durable_bytes: 0, last_seq: None, rule_approvals: takes_checks, files: false };
                            wtx.send(Message::Text(serde_json::to_string(&ack).unwrap().into())).await.unwrap();
                        }
                        RunnerToAgent::ApprovalCheck { request, call, tool, .. } => {
                            checks.push((call.0, tool));
                            let m = AgentToRunner::ApprovalChecked { request, outcome: ApprovalOutcome::Approved { ask: AskId("ask_c".into()) } };
                            wtx.send(Message::Text(serde_json::to_string(&m).unwrap().into())).await.unwrap();
                        }
                        _ => {}
                    }
                }
                checks
            });
            let rt = Runtime::new(Config { batch_interval: Duration::from_millis(50), tail_interval: Duration::from_millis(50), ..Config::default() });
            let (ctx, _crx) = mpsc::unbounded_channel();
            let (otx, orx) = mpsc::unbounded_channel();
            let agent = Agent::new(AgentId("agt_c".into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
            let transcript = std::env::temp_dir().join(format!("nest-session-test-{}.jsonl", uuid::Uuid::new_v4().simple()));
            let _opened = spawn(rt.clone(), agent.clone(), url, transcript, None, orx);
            let waiter = {
                let a = agent.clone();
                tokio::spawn(async move {
                    a.check_approval(model::CallId("cal_c-1".into()), "WebFetch", serde_json::json!({}), 1, wait).await
                })
            };
            tokio::time::sleep(Duration::from_millis(200)).await;
            rt.host_token.send_replace(Some(Secret("tok".into())));
            let got = waiter.await.unwrap();
            let checks = server.await.unwrap();
            assert_eq!(agent.checks_approvals(), takes_checks);
            if gave_up {
                // Its hook gave up before the connection came: never sent, so nothing is spent on a call already denied.
                assert_eq!(got, Err(crate::runtime::CheckFailed::Timeout));
                assert!(checks.is_empty(), "a check whose hook gave up was sent: {checks:?}");
            } else if takes_checks {
                assert_eq!(got, Ok(ApprovalOutcome::Approved { ask: AskId("ask_c".into()) }));
                assert_eq!(checks, [("cal_c-1".to_string(), "WebFetch".to_string())]);
            } else {
                assert_eq!(got, Err(crate::runtime::CheckFailed::Unsupported));
                assert!(checks.is_empty(), "sent to an AgentDO that doesn't take checks: {checks:?}");
            }
        }
    }

    /// The hello says the runner acts on `tools_changed`, and AgentDO's `tools_changed` reaches
    /// the agent's watchers (each `nest mcp` connection), so Claude Code is told to list again.
    #[tokio::test]
    async fn tools_changed_from_agentdo_reaches_the_mcp_bridge_watchers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/v1/agents/agt_tc/session", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let (mut wtx, mut wrx) = ws.split();
            while let Some(Ok(m)) = wrx.next().await {
                let Message::Text(t) = m else { continue };
                if let RunnerToAgent::Hello(h) = serde_json::from_str::<RunnerToAgent>(&t).unwrap() {
                    for m in [AgentToRunner::HelloAck { protocol_version: 1, durable_bytes: 0, last_seq: None, rule_approvals: false, files: false }, AgentToRunner::ToolsChanged {}] {
                        wtx.send(Message::Text(serde_json::to_string(&m).unwrap().into())).await.unwrap();
                    }
                    // Keep the connection open until the runner side has seen it.
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    return h.tools_changed;
                }
            }
            false
        });
        let rt = Runtime::new(Config { batch_interval: Duration::from_millis(50), tail_interval: Duration::from_millis(50), ..Config::default() });
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, orx) = mpsc::unbounded_channel();
        let agent = Agent::new(AgentId("agt_tc".into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        let mut watch = agent.watch_tools();
        let transcript = std::env::temp_dir().join(format!("nest-session-test-{}.jsonl", uuid::Uuid::new_v4().simple()));
        let _opened = spawn(rt.clone(), agent.clone(), url, transcript, None, orx);
        rt.host_token.send_replace(Some(Secret("tok".into())));
        tokio::time::timeout(Duration::from_secs(5), watch.changed()).await.expect("tools_changed reached the watcher").unwrap();
        assert!(server.await.unwrap(), "the hello advertised tools_changed");
    }
    /// A `file_upload` chunk as the fake AgentDO saw it: (request, call, offset, decoded length, last).
    type Chunk = (String, String, u64, usize, bool);

    /// One `hello_ack` per connection, in order (`files` each), and what the fake AgentDO saw.
    struct UploadAgentDo {
        /// Per connection: the hello's `files`, and each `file_upload` chunk.
        conns: Vec<(bool, Vec<Chunk>)>,
        bytes: Vec<u8>,
    }

    /// A fake AgentDO taking connections in turn with `acks[i]` as the `hello_ack.files` of the
    /// i-th. With `drop_first`, it closes the first connection after the first chunk; on the last
    /// connection it answers the upload's last chunk with `fil_up`.
    async fn upload_agentdo(listener: TcpListener, acks: Vec<bool>, drop_first: bool) -> UploadAgentDo {
        let mut out = UploadAgentDo { conns: Vec::new(), bytes: Vec::new() };
        let n = acks.len();
        for (i, files) in acks.into_iter().enumerate() {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let (mut wtx, mut wrx) = ws.split();
            let (mut hello_files, mut chunks) = (false, Vec::new());
            let deadline = tokio::time::Instant::now() + Duration::from_secs(if i + 1 == n { 10 } else { 3 });
            loop {
                let m = tokio::select! {
                    m = wrx.next() => m,
                    _ = tokio::time::sleep_until(deadline) => break,
                };
                let Some(Ok(Message::Text(t))) = m else { break };
                match serde_json::from_str::<RunnerToAgent>(&t).unwrap() {
                    RunnerToAgent::Hello(h) => {
                        hello_files = h.files;
                        let ack = AgentToRunner::HelloAck { protocol_version: 1, durable_bytes: 0, last_seq: None, rule_approvals: false, files };
                        wtx.send(Message::Text(serde_json::to_string(&ack).unwrap().into())).await.unwrap();
                    }
                    RunnerToAgent::FileUpload { request, call, name, size, sha256, offset, data_b64, last, .. } => {
                        let data = base64::engine::general_purpose::STANDARD.decode(data_b64).unwrap();
                        chunks.push((request.0.clone(), call.0.clone(), offset, data.len(), last));
                        if offset == 0 {
                            out.bytes.clear();
                        }
                        out.bytes.extend_from_slice(&data);
                        if drop_first && i == 0 {
                            break;
                        }
                        if last && i + 1 == n {
                            let file = nest_protocol::control::FileRef { id: model::FileId("fil_up".into()), name, size, media_type: None, sha256 };
                            let m = AgentToRunner::FileUploaded { request, outcome: FileUploadOutcome::Ok { file } };
                            wtx.send(Message::Text(serde_json::to_string(&m).unwrap().into())).await.unwrap();
                        }
                    }
                    _ => {}
                }
            }
            out.conns.push((hello_files, chunks));
        }
        out
    }

    fn upload_session(agent_id: &str, url: String) -> (Arc<Runtime>, Arc<Agent>) {
        let rt = Runtime::new(Config { batch_interval: Duration::from_millis(50), tail_interval: Duration::from_millis(50), ..Config::default() });
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, orx) = mpsc::unbounded_channel();
        let agent = Agent::new(AgentId(agent_id.into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        let transcript = std::env::temp_dir().join(format!("nest-session-test-{}.jsonl", uuid::Uuid::new_v4().simple()));
        let _opened = spawn(rt.clone(), agent.clone(), url, transcript, None, orx);
        (rt, agent)
    }

    fn upload(data: Vec<u8>) -> Upload {
        Upload {
            request: model::RequestId(format!("req_{}", uuid::Uuid::new_v4().simple())),
            call: model::CallId("cal_pubt".into()),
            name: "r.bin".into(),
            media_type: None,
            sha256: nest_hands_client::sha256_hex(&data),
            data,
        }
    }

    /// The hello says `files`; a file goes out in chunks of at most 1 MiB, in order from 0, `last`
    /// on the final one only; and AgentDO's `file_uploaded` reaches the waiter. A connection lost
    /// mid-upload restarts it from offset 0 on the next, with the same call and request.
    #[tokio::test]
    async fn an_upload_goes_in_chunks_and_restarts_from_zero_after_a_reconnect() {
        let data: Vec<u8> = (0..(5usize << 19) + 3).map(|i| (i % 253) as u8).collect();
        for drop_first in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}/v1/agents/agt_up/session", listener.local_addr().unwrap());
            let acks = if drop_first { vec![true, true] } else { vec![true] };
            let server = tokio::spawn(upload_agentdo(listener, acks, drop_first));
            let (rt, agent) = upload_session("agt_up", url);
            let mut tools = agent.watch_tools();
            rt.host_token.send_replace(Some(Secret("tok".into())));
            tokio::time::timeout(Duration::from_secs(5), tools.changed()).await.expect("files accepted: the tools changed").unwrap();
            assert!(agent.accepts_files());
            let u = upload(data.clone());
            let request = u.request.0.clone();
            let got = agent.upload_file(Arc::new(u), Duration::from_secs(20)).await;
            assert!(matches!(&got, Ok(FileUploadOutcome::Ok { file }) if file.id.0 == "fil_up"), "{got:?}");
            let seen = server.await.unwrap();
            assert!(seen.conns.iter().all(|(files, _)| *files), "every hello says files");
            let last = &seen.conns.last().unwrap().1;
            let offsets: Vec<(u64, usize, bool)> = last.iter().map(|c| (c.2, c.3, c.4)).collect();
            assert_eq!(offsets, [(0, 1 << 20, false), (1 << 20, 1 << 20, false), (2 << 20, (1 << 19) + 3, true)], "drop_first {drop_first}");
            assert_eq!(seen.bytes, data, "the bytes AgentDO put together");
            if drop_first {
                let first = &seen.conns[0].1;
                assert_eq!(first.len(), 1, "the first connection got one chunk before it dropped");
                assert!(last.iter().chain(first).all(|c| c.0 == request && c.1 == "cal_pubt"), "the same request and call: {seen:?}", seen = seen.conns);
            }
        }
    }

    /// An AgentDO that doesn't take files (`hello_ack` without it, a rollback): `publish_file` isn't
    /// offered, and an upload made anyway is answered at once and never sent.
    #[tokio::test]
    async fn an_agentdo_without_files_is_sent_no_upload() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/v1/agents/agt_nf/session", listener.local_addr().unwrap());
        let server = tokio::spawn(upload_agentdo(listener, vec![false], false));
        let (rt, agent) = upload_session("agt_nf", url);
        agent.set_files_accepted(true); // what an earlier connection said
        let waiter = {
            let a = agent.clone();
            tokio::spawn(async move { a.upload_file(Arc::new(upload(vec![1, 2, 3])), Duration::from_secs(20)).await })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        rt.host_token.send_replace(Some(Secret("tok".into())));
        let got = tokio::time::timeout(Duration::from_secs(5), waiter).await.expect("answered at once").unwrap();
        assert!(matches!(&got, Ok(FileUploadOutcome::Error { error }) if error.message.contains("doesn't accept files")), "{got:?}");
        assert!(!agent.accepts_files(), "the hello_ack's word wins");
        let seen = server.await.unwrap();
        assert!(seen.conns[0].0, "the hello says files");
        assert!(seen.conns[0].1.is_empty(), "an upload went to an AgentDO that doesn't take files");
    }

    #[test]
    fn the_receivers_seq_rule() {
        assert_eq!(classify(0, 57), InSeq::Next, "a lineage's first message is its baseline");
        assert_eq!(classify(5, 6), InSeq::Next);
        assert_eq!(classify(5, 5), InSeq::Duplicate);
        assert_eq!(classify(5, 1), InSeq::Duplicate);
        assert_eq!(classify(5, 7), InSeq::Gap { expected: 6 });
        assert_eq!(unparsed_seq(r#"{"type":"run_turn_v2","seq":4}"#), Some(4));
        assert_eq!(unparsed_seq(r#"{"type":"news"}"#), None);
        assert_eq!(unparsed_seq("not json"), None);
    }

    /// Audit R-B2: AgentDO answers a batch it can't take with `invalid_message` and keeps the socket;
    /// the runner reconnects and resends it, which repeats until a side changes. The reconnects are
    /// paced by a growing backoff (they used to run at 100 ms for the brain's life).
    #[tokio::test]
    async fn a_rejected_batch_reconnects_with_a_growing_backoff() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/v1/agents/agt_p/session", listener.local_addr().unwrap());
        let hellos = Arc::new(AtomicUsize::new(0));
        let h = hellos.clone();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let h = h.clone();
                tokio::spawn(async move {
                    let Ok(ws) = tokio_tungstenite::accept_async(tcp).await else { return };
                    let (mut wtx, mut wrx) = ws.split();
                    while let Some(Ok(m)) = wrx.next().await {
                        let Message::Text(t) = m else { continue };
                        let reply = match serde_json::from_str::<RunnerToAgent>(&t) {
                            Ok(RunnerToAgent::Hello(_)) => {
                                h.fetch_add(1, Ordering::SeqCst);
                                AgentToRunner::HelloAck { protocol_version: 1, durable_bytes: 0, last_seq: None, rule_approvals: false, files: false }
                            }
                            Ok(RunnerToAgent::Events { .. }) => AgentToRunner::Error {
                                error: model::ErrorBody { code: error_codes::INVALID_MESSAGE.into(), message: "schema".into(), retryable: false },
                            },
                            _ => continue,
                        };
                        if wtx.send(Message::Text(serde_json::to_string(&reply).unwrap().into())).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        let rt = Runtime::new(Config { batch_interval: Duration::from_millis(50), tail_interval: Duration::from_millis(50), ..Config::default() });
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, orx) = mpsc::unbounded_channel();
        let agent = Agent::new(AgentId("agt_p".into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        let transcript = std::env::temp_dir().join(format!("nest-probe-{}.jsonl", uuid::Uuid::new_v4().simple()));
        let _opened = spawn(rt.clone(), agent.clone(), url, transcript, None, orx);
        rt.host_token.send_replace(Some(Secret("tok".into())));
        agent.emit(model::AgentEventBody::AssistantText { text: "x".into() });
        tokio::time::sleep(Duration::from_secs(3)).await;
        let n = hellos.load(Ordering::SeqCst);
        // 100, 200, 400, 800 and 1600 ms apart: at most 6 in 3 s (it was about 30).
        assert!((2..=6).contains(&n), "{n} session hellos in 3 s");
    }
    /// A seq that skips one (a message lost or reordered) is never taken or acked: the runner
    /// reconnects, and its hello asks for everything past the last one it took.
    #[tokio::test]
    async fn a_gap_is_never_acked_past() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/v1/agents/agt_g/session", listener.local_addr().unwrap());
        // Two connections: on the first, seq 1 then 3 (2 missing); on the second, the hello's
        // last_seq, then 2 and 3 resent in order.
        let server = tokio::spawn(async move {
            let mut out: Vec<(Option<u64>, Vec<u64>)> = Vec::new();
            for conn in 0..2 {
                let (tcp, _) = listener.accept().await.unwrap();
                let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let (mut wtx, mut wrx) = ws.split();
                let (mut hello_last, mut acks) = (None, Vec::new());
                let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
                loop {
                    let m = tokio::select! {
                        m = wrx.next() => m,
                        _ = tokio::time::sleep_until(deadline) => break,
                    };
                    let t = match m {
                        Some(Ok(Message::Text(t))) => t,
                        Some(Ok(_)) => continue,
                        _ => break,
                    };
                    match serde_json::from_str::<RunnerToAgent>(&t) {
                        Ok(RunnerToAgent::Hello(h)) => {
                            hello_last = h.last_seq.map(|s| s.0);
                            let ack = AgentToRunner::HelloAck { protocol_version: 1, durable_bytes: 0, last_seq: None, rule_approvals: false, files: false };
                            wtx.send(Message::Text(serde_json::to_string(&ack).unwrap().into())).await.unwrap();
                            let seqs: &[u64] = if conn == 0 { &[1, 3] } else { &[2, 3] };
                            for seq in seqs {
                                wtx.send(Message::Text(format!(r#"{{"type":"interrupt","seq":{seq}}}"#).into())).await.unwrap();
                            }
                        }
                        Ok(RunnerToAgent::Ack { up_to }) => {
                            acks.push(up_to.0);
                            if conn == 1 && up_to.0 == 3 {
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                out.push((hello_last, acks));
            }
            out
        });
        let rt = Runtime::new(Config { batch_interval: Duration::from_millis(50), tail_interval: Duration::from_millis(50), ..Config::default() });
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, orx) = mpsc::unbounded_channel();
        let agent = Agent::new(AgentId("agt_g".into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        let transcript = std::env::temp_dir().join(format!("nest-probe-{}.jsonl", uuid::Uuid::new_v4().simple()));
        let _opened = spawn(rt.clone(), agent.clone(), url, transcript, None, orx);
        rt.host_token.send_replace(Some(Secret("tok".into())));
        let conns = server.await.unwrap();
        assert_eq!(conns[0].1, [1], "seq 1 taken, nothing past the gap: {conns:?}");
        assert_eq!(conns[1].0, Some(1), "the reconnect asks for everything past 1: {conns:?}");
        assert_eq!(conns[1].1, [2, 3], "then takes 2 and 3 in order: {conns:?}");
        // nestd was told.
        let (_, ev) = rt.to_nestd_rx.lock().await.try_recv().expect("a report to nestd");
        assert!(matches!(ev, nest_protocol::host::runner::RunnerEvent::Error { error, .. } if error.code == error_codes::INVALID_MESSAGE && error.message.contains("3 arrived, 2 expected")));
    }

    /// Audit R-B1: a reliable message this runner can't read (a newer Worker's variant) used to be
    /// skipped, and the next seq's cumulative ack told AgentDO it was processed. It is a protocol
    /// error now: nothing past it is taken or acked, and the runner reconnects.
    #[tokio::test]
    async fn a_reliable_message_it_cant_read_is_never_acked_past() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/v1/agents/agt_u/session", listener.local_addr().unwrap());
        // Two connections, each sending a variant this release can't parse at seq 1 and a known
        // message at seq 2: the runner never acks past seq 1, and its reconnect's hello still
        // asks from the start.
        let server = tokio::spawn(async move {
            let mut out: Vec<(Option<u64>, Vec<u64>)> = Vec::new();
            for _ in 0..2 {
                let (tcp, _) = listener.accept().await.unwrap();
                let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let (mut wtx, mut wrx) = ws.split();
                let (mut hello_last, mut acks) = (None, Vec::new());
                let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                loop {
                    let m = tokio::select! {
                        m = wrx.next() => m,
                        _ = tokio::time::sleep_until(deadline) => break,
                    };
                    let t = match m {
                        Some(Ok(Message::Text(t))) => t,
                        Some(Ok(_)) => continue,
                        _ => break,
                    };
                    match serde_json::from_str::<RunnerToAgent>(&t) {
                        Ok(RunnerToAgent::Hello(h)) => {
                            hello_last = h.last_seq.map(|s| s.0);
                            let ack = AgentToRunner::HelloAck { protocol_version: 1, durable_bytes: 0, last_seq: None, rule_approvals: false, files: false };
                            wtx.send(Message::Text(serde_json::to_string(&ack).unwrap().into())).await.unwrap();
                            wtx.send(Message::Text(r#"{"type":"run_turn_v2","seq":1}"#.to_string().into())).await.unwrap();
                            wtx.send(Message::Text(r#"{"type":"interrupt","seq":2}"#.to_string().into())).await.unwrap();
                        }
                        Ok(RunnerToAgent::Ack { up_to }) => acks.push(up_to.0),
                        _ => {}
                    }
                }
                out.push((hello_last, acks));
            }
            out
        });
        let rt = Runtime::new(Config { batch_interval: Duration::from_millis(50), tail_interval: Duration::from_millis(50), ..Config::default() });
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, orx) = mpsc::unbounded_channel();
        let agent = Agent::new(AgentId("agt_u".into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        let transcript = std::env::temp_dir().join(format!("nest-probe-{}.jsonl", uuid::Uuid::new_v4().simple()));
        let _opened = spawn(rt.clone(), agent.clone(), url, transcript, None, orx);
        rt.host_token.send_replace(Some(Secret("tok".into())));
        let conns = server.await.unwrap();
        assert!(conns.iter().all(|(_, acks)| acks.is_empty()), "nothing past the message it can't read is acked: {conns:?}");
        assert_eq!(conns[1].0, None, "the reconnect asks from the start: nothing was taken");
        let (_, ev) = rt.to_nestd_rx.lock().await.try_recv().expect("a report to nestd");
        assert!(matches!(ev, nest_protocol::host::runner::RunnerEvent::Error { error, .. } if error.message.contains("can't read AgentDO's message 1")));
    }
}
