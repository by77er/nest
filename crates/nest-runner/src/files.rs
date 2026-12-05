//! Sandbox files (`docs/interfaces/control-host/session/#sandbox-files`).
//!
//! - **Out:** the runner-native tool `publish_file` reads a file out of the sandbox (`FileGet`)
//!   and sends it to AgentDO in `file_upload` chunks; listed only for an agent with hands whose
//!   AgentDO said `files` in its `hello_ack`.
//! - **In:** before an inbox message (or an inbox turn) reaches the model, each of its files is
//!   downloaded from its signed URL and put at its `path` (`FilePut`, no clobbering). A file that
//!   is there already with the same digest counts as put, so a message handed over twice costs
//!   nothing. A failure adds `[file] <name>: couldn't be put in your sandbox (<why>)` to the text.

use std::sync::Arc;
use std::time::Duration;

use nest_hands_client::sha256_hex;
use nest_protocol::control::{FileDelivery, FileUploadOutcome, MAX_FILE_BYTES};
use nest_protocol::guest::HandsDetail;
use nest_protocol::host::mcp::{McpToolDef, ToolCallResult};
use nest_protocol::model::{CallId, RequestId};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::config::Config;
use crate::hands::{self, Budgets, FileCall, FileDone, FileFailure};
use crate::runtime::{Agent, Upload};

/// The tool's name (the model sees `mcp__nest__publish_file`).
pub const PUBLISH_FILE: &str = "publish_file";

/// How many times `publish_file` sends a file AgentDO refused as retryable, and the pause between.
const UPLOAD_ATTEMPTS: u32 = 3;
const UPLOAD_RETRY_PAUSE: Duration = Duration::from_secs(1);

/// `<why>` for every file of an agent with no sandbox.
pub const NO_SANDBOX: &str = "this agent has no sandbox";

/// `publish_file`'s definition, offered beside the hands tools.
pub fn tool_def() -> McpToolDef {
    McpToolDef {
        name: PUBLISH_FILE.into(),
        description: format!(
            "Publish a file from your sandbox to your app (the client that gave you your task), up to {}. The app \
             receives it as a file; the result names its id.",
            format_size(MAX_FILE_BYTES)
        ),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The file in your sandbox: an absolute path, or one starting with ~/."},
                "name": {"type": "string", "description": "The name the app shows for it (default: the file's own name)."}
            },
            "required": ["path"],
            "additionalProperties": false
        }),
        annotations: None,
    }
}

/// A size as AgentDO's file lines show it: bytes under 1 KiB, else 1024-based with one decimal
/// (`17 B`, `47.1 KiB`, `3.2 MiB`).
pub fn format_size(n: u64) -> String {
    const UNITS: [&str; 4] = ["KiB", "MiB", "GiB", "TiB"];
    if n < 1024 {
        return format!("{n} B");
    }
    let mut v = n as f64 / 1024.0;
    let mut unit = 0;
    while v >= 1024.0 && unit < UNITS.len() - 1 {
        v /= 1024.0;
        unit += 1;
    }
    format!("{v:.1} {}", UNITS[unit])
}

/// `text` with `lines` after it, one per line.
pub fn with_lines(text: &str, lines: &[String]) -> String {
    let mut out = text.to_string();
    for l in lines {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(l);
    }
    out
}

/// The line for a file that couldn't be put in the sandbox.
pub fn failure_line(name: &str, why: &str) -> String {
    format!("[file] {name}: couldn't be put in your sandbox ({why})")
}

#[derive(serde::Deserialize)]
struct PublishArgs {
    path: String,
    #[serde(default)]
    name: Option<String>,
}

/// The name a published file goes by: the one asked for, else the file's own; a basename either
/// way (AgentDO sanitizes it further).
fn display_name(asked: Option<&str>, path: &str) -> String {
    let base = |s: &str| s.trim().trim_end_matches('/').rsplit('/').next().unwrap_or("").trim().to_string();
    let asked = asked.map(base).filter(|s| !s.is_empty());
    asked.or_else(|| Some(base(path)).filter(|s| !s.is_empty() && s != "~")).unwrap_or_else(|| "file".into())
}

/// `publish_file`: read the file out of the sandbox, send it to AgentDO, and say what it became.
/// Every failure is an error result that says why. The caller has checked that the agent has
/// hands and that AgentDO takes files.
pub async fn publish(cfg: &Config, agent: &Arc<Agent>, arguments: Value, cancel: CancellationToken) -> ToolCallResult {
    publish_with(cfg, agent, arguments, cancel, &Budgets::default()).await
}

/// [`publish`] with explicit hands budgets.
pub async fn publish_with(cfg: &Config, agent: &Arc<Agent>, arguments: Value, cancel: CancellationToken, budgets: &Budgets) -> ToolCallResult {
    let args: PublishArgs = match serde_json::from_value(if arguments.is_null() { serde_json::json!({}) } else { arguments }) {
        Ok(a) => a,
        Err(e) => return ToolCallResult::error(format!("invalid arguments for {PUBLISH_FILE}: {e}")),
    };
    if args.path.trim().is_empty() {
        return ToolCallResult::error(format!("invalid arguments for {PUBLISH_FILE}: path is empty"));
    }
    let path = args.path.trim();
    let got = match hands::file_call(agent, FileCall::Get { path, max_bytes: MAX_FILE_BYTES }, &cancel, budgets, cfg.file_timeout).await {
        Ok(FileDone::Got(g)) => g,
        Ok(_) => return ToolCallResult::error(format!("couldn't read {path}: the guest's answer wasn't a file")),
        Err(e) => return ToolCallResult::error(format!("couldn't read {path}: {e}")),
    };
    let read_path = match &got.result.detail {
        HandsDetail::FileGet { path, .. } => path.clone(),
        _ => path.to_string(),
    };
    let name = display_name(args.name.as_deref(), &read_path);
    let upload = Arc::new(Upload {
        request: RequestId(format!("req_{}", uuid::Uuid::new_v4().simple())),
        // One per publish, the same across a restarted upload: AgentDO's dedup key.
        call: CallId(format!("cal_pub{}", uuid::Uuid::new_v4().simple())),
        name: name.clone(),
        media_type: got.meta.media_type.clone(),
        sha256: got.meta.sha256.clone(),
        data: got.data,
    });
    // A refusal AgentDO marks retryable (a transient `internal`) is tried again, from offset 0
    // with the same call, within the same time.
    let deadline = tokio::time::Instant::now() + cfg.file_upload_timeout;
    let mut attempts = 0;
    let outcome = loop {
        attempts += 1;
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        let outcome = tokio::select! {
            r = agent.upload_file(upload.clone(), left) => r,
            _ = cancel.cancelled() => return ToolCallResult::error("interrupted; the file may or may not have been published"),
        };
        match &outcome {
            Ok(FileUploadOutcome::Error { error }) if error.retryable && attempts < UPLOAD_ATTEMPTS && !left.is_zero() => {
                tracing::info!(agent = %agent.id, call = %upload.call.0, "file_upload refused ({}), trying again", error.code);
                tokio::time::sleep(UPLOAD_RETRY_PAUSE.min(left)).await;
            }
            _ => break outcome,
        }
    };
    match outcome {
        Ok(FileUploadOutcome::Ok { file }) => ToolCallResult::text(format!(
            "Published {} ({}) as {}. Your app received it (in Discord: post it with send_message's files).",
            file.name,
            format_size(file.size),
            file.id.0
        )),
        Ok(FileUploadOutcome::Error { error }) => {
            ToolCallResult::error(format!("couldn't publish {name} ({}): {} ({})", format_size(got.meta.size), error.message, error.code))
        }
        Err(_) => ToolCallResult::error(format!(
            "couldn't publish {name}: nest didn't confirm it within {}s; it may or may not have been published",
            cfg.file_upload_timeout.as_secs()
        )),
    }
}

/// Put `files` in the agent's sandbox, one after the other; the lines for those that failed.
/// Never takes longer than `cfg.file_timeout` a file (the download and the put).
pub async fn deliver(cfg: &Config, agent: &Arc<Agent>, files: &[FileDelivery], cancel: &CancellationToken) -> Vec<String> {
    deliver_with(cfg, agent, files, cancel, &Budgets::default()).await
}

/// [`deliver`] with explicit hands budgets.
pub async fn deliver_with(cfg: &Config, agent: &Arc<Agent>, files: &[FileDelivery], cancel: &CancellationToken, budgets: &Budgets) -> Vec<String> {
    if agent.hands.is_none() {
        return no_sandbox_lines(files);
    }
    let mut lines = Vec::new();
    for f in files {
        let one = tokio::select! {
            r = tokio::time::timeout(cfg.file_timeout, deliver_one(cfg, agent, f, cancel, budgets)) => match r {
                Ok(r) => r,
                Err(_) => Err(format!("it took longer than {}s", cfg.file_timeout.as_secs())),
            },
            _ = cancel.cancelled() => Err("interrupted".into()),
        };
        if let Err(why) = one {
            tracing::info!(agent = %agent.id, file = %f.file.id.0, "inbox file not put in the sandbox: {why}");
            lines.push(failure_line(&f.file.name, &why));
        }
    }
    lines
}

/// Every file's line for an agent with no sandbox.
pub fn no_sandbox_lines(files: &[FileDelivery]) -> Vec<String> {
    files.iter().map(|f| failure_line(&f.file.name, NO_SANDBOX)).collect()
}

/// The guest's text for a `FilePut` refused because the path exists (`no_clobber`).
const EXISTS: &str = "already exists (no_clobber)";

/// A file already at its path is done: AgentDO's path (`~/uploads/<fil>/<name>`) is the file's
/// own, so it is this file, put by an earlier delivery of the same message (a resend, a requeued
/// or recovery turn), perhaps changed by the agent since; it is never overwritten. So: look first
/// (no download, whose URL may have expired); if nothing is there, download and put; a put that
/// finds the path taken meanwhile (two deliveries at once) is done too.
async fn deliver_one(cfg: &Config, agent: &Arc<Agent>, f: &FileDelivery, cancel: &CancellationToken, budgets: &Budgets) -> Result<(), String> {
    if f.file.size > MAX_FILE_BYTES {
        return Err(format!("it is over {}", format_size(MAX_FILE_BYTES)));
    }
    match hands::file_call(agent, FileCall::Stat { path: &f.path, max_bytes: MAX_FILE_BYTES }, cancel, budgets, cfg.file_timeout).await {
        Ok(_) => return Ok(()),
        // Nothing readable there (missing, or the put will say what is in the way).
        Err(FileFailure::Refused(_)) => {}
        Err(FileFailure::Unavailable(why)) => return Err(why),
    }
    let data = download(&f.url, f.file.size, &f.file.sha256).await?;
    match hands::file_call(agent, FileCall::Put { path: &f.path, data: &data, sha256: &f.file.sha256 }, cancel, budgets, cfg.file_timeout).await {
        Ok(_) => Ok(()),
        Err(FileFailure::Refused(why)) if why.contains(EXISTS) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// GET the signed URL, at most `size` bytes (and never over [`MAX_FILE_BYTES`]), checked against
/// `size` and `sha256`. The URL is a credential: it is never logged or put in a reason.
async fn download(url: &str, size: u64, sha256: &str) -> Result<Vec<u8>, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    let client = CLIENT.get_or_init(|| reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).build().expect("a reqwest client builds"));
    let fail = |e: reqwest::Error| format!("downloading it failed: {}", e.without_url());
    let mut resp = client.get(url).send().await.map_err(fail)?;
    if !resp.status().is_success() {
        return Err(format!("downloading it failed: HTTP {}", resp.status().as_u16()));
    }
    let cap = size.min(MAX_FILE_BYTES);
    if resp.content_length().is_some_and(|n| n > cap) {
        return Err(format!("the download is larger than the {size} bytes announced"));
    }
    let mut data = Vec::with_capacity(cap as usize);
    while let Some(chunk) = resp.chunk().await.map_err(fail)? {
        if (data.len() + chunk.len()) as u64 > cap {
            return Err(format!("the download is larger than the {size} bytes announced"));
        }
        data.extend_from_slice(&chunk);
    }
    if data.len() as u64 != size {
        return Err(format!("the download has {} of the {size} bytes announced", data.len()));
    }
    if sha256_hex(&data) != sha256 {
        return Err("the download doesn't match its sha256".into());
    }
    Ok(data)
}

/// Start putting the files of every mirrored inbox message that has some and hasn't started; each
/// message is held back from the hooks until its files are done ([`crate::mirror`]). Cheap and
/// idempotent: called on every cache update and at every hook that hands messages out.
pub fn prefetch_inbox(agent: &Arc<Agent>, cfg: &Config) {
    let start = {
        let inner = &mut *agent.inner.lock().unwrap();
        inner.mirror.files_to_start(inner.cache.as_ref())
    };
    for m in start {
        if agent.hands.is_none() {
            agent.inner.lock().unwrap().mirror.files_done(&m.id, no_sandbox_lines(&m.files));
            continue;
        }
        let (agent, cfg) = (agent.clone(), cfg.clone());
        tokio::spawn(async move {
            // Ends with the brain, not with an interrupt: the message is still to be handed out.
            let cancel = agent.cancel.child_token();
            let lines = deliver(&cfg, &agent, &m.files, &cancel).await;
            agent.inner.lock().unwrap().mirror.files_done(&m.id, lines);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::Outbound;
    use crate::test_support::FakeGuest;
    use crate::test_support::gateway::TestGateway;
    use nest_hands_client::GUEST_TOO_OLD;
    use nest_protocol::control::{FileRef, HandsBinding};
    use nest_protocol::guest::CAP_FILE_TRANSFER;
    use nest_protocol::model::{AgentId, Epoch, ErrorBody, FileId, SandboxId, error_codes};
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tokio::sync::mpsc;

    const SBX: &str = "sbx_f";
    const AGENT: &str = "agt_f";

    /// What the fake AgentDO saw of one upload.
    #[derive(Clone, Debug)]
    struct Seen {
        call: String,
        name: String,
        sha256: String,
        data: Vec<u8>,
    }

    struct Setup {
        _gw: TestGateway,
        guest: FakeGuest,
        agent: Arc<Agent>,
        uploads: Arc<Mutex<Vec<Seen>>>,
    }

    /// An agent with hands in a sandbox whose guest advertises `caps`, its target cached (no
    /// `hands_resolve`), its AgentDO taking files and answering each upload with `answer`.
    async fn setup(caps: &[&str], answer: impl Fn(&Upload) -> FileUploadOutcome + Send + 'static) -> Setup {
        let gw = TestGateway::start().await;
        let guest = FakeGuest::start().await;
        gw.add_sandbox_with(SBX, 4, &guest.path, &[AGENT], caps);
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, mut orx) = mpsc::unbounded_channel();
        let hands = Some(HandsBinding { sandbox: SandboxId(SBX.into()), epoch: None });
        let agent = Agent::new(AgentId(AGENT.into()), Epoch(1), std::env::temp_dir(), hands, vec![], 0, ctx, otx);
        agent.set_hands_target(gw.target(SBX, 4, AGENT));
        agent.set_files_accepted(true);
        let uploads: Arc<Mutex<Vec<Seen>>> = Default::default();
        let (a2, u2) = (agent.clone(), uploads.clone());
        tokio::spawn(async move {
            while let Some(o) = orx.recv().await {
                if let Outbound::FileUpload(u) = o {
                    u2.lock().unwrap().push(Seen { call: u.call.0.clone(), name: u.name.clone(), sha256: u.sha256.clone(), data: u.data.clone() });
                    a2.resolve_upload(&u.request, answer(&u));
                }
            }
        });
        Setup { _gw: gw, guest, agent, uploads }
    }

    fn stored(u: &Upload) -> FileUploadOutcome {
        FileUploadOutcome::Ok {
            file: FileRef { id: FileId("fil_t1".into()), name: u.name.clone(), size: u.data.len() as u64, media_type: None, sha256: u.sha256.clone() },
        }
    }

    fn refused(_: &Upload) -> FileUploadOutcome {
        FileUploadOutcome::Error { error: ErrorBody { code: error_codes::TOO_LARGE.into(), message: "over 25 MiB".into(), retryable: false } }
    }

    fn text(r: &ToolCallResult) -> String {
        crate::hands::result_message(r)
    }

    fn bytes(n: usize) -> Vec<u8> {
        (0..n).map(|i| (i * 7 % 251) as u8).collect()
    }

    async fn publish_now(s: &Setup, args: Value) -> ToolCallResult {
        publish(&Config::default(), &s.agent, args, CancellationToken::new()).await
    }

    /// The happy path: the file's bytes reach AgentDO whole, under a fresh `cal_` call, named
    /// after the file (or as asked), and the result is the contract's sentence with the file id.
    #[tokio::test]
    async fn publish_sends_the_whole_file_and_says_what_it_became() {
        let s = setup(&[CAP_FILE_TRANSFER], stored).await;
        let data = bytes((5 << 19) + 3); // 2.5 MiB and 3 bytes: three DATA frames
        s.guest.put_file("~/out/report.bin", data.clone()).await;
        let r = publish_now(&s, serde_json::json!({"path": "~/out/report.bin"})).await;
        assert!(!r.is_error, "{r:?}");
        assert_eq!(text(&r), "Published report.bin (2.5 MiB) as fil_t1. Your app received it (in Discord: post it with send_message's files).");
        let r = publish_now(&s, serde_json::json!({"path": "~/out/report.bin", "name": "Q3 report.bin"})).await;
        assert!(text(&r).starts_with("Published Q3 report.bin (2.5 MiB) as fil_t1."), "{r:?}");
        let seen = s.uploads.lock().unwrap().clone();
        assert_eq!(seen.len(), 2);
        assert!(seen[0].data == data && seen[0].sha256 == sha256_hex(&data));
        assert_eq!(seen[0].name, "report.bin");
        assert!(seen.iter().all(|u| u.call.starts_with("cal_")));
        assert_ne!(seen[0].call, seen[1].call, "a fresh call per publish");
    }

    /// Every failure is an error result saying why, and nothing reaches AgentDO unless the file
    /// was read whole and checked.
    #[tokio::test]
    async fn publish_failures_say_why() {
        let s = setup(&[CAP_FILE_TRANSFER], stored).await;
        let r = publish_now(&s, serde_json::json!({"path": "/nope"})).await;
        assert_eq!(text(&r), "couldn't read /nope: File does not exist: /nope", "{r:?}");
        assert!(r.is_error);
        // Over 25 MiB: refused by the guest against the request's max_bytes.
        s.guest.put_file("/big", vec![0; MAX_FILE_BYTES as usize + 1]).await;
        let r = publish_now(&s, serde_json::json!({"path": "/big"})).await;
        assert!(r.is_error && text(&r).contains("over the limit of 26214400 bytes."), "{r:?}");
        // The bytes don't match the digest the guest announced (the file changed while read).
        s.guest.put_file("/small", bytes(10)).await;
        s.guest.corrupt_gets(1).await;
        let r = publish_now(&s, serde_json::json!({"path": "/small"})).await;
        assert!(r.is_error && text(&r).contains("sha256"), "{r:?}");
        let r = publish_now(&s, serde_json::json!({"name": "x"})).await;
        assert!(r.is_error && text(&r).contains("invalid arguments"), "{r:?}");
        assert!(s.uploads.lock().unwrap().is_empty(), "nothing was uploaded");

        // AgentDO refuses it.
        let s = setup(&[CAP_FILE_TRANSFER], refused).await;
        s.guest.put_file("/small", bytes(10)).await;
        let r = publish_now(&s, serde_json::json!({"path": "/small"})).await;
        assert!(r.is_error && text(&r).contains("couldn't publish small (10 B): over 25 MiB (too_large)"), "{r:?}");
        assert_eq!(s.uploads.lock().unwrap().len(), 1, "a refusal that isn't retryable is final");
    }

    /// A transient refusal (`internal`, retryable) is sent again with the same call, and the
    /// publish succeeds; one that persists ends as an error after a few tries.
    #[tokio::test]
    async fn a_retryable_refusal_is_sent_again_with_the_same_call() {
        let transient = |fail: usize| {
            let n = std::sync::atomic::AtomicUsize::new(0);
            move |u: &Upload| {
                if n.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < fail {
                    FileUploadOutcome::Error { error: ErrorBody { code: error_codes::INTERNAL.into(), message: "R2 hiccup".into(), retryable: true } }
                } else {
                    stored(u)
                }
            }
        };
        let s = setup(&[CAP_FILE_TRANSFER], transient(1)).await;
        s.guest.put_file("/small", bytes(10)).await;
        let r = publish_now(&s, serde_json::json!({"path": "/small"})).await;
        assert!(!r.is_error, "{r:?}");
        let seen = s.uploads.lock().unwrap().clone();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].call, seen[1].call, "the same call: AgentDO's dedup key");

        let s = setup(&[CAP_FILE_TRANSFER], transient(usize::MAX)).await;
        s.guest.put_file("/small", bytes(10)).await;
        let r = publish_now(&s, serde_json::json!({"path": "/small"})).await;
        assert!(r.is_error && text(&r).contains("R2 hiccup (internal)"), "{r:?}");
        assert_eq!(s.uploads.lock().unwrap().len(), UPLOAD_ATTEMPTS as usize);
    }

    /// A guest that doesn't advertise `file_transfer` is never sent a file op.
    #[tokio::test]
    async fn a_guest_without_file_transfer_is_never_sent_a_file_op() {
        let s = setup(&[], stored).await;
        s.guest.put_file("/small", bytes(10)).await;
        let r = publish_now(&s, serde_json::json!({"path": "/small"})).await;
        assert!(r.is_error && text(&r).contains(GUEST_TOO_OLD), "{r:?}");
        let f = delivery("fil_a", "a.txt", &bytes(4), "http://127.0.0.1:1/never");
        let lines = deliver(&Config::default(), &s.agent, &[f], &CancellationToken::new()).await;
        assert_eq!(lines, [failure_line("a.txt", GUEST_TOO_OLD)]);
        assert!(s.guest.requests().await.is_empty(), "the guest saw a request");
    }

    /// Serves `routes` (path → status and body) over plain HTTP and counts the requests per path.
    async fn http_server(routes: HashMap<&'static str, (u16, Vec<u8>)>) -> (String, Arc<Mutex<HashMap<String, usize>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let hits: Arc<Mutex<HashMap<String, usize>>> = Default::default();
        let (routes, h2) = (Arc::new(routes), hits.clone());
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let (routes, hits) = (routes.clone(), h2.clone());
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        match s.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let req = String::from_utf8_lossy(&buf).to_string();
                    let path = req.split_whitespace().nth(1).unwrap_or("/").split('?').next().unwrap().to_string();
                    *hits.lock().unwrap().entry(path.clone()).or_default() += 1;
                    let (status, body) = routes.get(path.as_str()).cloned().unwrap_or((404, vec![]));
                    let head = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(&body).await;
                });
            }
        });
        (base, hits)
    }

    fn delivery(id: &str, name: &str, data: &[u8], url: &str) -> FileDelivery {
        FileDelivery {
            file: FileRef { id: FileId(id.into()), name: name.into(), size: data.len() as u64, media_type: None, sha256: sha256_hex(data) },
            url: url.into(),
            path: format!("~/uploads/{id}/{name}"),
        }
    }

    /// Files in: each is downloaded, checked and put at its path; the same message again finds
    /// them there and downloads nothing (its URL may have expired); every failure is a line.
    #[tokio::test]
    async fn inbox_files_are_put_once_and_failures_become_lines() {
        let s = setup(&[CAP_FILE_TRANSFER], stored).await;
        let (a, b) = (bytes((1 << 20) + 5), bytes(17));
        let (base, hits) = http_server(HashMap::from([
            ("/a", (200, a.clone())),
            ("/b", (200, b.clone())),
            ("/tampered", (200, vec![0; 17])),
        ]))
        .await;
        let cfg = Config::default();
        let files = [delivery("fil_a", "a.bin", &a, &format!("{base}/a")), delivery("fil_b", "b.csv", &b, &format!("{base}/b?sig=s3cret"))];
        let lines = deliver(&cfg, &s.agent, &files, &CancellationToken::new()).await;
        assert!(lines.is_empty(), "{lines:?}");
        assert_eq!(s.guest.file("~/uploads/fil_a/a.bin").await, Some(a.clone()));
        assert_eq!(s.guest.file("~/uploads/fil_b/b.csv").await, Some(b.clone()));
        // Handed over again: nothing downloaded, nothing written, no failure.
        let lines = deliver(&cfg, &s.agent, &files, &CancellationToken::new()).await;
        assert!(lines.is_empty(), "{lines:?}");
        let seen = hits.lock().unwrap().clone();
        assert_eq!((seen["/a"], seen["/b"]), (1, 1), "re-delivery downloaded again");

        // A missing blob, bytes that don't match the digest, an unreachable URL (whose signature
        // never reaches the text); and a file already at the path (changed by the agent since),
        // which is done and never clobbered.
        let mut wrong = delivery("fil_c", "c.csv", &b, &format!("{base}/tampered"));
        wrong.file.sha256 = sha256_hex(&b);
        let mut taken = delivery("fil_a", "a.bin", &bytes(3), &format!("{base}/a"));
        taken.path = "~/uploads/fil_a/a.bin".into();
        let files = [
            delivery("fil_d", "d.txt", &b, &format!("{base}/gone")),
            wrong,
            delivery("fil_e", "e.txt", &b, "http://127.0.0.1:1/e?sig=s3cret"),
            taken,
        ];
        let lines = deliver(&cfg, &s.agent, &files, &CancellationToken::new()).await;
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert_eq!(lines[0], failure_line("d.txt", "downloading it failed: HTTP 404"));
        assert_eq!(lines[1], failure_line("c.csv", "the download doesn't match its sha256"));
        assert!(lines[2].starts_with("[file] e.txt: couldn't be put in your sandbox (downloading it failed"), "{}", lines[2]);
        assert!(!lines[2].contains("s3cret"), "the signed URL leaked: {}", lines[2]);
        assert_eq!(s.guest.file("~/uploads/fil_a/a.bin").await, Some(a), "never clobbered");
        assert_eq!(s.guest.file("~/uploads/fil_c/c.csv").await, None);

        // A file the guest won't read whole is still a file at the path: the put that finds it
        // taken counts as done, and nothing is overwritten.
        let big = vec![7; MAX_FILE_BYTES as usize + 1];
        s.guest.put_file("~/uploads/fil_g/g.bin", big.clone()).await;
        let mut g = delivery("fil_g", "g.bin", &b, &format!("{base}/b"));
        g.path = "~/uploads/fil_g/g.bin".into();
        let lines = deliver(&cfg, &s.agent, &[g], &CancellationToken::new()).await;
        assert!(lines.is_empty(), "{lines:?}");
        assert!(s.guest.file("~/uploads/fil_g/g.bin").await == Some(big));
    }

    /// An agent with no sandbox gets a line per file, and nothing is fetched.
    #[tokio::test]
    async fn with_no_sandbox_every_file_is_a_line() {
        let (ctx, _crx) = mpsc::unbounded_channel();
        let (otx, _orx) = mpsc::unbounded_channel();
        let agent = Agent::new(AgentId(AGENT.into()), Epoch(1), std::env::temp_dir(), None, vec![], 0, ctx, otx);
        let f = delivery("fil_a", "a.txt", &bytes(4), "http://127.0.0.1:1/never");
        let lines = deliver(&Config::default(), &agent, &[f], &CancellationToken::new()).await;
        assert_eq!(lines, ["[file] a.txt: couldn't be put in your sandbox (this agent has no sandbox)"]);
    }

    /// The sizes AgentDO's lines show (the contract's examples), and the unit boundaries.
    #[test]
    fn sizes_read_like_agentdos_lines() {
        for (n, want) in [
            (0, "0 B"),
            (17, "17 B"),
            (1023, "1023 B"),
            (1024, "1.0 KiB"),
            (48_213, "47.1 KiB"),
            (3_355_443, "3.2 MiB"),
            (MAX_FILE_BYTES, "25.0 MiB"),
            (5 << 30, "5.0 GiB"),
        ] {
            assert_eq!(format_size(n), want, "{n}");
        }
    }

    #[test]
    fn a_published_name_is_a_basename() {
        assert_eq!(display_name(None, "/home/u/out/report.pdf"), "report.pdf");
        assert_eq!(display_name(Some("  final.pdf "), "/x/y"), "final.pdf");
        assert_eq!(display_name(Some("../../etc/passwd"), "/x/y"), "passwd");
        assert_eq!(display_name(Some(" "), "~/a.txt"), "a.txt");
        assert_eq!(display_name(None, "~"), "file");
    }

    #[test]
    fn lines_follow_the_text() {
        assert_eq!(with_lines("hi", &["a".into(), "b".into()]), "hi\na\nb");
        assert_eq!(with_lines("", &["a".into()]), "a");
        assert_eq!(with_lines("hi", &[]), "hi");
    }
}
