//! The hands client: one WebSocket per hands call to a sandbox's gateway, as
//! `docs/interfaces/gateway/` specifies. The runner (and later AgentDO's `api-loop`) holds a
//! [`HandsTarget`] from SandboxDO's `resolve`, opens a connection per call with [`open`], sends
//! the host-guest hands frames with [`HandsConn::send_json`] and reads the guest's answers with
//! [`HandsConn::recv_json`]. Closing the connection is the cancel.
//!
//! The binding token and the edge credential are sent on the wire and never logged by this
//! crate. tungstenite's own `trace` logging prints frame payloads, so `tungstenite=trace` (or a
//! global `trace` filter) must never be enabled in a process where a binding travels.

use std::io;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use nest_protocol::gateway::{
    BindingClaims, CLIENT_BIND_TIMEOUT_MS, ClientMessage, GatewayMessage, GuestInfo, HandsTarget,
    MIN_SUPPORTED_PROTOCOL_VERSION, PROTOCOL_VERSION, ROUTE_HANDS, RefusalReason, close_code,
    error_code, parse_binding,
};
use nest_protocol::guest::frame::{self, Kind};
use nest_protocol::guest::{CAP_FILE_TRANSFER, FILE_DATA_FRAME_MAX, HandsOp, HandsRequest, HandsResponse, HandsResult};
use nest_protocol::model::{Epoch, ErrorBody};
use sha2::{Digest, Sha256};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::error::ProtocolError;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream, client_async_tls_with_config};

/// Request header names for a Cloudflare Access service token ([`HandsTarget::edge`]).
pub const EDGE_CLIENT_ID_HEADER: &str = "CF-Access-Client-Id";
pub const EDGE_CLIENT_SECRET_HEADER: &str = "CF-Access-Client-Secret";

/// The close handshake in [`HandsConn::close`] is bounded by this.
pub const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Debug)]
pub struct OpenOptions {
    /// TCP connect (and TLS) plus the WebSocket upgrade.
    pub connect_timeout: Duration,
    /// From sending `bind` to the gateway's `bound` or `error`. The default,
    /// [`CLIENT_BIND_TIMEOUT_MS`], outlasts the gateway's own guest-connect timer with margin, so
    /// a slow or frozen guest comes back as the gateway's retryable `busy`.
    pub bind_timeout: Duration,
    /// How long a bound connection may stay quiet before the client pings it ([`KEEPALIVE`]).
    pub keepalive: Duration,
}

/// A call whose command prints nothing sends nothing either way while it runs, and what carries
/// the connection (a tunnel, an edge) drops one that is idle: calls quiet for 125 s were reset
/// (2026-11-18/19, through Cloudflare Tunnel; the limit itself is unverified). A WebSocket ping
/// every 30 s, which the gateway's WebSocket layer answers, keeps both directions busy.
/// Unverified on a host: that ping and pong frames count as activity for whatever cuts at 125 s.
pub const KEEPALIVE: Duration = Duration::from_secs(30);

impl Default for OpenOptions {
    fn default() -> Self {
        OpenOptions {
            connect_timeout: Duration::from_secs(5),
            bind_timeout: Duration::from_millis(CLIENT_BIND_TIMEOUT_MS),
            keepalive: KEEPALIVE,
        }
    }
}

/// A refusal code from `nest_protocol::gateway::error_code`, parsed from the wire string.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RefusalCode {
    Unauthorized,
    UnknownKey,
    StaleEpoch,
    Moved,
    UnsupportedVersion,
    Busy,
    BadRequest,
    Other(String),
}

impl RefusalCode {
    pub fn parse(code: &str) -> RefusalCode {
        match code {
            error_code::UNAUTHORIZED => RefusalCode::Unauthorized,
            error_code::UNKNOWN_KEY => RefusalCode::UnknownKey,
            error_code::STALE_EPOCH => RefusalCode::StaleEpoch,
            error_code::MOVED => RefusalCode::Moved,
            error_code::UNSUPPORTED_VERSION => RefusalCode::UnsupportedVersion,
            error_code::BUSY => RefusalCode::Busy,
            error_code::BAD_REQUEST => RefusalCode::BadRequest,
            other => RefusalCode::Other(other.to_string()),
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            RefusalCode::Unauthorized => error_code::UNAUTHORIZED,
            RefusalCode::UnknownKey => error_code::UNKNOWN_KEY,
            RefusalCode::StaleEpoch => error_code::STALE_EPOCH,
            RefusalCode::Moved => error_code::MOVED,
            RefusalCode::UnsupportedVersion => error_code::UNSUPPORTED_VERSION,
            RefusalCode::Busy => error_code::BUSY,
            RefusalCode::BadRequest => error_code::BAD_REQUEST,
            RefusalCode::Other(s) => s,
        }
    }
}

/// The gateway's `error` before `bound`: nothing reached the guest (`executed: false`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub code: RefusalCode,
    pub message: String,
    /// The wire's flag; [`Refusal::next`] decides by `code`, not by this.
    pub retryable: bool,
    pub retry_after_ms: Option<u64>,
    /// The wire's `reason`, where the gateway gave one (`paused`); `None` from a gateway of the
    /// previous release, or for any other refusal.
    pub reason: Option<RefusalReason>,
}

/// The pause before trying the same target again after a `busy` that carried no
/// `retry_after_ms` (the gateway's `busy` carries one; the guest's never does).
pub const BUSY_RETRY: Duration = Duration::from_millis(500);
/// The pause before asking for a target again after a `sandbox_not_ready` that carried no
/// `retry_after_ms`.
pub const NOT_READY_RETRY: Duration = Duration::from_secs(2);
/// A cached target whose binding expires within this margin is resolved again before use, so
/// a call never spends a bind on a binding about to be refused as `unauthorized`.
pub const REFRESH_MARGIN: Duration = Duration::from_secs(60);

/// Which of a caller's budgets a [`Next::RetrySame`] waits within.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wait {
    /// A `busy` of any other kind (a guest not configured or not answering its vsock, a resync,
    /// an epoch not placed yet, a bind timeout, the guest's own `busy`): the short budget, so a
    /// wedged guest fails a call promptly.
    Busy,
    /// The gateway's `busy` with reason `paused`: nestd has the VM paused for a commit, which
    /// ends on its own; the long budget, which covers a checkpoint's pause.
    Paused,
}

/// What a client does next about a refusal or a failed open: the one classification every
/// client (the runner today, `api-loop` later) applies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Next {
    /// The same target can succeed later: wait `after`, then open again (within the caller's
    /// budget for `wait`).
    RetrySame { after: Duration, wait: Wait },
    /// The same target can never succeed, but a fresh one from `resolve` may: drop it, resolve
    /// again once, and retry once.
    Resolve,
    /// Neither helps: show the error.
    Final,
}

impl Refusal {
    /// `busy` → [`Next::RetrySame`] after `retry_after_ms` (else [`BUSY_RETRY`]), within the
    /// [`Wait::Paused`] budget when its reason is `paused` and [`Wait::Busy`] otherwise;
    /// `stale_epoch`, `moved`, `unknown_key`, `unauthorized` (an expired or revoked binding)
    /// and `unsupported_version` (a target minted with a guest version that is no longer the
    /// guest's) → [`Next::Resolve`]; `bad_request` and unknown codes → [`Next::Final`].
    pub fn next(&self) -> Next {
        match self.code {
            RefusalCode::Busy => Next::RetrySame {
                after: self
                    .retry_after_ms
                    .map(Duration::from_millis)
                    .unwrap_or(BUSY_RETRY),
                wait: if self.reason == Some(RefusalReason::Paused) {
                    Wait::Paused
                } else {
                    Wait::Busy
                },
            },
            RefusalCode::StaleEpoch
            | RefusalCode::Moved
            | RefusalCode::UnknownKey
            | RefusalCode::Unauthorized
            | RefusalCode::UnsupportedVersion => Next::Resolve,
            RefusalCode::BadRequest | RefusalCode::Other(_) => Next::Final,
        }
    }
}

/// A guest's `error` frame in answer to a request. A `busy` (e.g. not configured yet) is refused
/// before anything runs, so it is retried like a gateway `busy`, within the same budget; every
/// other guest error goes to the caller as it is.
pub fn guest_error_next(error: &ErrorBody) -> Next {
    if error.code == nest_protocol::guest::error_code::BUSY {
        Next::RetrySame { after: BUSY_RETRY, wait: Wait::Busy }
    } else {
        Next::Final
    }
}

/// The claims of the target's binding, unverified (the gateway checks the signature): the one
/// source of the sandbox, epoch and expiry a client acts on. `None` if the token doesn't parse.
pub fn binding_claims(target: &HandsTarget) -> Option<BindingClaims> {
    parse_binding(target.binding.expose()).ok().map(|p| p.claims)
}

/// When the target's binding expires: `exp_ms` from its claims segment. `None` if the token
/// does not parse.
pub fn binding_exp_ms(target: &HandsTarget) -> Option<i64> {
    binding_claims(target).map(|c| c.exp_ms)
}

/// True when a cached target should be resolved again before use: its binding expires within
/// [`REFRESH_MARGIN`] of `now_ms`. A binding that does not parse is left to the gateway.
pub fn refresh_due(target: &HandsTarget, now_ms: i64) -> bool {
    binding_exp_ms(target).is_some_and(|exp| exp - REFRESH_MARGIN.as_millis() as i64 <= now_ms)
}

/// Which timer of [`OpenOptions`] elapsed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Connect,
    Bind,
}

/// The connection failed, or dropped before `bound`.
#[derive(Debug)]
pub enum TransportError {
    /// The TCP connect or the socket failed.
    Io(io::Error),
    /// The target's hostname did not resolve (the control plane deletes a dead host's record).
    Dns(String),
    /// The TLS handshake failed (certificate, protocol).
    Tls(String),
    /// The server answered the upgrade with an HTTP status instead of switching protocols.
    Http(u16),
    /// The URL could not be used: unparsable, a disallowed scheme, an edge credential over
    /// cleartext to a non-loopback host, or a malformed upgrade exchange.
    Url(String),
    /// The gateway closed the WebSocket before answering `bind`.
    ClosedBeforeBound { code: Option<u16>, reason: String },
}

impl TransportError {
    /// Nothing usable answered where the target points, so resolve again (like `moved`): a
    /// refused, reset or unreachable connect; a hostname that doesn't resolve (a dead host's
    /// record is deleted); a 5xx from Cloudflare's edge (502, 503, 530: no host or tunnel behind
    /// it); a 401 or 403 from Access refusing the `edge` credential (a fresh `resolve` carries the
    /// rotated one). 404 and 501 are the gateway itself answering and stay final, as does any
    /// other status.
    pub fn is_unreachable(&self) -> bool {
        match self {
            TransportError::Io(e) => matches!(
                e.kind(),
                io::ErrorKind::ConnectionRefused
                    | io::ErrorKind::ConnectionReset
                    | io::ErrorKind::NotConnected
                    | io::ErrorKind::HostUnreachable
                    | io::ErrorKind::NetworkUnreachable
            ),
            TransportError::Dns(_) => true,
            TransportError::Http(s) => edge_5xx(*s) || matches!(*s, 401 | 403),
            TransportError::Tls(_) | TransportError::Url(_) | TransportError::ClosedBeforeBound { .. } => false,
        }
    }

    /// An HTTP 5xx from in front of the gateway: worth a short pause before resolving again,
    /// since a tunnel that is reconnecting answers this way for a few seconds.
    pub fn is_edge_outage(&self) -> bool {
        matches!(self, TransportError::Http(s) if edge_5xx(*s))
    }
}

/// A 5xx from in front of the gateway (the gateway itself answers 501 for a route not served yet).
fn edge_5xx(status: u16) -> bool {
    status >= 500 && status != 501
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TransportError::Io(e) => write!(f, "{:?}: {e}", e.kind()),
            TransportError::Dns(m) => write!(f, "dns: {m}"),
            TransportError::Tls(m) => write!(f, "tls: {m}"),
            TransportError::Http(s @ (302 | 401 | 403)) => {
                write!(f, "http {s} instead of an upgrade: Cloudflare Access refused the edge credential")
            }
            TransportError::Http(s) => write!(f, "http {s} instead of an upgrade"),
            TransportError::Url(m) => write!(f, "url: {m}"),
            TransportError::ClosedBeforeBound {
                code: Some(c),
                reason,
            } => write!(f, "closed before bound: {c} {reason}"),
            TransportError::ClosedBeforeBound { code: None, .. } => {
                f.write_str("closed before bound")
            }
        }
    }
}

impl std::error::Error for TransportError {}

#[derive(Debug)]
pub enum OpenError {
    /// The gateway answered `error` and closed.
    Refused(Refusal),
    Transport(TransportError),
    /// The gateway spoke something that is not the contract (a binary or unparsable first
    /// message, or a `bound.gateway_version` this client does not serve).
    Protocol(String),
    /// A timer of [`OpenOptions`] elapsed.
    Timeout(Phase),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::Refused(r) => {
                write!(f, "gateway refused: {} ({})", r.code.as_str(), r.message)
            }
            OpenError::Transport(t) => write!(f, "transport: {t}"),
            OpenError::Protocol(m) => write!(f, "protocol: {m}"),
            OpenError::Timeout(Phase::Connect) => f.write_str("connect timed out"),
            OpenError::Timeout(Phase::Bind) => f.write_str("bind timed out"),
        }
    }
}

impl std::error::Error for OpenError {}

impl OpenError {
    /// [`Refusal::next`] for a refusal; [`Next::Resolve`] when nothing usable answered where
    /// the target points ([`TransportError::is_unreachable`], or a connect that timed out: a
    /// host that accepts TCP and never completes the upgrade); [`Next::RetrySame`] after
    /// [`BUSY_RETRY`], within the [`Wait::Busy`] budget, for a bind that timed out (the gateway upgraded and took the `bind`, so
    /// the target is live and nothing reached the guest: a guest slow or frozen past both
    /// timers, or a gateway of an older release whose timer was not shorter than ours);
    /// otherwise [`Next::Final`].
    pub fn next(&self) -> Next {
        match self {
            OpenError::Refused(r) => r.next(),
            OpenError::Transport(t) if t.is_unreachable() => Next::Resolve,
            OpenError::Timeout(Phase::Connect) => Next::Resolve,
            OpenError::Timeout(Phase::Bind) => Next::RetrySame { after: BUSY_RETRY, wait: Wait::Busy },
            OpenError::Transport(_) | OpenError::Protocol(_) => Next::Final,
        }
    }
}

/// A close frame with a gateway close code: 4400 protocol, 4401 unauthorized, 4409 moved, or any
/// other code that is not the normal 1000.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Closed {
    pub code: u16,
    pub reason: String,
}

impl Closed {
    pub fn is_moved(&self) -> bool {
        self.code == close_code::MOVED
    }
    pub fn is_unauthorized(&self) -> bool {
        self.code == close_code::UNAUTHORIZED
    }
}

impl std::fmt::Display for Closed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "gateway closed with {} ({})", self.code, self.reason)
    }
}

impl std::error::Error for Closed {}

/// Why [`HandsConn::recv_json`] could not return a frame.
#[derive(Debug)]
pub enum RecvError {
    /// A close frame with a non-normal code (see [`Closed`]).
    Closed(Closed),
    /// Not the contract: a text message after `bound`, a `DATA` frame outside a file transfer, a
    /// message that is not exactly one frame, or a frame whose JSON does not parse as `T`.
    Protocol(String),
    /// The socket failed, including a reset without a close handshake (`ConnectionReset`).
    Io(io::Error),
}

impl std::fmt::Display for RecvError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RecvError::Closed(c) => write!(f, "{c}"),
            RecvError::Protocol(m) => write!(f, "protocol: {m}"),
            RecvError::Io(e) => write!(f, "io: {e}"),
        }
    }
}

impl std::error::Error for RecvError {}

/// A frame from the guest: JSON, or a `DATA` frame's bytes (only a file transfer carries those).
#[derive(Debug)]
pub enum Incoming<T> {
    Json(T),
    Data(Vec<u8>),
}

/// What the guest said of a file before its bytes (`file_meta`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileMeta {
    pub size: u64,
    /// Lowercase hex SHA-256.
    pub sha256: String,
    pub media_type: Option<String>,
}

/// A whole file read with [`HandsConn::file_get`], checked against its meta.
#[derive(Debug)]
pub struct FileGot {
    pub meta: FileMeta,
    pub data: Vec<u8>,
    pub result: HandsResult,
}

/// What [`FileError::Unsupported`] says, for the caller to show.
pub const GUEST_TOO_OLD: &str = "this sandbox's guest is too old to transfer files";

/// Why a file transfer failed.
#[derive(Debug)]
pub enum FileError {
    /// The guest doesn't advertise [`CAP_FILE_TRANSFER`]: nothing was sent.
    Unsupported,
    /// The guest's `is_error` result (missing, too big, not a regular file, a read error).
    Failed(HandsResult),
    /// The guest's `error` frame (e.g. `busy` before anything ran: [`guest_error_next`]).
    Guest(ErrorBody),
    /// The bytes don't match what the guest announced.
    Integrity(String),
    /// Frames out of the contract's order.
    Protocol(String),
    Recv(RecvError),
    Send(io::Error),
    /// The gateway closed normally before the guest's answer.
    Closed,
}

impl std::fmt::Display for FileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FileError::Unsupported => f.write_str(GUEST_TOO_OLD),
            FileError::Failed(r) => f.write_str(&result_text(r)),
            FileError::Guest(e) => write!(f, "{}: {}", e.code, e.message),
            FileError::Integrity(m) | FileError::Protocol(m) => f.write_str(m),
            FileError::Recv(e) => write!(f, "{e}"),
            FileError::Send(e) => write!(f, "sending failed: {e}"),
            FileError::Closed => f.write_str("the connection closed before the guest answered"),
        }
    }
}

impl std::error::Error for FileError {}

/// A result's text content, joined (what the model would read).
pub fn result_text(r: &HandsResult) -> String {
    let parts: Vec<&str> = r
        .content
        .iter()
        .filter_map(|c| match c {
            nest_protocol::guest::ToolContent::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    if parts.is_empty() { "the guest refused it".into() } else { parts.join(" ") }
}

/// Lowercase hex SHA-256, as the guest and AgentDO write it.
pub fn sha256_hex(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

fn ws_io(e: WsError) -> io::Error {
    match e {
        WsError::Io(io) => io,
        other => io::Error::other(other.to_string()),
    }
}

fn data_message(bytes: &[u8]) -> io::Result<Message> {
    let frame = frame::encode(Kind::Data, bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;
    Ok(Message::Binary(frame.into()))
}

/// One WebSocket read after `bound`: `None` to read again (a ping, a pong), else the answer.
fn decode<T: serde::de::DeserializeOwned>(next: Option<Result<Message, WsError>>) -> Option<Result<Option<Incoming<T>>, RecvError>> {
    Some(match next {
        None => Ok(None),
        Some(Ok(Message::Binary(b))) => match frame::one_frame(&b) {
            Err(e) => Err(RecvError::Protocol(e.to_string())),
            Ok((Kind::Data, payload)) => Ok(Some(Incoming::Data(payload.to_vec()))),
            Ok((Kind::Json, payload)) => serde_json::from_slice(payload)
                .map(|v| Some(Incoming::Json(v)))
                .map_err(|e| RecvError::Protocol(format!("guest frame: {e}"))),
        },
        Some(Ok(Message::Close(cf))) => match cf {
            Some(cf) if cf.code != CloseCode::Normal => Err(RecvError::Closed(Closed { code: u16::from(cf.code), reason: cf.reason.to_string() })),
            _ => Ok(None),
        },
        Some(Ok(Message::Text(_))) => Err(RecvError::Protocol("text message after bound".into())),
        Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => return None,
        Some(Err(WsError::Protocol(ProtocolError::ResetWithoutClosingHandshake))) => Err(RecvError::Io(io::Error::new(
            io::ErrorKind::ConnectionReset,
            "gateway reset the connection without a close handshake",
        ))),
        Some(Err(WsError::Io(e))) => Err(RecvError::Io(e)),
        Some(Err(e)) => Err(RecvError::Protocol(e.to_string())),
    })
}

fn transport(e: WsError) -> OpenError {
    OpenError::Transport(match e {
        // tokio-rustls reports a failed handshake (certificate verification included) as an
        // `InvalidData` io error wrapping the rustls error.
        WsError::Io(io) => match io
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<rustls::Error>())
        {
            Some(t) => TransportError::Tls(t.to_string()),
            None => TransportError::Io(io),
        },
        WsError::Tls(t) => TransportError::Tls(t.to_string()),
        WsError::Http(resp) => TransportError::Http(resp.status().as_u16()),
        WsError::Url(u) => TransportError::Url(u.to_string()),
        WsError::ConnectionClosed | WsError::AlreadyClosed | WsError::Protocol(_) => {
            TransportError::ClosedBeforeBound {
                code: None,
                reason: e.to_string(),
            }
        }
        other => TransportError::Url(other.to_string()),
    })
}

fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(frame::MAX_WS_MESSAGE))
        .max_frame_size(Some(frame::MAX_WS_MESSAGE))
}

/// TLS for `wss://`: the process's installed rustls provider if there is one (the runner installs
/// aws-lc-rs), else ring; webpki roots; no client auth. Independent of workspace feature
/// unification.
fn tls_connector() -> Connector {
    let provider = rustls::crypto::CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| Arc::new(rustls::crypto::ring::default_provider()));
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("rustls default protocol versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
    Connector::Rustls(Arc::new(config))
}

fn is_loopback(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    h.eq_ignore_ascii_case("localhost")
        || h.parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// One bound connection to a sandbox's gateway, ready for exactly one hands call.
pub struct HandsConn {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    guest: GuestInfo,
    gateway_version: u32,
    /// The binding's claims (the gateway verified them before `bound`).
    claims: Option<BindingClaims>,
    /// [`OpenOptions::keepalive`].
    keepalive: Duration,
}

impl std::fmt::Debug for HandsConn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HandsConn")
            .field("guest", &self.guest)
            .field("gateway_version", &self.gateway_version)
            .finish_non_exhaustive()
    }
}

impl HandsConn {
    /// The sandbox epoch this connection is bound to, from the binding's claims: the epoch the
    /// first frame must carry (the gateway closes with 4401 on any other).
    pub fn epoch(&self) -> Option<Epoch> {
        self.claims.as_ref().map(|c| c.epoch)
    }
}

/// Open a WebSocket to `target.url` + `/hands`, send `bind`, and wait for `bound`.
pub async fn open(target: &HandsTarget, opts: &OpenOptions) -> Result<HandsConn, OpenError> {
    let url = format!("{}{}", target.url.trim_end_matches('/'), ROUTE_HANDS);
    let mut req = url
        .as_str()
        .into_client_request()
        .map_err(|e| OpenError::Transport(TransportError::Url(e.to_string())))?;
    let scheme = req.uri().scheme_str().unwrap_or("").to_string();
    if !matches!(scheme.as_str(), "ws" | "wss") {
        return Err(OpenError::Transport(TransportError::Url(format!(
            "scheme {scheme:?} is not ws or wss"
        ))));
    }
    if let Some(edge) = &target.edge {
        let host = req.uri().host().unwrap_or("").to_string();
        if scheme == "ws" && !is_loopback(&host) {
            return Err(OpenError::Transport(TransportError::Url(format!(
                "an edge credential must not travel in cleartext to {host}; use wss://"
            ))));
        }
        let bad = |what: &str| {
            OpenError::Transport(TransportError::Url(format!(
                "edge {what} is not a valid header value"
            )))
        };
        let id = HeaderValue::from_str(&edge.client_id).map_err(|_| bad("client id"))?;
        let mut secret =
            HeaderValue::from_str(edge.client_secret.expose()).map_err(|_| bad("client secret"))?;
        secret.set_sensitive(true);
        req.headers_mut().insert(EDGE_CLIENT_ID_HEADER, id);
        req.headers_mut().insert(EDGE_CLIENT_SECRET_HEADER, secret);
    }
    let claims = binding_claims(target);
    tracing::debug!(
        url = %url,
        sandbox = claims.as_ref().map(|c| c.sandbox.0.as_str()).unwrap_or("?"),
        epoch = claims.as_ref().map(|c| c.epoch.0),
        "opening hands connection"
    );
    let host = req.uri().host().unwrap_or("").to_string();
    let port = req.uri().port_u16().unwrap_or(if scheme == "wss" { 443 } else { 80 });
    let connector = (scheme == "wss").then(tls_connector);
    let (mut ws, _) = tokio::time::timeout(opts.connect_timeout, async {
        // Resolve and connect here so a hostname that no longer exists is its own error (not
        // an io error of no particular kind); TLS still verifies and names the hostname.
        let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
            .await
            .map_err(|e| OpenError::Transport(TransportError::Dns(format!("{host}: {e}"))))?
            .collect();
        if addrs.is_empty() {
            return Err(OpenError::Transport(TransportError::Dns(format!("{host}: no addresses"))));
        }
        let stream = TcpStream::connect(addrs.as_slice())
            .await
            .map_err(|e| OpenError::Transport(TransportError::Io(e)))?;
        client_async_tls_with_config(req, stream, Some(ws_config()), connector)
            .await
            .map_err(transport)
    })
    .await
    .map_err(|_| OpenError::Timeout(Phase::Connect))??;
    let bind = ClientMessage::Bind {
        binding: target.binding.expose().to_string(),
        protocol_version: target.guest.protocol_version,
        gateway_version: PROTOCOL_VERSION,
    };
    let first = tokio::time::timeout(opts.bind_timeout, async {
        ws.send(Message::text(
            serde_json::to_string(&bind).expect("protocol types serialize"),
        ))
        .await
        .map_err(transport)?;
        loop {
            match ws.next().await {
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                other => break Ok(other),
            }
        }
    })
    .await
    .map_err(|_| OpenError::Timeout(Phase::Bind))??;
    match first {
        Some(Ok(Message::Text(t))) => match serde_json::from_str::<GatewayMessage>(&t) {
            Ok(GatewayMessage::Bound {
                guest,
                gateway_version,
            }) => {
                if !(MIN_SUPPORTED_PROTOCOL_VERSION..=PROTOCOL_VERSION).contains(&gateway_version) {
                    return Err(OpenError::Protocol(format!(
                        "bound names gateway version {gateway_version}, outside [{MIN_SUPPORTED_PROTOCOL_VERSION}, {PROTOCOL_VERSION}]"
                    )));
                }
                Ok(HandsConn {
                    ws,
                    guest,
                    gateway_version,
                    claims,
                    keepalive: opts.keepalive,
                })
            }
            Ok(GatewayMessage::Error {
                error,
                retry_after_ms,
                reason,
                ..
            }) => Err(OpenError::Refused(Refusal {
                code: RefusalCode::parse(&error.code),
                message: error.message,
                retryable: error.retryable,
                retry_after_ms,
                reason: reason.filter(|r| *r != RefusalReason::Unknown),
            })),
            Err(e) => Err(OpenError::Protocol(format!(
                "first message is not a gateway message: {e}"
            ))),
        },
        Some(Ok(Message::Close(cf))) => {
            Err(OpenError::Transport(TransportError::ClosedBeforeBound {
                code: cf.as_ref().map(|c| u16::from(c.code)),
                reason: cf.map(|c| c.reason.to_string()).unwrap_or_default(),
            }))
        }
        None => Err(OpenError::Transport(TransportError::ClosedBeforeBound {
            code: None,
            reason: String::new(),
        })),
        Some(Ok(Message::Binary(_))) => {
            Err(OpenError::Protocol("binary message before bound".into()))
        }
        Some(Ok(_)) => Err(OpenError::Protocol(
            "unexpected message before bound".into(),
        )),
        Some(Err(e)) => Err(transport(e)),
    }
}

impl HandsConn {
    /// The guest's version and capabilities as the gateway reported them in `bound` (authoritative).
    pub fn guest(&self) -> &GuestInfo {
        &self.guest
    }

    /// The gateway protocol version the gateway chose.
    pub fn gateway_version(&self) -> u32 {
        self.gateway_version
    }

    /// Send one JSON frame (a `HandsRequest`, a `cancel`, a `call_status`) as one binary message.
    /// A payload over the frame limit is `InvalidInput`.
    pub async fn send_json<T: serde::Serialize>(&mut self, v: &T) -> io::Result<()> {
        let bytes = frame::encode_json(v)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;
        self.ws.send(Message::Binary(bytes.into())).await.map_err(ws_io)
    }

    /// The next JSON frame from the guest. `Ok(None)` only when the gateway closed normally (a
    /// close frame with code 1000, or EOF after the close handshake); any other close code is
    /// [`RecvError::Closed`]; a reset without a close handshake is [`RecvError::Io`]
    /// (`ConnectionReset`); a text message, a `DATA` frame or a message that is not exactly one
    /// frame is [`RecvError::Protocol`]. Cancel-safe: a frame that arrives while the future is
    /// dropped is returned by the next call. While it waits it pings the gateway every
    /// [`OpenOptions::keepalive`], so a call that is quiet for minutes isn't dropped as idle. The
    /// interval starts with each call: a caller that polls with a shorter timeout never pings.
    pub async fn recv_json<T: serde::de::DeserializeOwned>(
        &mut self,
    ) -> Result<Option<T>, RecvError> {
        match self.recv_frame().await? {
            None => Ok(None),
            Some(Incoming::Json(v)) => Ok(Some(v)),
            Some(Incoming::Data(_)) => Err(RecvError::Protocol("data frame on the hands channel".into())),
        }
    }

    /// [`HandsConn::recv_json`], also taking `DATA` frames (a file transfer's bytes).
    pub async fn recv_frame<T: serde::de::DeserializeOwned>(
        &mut self,
    ) -> Result<Option<Incoming<T>>, RecvError> {
        loop {
            let next = match tokio::time::timeout(self.keepalive, self.ws.next()).await {
                Ok(next) => next,
                Err(_) => {
                    // Quiet for a whole interval: a ping. A connection that can't take one has
                    // failed, and the read that follows says how.
                    let _ = self.ws.send(Message::Ping(Vec::new().into())).await;
                    continue;
                }
            };
            if let Some(r) = decode(next) {
                return r;
            }
        }
    }

    /// Send one `DATA` frame (a `FilePut`'s bytes) as one binary message.
    pub async fn send_data(&mut self, bytes: &[u8]) -> io::Result<()> {
        let message = data_message(bytes)?;
        self.ws.send(message).await.map_err(ws_io)
    }

    /// Whether the guest serves `FileGet` and `FilePut` ([`CAP_FILE_TRANSFER`] in what the gateway
    /// reported in `bound`).
    pub fn supports_file_transfer(&self) -> bool {
        self.guest.capabilities.iter().any(|c| c == CAP_FILE_TRANSFER)
    }

    /// Run a `FileGet` request and read the whole file: `file_meta`, the `DATA` frames, then the
    /// `result`. The bytes are checked against the meta's `size` and `sha256`, and never exceed
    /// the request's `max_bytes`. Refused with [`FileError::Unsupported`], before anything is
    /// sent, when the guest doesn't advertise [`CAP_FILE_TRANSFER`].
    pub async fn file_get(&mut self, req: &HandsRequest) -> Result<FileGot, FileError> {
        let max = match &req.op {
            HandsOp::FileGet(g) => g.max_bytes,
            other => return Err(FileError::Protocol(format!("file_get with a {} request", other.tool_name()))),
        };
        self.start_file_op(req).await?;
        let mut meta: Option<FileMeta> = None;
        let mut data: Vec<u8> = Vec::new();
        loop {
            match self.recv_frame::<HandsResponse>().await.map_err(FileError::Recv)? {
                None => return Err(FileError::Closed),
                Some(Incoming::Json(HandsResponse::Started { .. })) => {}
                Some(Incoming::Json(HandsResponse::FileMeta { size, sha256, media_type, .. })) => {
                    if meta.is_some() {
                        return Err(FileError::Protocol("a second file_meta".into()));
                    }
                    if size > max {
                        return Err(FileError::Integrity(format!("the guest announced {size} bytes, over the {max} asked for")));
                    }
                    data.reserve_exact(size as usize);
                    meta = Some(FileMeta { size, sha256, media_type });
                }
                Some(Incoming::Data(bytes)) => {
                    let Some(m) = &meta else { return Err(FileError::Protocol("a DATA frame before file_meta".into())) };
                    if (data.len() + bytes.len()) as u64 > m.size {
                        return Err(FileError::Integrity(format!("the guest sent more than the {} bytes it announced", m.size)));
                    }
                    data.extend_from_slice(&bytes);
                }
                Some(Incoming::Json(HandsResponse::Result { result, .. })) => {
                    if result.is_error {
                        return Err(FileError::Failed(result));
                    }
                    let Some(meta) = meta else { return Err(FileError::Protocol("a FileGet result without file_meta".into())) };
                    if data.len() as u64 != meta.size {
                        return Err(FileError::Integrity(format!("got {} of the {} bytes announced", data.len(), meta.size)));
                    }
                    if sha256_hex(&data) != meta.sha256 {
                        return Err(FileError::Integrity("the bytes don't match the announced sha256 (the file changed while it was read)".into()));
                    }
                    return Ok(FileGot { meta, data, result });
                }
                Some(Incoming::Json(HandsResponse::Error { error, .. })) => return Err(FileError::Guest(error)),
            }
        }
    }

    /// Run a `FileGet` request only up to its `file_meta` (size and digest of the file there), then
    /// stop reading: the caller hangs up, which abandons the transfer. A missing file, or one over
    /// `max_bytes`, is the guest's `is_error` result ([`FileError::Failed`]).
    pub async fn file_stat(&mut self, req: &HandsRequest) -> Result<FileMeta, FileError> {
        if !matches!(req.op, HandsOp::FileGet(_)) {
            return Err(FileError::Protocol(format!("file_stat with a {} request", req.op.tool_name())));
        }
        self.start_file_op(req).await?;
        loop {
            match self.recv_frame::<HandsResponse>().await.map_err(FileError::Recv)? {
                None => return Err(FileError::Closed),
                Some(Incoming::Json(HandsResponse::Started { .. })) => {}
                Some(Incoming::Json(HandsResponse::FileMeta { size, sha256, media_type, .. })) => {
                    return Ok(FileMeta { size, sha256, media_type });
                }
                Some(Incoming::Data(_)) => return Err(FileError::Protocol("a DATA frame before file_meta".into())),
                Some(Incoming::Json(HandsResponse::Result { result, .. })) if result.is_error => return Err(FileError::Failed(result)),
                Some(Incoming::Json(HandsResponse::Result { .. })) => {
                    return Err(FileError::Protocol("a FileGet result without file_meta".into()));
                }
                Some(Incoming::Json(HandsResponse::Error { error, .. })) => return Err(FileError::Guest(error)),
            }
        }
    }

    /// Run a `FilePut` request: the request, then `data` as `DATA` frames of at most
    /// [`FILE_DATA_FRAME_MAX`], then the guest's `result` (`Ok` even when it is `is_error`: an
    /// existing file under `no_clobber`, a digest mismatch). The guest may answer before it has
    /// read every byte; sending stops at its first answer. `data` must be the request's `size`
    /// bytes. Refused with [`FileError::Unsupported`], before anything is sent, when the guest
    /// doesn't advertise [`CAP_FILE_TRANSFER`].
    pub async fn file_put(&mut self, req: &HandsRequest, data: &[u8]) -> Result<HandsResult, FileError> {
        match &req.op {
            HandsOp::FilePut(p) if p.size == data.len() as u64 => {}
            HandsOp::FilePut(p) => {
                return Err(FileError::Protocol(format!("file_put of {} bytes for a request of {}", data.len(), p.size)));
            }
            other => return Err(FileError::Protocol(format!("file_put with a {} request", other.tool_name()))),
        }
        self.start_file_op(req).await?;
        // Send and read at once, so an early answer (and a guest that stopped reading) ends the
        // upload instead of blocking it on a full socket.
        let early = {
            let (mut sink, mut stream) = (&mut self.ws).split();
            let sending = async {
                for chunk in data.chunks(FILE_DATA_FRAME_MAX) {
                    sink.send(data_message(chunk)?).await.map_err(ws_io)?;
                }
                Ok::<(), io::Error>(())
            };
            let answer = async {
                loop {
                    if let Some(r) = decode::<HandsResponse>(stream.next().await) {
                        break r;
                    }
                }
            };
            tokio::pin!(sending, answer);
            tokio::select! {
                sent = &mut sending => match sent {
                    Ok(()) => None,
                    // The guest may have answered and closed: what it said is still readable.
                    Err(e) => match tokio::time::timeout(CLOSE_TIMEOUT, &mut answer).await {
                        Ok(r) => Some(r),
                        Err(_) => return Err(FileError::Send(e)),
                    },
                },
                r = &mut answer => Some(r),
            }
        };
        let mut next = early;
        loop {
            let frame = match next.take() {
                Some(r) => r,
                None => self.recv_frame::<HandsResponse>().await,
            };
            match frame.map_err(FileError::Recv)? {
                None => return Err(FileError::Closed),
                Some(Incoming::Json(HandsResponse::Result { result, .. })) => return Ok(result),
                Some(Incoming::Json(HandsResponse::Error { error, .. })) => return Err(FileError::Guest(error)),
                Some(Incoming::Json(HandsResponse::Started { .. })) => {}
                Some(Incoming::Json(HandsResponse::FileMeta { .. })) | Some(Incoming::Data(_)) => {
                    return Err(FileError::Protocol("file_meta or DATA in answer to a FilePut".into()));
                }
            }
        }
    }

    /// The capability check, then the request frame.
    async fn start_file_op(&mut self, req: &HandsRequest) -> Result<(), FileError> {
        if !self.supports_file_transfer() {
            return Err(FileError::Unsupported);
        }
        self.send_json(req).await.map_err(FileError::Send)
    }

    /// Hang up with an empty reason: a close frame, the handshake drained for at most
    /// [`CLOSE_TIMEOUT`], then drop. Dropping without calling this hangs up too; this one lets
    /// the gateway tell a deliberate cancel from a crash.
    pub async fn close(self) {
        self.close_with_reason("").await;
    }

    /// [`HandsConn::close`] with a reason in the close frame (for the gateway's logs).
    pub async fn close_with_reason(mut self, reason: &str) {
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, async {
            let _ = self
                .ws
                .close(Some(CloseFrame {
                    code: CloseCode::Normal,
                    reason: reason.to_string().into(),
                }))
                .await;
            while let Some(Ok(_)) = self.ws.next().await {}
        })
        .await;
    }
}
