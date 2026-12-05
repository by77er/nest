//! Hands RPC (port 1025): one connection per tool call.

pub mod bash;
pub mod files;
pub mod glob;
pub mod grep;
pub mod read;
pub mod transfer;

use std::sync::Arc;
use std::time::Duration;

use nest_protocol::guest::frame::Kind;
use nest_protocol::guest::framed::{FramedReader, write, write_json};
use nest_protocol::guest::{
    HandsCancel, HandsDetail, HandsOp, HandsRequest, HandsResponse, HandsResult, PROTOCOL_VERSION, ToolContent,
    error_code,
};
use nest_protocol::model::{AgentId, ErrorBody};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::debug;

use crate::exec::AsUser;
use crate::framed::{err, parse_json};
use crate::state::{Gate, Guest};
use crate::transport::Conn;

/// Frames queued for the host, written in order. Bounded, so a `FileGet` reads its file no
/// faster than the host takes it.
pub enum Out {
    Json(HandsResponse),
    /// File bytes (`FileGet`), at most [`nest_protocol::guest::FILE_DATA_FRAME_MAX`].
    Data(Vec<u8>),
}

/// Frames queued between a tool and the connection's writer.
const OUT_QUEUE: usize = 4;
/// `FilePut` `DATA` frames queued between the connection's reader and the tool.
const DATA_QUEUE: usize = 4;
/// After a `FilePut`'s result, how long the guest keeps reading (and dropping) the host's frames
/// before closing: an early answer (an existing file) can meet `DATA` frames already in flight,
/// and closing on unread bytes would reset the connection under the result.
pub const PUT_LINGER: Duration = Duration::from_secs(5);

/// Per-call context handed to tools.
pub struct CallCtx {
    pub call_id: String,
    pub agent_id: AgentId,
    pub cancel: CancellationToken,
    out: mpsc::Sender<Out>,
    /// A `FilePut`'s `DATA` frames, in order, taken by the tool. The stream ends at a cancel or
    /// hangup; frames the tool no longer takes are dropped.
    data: std::sync::Mutex<Option<mpsc::Receiver<Vec<u8>>>>,
}

impl CallCtx {
    /// Tell the host the process is running (Bash only, the call's first frame, so never full).
    pub fn started(&self) {
        let _ = self.out.try_send(Out::Json(HandsResponse::Started { call_id: self.call_id.clone() }));
    }
}

pub async fn serve(guest: Arc<Guest>, conn: Conn) {
    let (rd, mut wr) = tokio::io::split(conn);
    let mut reader = FramedReader::new(rd);
    let req: HandsRequest = match reader.next().await {
        Ok(Some(f)) => match parse_json(&f) {
            Ok(r) => r,
            Err(e) => {
                let _ = write_json(&mut wr, &HandsResponse::Error { call_id: String::new(), error: e }).await;
                return;
            }
        },
        _ => return,
    };
    let call_id = req.call_id.clone();
    if let Err(e) = validate(&guest, &req) {
        let _ = write_json(&mut wr, &HandsResponse::Error { call_id, error: e }).await;
        return;
    }

    let (tx, mut rx) = mpsc::channel::<Out>(OUT_QUEUE);
    let writer = tokio::spawn(async move {
        while let Some(out) = rx.recv().await {
            let (sent, last) = match &out {
                Out::Json(resp) => {
                    (write_json(&mut wr, resp).await, !matches!(resp, HandsResponse::Started { .. } | HandsResponse::FileMeta { .. }))
                }
                Out::Data(bytes) => (write(&mut wr, Kind::Data, bytes).await, false),
            };
            if sent.is_err() || last {
                break;
            }
        }
    });
    let cancel = CancellationToken::new();
    let is_put = matches!(req.op, HandsOp::FilePut(_));
    let (data_tx, data_rx) = if is_put {
        let (t, r) = mpsc::channel(DATA_QUEUE);
        (Some(t), Some(r))
    } else {
        (None, None)
    };
    let mut watcher = {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            // Later frames are `cancel`, or a `FilePut`'s `DATA` (handed to the tool in order,
            // dropped once it stops taking them). A cancel or EOF (hangup) cancels the call and
            // ends the `DATA` stream.
            let mut data_tx = data_tx;
            loop {
                match reader.next().await {
                    Ok(Some(f)) if f.kind == Kind::Data => {
                        if let Some(tx) = &data_tx
                            && tx.send(f.payload).await.is_err()
                        {
                            data_tx = None;
                        }
                    }
                    Ok(Some(f)) => {
                        if parse_json::<HandsCancel>(&f).is_ok() {
                            cancel.cancel();
                            data_tx = None;
                        }
                    }
                    _ => {
                        cancel.cancel();
                        return;
                    }
                }
            }
        })
    };

    let ctx = CallCtx {
        call_id: call_id.clone(),
        agent_id: req.agent_id.clone(),
        cancel,
        out: tx.clone(),
        data: std::sync::Mutex::new(data_rx),
    };
    set_running(&guest, &req.agent_id, 1);
    debug!(call_id, tool = req.op.tool_name(), "hands call");
    let outcome = run_tool(&guest, req.op, &ctx).await;
    set_running(&guest, &req.agent_id, -1);
    let resp = match outcome {
        Ok(result) => HandsResponse::Result { call_id, result },
        Err(error) => HandsResponse::Error { call_id, error },
    };
    let _ = tx.send(Out::Json(resp)).await;
    drop(tx);
    // A tool still running past its answer (abandoned at cancel or the deadline) stops.
    ctx.cancel.cancel();
    drop(ctx);
    let _ = writer.await;
    if is_put {
        let _ = tokio::time::timeout(PUT_LINGER, &mut watcher).await;
    }
    watcher.abort();
}

fn set_running(guest: &Guest, agent: &AgentId, delta: i32) {
    if let Some(rt) = guest.inner.lock().unwrap().agents.get_mut(agent) {
        rt.running_calls = rt.running_calls.saturating_add_signed(delta);
    }
}

fn validate(guest: &Guest, req: &HandsRequest) -> Result<(), ErrorBody> {
    if req.protocol_version != PROTOCOL_VERSION {
        return Err(err(
            error_code::UNSUPPORTED_VERSION,
            format!("protocol_version {} != {PROTOCOL_VERSION}", req.protocol_version),
            false,
        ));
    }
    guest.inner.lock().unwrap().admit(Gate::Hands { epoch: req.epoch, agent: &req.agent_id }).map(|_| ())
}

/// Upper bound for one in-process file tool call (Read/Write/Edit/Glob). The blocking thread is
/// abandoned at the deadline; inputs that could block forever (FIFOs, devices) are refused up front.
pub const FILE_TOOL_DEADLINE: Duration = Duration::from_secs(120);

async fn run_tool(guest: &Arc<Guest>, op: HandsOp, ctx: &CallCtx) -> Result<HandsResult, ErrorBody> {
    match op {
        HandsOp::Bash(i) => bash::run(guest, i, ctx).await,
        HandsOp::TaskOutput(i) => bash::task_output(guest, &ctx.agent_id, i).await,
        HandsOp::TaskStop(i) => bash::task_stop(guest, &ctx.agent_id, i).await,
        HandsOp::Read(i) => {
            let d = HandsDetail::Read { file_kind: "text".into(), total_lines: 0, partial: true };
            blocking(guest, ctx, d, move |g, a, c| read::run(g, a, i, c)).await
        }
        HandsOp::Write(i) => {
            let d = HandsDetail::Write { created: false, bytes: 0 };
            blocking(guest, ctx, d, move |g, a, _| files::write(g, a, i)).await
        }
        HandsOp::Edit(i) => {
            let d = HandsDetail::Edit { replacements: 0, changed_since_read: false };
            blocking(guest, ctx, d, move |g, a, _| files::edit(g, a, i)).await
        }
        HandsOp::Glob(i) => {
            let d = HandsDetail::Glob { num_files: 0, truncated: false };
            blocking(guest, ctx, d, move |g, a, c| glob::run(g, a, i, c)).await
        }
        HandsOp::Grep(i) => grep::run(guest, &ctx.agent_id, i, ctx).await,
        HandsOp::FileGet(i) => {
            let path = transfer::expand(guest, &ctx.agent_id, &i.file_path)?;
            let d = HandsDetail::FileGet { path: path.display().to_string(), size: 0 };
            let (out, call_id) = (ctx.out.clone(), ctx.call_id.clone());
            blocking(guest, ctx, d, move |_, _, c| transfer::get(&path, i.max_bytes, &call_id, &out, c)).await
        }
        HandsOp::FilePut(i) => {
            let path = transfer::expand(guest, &ctx.agent_id, &i.file_path)?;
            if let Some(refused) = transfer::check_put(&path, &i)? {
                return Ok(refused);
            }
            let data = ctx.data.lock().unwrap().take().ok_or_else(|| err(error_code::INTERNAL, "no DATA stream", false))?;
            // Not raced against cancel: the tool sees the cancel itself (its DATA stream ends), and
            // answers only once its temporary file is gone.
            run_blocking(guest, ctx, None, move |_, _, c| transfer::put(&path, &i, data, c)).await
        }
    }
}

/// Run a file tool on a blocking thread **as the sandbox user** (see [`AsUser`]), returning early
/// on cancel or at [`FILE_TOOL_DEADLINE`].
async fn blocking<F>(guest: &Arc<Guest>, ctx: &CallCtx, interrupted: HandsDetail, f: F) -> Result<HandsResult, ErrorBody>
where
    F: FnOnce(&Guest, &AgentId, &CancellationToken) -> Result<HandsResult, ErrorBody> + Send + 'static,
{
    run_blocking(guest, ctx, Some(interrupted), f).await
}

/// [`blocking`], returning early on cancel only with an `interrupted` detail; without one the
/// tool must notice the cancel itself.
async fn run_blocking<F>(guest: &Arc<Guest>, ctx: &CallCtx, interrupted: Option<HandsDetail>, f: F) -> Result<HandsResult, ErrorBody>
where
    F: FnOnce(&Guest, &AgentId, &CancellationToken) -> Result<HandsResult, ErrorBody> + Send + 'static,
{
    let g = guest.clone();
    let a = ctx.agent_id.clone();
    let cancel = ctx.cancel.clone();
    let run_as = guest.config.run_as;
    let job = tokio::task::spawn_blocking(move || {
        let _identity = AsUser::enter(run_as)
            .map_err(|e| err(error_code::INTERNAL, format!("could not switch to the sandbox user: {e}"), false))?;
        f(&g, &a, &cancel)
    });
    let on_cancel = async {
        match interrupted {
            Some(d) => {
                ctx.cancel.cancelled().await;
                d
            }
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        r = job => r.unwrap_or_else(|e| Err(err(error_code::INTERNAL, format!("tool panicked: {e}"), false))),
        d = on_cancel => Ok(text(true, "[Interrupted]", d)),
        _ = tokio::time::sleep(FILE_TOOL_DEADLINE) => Err(err(error_code::INTERNAL, format!("tool did not finish within {}s", FILE_TOOL_DEADLINE.as_secs()), true)),
    }
}

pub fn text(is_error: bool, text: impl Into<String>, detail: HandsDetail) -> HandsResult {
    HandsResult { is_error, content: vec![ToolContent::Text { text: text.into() }], detail }
}

/// The agent's current Bash cwd.
pub fn agent_cwd(guest: &Guest, agent: &AgentId) -> String {
    guest.inner.lock().unwrap().agents.get(agent).map(|a| a.cwd.clone()).unwrap_or_else(|| "/".into())
}

/// Resolve `path` (relative → against the agent's cwd).
pub fn resolve(guest: &Guest, agent: &AgentId, path: Option<&str>) -> std::path::PathBuf {
    let cwd = agent_cwd(guest, agent);
    match path {
        None | Some("") => cwd.into(),
        Some(p) if p.starts_with('/') => p.into(),
        Some(p) => std::path::Path::new(&cwd).join(p),
    }
}

/// Absolute path required (Read/Write/Edit).
pub fn require_absolute(p: &str) -> Result<std::path::PathBuf, ErrorBody> {
    if p.starts_with('/') {
        Ok(p.into())
    } else {
        Err(err(error_code::BAD_REQUEST, format!("file_path must be absolute, got {p:?}"), false))
    }
}
