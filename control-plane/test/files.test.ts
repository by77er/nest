// Sandbox files (docs/control-plane/durable-objects/agent/#sandbox-files, docs/control-plane/api/clients/#files):
// a runner's `file_upload` into R2 and its event; a client's upload, download and list; inbox messages carrying
// files to runners with and without `files`; retention and the agent's end; the stored shapes of the previous
// release. The contract's side the Discord bot relies on (status codes, headers, error codes) is asserted as such.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentDO } from "../src/do/agent";
import {
  contentDisposition, displayName, FILE_ID, FILE_RETENTION_MS, FileStore, humanSize, sandboxName, sandboxPath, signBlobUrlSync,
} from "../src/lib/files";
import { signBlobUrl, verifyBlobUrl } from "../src/lib/tokens";
import { bytesToB64 } from "../src/lib/util";
import { MAX_FILE_BYTES, MAX_FILE_CHUNK_BYTES, MAX_INBOX_FILES } from "../src/protocol/control";
import { adminJson, BASE, connectHost, eventually, nextCommands, runDue, uniqueCell, Ws } from "./helpers";

const rand = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);
const agentStub = (id: string) => env.AGENT.get(env.AGENT.idFromName(id));
const enc = new TextEncoder();
/** Random bytes (getRandomValues fills at most 64 KiB a call). */
function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let o = 0; o < n; o += 65536) crypto.getRandomValues(out.subarray(o, Math.min(n, o + 65536)));
  return out;
}
const hex = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
const SESSION = "ses_0b7e7a52-3c1d-4e8f-9a6b-1d2c3e4f5a6b";
const LAUNCH = { builtin_tools: [], system_prompt: { mode: "append", text: "" } };

// --- a webhook stub (as test/client-events.test.ts) ----------------------------------------------------------

const hooks = new Map<string, any[]>();
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    const u = new URL(req.url);
    if (u.hostname !== "hook.test") return realFetch(input as RequestInfo, init);
    hooks.get(u.pathname.slice(1))?.push(JSON.parse(await req.text()));
    return new Response("ok");
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

// --- setup --------------------------------------------------------------------------------------------------

async function call(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return SELF.fetch(`${BASE}${path}`, { ...init, headers });
}
async function callJson(token: string, path: string, body: unknown, status: number): Promise<any> {
  const res = await call(token, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  expect(res.status, `${path}: ${text}`).toBe(status);
  return JSON.parse(text);
}

/** A client (with a webhook recording its events) on a fresh cell, a no-hands template, and a brain host. */
async function world() {
  await adminJson("/v1/admin/secrets/claude_oauth_token", { method: "PUT", body: { value: "sk-ant-oat01-test" } });
  const cell = uniqueCell();
  const name = `fi-${rand()}`;
  const c = await adminJson("/v1/admin/clients", { body: { name, grant: { cells: [cell], credentials: ["claude_oauth_token"], max_agents: 10, max_sandboxes: 10 } } }, 201);
  const token = c.token as string;
  const tpl = await call(token, `/v1/catalog/templates/${name}/basic`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ capabilities: ["nest"], launch: LAUNCH, hands: "forbidden", credential: "claude_oauth_token" }),
  });
  expect(tpl.ok, await tpl.text()).toBe(true);
  const hook = rand();
  const events: any[] = [];
  hooks.set(hook, events);
  const wh = await call(token, "/v1/clients/self/webhook", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: `https://hook.test/${hook}` }) });
  expect(wh.ok).toBe(true);
  const brain = await connectHost(cell, "brain");
  return { cell, token, tpl: `${name}/basic`, brain, events };
}
type World = Awaited<ReturnType<typeof world>>;

/** An agent of the client, not started (no runner): for the API's own behaviour. */
async function idleAgent(w: World): Promise<string> {
  return (await callJson(w.token, "/v1/agents", { template: w.tpl, cell: w.cell, start: false }, 201)).agent;
}

/** An agent of the client with its runner connected (`files` in its hello unless told otherwise). */
async function withRunner(w: World, files = true) {
  const agent = (await callJson(w.token, "/v1/agents", { template: w.tpl, cell: w.cell }, 201)).agent as string;
  const [start] = (await nextCommands(w.brain.ws, (x) => x.type === "agent_start" && x.agent === agent)).filter((x) => x.agent === agent);
  const ws = await Ws.connect(`/v1/agents/${agent}/session`, w.brain.host_token);
  const instance = `rin_${rand()}`;
  ws.send({ type: "hello", protocol_version: 1, agent, host: w.brain.host, instance_id: instance, epoch: start.epoch, session: SESSION, ...(files ? { files: true } : {}) });
  const ack = await ws.next("hello_ack");
  return { agent, ws, ack, epoch: start.epoch as number, instance };
}

/** `file_upload` chunks of `bytes` (at most `chunk` each) for `call`. */
async function chunks(bytes: Uint8Array, o: { call: string; name?: string; chunk?: number; size?: number; sha256?: string; media_type?: string }) {
  const sha256 = o.sha256 ?? await hex(bytes);
  const size = o.size ?? bytes.length;
  const step = o.chunk ?? MAX_FILE_CHUNK_BYTES;
  const out: any[] = [];
  for (let off = 0; off < bytes.length || out.length === 0; off += step) {
    const part = bytes.subarray(off, off + step);
    out.push({
      type: "file_upload", request: `req_${rand()}`, call: o.call, name: o.name ?? "report.csv", size, sha256, offset: off, data_b64: bytesToB64(part),
      last: off + step >= bytes.length, ...(o.media_type ? { media_type: o.media_type } : {}),
    });
  }
  return out;
}

const fileRows = (agent: string) => runInDurableObject(agentStub(agent), (_i: AgentDO, st) =>
  st.storage.sql.exec<{ id: string; state: string; dedup: string | null; direction: string }>("SELECT id, state, dedup, direction FROM files ORDER BY created_ms").toArray());
const bufferRows = (agent: string) => runInDurableObject(agentStub(agent), (_i: AgentDO, st) =>
  st.storage.sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM file_parts) + (SELECT COUNT(*) FROM file_uploads) AS n").one().n);

/** A client's upload. */
async function upload(w: { token: string }, agent: string, bytes: Uint8Array | string, o: { name?: string; type?: string; key?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.type) headers["content-type"] = o.type;
  if (o.key) headers["idempotency-key"] = o.key;
  return call(w.token, `/v1/agents/${agent}/files?name=${encodeURIComponent(o.name ?? "brief.pdf")}`, {
    method: "POST", headers, body: typeof bytes === "string" ? enc.encode(bytes) : bytes,
  });
}
async function uploaded(w: { token: string }, agent: string, bytes: Uint8Array | string, o: { name?: string; type?: string; key?: string } = {}) {
  const res = await upload(w, agent, bytes, o);
  const text = await res.text();
  expect(res.status, text).toBe(201);
  return JSON.parse(text).file;
}

/** A signed blob URL fetched as a runner would (the Worker serves it). */
async function fetchUrl(url: string): Promise<Response> {
  const u = new URL(url);
  return SELF.fetch(`${BASE}${u.pathname}${u.search}`);
}

// --- pure decisions -------------------------------------------------------------------------------------------

describe("names, paths and lines", () => {
  it("a sandbox path is ~/uploads/<fil>/<basename>: no control characters or '/', leading dots made _, at most 100 characters", () => {
    const table: [string, string][] = [
      ["brief.pdf", "brief.pdf"],
      ["../../etc/passwd", "passwd"],
      ["a/b/c.txt", "c.txt"],
      [".bashrc", "_bashrc"],
      ["...", "_"],
      ["..", "_"],
      ["we\u0000ird\nname\u007f.txt", "weirdname.txt"],
      ["", "file"],
      ["dir/", "file"],
      ["x".repeat(150), "x".repeat(100)],
      ["résumé 📄.pdf", "résumé 📄.pdf"],
    ];
    for (const [raw, want] of table) expect(sandboxName(raw), raw).toBe(want);
    expect(sandboxPath({ id: "fil_abc", name: ".env" })).toBe("~/uploads/fil_abc/_env");
    // A display name keeps its dots (it is never a path), loses directories and control characters.
    expect(displayName("../a/.env\n")).toBe(".env");
    expect(displayName("..")).toBe("file");
  });

  it("sizes read as the inbox.files fixture writes them", () => {
    expect(humanSize(17)).toBe("17 B");
    expect(humanSize(48213)).toBe("47.1 KiB");
    expect(humanSize(3 * 1024 * 1024 + 200 * 1024)).toBe("3.2 MiB");
  });

  it("content-disposition names the file in RFC 8187 form", () => {
    expect(contentDisposition("résumé (1).pdf")).toBe("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29.pdf");
    expect(contentDisposition("a\"b;c.txt")).toBe("attachment; filename*=UTF-8''a%22b%3Bc.txt");
  });

  it("the synchronous blob signature is the Worker's, and the blob route verifies it", async () => {
    const secret = "test-host-token-secret-0123456789abcdef";
    const exp = Date.now() + 60_000;
    const key = "files/agt_x/fil_y";
    expect(signBlobUrlSync(secret, "https://nest.test/", key, exp)).toBe(await signBlobUrl(secret, "https://nest.test", key, exp));
    const sig = new URL(signBlobUrlSync(secret, "https://nest.test", key, exp)).searchParams.get("sig");
    expect(await verifyBlobUrl(secret, key, String(exp), sig)).toBe(true);
    expect(await verifyBlobUrl(secret, "files/agt_x/fil_z", String(exp), sig)).toBe(false);
  });
});

// --- a runner's upload ---------------------------------------------------------------------------------------

describe("file_upload", () => {
  it("hello_ack says files; chunks become one file in R2, answered with its FileRef, listed as out, and the client hears agent.file_published", async () => {
    const w = await world();
    const r = await withRunner(w);
    expect(r.ack.files).toBe(true);
    const bytes = randomBytes(2_500_000);
    const cid = `cal_${rand()}`;
    const msgs = await chunks(bytes, { call: cid, name: "out/plot.png", media_type: "image/png" });
    expect(msgs.length).toBe(3);
    for (const m of msgs.slice(0, -1)) r.ws.send(m);
    // Only the last chunk is answered.
    expect(await r.ws.none("file_uploaded", 200)).toBe(true);
    r.ws.send(msgs.at(-1));
    const done = await r.ws.next("file_uploaded", (m) => m.request === msgs.at(-1).request, 8000);
    expect(done.outcome.status).toBe("ok");
    const file = done.outcome.file;
    expect(file).toEqual({ id: file.id, name: "plot.png", size: bytes.length, media_type: "image/png", sha256: await hex(bytes) });
    expect(file.id).toMatch(/^fil_[0-9A-Za-z]{1,64}$/);
    const obj = await env.BUCKET.get(`files/${r.agent}/${file.id}`);
    expect(await hex(new Uint8Array(await obj!.arrayBuffer()))).toBe(file.sha256);
    expect(await bufferRows(r.agent)).toBe(0);
    const list = await (await call(w.token, `/v1/agents/${r.agent}/files`)).json<any>();
    expect(list.files).toEqual([{ ...file, direction: "out", created_ms: expect.any(Number) }]);
    await runDue(agentStub(r.agent));
    const ev = await eventually("agent.file_published", () => w.events.find((e) => e.type === "agent.file_published"));
    expect(ev).toMatchObject({ type: "agent.file_published", agent: r.agent, file });
  });

  it("a call that produced a file answers it again; a restarted upload from offset 0 replaces the partial buffer", async () => {
    const w = await world();
    const r = await withRunner(w);
    const bytes = enc.encode("a,b\n1,2\n".repeat(50_000));
    const cid = `cal_${rand()}`;
    const msgs = await chunks(bytes, { call: cid, chunk: 100_000 });
    // A first attempt cut off after two chunks (a reconnect), then the whole upload again from 0.
    r.ws.send(msgs[0]);
    r.ws.send(msgs[1]);
    for (const m of msgs) r.ws.send(m);
    const first = await r.ws.next("file_uploaded", (m) => m.request === msgs.at(-1).request, 8000);
    expect(first.outcome).toMatchObject({ status: "ok", file: { size: bytes.length, sha256: await hex(bytes) } });
    expect(new Uint8Array(await (await env.BUCKET.get(`files/${r.agent}/${first.outcome.file.id}`))!.arrayBuffer())).toEqual(bytes);
    // The same call again (a runner that never heard the answer): the same file, no second one.
    const again = await chunks(bytes, { call: cid, chunk: 100_000 });
    for (const m of again) r.ws.send(m);
    const second = await r.ws.next("file_uploaded", (m) => m.request === again.at(-1).request, 8000);
    expect(second.outcome).toEqual(first.outcome);
    expect((await fileRows(r.agent)).length).toBe(1);
  });

  it("a restarted upload whose first attempt is still being put waits for it: one file (single-flight)", async () => {
    const w = await world();
    const r = await withRunner(w);
    const bytes = enc.encode("single flight");
    const cid = `cal_${rand()}`;
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let reached = false;
    await runInDurableObject(agentStub(r.agent), (inst: AgentDO) => {
      inst.testHooks["fileUpload:beforePut"] = async () => {
        delete inst.testHooks["fileUpload:beforePut"];
        reached = true;
        await held;
      };
    });
    const a = await chunks(bytes, { call: cid });
    r.ws.send(a[0]);
    await eventually("the put held", () => reached);
    const b = await chunks(bytes, { call: cid });
    r.ws.send(b[0]);
    expect(await r.ws.none("file_uploaded", 200)).toBe(true);
    release();
    const one = await r.ws.next("file_uploaded", (m) => m.request === a[0].request);
    const two = await r.ws.next("file_uploaded", (m) => m.request === b[0].request);
    expect(one.outcome.status).toBe("ok");
    expect(two.outcome).toEqual(one.outcome);
    expect((await fileRows(r.agent)).length).toBe(1);
  });

  it("refuses at the first bad chunk: too big (too_large), a gap or a bad sha256 (invalid_message), a stale runner (stale_epoch); nothing is stored", async () => {
    const w = await world();
    const r = await withRunner(w);
    const answer = (req: string) => r.ws.next("file_uploaded", (m) => m.request === req);

    // Declared over the limit: refused at its first chunk.
    const big = (await chunks(enc.encode("x"), { call: `cal_${rand()}`, size: MAX_FILE_BYTES + 1 }))[0];
    big.last = false;
    r.ws.send(big);
    expect((await answer(big.request)).outcome.error).toMatchObject({ code: "too_large" });

    // A gap: refused once; the rest of that attempt gets no answer.
    const bytes = enc.encode("0123456789".repeat(40));
    const gap = await chunks(bytes, { call: `cal_${rand()}`, chunk: 100 });
    expect(gap[2].last).toBe(false);
    r.ws.send(gap[0]);
    r.ws.send(gap[2]);
    expect((await answer(gap[2].request)).outcome.error).toMatchObject({ code: "invalid_message" });
    r.ws.send(gap[1]);
    expect(await r.ws.none("file_uploaded", 200)).toBe(true);

    // More bytes than the stated size.
    const long = await chunks(bytes, { call: `cal_${rand()}`, size: 50, chunk: 100 });
    r.ws.send(long[0]);
    expect((await answer(long[0].request)).outcome.error).toMatchObject({ code: "invalid_message" });

    // A chunk over the limit.
    const fat = (await chunks(new Uint8Array(MAX_FILE_CHUNK_BYTES + 1), { call: `cal_${rand()}`, chunk: MAX_FILE_CHUNK_BYTES + 1 }))[0];
    r.ws.send(fat);
    expect((await answer(fat.request)).outcome.error).toMatchObject({ code: "invalid_message" });

    // The bytes don't hash to the stated sha256.
    const bad = await chunks(bytes, { call: `cal_${rand()}`, sha256: "0".repeat(64), chunk: 100 });
    for (const m of bad) r.ws.send(m);
    expect((await answer(bad.at(-1).request)).outcome.error).toMatchObject({ code: "invalid_message", message: expect.stringContaining("sha256") });

    expect(await fileRows(r.agent)).toEqual([]);
    expect(await bufferRows(r.agent)).toBe(0);
    expect(await env.BUCKET.list({ prefix: `files/${r.agent}/` })).toMatchObject({ objects: [] });

    // A runner process at another epoch (its hello was stale): refused.
    const stale = await Ws.connect(`/v1/agents/${r.agent}/session`, w.brain.host_token);
    stale.send({ type: "hello", protocol_version: 1, agent: r.agent, host: w.brain.host, instance_id: r.instance, epoch: r.epoch + 5, session: SESSION, files: true });
    await stale.next("hello_ack");
    const s = (await chunks(enc.encode("late"), { call: `cal_${rand()}` }))[0];
    stale.send(s);
    expect((await stale.next("file_uploaded", (m) => m.request === s.request)).outcome.error).toMatchObject({ code: "stale_epoch" });
    expect(await fileRows(r.agent)).toEqual([]);
  });

  it("an empty file is one chunk", async () => {
    const w = await world();
    const r = await withRunner(w);
    const [m] = await chunks(new Uint8Array(0), { call: `cal_${rand()}`, name: "empty.txt" });
    r.ws.send(m);
    const out = await r.ws.next("file_uploaded", (x) => x.request === m.request);
    expect(out.outcome).toMatchObject({ status: "ok", file: { size: 0, name: "empty.txt" } });
  });
});

// --- the client API -------------------------------------------------------------------------------------------

describe("files API", () => {
  it("POST stores the raw body (201 {file}); GET returns the bytes with content-type, content-length, x-nest-sha256 and content-disposition; the list says in", async () => {
    const w = await world();
    const agent = await idleAgent(w);
    const bytes = randomBytes(300_000);
    const file = await uploaded(w, agent, bytes, { name: "résumé (final).pdf", type: "application/pdf" });
    expect(file).toEqual({ id: file.id, name: "résumé (final).pdf", size: bytes.length, media_type: "application/pdf", sha256: await hex(bytes) });
    expect(file.id).toMatch(/^fil_[0-9A-Za-z]{1,64}$/);
    const res = await call(w.token, `/v1/agents/${agent}/files/${file.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-length")).toBe(String(bytes.length));
    expect(res.headers.get("x-nest-sha256")).toBe(file.sha256);
    expect(res.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20%28final%29.pdf");
    expect(await hex(new Uint8Array(await res.arrayBuffer()))).toBe(await hex(bytes));
    // No content type: octet-stream on the way out, none stored.
    const plain = await uploaded(w, agent, "hello", { name: "notes" });
    expect(plain).not.toHaveProperty("media_type");
    const p = await call(w.token, `/v1/agents/${agent}/files/${plain.id}`);
    expect(p.headers.get("content-type")).toBe("application/octet-stream");
    expect(await p.text()).toBe("hello");
    const list = (await (await call(w.token, `/v1/agents/${agent}/files`)).json<any>()).files;
    expect(list).toEqual([
      { ...file, direction: "in", created_ms: expect.any(Number) },
      { ...plain, direction: "in", created_ms: expect.any(Number) },
    ]);
  });

  it("a body streamed without a length is stored as well", async () => {
    const w = await world();
    const agent = await idleAgent(w);
    const parts = ["one,", "two,", "three"];
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        const p = parts.shift();
        if (p === undefined) ctl.close();
        else ctl.enqueue(enc.encode(p));
      },
    });
    const res = await call(w.token, `/v1/agents/${agent}/files?name=s.csv`, { method: "POST", body });
    expect(res.status).toBe(201);
    const { file } = await res.json<any>();
    expect(file).toMatchObject({ size: 13, sha256: await hex(enc.encode("one,two,three")) });
  });

  it("Idempotency-Key answers the same file, per agent", async () => {
    const w = await world();
    const agent = await idleAgent(w);
    const other = await idleAgent(w);
    const a = await uploaded(w, agent, "v1", { key: "k-1" });
    const b = await uploaded(w, agent, "v2 ignored", { key: "k-1" });
    expect(b).toEqual(a);
    const c = await uploaded(w, agent, "v1", { key: "k-2" });
    expect(c.id).not.toBe(a.id);
    // The same key on another agent is that agent's own.
    const d = await uploaded(w, other, "v1", { key: "k-1" });
    expect(d.id).not.toBe(a.id);
    expect((await fileRows(agent)).length).toBe(2);
  });

  it("over 25 MiB answers 413 too_large, stated or streamed, and stores nothing readable", async () => {
    const w = await world();
    const agent = await idleAgent(w);
    const big = new Uint8Array(MAX_FILE_BYTES + 1);
    const stated = await upload(w, agent, big);
    expect(stated.status).toBe(413);
    expect((await stated.json<any>()).error.code).toBe("too_large");
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (sent > MAX_FILE_BYTES) return ctl.close();
        const n = 4 * 1024 * 1024;
        sent += n;
        ctl.enqueue(new Uint8Array(n));
      },
    });
    const streamed = await call(w.token, `/v1/agents/${agent}/files?name=big.bin`, { method: "POST", body });
    expect(streamed.status).toBe(413);
    expect((await streamed.json<any>()).error.code).toBe("too_large");
    expect((await (await call(w.token, `/v1/agents/${agent}/files`)).json<any>()).files).toEqual([]);
    // Exactly the limit is fine.
    const max = await uploaded(w, agent, new Uint8Array(MAX_FILE_BYTES), { name: "max.bin" });
    expect(max.size).toBe(MAX_FILE_BYTES);
  });

  it("404s: another client's agent and a missing one (unknown_agent), another agent's file and an unknown or expired one; an ended agent's are gone", async () => {
    const w = await world();
    const w2 = await world();
    const agent = await idleAgent(w);
    const sibling = await idleAgent(w);
    const f = await uploaded(w, agent, "mine");
    const code = async (res: Response) => ({ status: res.status, code: (await res.json<any>()).error?.code });
    // Another client: as if the agent didn't exist.
    expect(await code(await call(w2.token, `/v1/agents/${agent}/files/${f.id}`))).toEqual({ status: 404, code: "unknown_agent" });
    expect(await code(await call(w2.token, `/v1/agents/${agent}/files`))).toEqual({ status: 404, code: "unknown_agent" });
    expect(await code(await upload(w2, agent, "x"))).toEqual({ status: 404, code: "unknown_agent" });
    const missing = `agt_${rand()}${rand()}`;
    expect(await code(await call(w.token, `/v1/agents/${missing}/files/${f.id}`))).toEqual({ status: 404, code: "unknown_agent" });
    expect(await code(await upload(w, missing, "x"))).toEqual({ status: 404, code: "unknown_agent" });
    // The same client's other agent doesn't have it.
    expect((await call(w.token, `/v1/agents/${sibling}/files/${f.id}`)).status).toBe(404);
    expect((await call(w.token, `/v1/agents/${agent}/files/fil_${rand()}`)).status).toBe(404);
    expect((await call(w.token, `/v1/agents/${agent}/files/not-an-id`)).status).toBe(404);
    // Past its 7 days (before the sweep ran): gone to readers.
    await runInDurableObject(agentStub(agent), (_i: AgentDO, st) => {
      st.storage.sql.exec("UPDATE files SET created_ms = ? WHERE id = ?", Date.now() - FILE_RETENTION_MS - 1, f.id);
    });
    expect((await call(w.token, `/v1/agents/${agent}/files/${f.id}`)).status).toBe(404);
    // Ended: unknown_agent, and its files and objects go.
    const g = await uploaded(w, sibling, "theirs");
    await callJson(w.token, `/v1/agents/${sibling}/stop`, { end: true }, 200);
    expect(await code(await call(w.token, `/v1/agents/${sibling}/files/${g.id}`))).toEqual({ status: 404, code: "unknown_agent" });
    expect(await code(await upload(w, sibling, "late"))).toEqual({ status: 404, code: "unknown_agent" });
    await eventually("the ended agent's files gone", async () => {
      await runDue(agentStub(sibling));
      return (await fileRows(sibling)).length === 0 && (await env.BUCKET.list({ prefix: `files/${sibling}/` })).objects.length === 0;
    });
  });
});

// --- inbox messages with files --------------------------------------------------------------------------------

describe("inbox files", () => {
  it("files must be this agent's uploads (in), at most 10, each once: else 400", async () => {
    const w = await world();
    const r = await withRunner(w);
    const other = await idleAgent(w);
    const mine = await uploaded(w, r.agent, "ok");
    const theirs = await uploaded(w, other, "theirs");
    // An out file (the agent's own) isn't an upload.
    const [m] = await chunks(enc.encode("published"), { call: `cal_${rand()}` });
    r.ws.send(m);
    const out = (await r.ws.next("file_uploaded", (x) => x.request === m.request)).outcome.file;
    const post = (files: unknown) => call(w.token, `/v1/agents/${r.agent}/inbox`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "see attached", files }),
    });
    for (const bad of [[theirs.id], [out.id], [`fil_${rand()}`], ["nope"], [mine.id, mine.id], "fil_x", [1], Array(MAX_INBOX_FILES + 1).fill(mine.id)]) {
      const res = await post(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json<any>()).error.code).toBe("invalid_message");
    }
    expect((await post([mine.id])).status).toBe(201);
  });

  it("to a runner with files: between turns the run_turn carries them, mid-turn the inbox message and the cache do; each URL fetches the bytes", async () => {
    const w = await world();
    const r = await withRunner(w);
    const a = await uploaded(w, r.agent, "col\n1\n", { name: "scores.csv", type: "text/csv" });
    const b = await uploaded(w, r.agent, randomBytes(48213), { name: ".hidden brief.pdf" });
    // Between turns: the message is the turn.
    await callJson(w.token, `/v1/agents/${r.agent}/inbox`, { text: "Here they are.", files: [a.id, b.id] }, 201);
    const turn = await r.ws.next("run_turn");
    expect(turn.input.kind).toBe("inbox");
    const lines = turn.input.text.split("\n");
    expect(lines[0]).toMatch(/^Message from .+: Here they are\.$/);
    expect(lines.slice(1).join("\n")).toBe([
      `[file] scores.csv (6 B) → ~/uploads/${a.id}/scores.csv`,
      `[file] .hidden brief.pdf (47.1 KiB) → ~/uploads/${b.id}/_hidden brief.pdf`,
    ].join("\n"));
    expect(turn.input.files.map((f: any) => ({ ...f, url: undefined }))).toEqual([
      { ...a, url: undefined, path: `~/uploads/${a.id}/scores.csv` },
      { ...b, url: undefined, path: `~/uploads/${b.id}/_hidden brief.pdf` },
    ]);
    expect(turn.input).not.toHaveProperty("file_refs");
    const got = await fetchUrl(turn.input.files[0].url);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("col\n1\n");
    const exp = Number(new URL(turn.input.files[0].url).searchParams.get("exp"));
    expect(exp - Date.now()).toBeGreaterThan(50 * 60_000);
    expect(exp - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    // The API's turn list shows the text posted, without the files' internals.
    expect((await (await call(w.token, `/v1/agents/${r.agent}/turns`)).json<any>()).at(-1).input).toEqual({ kind: "inbox", text: expect.stringContaining("Here they are.") });

    // Mid-turn: the inbox message, and the hook cache's mirror of it.
    r.ws.drain();
    await callJson(w.token, `/v1/agents/${r.agent}/inbox`, { text: "and this", files: [a.id] }, 201);
    const msg = (await r.ws.next("inbox")).message;
    expect(msg.text).toBe(`and this\n[file] scores.csv (6 B) → ~/uploads/${a.id}/scores.csv`);
    expect(msg.files).toEqual([{ ...a, url: expect.stringContaining(`/v1/blobs/files/${r.agent}/${a.id}?`), path: `~/uploads/${a.id}/scores.csv` }]);
    expect(msg).not.toHaveProperty("file_refs");
    const cache = await r.ws.next("cache_update", (m) => m.cache.inbox.length === 1);
    expect(cache.cache.inbox[0]).toMatchObject({ text: msg.text, files: [{ id: a.id, path: msg.files[0].path }] });
    expect(await (await fetchUrl(cache.cache.inbox[0].files[0].url)).text()).toBe("col\n1\n");

    // The turn ends before the model saw it (never confirmed): it comes back as a turn, with its files.
    r.ws.send({ type: "events", seq: 1, events: [
      { agent: r.agent, epoch: r.epoch, seq: 1, ts_ms: Date.now(), turn: turn.turn, type: "turn_started", input_kind: "inbox" },
      { agent: r.agent, epoch: r.epoch, seq: 2, ts_ms: Date.now(), turn: turn.turn, type: "turn_completed", stop_reason: "end_turn" },
    ] });
    const requeued = await r.ws.next("run_turn", (m) => m.turn !== turn.turn);
    expect(requeued.input.text).toMatch(/: and this\n\[file\] scores\.csv \(6 B\) → ~\/uploads\/fil_\w+\/scores\.csv$/);
    expect(requeued.input.files).toEqual([{ ...a, url: expect.any(String), path: `~/uploads/${a.id}/scores.csv` }]);
  });

  it("a resend after a reconnect carries URLs signed again", async () => {
    const w = await world();
    const r = await withRunner(w);
    const a = await uploaded(w, r.agent, "data", { name: "d.txt" });
    await callJson(w.token, `/v1/agents/${r.agent}/inbox`, { text: "x", files: [a.id] }, 201);
    const first = await r.ws.next("run_turn");
    // Its URL as stored has expired (an hour went by while the runner was away).
    await runInDurableObject(agentStub(r.agent), (_i: AgentDO, st) => {
      const row = st.storage.sql.exec<{ seq: number; body: string }>("SELECT seq, body FROM rel_out WHERE seq = ?", first.seq).one();
      const body = JSON.parse(row.body);
      const u = new URL(body.input.files[0].url);
      u.searchParams.set("exp", "1");
      body.input.files[0].url = u.toString();
      st.storage.sql.exec("UPDATE rel_out SET body = ? WHERE seq = ?", JSON.stringify(body), row.seq);
    });
    r.ws.close();
    const ws = await Ws.connect(`/v1/agents/${r.agent}/session`, w.brain.host_token);
    ws.send({ type: "hello", protocol_version: 1, agent: r.agent, host: w.brain.host, instance_id: r.instance, epoch: r.epoch, session: SESSION, files: true, last_seq: 0 });
    await ws.next("hello_ack");
    const again = await ws.next("run_turn", (m) => m.seq === first.seq);
    expect(Number(new URL(again.input.files[0].url).searchParams.get("exp"))).toBeGreaterThan(Date.now());
    expect(await (await fetchUrl(again.input.files[0].url)).text()).toBe("data");
  });

  it("to a runner without files: no files, and a line saying they weren't delivered", async () => {
    const w = await world();
    const r = await withRunner(w, false);
    expect(r.ack.files).toBe(true);
    const a = await uploaded(w, r.agent, "abc", { name: "a.txt" });
    await callJson(w.token, `/v1/agents/${r.agent}/inbox`, { text: "fyi", files: [a.id] }, 201);
    const turn = await r.ws.next("run_turn");
    expect(turn.input).not.toHaveProperty("files");
    const line = "[file] a.txt (3 B): not delivered (this agent's runner can't receive files yet)";
    expect(turn.input.text.endsWith(`fyi\n${line}`)).toBe(true);
    // Mid-turn, the same: the message and the cache's mirror have the line and no files.
    await callJson(w.token, `/v1/agents/${r.agent}/inbox`, { text: "also", files: [a.id] }, 201);
    const msg = (await r.ws.next("inbox")).message;
    expect(msg.text).toBe(`also\n${line}`);
    expect(msg).not.toHaveProperty("files");
    const cache = await r.ws.next("cache_update", (m) => m.cache.inbox.length === 1);
    expect(cache.cache.inbox[0].text).toBe(msg.text);
    expect(cache.cache.inbox[0]).not.toHaveProperty("files");
  });
});

// --- retention and the previous release's shapes ------------------------------------------------------------

describe("retention and stored shapes", () => {
  it("a file past 7 days goes with its object from the files deadline; one within stays", async () => {
    const w = await world();
    const agent = await idleAgent(w);
    const old = await uploaded(w, agent, "old");
    const fresh = await uploaded(w, agent, "fresh");
    const stub = agentStub(agent);
    expect(await runInDurableObject(stub, (_i: AgentDO, st) =>
      st.storage.sql.exec<{ at: number }>("SELECT at FROM deadlines WHERE key = 'files'").one().at)).toBeLessThanOrEqual(Date.now() + FILE_RETENTION_MS);
    await runInDurableObject(stub, (_i: AgentDO, st) => {
      st.storage.sql.exec("UPDATE files SET created_ms = ? WHERE id = ?", Date.now() - FILE_RETENTION_MS - 1, old.id);
      st.storage.sql.exec("UPDATE deadlines SET at = 0 WHERE key = 'files'");
    });
    await runDue(stub);
    expect((await fileRows(agent)).map((r) => r.id)).toEqual([fresh.id]);
    expect(await env.BUCKET.get(`files/${agent}/${old.id}`)).toBeNull();
    expect(await env.BUCKET.get(`files/${agent}/${fresh.id}`)).not.toBeNull();
    // Re-armed for the one left.
    const at = await runInDurableObject(stub, (_i: AgentDO, st) => st.storage.sql.exec<{ at: number }>("SELECT at FROM deadlines WHERE key = 'files'").one().at);
    expect(at).toBeGreaterThan(Date.now() + FILE_RETENTION_MS - 60_000);
  });

  it("a reservation never committed (its writer died) is swept with its object; a rolled-back release's dropped deadline is armed again", async () => {
    const w = await world();
    const agent = await idleAgent(w);
    const stub = agentStub(agent);
    const r = await stub.reserveFile("lost.bin", undefined, "k");
    await env.BUCKET.put(`files/${agent}/${r.id}`, "half");
    await runInDurableObject(stub, (_i: AgentDO, st) => {
      st.storage.sql.exec("UPDATE files SET created_ms = 0 WHERE id = ?", r.id);
      // The previous release has no handler for `files` and drops it.
      st.storage.sql.exec("DELETE FROM deadlines WHERE key = 'files'");
    });
    await runDue(stub);
    await eventually("the reservation swept", async () => {
      await runDue(stub);
      return (await fileRows(agent)).length === 0;
    });
    expect(await env.BUCKET.get(`files/${agent}/${r.id}`)).toBeNull();
    // Its key is free again.
    expect((await uploaded(w, agent, "again", { key: "k" })).id).not.toBe(r.id);
  });

  it("an agent from the previous release (no files tables, stored turns and messages without file refs) works unchanged", async () => {
    const w = await world();
    const r = await withRunner(w);
    await runInDurableObject(agentStub(r.agent), (_i: AgentDO, st) => {
      for (const t of ["files", "file_uploads", "file_parts"]) st.storage.sql.exec(`DROP TABLE ${t}`);
      // The constructor's schema step, on the old shape.
      new FileStore(st.storage.sql);
      // A queued turn as the previous release stored it.
      st.storage.sql.exec(`INSERT INTO turns (turn, ord, input, status, created_ms) VALUES ('trn_old', 0, '{"kind":"inbox","text":"Message from user: hi"}', 'queued', ?)`, Date.now());
    });
    await callJson(w.token, `/v1/agents/${r.agent}/turns`, { text: "nudge" }, 201);
    const t = await r.ws.next("run_turn", (m) => m.turn === "trn_old");
    expect(t.input).toEqual({ kind: "inbox", text: "Message from user: hi" });
    // And files work on the table made now.
    expect((await uploaded(w, r.agent, "new")).id).toMatch(FILE_ID);
  });
});
