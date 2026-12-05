//! `FileGet` and `FilePut`: the runner moves a file's bytes out of and into the sandbox
//! (capability `file_transfer`). Not model tools, and outside the Read records.
//!
//! Both run on a blocking thread with the sandbox user's filesystem identity (see
//! [`super::blocking`]). `FileGet` hashes the file, sends `file_meta`, then streams it again in
//! `DATA` frames through the bounded [`Out`] queue, so at most a few frames are in memory.
//! `FilePut` writes the host's `DATA` frames to a temporary file beside the target, checks the
//! size and digest, and renames it into place.

use std::ffi::CString;
use std::fs::File;
use std::io::{Read, Seek, Write};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use nest_protocol::control::MAX_FILE_BYTES;
use nest_protocol::guest::{FILE_DATA_FRAME_MAX, FilePutInput, HandsDetail, HandsResponse, HandsResult, error_code};
use nest_protocol::model::{AgentId, ErrorBody};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::{Out, text};
use crate::framed::err;
use crate::hands::files::{Refusal, open_regular};
use crate::state::{Guest, random_hex};

/// `file_path` as an absolute path: absolute as given, or `~` / `~/…` under the agent's `HOME`
/// (the sandbox user's home). Anything else is `bad_request`.
pub fn expand(guest: &Guest, agent: &AgentId, file_path: &str) -> Result<PathBuf, ErrorBody> {
    if file_path.starts_with('/') {
        return Ok(file_path.into());
    }
    let Some(rest) = (if file_path == "~" { Some("") } else { file_path.strip_prefix("~/") }) else {
        return Err(err(error_code::BAD_REQUEST, format!("file_path must be absolute or start with ~/, got {file_path:?}"), false));
    };
    let home = guest.exec_ctx(agent)?.env.into_iter().find(|(k, _)| k == "HOME").map(|(_, v)| v);
    match home {
        Some(h) if h.starts_with('/') => Ok(Path::new(&h).join(rest)),
        _ => Err(err(error_code::INTERNAL, "the sandbox user has no absolute HOME to expand ~ against", false)),
    }
}

fn hex(digest: &[u8]) -> String {
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Media type sniffed from a file's first bytes: the image types `Read` knows, and PDF.
pub fn media_type(head: &[u8]) -> Option<&'static str> {
    super::read::image_type(head).or_else(|| head.starts_with(b"%PDF-").then_some("application/pdf"))
}

/// Read until `buf` is full or EOF; the bytes read.
fn fill(r: &mut impl Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match r.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(n)
}

fn get_detail(path: &Path, size: u64) -> HandsDetail {
    HandsDetail::FileGet { path: path.display().to_string(), size }
}

/// `FileGet`. An `is_error` result and no `file_meta` for a missing, unreadable, non-regular or
/// too-big file; otherwise `file_meta`, the `DATA` frames, and a result. A file that changes
/// between the hashing pass and the sending pass ends with an `is_error` result (the host also
/// checks the bytes against `file_meta`).
pub fn get(path: &Path, max_bytes: u64, call_id: &str, out: &mpsc::Sender<Out>, cancel: &CancellationToken) -> Result<HandsResult, ErrorBody> {
    let fail = |msg: String| Ok(text(true, msg, get_detail(path, 0)));
    let interrupted = || Ok(text(true, "[Interrupted]", get_detail(path, 0)));
    let (mut file, meta) = match open_regular(path, false) {
        Ok(v) => v,
        Err(Refusal::Missing) => return fail(format!("File does not exist: {}", path.display())),
        Err(Refusal::Directory) => return fail(format!("{} is a directory, not a file.", path.display())),
        Err(Refusal::NotRegular) => return fail(format!("{} is not a regular file (FIFO, socket or device).", path.display())),
        Err(Refusal::Io(e)) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return fail(format!("Permission denied: {}", path.display()));
        }
        Err(Refusal::Io(e)) => return fail(format!("Could not read {}: {e}", path.display())),
    };
    let too_big = |n: u64| format!("{} is {n} bytes, over the limit of {max_bytes} bytes.", path.display());
    if meta.len() > max_bytes {
        return fail(too_big(meta.len()));
    }
    // Pass 1: size, digest and media type, reading at most one byte past the limit.
    let mut buf = vec![0u8; FILE_DATA_FRAME_MAX];
    let mut hasher = Sha256::new();
    let (mut size, mut head) = (0u64, None);
    {
        let mut r = (&file).take(max_bytes.saturating_add(1));
        loop {
            if cancel.is_cancelled() {
                return interrupted();
            }
            let n = match fill(&mut r, &mut buf) {
                Ok(n) => n,
                Err(e) => return fail(format!("Could not read {}: {e}", path.display())),
            };
            if n == 0 {
                break;
            }
            head.get_or_insert_with(|| media_type(&buf[..n.min(16)]));
            hasher.update(&buf[..n]);
            size += n as u64;
        }
    }
    if size > max_bytes {
        return fail(too_big(size));
    }
    let sha256 = hex(&hasher.finalize());
    let meta = HandsResponse::FileMeta {
        call_id: call_id.to_string(),
        size,
        sha256: sha256.clone(),
        media_type: head.flatten().map(str::to_string),
    };
    if out.blocking_send(Out::Json(meta)).is_err() {
        return interrupted();
    }
    // Pass 2: the bytes, at most `size` of them, hashed again.
    if let Err(e) = file.rewind() {
        return fail(format!("Could not read {}: {e}", path.display()));
    }
    let mut hasher = Sha256::new();
    let mut sent = 0u64;
    let mut r = (&file).take(size);
    loop {
        if cancel.is_cancelled() {
            return interrupted();
        }
        let mut chunk = vec![0u8; FILE_DATA_FRAME_MAX];
        let n = match fill(&mut r, &mut chunk) {
            Ok(n) => n,
            Err(e) => return fail(format!("Could not read {} after {sent} of {size} bytes: {e}", path.display())),
        };
        if n == 0 {
            break;
        }
        chunk.truncate(n);
        hasher.update(&chunk);
        sent += n as u64;
        if out.blocking_send(Out::Data(chunk)).is_err() {
            return interrupted();
        }
    }
    if sent != size || hex(&hasher.finalize()) != sha256 {
        return fail(format!("{} changed while it was being read; try again.", path.display()));
    }
    Ok(text(false, format!("Sent {} ({size} bytes).", path.display()), get_detail(path, size)))
}

fn put_detail(path: &Path, size: u64) -> HandsDetail {
    HandsDetail::FilePut { path: path.display().to_string(), size }
}

/// Checks on a `FilePut` before any byte is read: a malformed `sha256` is `bad_request`; a size
/// over [`MAX_FILE_BYTES`] or a path without a file name is an `is_error` result (`Some`).
pub fn check_put(path: &Path, input: &FilePutInput) -> Result<Option<HandsResult>, ErrorBody> {
    if input.sha256.len() != 64 || !input.sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(err(error_code::BAD_REQUEST, format!("sha256 must be 64 lowercase hex digits, got {:?}", input.sha256), false));
    }
    let fail = |msg: String| Ok(Some(text(true, msg, put_detail(path, 0))));
    if input.size > MAX_FILE_BYTES {
        return fail(format!("The file is {} bytes, over the limit of {MAX_FILE_BYTES} bytes.", input.size));
    }
    if path.file_name().is_none() || path.parent().is_none() {
        return fail(format!("{} does not name a file.", path.display()));
    }
    Ok(None)
}

/// Removes the temporary file unless disarmed (the rename took it).
struct TempFile(Option<PathBuf>);

impl Drop for TempFile {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// `rename(from, to)` failing with `EEXIST` if `to` exists (`renameat2(RENAME_NOREPLACE)`, or a
/// hard link where the filesystem lacks it), so `no_clobber` holds against a racing writer.
fn rename_noreplace(from: &Path, to: &Path) -> std::io::Result<()> {
    let (f, t) = (CString::new(from.as_os_str().as_bytes())?, CString::new(to.as_os_str().as_bytes())?);
    // SAFETY: two NUL-terminated paths; the raw syscall, as not every libc wraps renameat2.
    let r = unsafe {
        let cwd = libc::AT_FDCWD as libc::c_long;
        libc::syscall(libc::SYS_renameat2, cwd, f.as_ptr(), cwd, t.as_ptr(), libc::RENAME_NOREPLACE as libc::c_long)
    };
    if r == 0 {
        return Ok(());
    }
    let e = std::io::Error::last_os_error();
    if !matches!(e.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS)) {
        return Err(e);
    }
    std::fs::hard_link(from, to)?;
    std::fs::remove_file(from)
}

/// `FilePut`, after [`check_put`]: create the parents, take exactly `size` bytes of `DATA` into a
/// temporary file beside the target, check them, and rename it into place. Every failure removes
/// the temporary file, so the path never holds a partial file.
pub fn put(path: &Path, input: &FilePutInput, mut data: mpsc::Receiver<Vec<u8>>, cancel: &CancellationToken) -> Result<HandsResult, ErrorBody> {
    let fail = |msg: String| Ok(text(true, msg, put_detail(path, 0)));
    let exists = || format!("{} already exists (no_clobber).", path.display());
    match std::fs::symlink_metadata(path) {
        Ok(_) if input.no_clobber => return fail(exists()),
        Ok(m) if m.is_dir() => return fail(format!("{} is a directory.", path.display())),
        _ => {}
    }
    let dir = path.parent().unwrap_or(Path::new("/"));
    if let Err(e) = std::fs::create_dir_all(dir) {
        return fail(format!("Could not create {}: {e}", dir.display()));
    }
    let tmp_path = dir.join(format!(".nest-put-{}", random_hex(8)));
    let mut tmp: File = match std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp_path) {
        Ok(f) => f,
        Err(e) => return fail(format!("Could not create a file in {}: {e}", dir.display())),
    };
    let mut guard = TempFile(Some(tmp_path.clone()));
    let mut hasher = Sha256::new();
    let mut got = 0u64;
    while got < input.size {
        let Some(chunk) = data.blocking_recv() else {
            return if cancel.is_cancelled() {
                Ok(text(true, "[Interrupted]", put_detail(path, 0)))
            } else {
                fail(format!("The transfer ended after {got} of {} bytes.", input.size))
            };
        };
        if cancel.is_cancelled() {
            return Ok(text(true, "[Interrupted]", put_detail(path, 0)));
        }
        if chunk.len() > FILE_DATA_FRAME_MAX {
            return fail(format!("A DATA frame of {} bytes is over the limit of {FILE_DATA_FRAME_MAX} bytes.", chunk.len()));
        }
        got += chunk.len() as u64;
        if got > input.size {
            return fail(format!("Received more than the announced {} bytes.", input.size));
        }
        hasher.update(&chunk);
        if let Err(e) = tmp.write_all(&chunk) {
            return fail(format!("Could not write {}: {e}", tmp_path.display()));
        }
    }
    drop(data);
    let sha256 = hex(&hasher.finalize());
    if sha256 != input.sha256 {
        return fail(format!("sha256 mismatch: expected {}, got {sha256}; nothing was written.", input.sha256));
    }
    if let Err(e) = tmp.sync_all() {
        return fail(format!("Could not write {}: {e}", tmp_path.display()));
    }
    drop(tmp);
    if cancel.is_cancelled() {
        return Ok(text(true, "[Interrupted]", put_detail(path, 0)));
    }
    let renamed = if input.no_clobber { rename_noreplace(&tmp_path, path) } else { std::fs::rename(&tmp_path, path) };
    match renamed {
        Ok(()) => guard.0 = None,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return fail(exists()),
        Err(e) => return fail(format!("Could not move the file into place at {}: {e}", path.display())),
    }
    Ok(text(false, format!("Wrote {} bytes to {}.", input.size, path.display()), put_detail(path, input.size)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_the_media_types_the_contract_names() {
        let cases: [(&[u8], Option<&str>); 6] = [
            (b"\x89PNG\r\n\x1a\nxxxx", Some("image/png")),
            (&[0xFF, 0xD8, 0xFF, 0xE0], Some("image/jpeg")),
            (b"GIF89a....", Some("image/gif")),
            (b"RIFF\0\0\0\0WEBPVP8 ", Some("image/webp")),
            (b"%PDF-1.7\n", Some("application/pdf")),
            (b"hello, world", None),
        ];
        for (head, want) in cases {
            assert_eq!(media_type(head), want, "{head:?}");
        }
    }

    #[test]
    fn hex_is_lowercase_sha256() {
        // sha256("abc"), FIPS 180-2 appendix B.1.
        assert_eq!(hex(&Sha256::digest(b"abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
