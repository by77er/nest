//! The inbox mirror's delivery side: which of AgentDO's mirrored inbox messages the hooks have
//! handed the model. No I/O; it lives in [`crate::runtime::AgentInner`], so one lock covers the
//! decision and the marking, and two hooks never hand out one message twice.
//!
//! - At the main loop's tool boundary (`PostToolUse`), as `additionalContext`; not at a
//!   subagent's, where it would reach the subagent instead (both checked on 2.1.316).
//! - At `Stop`, as `decision: block`, up to `max_stop_continuations` per stop chain.
//! - Only while a turn takes inbox ([`crate::brain::Brain::takes_inbox`]). A message the running
//!   turn never handed out stays unconfirmed, and AgentDO queues it again when the turn completes.
//! - Not in a turn's last two model calls under its turn limit (`--max-turns`, docs/agents/runner/):
//!   the limit ends the turn after the last call's tools run, so a message handed out with them, or
//!   at a `Stop` that would need one call more, would be confirmed and never read. Held back, it is
//!   the next turn. Two, not one: calls are counted from Claude Code's stdout, which a hook can
//!   overtake by the line in flight.
//! - A message with files only once they are in the sandbox, or have failed ([`crate::files`]);
//!   it then carries a line for each file that failed.

use std::collections::{HashMap, HashSet};

use nest_protocol::control::{AgentCache, InboxMessage};
use nest_protocol::model::MessageId;

#[derive(Debug, Default)]
pub struct InboxMirror {
    /// Set by the actor from the brain: a turn runs and takes inbox.
    open: bool,
    delivered: HashSet<MessageId>,
    stop_continuations: u32,
    /// The process's turn limit (`--max-turns`); `None` for a process without one.
    limit: Option<u32>,
    /// Main-loop model calls the running turn has made, and the last one's message id (each
    /// content block comes on a line of its own, all with their call's id).
    calls: u32,
    last_call: Option<String>,
    /// Messages whose files were started on their way into the sandbox: `None` while on their
    /// way, then the lines to add (one per file that failed).
    files: HashMap<MessageId, Option<Vec<String>>>,
}

impl InboxMirror {
    pub fn set_open(&mut self, open: bool) {
        if open && !self.open {
            self.stop_continuations = 0;
            self.calls = 0;
            self.last_call = None;
        }
        self.open = open;
    }

    /// The turn limit of the process the turns run in.
    pub fn set_limit(&mut self, limit: Option<u32>) {
        self.limit = limit;
    }

    /// A main-loop assistant line with message id `id`: a new id is a new model call.
    pub fn model_call(&mut self, id: &str) {
        if self.open && self.last_call.as_deref() != Some(id) {
            self.calls += 1;
            self.last_call = Some(id.to_string());
        }
    }

    /// The turn is in its last two model calls (see the module doc): nothing is handed out.
    fn near_limit(&self) -> bool {
        self.limit.is_some_and(|l| self.calls.saturating_add(1) >= l)
    }

    /// Everything pending (at `PostToolUse`), marked delivered. Never an `interrupt` message: it cuts
    /// the turn short and is AgentDO's to queue as the next one, which a hook racing the actor's
    /// interrupt must not pre-empt.
    pub fn take(&mut self, cache: Option<&AgentCache>) -> Vec<InboxMessage> {
        if !self.open || self.near_limit() {
            return Vec::new();
        }
        let pending: Vec<InboxMessage> = cache
            .into_iter()
            .flat_map(|c| &c.inbox)
            .filter(|m| !m.interrupt && !self.delivered.contains(&m.id))
            .filter_map(|m| self.with_files(m))
            .collect();
        self.delivered.extend(pending.iter().map(|m| m.id.clone()));
        pending
    }

    /// `Stop`: everything pending, marked delivered, unless this stop chain used up its
    /// continuations. `stop_hook_active: false` starts a new chain (a stop we didn't cause).
    pub fn take_at_stop(&mut self, cache: Option<&AgentCache>, stop_hook_active: bool) -> Vec<InboxMessage> {
        if !stop_hook_active {
            self.stop_continuations = 0;
        }
        let max = cache.map(|c| c.max_stop_continuations).unwrap_or(0);
        if self.stop_continuations >= max {
            return Vec::new();
        }
        let out = self.take(cache);
        if !out.is_empty() {
            self.stop_continuations += 1;
        }
        out
    }

    /// `m` as the model reads it: with no files, as it is; with files, once they are done, with a
    /// line for each that failed; `None` while they are on their way (or not started).
    fn with_files(&self, m: &InboxMessage) -> Option<InboxMessage> {
        if m.files.is_empty() {
            return Some(m.clone());
        }
        let lines = self.files.get(&m.id)?.as_ref()?;
        Some(InboxMessage { text: crate::files::with_lines(&m.text, lines), files: vec![], ..m.clone() })
    }

    /// The cache's messages whose files haven't been started, now marked started; done entries of
    /// messages the cache no longer holds are forgotten.
    pub fn files_to_start(&mut self, cache: Option<&AgentCache>) -> Vec<InboxMessage> {
        let inbox: Vec<&InboxMessage> = cache.into_iter().flat_map(|c| &c.inbox).collect();
        self.files.retain(|id, done| done.is_none() || inbox.iter().any(|m| &m.id == id));
        let start: Vec<InboxMessage> =
            inbox.into_iter().filter(|m| !m.files.is_empty() && !self.files.contains_key(&m.id)).cloned().collect();
        for m in &start {
            self.files.insert(m.id.clone(), None);
        }
        start
    }

    /// A message's files are done: `lines` say which failed and why.
    pub fn files_done(&mut self, id: &MessageId, lines: Vec<String>) {
        self.files.insert(id.clone(), Some(lines));
    }

    /// The hook's answer never reached Claude Code: those messages are pending again.
    pub fn release(&mut self, ids: &[MessageId]) {
        for id in ids {
            self.delivered.remove(id);
        }
    }
}

/// The text the model reads.
pub fn render(messages: &[InboxMessage]) -> String {
    let mut text = String::from("New messages arrived while you were working:\n");
    for m in messages {
        text.push_str(&format!("\n[message from {}]\n{}\n", m.from, m.text));
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A message with files is held back until they are done, then handed out once, with the
    /// lines for the files that failed; one without files isn't held up by it.
    #[test]
    fn a_message_with_files_goes_out_once_they_are_done() {
        let mut m = InboxMirror::default();
        m.set_open(true);
        let mut c = cache(&["m1", "m2"]);
        c.inbox[0].files = vec![delivery("fil_1")];
        assert_eq!(ids(&m.take(Some(&c))), ["m2"], "m1's files haven't started");
        assert_eq!(ids(&m.files_to_start(Some(&c))), ["m1"]);
        assert!(m.files_to_start(Some(&c)).is_empty(), "started once");
        assert!(m.take(Some(&c)).is_empty(), "still on their way");
        m.files_done(&MessageId("m1".into()), vec!["[file] a.txt: couldn't be put in your sandbox (gone)".into()]);
        let out = m.take(Some(&c));
        assert_eq!(ids(&out), ["m1"]);
        assert_eq!(out[0].text, "hello m1\n[file] a.txt: couldn't be put in your sandbox (gone)");
        assert!(out[0].files.is_empty());
        assert!(m.take(Some(&c)).is_empty());
        // Gone from the cache: forgotten.
        m.files_to_start(Some(&cache(&[])));
        assert!(m.files.is_empty());
    }

    /// Under a turn limit, nothing is handed out in the turn's last two model calls, at a tool
    /// boundary or at `Stop`, so the limit can't end a turn with a message confirmed but unread;
    /// lines of one call count once, and the next turn counts from zero.
    #[test]
    fn nothing_goes_out_in_the_last_two_calls_under_a_turn_limit() {
        let mut m = InboxMirror::default();
        m.set_limit(Some(4));
        m.set_open(true);
        m.model_call("msg_1");
        m.model_call("msg_1");
        m.model_call("msg_2");
        assert_eq!(ids(&m.take(Some(&cache(&["m1"])))), ["m1"], "two calls of four: still out");
        m.model_call("msg_3");
        assert!(m.take(Some(&cache(&["m1", "m2"]))).is_empty(), "the third call of four: held");
        assert!(m.take_at_stop(Some(&cache(&["m1", "m2"])), false).is_empty(), "held at Stop too");
        // The next turn starts its count over.
        m.set_open(false);
        m.set_open(true);
        m.model_call("msg_4");
        assert_eq!(ids(&m.take(Some(&cache(&["m1", "m2"])))), ["m2"]);
        // Without a limit (a compact turn's process), the count never holds anything back.
        let mut free = InboxMirror::default();
        free.set_open(true);
        for i in 0..100 {
            free.model_call(&format!("msg_{i}"));
        }
        assert_eq!(ids(&free.take(Some(&cache(&["m1"])))), ["m1"]);
    }

    /// A limit of 1 or 2 leaves no call to hand anything out in: every message is a turn of its own.
    #[test]
    fn a_limit_of_two_or_less_hands_nothing_out() {
        for limit in [1, 2] {
            let mut m = InboxMirror::default();
            m.set_limit(Some(limit));
            m.set_open(true);
            m.model_call("msg_1");
            assert!(m.take(Some(&cache(&["m1"]))).is_empty(), "limit {limit}");
        }
    }

    fn delivery(id: &str) -> nest_protocol::control::FileDelivery {
        nest_protocol::control::FileDelivery {
            file: nest_protocol::control::FileRef {
                id: nest_protocol::model::FileId(id.into()),
                name: "a.txt".into(),
                size: 1,
                media_type: None,
                sha256: "00".into(),
            },
            url: "http://127.0.0.1:1/x".into(),
            path: format!("~/uploads/{id}/a.txt"),
        }
    }

    fn cache(ids: &[&str]) -> AgentCache {
        let inbox = ids
            .iter()
            .map(|id| InboxMessage { id: MessageId(id.to_string()), from: "user".into(), text: format!("hello {id}"), interrupt: false, ts_ms: 0, files: vec![] })
            .collect();
        AgentCache { version: 1, rules: vec![], inbox, max_stop_continuations: 1 }
    }

    fn ids(m: &[InboxMessage]) -> Vec<&str> {
        m.iter().map(|m| m.id.0.as_str()).collect()
    }

    /// R4: one message is handed out once, whichever hook asks first.
    #[test]
    fn each_message_goes_out_once_across_tool_boundaries_and_stop() {
        let mut m = InboxMirror::default();
        m.set_open(true);
        let c = cache(&["m1"]);
        assert_eq!(ids(&m.take(Some(&c))), ["m1"]);
        assert!(m.take(Some(&c)).is_empty());
        assert!(m.take_at_stop(Some(&c), false).is_empty());
        let c = cache(&["m1", "m2"]);
        assert_eq!(ids(&m.take_at_stop(Some(&c), false)), ["m2"]);
    }

    #[test]
    fn nothing_goes_out_while_closed_and_a_release_makes_a_message_pending_again() {
        let mut m = InboxMirror::default();
        let c = cache(&["m1"]);
        assert!(m.take(Some(&c)).is_empty(), "no turn takes inbox");
        assert!(m.take_at_stop(Some(&c), false).is_empty());
        m.set_open(true);
        let out = m.take(Some(&c));
        m.release(&out.iter().map(|m| m.id.clone()).collect::<Vec<_>>());
        assert_eq!(ids(&m.take_at_stop(Some(&c), false)), ["m1"]);
    }

    /// An `interrupt` message ends the turn it arrives in, and comes back from AgentDO as the next
    /// one. Handed out by a hook that ran before the actor saw the interrupt (the cache update
    /// lands first), it would be consumed by the turn being cut short.
    #[test]
    fn an_interrupting_message_is_never_handed_out() {
        let mut m = InboxMirror::default();
        m.set_open(true);
        let mut c = cache(&["m1", "m2"]);
        c.inbox[0].interrupt = true;
        assert_eq!(ids(&m.take(Some(&c))), ["m2"]);
        assert!(m.take_at_stop(Some(&c), false).is_empty());
    }

    #[test]
    fn stop_continuations_are_bounded_per_chain_and_per_turn() {
        let mut m = InboxMirror::default();
        m.set_open(true);
        assert_eq!(ids(&m.take_at_stop(Some(&cache(&["m1"])), false)), ["m1"]);
        assert!(m.take_at_stop(Some(&cache(&["m1", "m2"])), true).is_empty(), "max 1 per chain");
        // A stop we didn't cause starts a new chain.
        assert_eq!(ids(&m.take_at_stop(Some(&cache(&["m1", "m2"])), false)), ["m2"]);
        assert!(m.take_at_stop(Some(&cache(&["m1", "m2", "m3"])), true).is_empty());
        // So does a new turn.
        m.set_open(false);
        m.set_open(true);
        assert_eq!(ids(&m.take_at_stop(Some(&cache(&["m1", "m2", "m3"])), true)), ["m3"]);
        // Tool boundaries have no bound.
        assert_eq!(ids(&m.take(Some(&cache(&["m4"])))), ["m4"]);
    }
}
