// Sandbox files (docs/control-plane/durable-objects/agent/#sandbox-files): the `files` table AgentDO keeps
// for its agent's files in R2 (`files/<agent>/<fil>`), the buffer of a runner's upload, and the pure
// decisions about names, sandbox paths and the lines an inbox message's text gets. Nothing here awaits.
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import type { FileDelivery, FileRef } from "../protocol/control";
import { MAX_FILE_BYTES } from "../protocol/control";
import { storedEnum } from "./stored";
import { b64url } from "./util";

/** A file is kept this long after it was stored, then deleted with its R2 object (the `files` deadline). */
export const FILE_RETENTION_MS = 7 * 86_400_000;
/** A delivered file's signed URL is valid this long from when the message carrying it is sent. */
export const FILE_URL_TTL_MS = 60 * 60_000;
/** A reservation (`pending`) never committed in this long is swept with any object its writer left. */
export const FILE_PENDING_MS = 60 * 60_000;
/** A runner's upload not finished in this long is dropped (its runner reconnects from offset 0 anyway). */
export const FILE_UPLOAD_STALE_MS = 60 * 60_000;
/** A stored display name is cut to this many characters; a sandbox path's file name to `PATH_NAME_MAX`. */
export const NAME_MAX = 255;
export const PATH_NAME_MAX = 100;
/** What a file id looks like (`newId("fil_")`); a route's `:file` must match it. */
export const FILE_ID = /^fil_[0-9A-Za-z]{1,64}$/;

/** `in`: an API client uploaded it (for an inbox message); `out`: the agent published it (`file_upload`). */
export const FileDirection = z.enum(["in", "out"]);
export type FileDirection = z.output<typeof FileDirection>;
/** `pending`: reserved, its bytes not yet in R2 for sure; `ready`: stored; `deleting`: going (retention, end). */
export const FileState = z.enum(["pending", "ready", "deleting"]);
export type FileState = z.output<typeof FileState>;

export const fileKey = (agent: string, id: string) => `files/${agent}/${id}`;

/** A file as a client lists it. */
export type ListedFile = FileRef & { direction: FileDirection; created_ms: number };

/** The files of an inbox message or a turn, as stored with it (no URL: signed whenever it is sent). */
export type StoredFiles = { file_refs?: FileRef[] };

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** A display name: the last path segment, without control characters, at most `NAME_MAX` characters; `file` if nothing is left. */
export function displayName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? "";
  const clean = Array.from(base.replace(CONTROL, "").trim()).slice(0, NAME_MAX).join("");
  return clean === "" || clean === "." || clean === ".." ? "file" : clean;
}

/**
 * The file name in a sandbox path: a basename with no control characters or `/`, leading dots made `_`
 * (never hidden, never `.` or `..`), at most `PATH_NAME_MAX` characters; `file` when nothing is left.
 */
export function sandboxName(raw: string): string {
  const base = (raw.split("/").pop() ?? "").replace(CONTROL, "").trim().replace(/^\.+/, "_");
  const cut = Array.from(base).slice(0, PATH_NAME_MAX).join("");
  return cut === "" ? "file" : cut;
}

/** Where a delivered file is put in the sandbox: AgentDO's choice, never a client's. */
export const sandboxPath = (f: Pick<FileRef, "id" | "name">) => `~/uploads/${f.id}/${sandboxName(f.name)}`;

/** A size as the agent reads it: `17 B`, `47.1 KiB`, `3.2 MiB` (1024-based, one decimal). */
export function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

/** The line a message's text gets for each of its files: where the runner puts it, or why it doesn't. */
export function fileLine(f: FileRef, delivered: boolean): string {
  return delivered
    ? `[file] ${f.name} (${humanSize(f.size)}) → ${sandboxPath(f)}`
    : `[file] ${f.name} (${humanSize(f.size)}): not delivered (this agent's runner can't receive files yet)`;
}

/** `text` with a line for each file appended. */
export function withFileLines(text: string, files: FileRef[], delivered: boolean): string {
  return files.length ? [text, ...files.map((f) => fileLine(f, delivered))].join("\n") : text;
}

/** A Worker-signed blob URL, as `signBlobUrl` makes it, but synchronous (so a resend re-signs in its own step). */
export function signBlobUrlSync(secret: string, baseUrl: string, key: string, expMs: number): string {
  const sig = b64url(new Uint8Array(createHmac("sha256", secret).update(`blob\n${key}\n${expMs}`).digest()));
  return `${baseUrl.replace(/\/$/, "")}/v1/blobs/${key.split("/").map(encodeURIComponent).join("/")}?exp=${expMs}&sig=${sig}`;
}

/** A file as delivered: its ref, a URL signed now, and its sandbox path. */
export function delivery(f: FileRef, agent: string, sign: (key: string) => string): FileDelivery {
  return { ...pickRef(f), url: sign(fileKey(agent, f.id)), path: sandboxPath(f) };
}

/** Just the `FileRef` fields (a stored or listed row carries more). */
export function pickRef(f: FileRef): FileRef {
  return { id: f.id, name: f.name, size: f.size, ...(f.media_type ? { media_type: f.media_type } : {}), sha256: f.sha256 };
}

/** A media type worth keeping: `type/subtype` with optional parameters, as an HTTP header carries it. */
const TOKEN = "[A-Za-z0-9!#$&^_.+-]+";
const MEDIA_TYPE = new RegExp(`^${TOKEN}/${TOKEN}(\\s*;\\s*${TOKEN}=(${TOKEN}|"[^"\\\\\\r\\n]*"))*$`);
export function mediaType(raw: string | null | undefined): string | undefined {
  const t = raw?.trim();
  return t && t.length <= 200 && MEDIA_TYPE.test(t) ? t : undefined;
}

/** `content-disposition` for a download: always an attachment, the name in RFC 8187 form. */
export function contentDisposition(name: string): string {
  const enc = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename*=UTF-8''${enc}`;
}

export const sha256Hex = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

// --- the table -------------------------------------------------------------------------------------

type FileRow = {
  id: string;
  direction: string;
  name: string;
  size: number;
  media_type: string | null;
  sha256: string;
  r2_key: string;
  created_ms: number;
  dedup: string | null;
  state: string;
};

export type StoredFile = ListedFile & { state: FileState; r2_key: string; dedup: string | null };

const fromRow = (r: FileRow): StoredFile => ({
  id: r.id, name: r.name, size: r.size, ...(r.media_type ? { media_type: r.media_type } : {}), sha256: r.sha256,
  direction: storedEnum(FileDirection, r.direction, "files.direction"), created_ms: r.created_ms,
  state: storedEnum(FileState, r.state, "files.state"), r2_key: r.r2_key, dedup: r.dedup,
});

/** A runner's upload in progress (`file_uploads`): the file's metadata as its first chunk gave it, and the next offset. */
export interface Upload {
  call: string;
  name: string;
  size: number;
  media_type?: string;
  sha256: string;
  next: number;
  started_ms: number;
}

/**
 * The only code that touches `files`, `file_uploads` and `file_parts`. A row is the file: a `ready` row
 * has its object in R2 at `r2_key`; `pending` is a reservation whose object may or may not be there yet
 * (swept after `FILE_PENDING_MS` with the object); `deleting` is going and reads as gone.
 */
export class FileStore {
  constructor(private readonly sql: SqlStorage) {
    // `dedup`: `call:<cal_>` for a runner's upload, `key:<Idempotency-Key>` for a client's (a repeat answers the same file).
    sql.exec(`CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, direction TEXT NOT NULL, name TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0, media_type TEXT, sha256 TEXT NOT NULL DEFAULT '', r2_key TEXT NOT NULL,
      created_ms INTEGER NOT NULL, dedup TEXT, state TEXT NOT NULL)`);
    sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS files_dedup ON files (dedup) WHERE dedup IS NOT NULL");
    sql.exec(`CREATE TABLE IF NOT EXISTS file_uploads (call TEXT PRIMARY KEY, body TEXT NOT NULL, next INTEGER NOT NULL,
      started_ms INTEGER NOT NULL)`);
    // One row per chunk (at most `MAX_FILE_CHUNK_BYTES`, under SQLite's 2 MB row limit), put to R2 at once at the end.
    sql.exec(`CREATE TABLE IF NOT EXISTS file_parts (call TEXT NOT NULL, offset INTEGER NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY (call, offset))`);
  }

  get(id: string): StoredFile | undefined {
    const r = this.sql.exec<FileRow>("SELECT * FROM files WHERE id = ?", id).toArray()[0];
    return r && fromRow(r);
  }

  byDedup(dedup: string): StoredFile | undefined {
    const r = this.sql.exec<FileRow>("SELECT * FROM files WHERE dedup = ?", dedup).toArray()[0];
    return r && fromRow(r);
  }

  /** A file a client or the agent can read now: stored, and not past its retention. */
  readable(id: string, now = Date.now()): StoredFile | undefined {
    const f = this.get(id);
    return f && f.state === "ready" && f.created_ms + FILE_RETENTION_MS > now ? f : undefined;
  }

  list(now = Date.now()): ListedFile[] {
    return this.sql.exec<FileRow>("SELECT * FROM files WHERE state = 'ready' AND created_ms > ? ORDER BY created_ms, id", now - FILE_RETENTION_MS)
      .toArray().map((r) => {
        const f = fromRow(r);
        return { ...pickRef(f), direction: f.direction, created_ms: f.created_ms };
      });
  }

  /** Reserve a file (`pending`): its id and key exist before its bytes do, so a writer that dies leaves nothing unswept. */
  reserve(f: { id: string; agent: string; direction: FileDirection; name: string; media_type?: string; dedup: string | null }, now = Date.now()): void {
    this.sql.exec(`INSERT INTO files (id, direction, name, size, media_type, sha256, r2_key, created_ms, dedup, state)
      VALUES (?, ?, ?, 0, ?, '', ?, ?, ?, 'pending')`, f.id, f.direction, f.name, f.media_type ?? null, fileKey(f.agent, f.id), now, f.dedup);
  }

  /** A reservation's bytes are in R2: it is the file from now (`created_ms` too, which its retention counts from). Whether it was still reserved. */
  commit(id: string, size: number, sha256: string, now = Date.now()): boolean {
    return this.sql.exec("UPDATE files SET state = 'ready', size = ?, sha256 = ?, created_ms = ? WHERE id = ? AND state = 'pending'",
      size, sha256, now, id).rowsWritten > 0;
  }

  /** Let go of a dedup key (a reservation another writer took over): the row stays, to be swept. */
  release(id: string): void {
    this.sql.exec("UPDATE files SET dedup = NULL WHERE id = ?", id);
  }

  /** Rows due to go at `now`: past retention, reservations never committed, and (once the agent ended) every one. They read as gone from here on. */
  markDue(now: number, all: boolean): void {
    if (all) {
      this.sql.exec("UPDATE files SET state = 'deleting' WHERE state <> 'deleting'");
      return;
    }
    this.sql.exec("UPDATE files SET state = 'deleting' WHERE state = 'ready' AND created_ms <= ?", now - FILE_RETENTION_MS);
    this.sql.exec("UPDATE files SET state = 'deleting' WHERE state = 'pending' AND created_ms <= ?", now - FILE_PENDING_MS);
  }

  /** Up to `limit` rows marked `deleting`. */
  deleting(limit = 1000): { id: string; r2_key: string }[] {
    return this.sql.exec<{ id: string; r2_key: string }>("SELECT id, r2_key FROM files WHERE state = 'deleting' LIMIT ?", limit).toArray();
  }

  /** Rows whose objects R2 took the delete of. Only `deleting` ones: a row that changed meanwhile stays. */
  forget(ids: string[]): void {
    for (const id of ids) this.sql.exec("DELETE FROM files WHERE id = ? AND state = 'deleting'", id);
  }

  /** When the next row is due to go (retention or sweep), if any is still to. */
  nextDue(): number | null {
    const r = this.sql.exec<{ ready: number | null; pending: number | null; deleting: number }>(`SELECT
      MIN(CASE WHEN state = 'ready' THEN created_ms END) AS ready, MIN(CASE WHEN state = 'pending' THEN created_ms END) AS pending,
      COUNT(CASE WHEN state = 'deleting' THEN 1 END) AS deleting FROM files`).one();
    const ups = this.sql.exec<{ m: number | null }>("SELECT MIN(started_ms) AS m FROM file_uploads").one().m;
    const due = [
      r.deleting > 0 ? 0 : null,
      r.ready === null ? null : r.ready + FILE_RETENTION_MS,
      r.pending === null ? null : r.pending + FILE_PENDING_MS,
      ups === null ? null : ups + FILE_UPLOAD_STALE_MS,
    ].filter((x): x is number => x !== null);
    return due.length ? Math.min(...due) : null;
  }

  // --- a runner's upload ------------------------------------------------------------------------------

  upload(call: string): Upload | undefined {
    const r = this.sql.exec<{ body: string; next: number; started_ms: number }>("SELECT body, next, started_ms FROM file_uploads WHERE call = ?", call).toArray()[0];
    return r && { ...(JSON.parse(r.body) as Omit<Upload, "call" | "next" | "started_ms">), call, next: r.next, started_ms: r.started_ms };
  }

  /** Start (or restart, from offset 0) `call`'s upload: any earlier buffer of it goes. */
  begin(u: Omit<Upload, "next" | "started_ms">, now = Date.now()): void {
    this.drop(u.call);
    const body = { name: u.name, size: u.size, ...(u.media_type ? { media_type: u.media_type } : {}), sha256: u.sha256 };
    this.sql.exec("INSERT INTO file_uploads (call, body, next, started_ms) VALUES (?, ?, 0, ?)", u.call, JSON.stringify(body), now);
  }

  /** Buffer a chunk at the upload's next offset. */
  append(call: string, offset: number, data: Uint8Array): void {
    this.sql.exec("INSERT OR REPLACE INTO file_parts (call, offset, data) VALUES (?, ?, ?)", call, offset, data);
    this.sql.exec("UPDATE file_uploads SET next = ? WHERE call = ?", offset + data.length, call);
  }

  /** The buffered bytes of `call`, in order (at most `MAX_FILE_BYTES`). */
  bytes(call: string): Uint8Array {
    const parts = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM file_parts WHERE call = ? ORDER BY offset", call).toArray();
    const total = parts.reduce((n, p) => n + p.data.byteLength, 0);
    const out = new Uint8Array(Math.min(total, MAX_FILE_BYTES));
    let o = 0;
    for (const p of parts) {
      if (o + p.data.byteLength > out.length) break;
      out.set(new Uint8Array(p.data), o);
      o += p.data.byteLength;
    }
    return out;
  }

  drop(call: string): void {
    this.sql.exec("DELETE FROM file_parts WHERE call = ?", call);
    this.sql.exec("DELETE FROM file_uploads WHERE call = ?", call);
  }

  /** Uploads not finished in `FILE_UPLOAD_STALE_MS` (their runner is gone or restarted) go, with their buffers. */
  dropStale(now: number): void {
    const stale = this.sql.exec<{ call: string }>("SELECT call FROM file_uploads WHERE started_ms <= ?", now - FILE_UPLOAD_STALE_MS).toArray();
    for (const { call } of stale) this.drop(call);
  }

  /** Everything, once the agent ended: uploads go now, files are marked to go (their objects first). */
  endAll(): void {
    this.sql.exec("DELETE FROM file_parts");
    this.sql.exec("DELETE FROM file_uploads");
    this.markDue(Date.now(), true);
  }
}
