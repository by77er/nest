// Compaction (docs/agents/compaction/): a launch's `compaction` is checked as the rest of the launch is, stored
// by a restart, and passed to the brain whole; idle compaction is armed at a turn's end from the context the
// runner reports, runs only while the agent stays idle and only for a runner that said `compact`, and a
// compact turn neither re-arms it nor reaches the client.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AgentDO } from "../src/do/agent";
import { changedLaunch, COMPACTION, compactionProblem, launchProblem } from "../src/lib/spec";
import { admin, adminJson, connectHost, eventually, nextCommands, runDue, sendEvents, uniqueCell, Ws } from "./helpers";

const SESSION = "ses_2b8e4c1a-7d3f-4e9a-8c10-5a6b7c8d9e0f";
const agentStub = (id: string) => env.AGENT.get(env.AGENT.idFromName(id));
const isStartOf = (agent: string) => (c: any) => c.type === "agent_start" && c.agent === agent;
const isKillOf = (agent: string) => (c: any) => c.type === "agent_stop" && c.agent === agent && c.mode === "kill";
const IDLE = { after_s: 600, min_tokens: 20_000 };

describe("a launch's compaction (pure)", () => {
  it("is checked against its bounds; nothing set is no problem", () => {
    expect(compactionProblem(undefined)).toBeNull();
    expect(compactionProblem({})).toBeNull();
    expect(compactionProblem({ auto: false, window_tokens: 100_000, instructions: "x".repeat(COMPACTION.instructions_max), idle: {} })).toBeNull();
    expect(compactionProblem({ window_tokens: 99_999 })).toContain("launch.compaction.window_tokens");
    expect(compactionProblem({ window_tokens: 1_000_001 })).toContain("launch.compaction.window_tokens");
    expect(compactionProblem({ instructions: "x".repeat(COMPACTION.instructions_max + 1) })).toContain("launch.compaction.instructions");
    expect(compactionProblem({ idle: { after_s: 59 } })).toContain("idle.after_s");
    // Past the hour the prompt cache is gone: compacting then saves nothing.
    expect(compactionProblem({ idle: { after_s: 3_600 } })).toContain("idle.after_s");
    expect(compactionProblem({ idle: { min_tokens: 9_999 } })).toContain("idle.min_tokens");
    expect(launchProblem({ model: "sonnet", compaction: { window_tokens: 5 } })).toContain("window_tokens");
    // Claude Code reads hook stdout shaped as a JSON object as hook output, not instructions.
    expect(compactionProblem({ instructions: ' {"keep": "all"} ' })).toContain("JSON object");
    expect(compactionProblem({ instructions: "Keep {these} braces." })).toBeNull();
  });

  it("a restart's change replaces it whole, null clears it, left out it stays", () => {
    const cur = { model: "opus", builtin_tools: [], system_prompt: { mode: "append" as const, text: "" }, compaction: { window_tokens: 200_000, idle: {} } };
    expect(changedLaunch(cur, { model: "sonnet" }).compaction).toEqual(cur.compaction);
    expect(changedLaunch(cur, { compaction: { auto: false } }).compaction).toEqual({ auto: false });
    expect(changedLaunch(cur, { compaction: null })).not.toHaveProperty("compaction");
    expect(cur.compaction).toEqual({ window_tokens: 200_000, idle: {} });
  });
});

async function setup(compaction?: object) {
  const cell = uniqueCell();
  await adminJson("/v1/admin/secrets/claude_oauth_token", { method: "PUT", body: { value: "sk-ant-oat01-compact" } });
  const host = await connectHost(cell, "brain");
  const worker = await adminJson("/v1/agents", { body: { role: "captain", cell } }, 201);
  const agent = worker.agent as string;
  const [start] = await nextCommands(host.ws, isStartOf(agent));
  if (compaction) await setLaunch(agent, compaction);
  return { cell, host, agent, start };
}

/** Its stored launch's compaction, as a spawn or restart would have stored it. */
const setLaunch = (agent: string, compaction: object) => runInDurableObject(agentStub(agent), (_i: AgentDO, st) => {
  const info = JSON.parse(st.storage.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = 'info'").one().value);
  info.launch.compaction = compaction;
  st.storage.sql.exec("UPDATE kv SET value = ? WHERE key = 'info'", JSON.stringify(info));
});

async function runner(s: Awaited<ReturnType<typeof setup>>, compact = true) {
  const ws = await Ws.connect(`/v1/agents/${s.agent}/session`, s.host.host_token);
  ws.send({ type: "hello", protocol_version: 1, agent: s.agent, host: s.host.host, instance_id: `rin_${s.start.epoch}`, epoch: s.start.epoch, session: SESSION, ...(compact ? { compact: true } : {}) });
  await ws.next("hello_ack");
  return ws;
}

/** Each session's channel numbers its messages from 1 (and its events from 1). */
const sent = new WeakMap<Ws, number>();
/** The runner runs `turn` to its end, reporting `context` tokens (absent: as a runner before the field). */
function finish(ws: Ws, s: { agent: string; start: { epoch: number } }, turn: string, kind: string, context?: number) {
  const base = { agent: s.agent, epoch: s.start.epoch, ts_ms: Date.now(), turn };
  const n = (sent.get(ws) ?? 0) + 1;
  sent.set(ws, n);
  const evSeq = 2 * n;
  ws.send({ type: "events", seq: n, events: [
    { ...base, seq: evSeq - 1, type: "turn_started", input_kind: kind },
    { ...base, seq: evSeq, type: "turn_completed", stop_reason: "end_turn", ...(context !== undefined ? { context_tokens: context } : {}) },
  ] });
}

const compactAt = (agent: string) => runInDurableObject(agentStub(agent), (_i: AgentDO, st) =>
  st.storage.sql.exec<{ at: number }>("SELECT at FROM deadlines WHERE key = 'compact'").toArray()[0]?.at ?? null);
/** Make `compact` due now and run it. */
async function fire(agent: string) {
  await runInDurableObject(agentStub(agent), (_i: AgentDO, st) => {
    st.storage.sql.exec("UPDATE deadlines SET at = 0 WHERE key = 'compact'");
  });
  await runDue(agentStub(agent));
}
const turnKinds = (agent: string) => runInDurableObject(agentStub(agent), (_i: AgentDO, st) =>
  st.storage.sql.exec<{ input: string; status: string }>("SELECT input, status FROM turns ORDER BY ord").toArray()
    .map((r) => `${(JSON.parse(r.input) as { kind: string }).kind}:${r.status}`));

async function userTurn(agent: string, ws: Ws, text: string): Promise<string> {
  const turn = (await adminJson(`/v1/agents/${agent}/turns`, { body: { text } }, 201)).turn as string;
  await ws.next("run_turn", (m) => m.turn === turn);
  return turn;
}

describe("idle compaction", () => {
  it("a turn ending past min_tokens arms it after_s on; at its time the idle agent runs a compact turn, whose end doesn't arm it again", async () => {
    const s = await setup({ idle: IDLE });
    const ws = await runner(s);
    const t0 = Date.now();
    const turn = await userTurn(s.agent, ws, "read the repo");
    finish(ws, s, turn, "user", 48_000);
    const at = await eventually("compact to be armed", () => compactAt(s.agent));
    expect(at).toBeGreaterThanOrEqual(t0 + IDLE.after_s * 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + IDLE.after_s * 1000);

    await fire(s.agent);
    const run = await ws.next("run_turn", (m) => m.turn !== turn);
    expect(run.input).toEqual({ kind: "compact", text: "" });
    // It uses no hands: the sandbox isn't kept working for it.
    expect(await runInDurableObject(agentStub(s.agent), (i: AgentDO) => (i as any).working((i as any).load()))).toBe(false);
    // Not shown to the client as a turn of its own, and never re-armed by its own end.
    const emitted: string[] = [];
    const emit = (AgentDO.prototype as any).emit;
    (AgentDO.prototype as any).emit = function (this: unknown, info: unknown, id: string, ev: { type: string; turn?: string }) {
      emitted.push(`${ev.type}:${ev.turn ?? ""}`);
      return emit.call(this, info, id, ev);
    };
    try {
      finish(ws, s, run.turn, "compact", 21_000);
      await eventually("the compact turn to end", async () => (await turnKinds(s.agent)).every((k) => !k.endsWith(":active")));
      const after = await userTurn(s.agent, ws, "next");
      finish(ws, s, after, "user", 22_000);
      await eventually("the next turn's event", () => emitted.includes(`agent.turn_completed:${after}`));
    } finally {
      (AgentDO.prototype as any).emit = emit;
    }
    expect(emitted).not.toContain(`agent.turn_completed:${run.turn}`);
    ws.close();
  });

  it("defaults: after_s 3300 and min_tokens 50000 when idle is {}", async () => {
    const s = await setup({ idle: {} });
    const ws = await runner(s);
    const small = await userTurn(s.agent, ws, "a");
    finish(ws, s, small, "user", COMPACTION.min_tokens.default - 1);
    await eventually("the turn to end", async () => (await turnKinds(s.agent)).at(-1) === "user:done");
    expect(await compactAt(s.agent)).toBeNull();
    const t0 = Date.now();
    const big = await userTurn(s.agent, ws, "b");
    finish(ws, s, big, "user", COMPACTION.min_tokens.default);
    const at = await eventually("compact to be armed", () => compactAt(s.agent));
    expect(at - t0).toBeGreaterThanOrEqual(COMPACTION.after_s.default * 1000);
    ws.close();
  });

  it("is not armed without idle, or when the runner reports no context; a smaller turn later clears it", async () => {
    const none = await setup({ window_tokens: 200_000 });
    const w1 = await runner(none);
    finish(w1, none, await userTurn(none.agent, w1, "x"), "user", 900_000);
    await eventually("the turn to end", async () => (await turnKinds(none.agent)).at(-1) === "user:done");
    expect(await compactAt(none.agent)).toBeNull();
    w1.close();

    const s = await setup({ idle: IDLE });
    const ws = await runner(s);
    finish(ws, s, await userTurn(s.agent, ws, "x"), "user");
    await eventually("the turn to end", async () => (await turnKinds(s.agent)).at(-1) === "user:done");
    expect(await compactAt(s.agent)).toBeNull();
    finish(ws, s, await userTurn(s.agent, ws, "y"), "user", 30_000);
    await eventually("compact to be armed", () => compactAt(s.agent));
    finish(ws, s, await userTurn(s.agent, ws, "z"), "user", 10_000);
    await eventually("compact to be cleared", async () => (await compactAt(s.agent)) === null);
    ws.close();
  });

  it("due while a turn runs or one is queued: nothing is queued", async () => {
    const s = await setup({ idle: IDLE });
    const ws = await runner(s);
    finish(ws, s, await userTurn(s.agent, ws, "first"), "user", 30_000);
    await eventually("compact to be armed", () => compactAt(s.agent));
    await userTurn(s.agent, ws, "second"); // running now
    await fire(s.agent);
    expect((await turnKinds(s.agent)).filter((k) => k.startsWith("compact"))).toEqual([]);
    ws.close();
  });

  it("after an operator's stop nothing is queued: the stop clears the deadline, and one due anyway does nothing", async () => {
    const s = await setup({ idle: IDLE });
    const ws = await runner(s);
    finish(ws, s, await userTurn(s.agent, ws, "first"), "user", 30_000);
    await eventually("compact to be armed", () => compactAt(s.agent));
    expect((await admin(`/v1/agents/${s.agent}/stop`, { method: "POST", body: {} })).status).toBe(200);
    expect(await compactAt(s.agent)).toBeNull();
    // One a rolled-back release left armed comes due after the stop.
    await runInDurableObject(agentStub(s.agent), (_i: AgentDO, st) => {
      st.storage.sql.exec("INSERT OR REPLACE INTO deadlines (key, at) VALUES ('compact', 0)");
    });
    await runDue(agentStub(s.agent));
    expect((await turnKinds(s.agent)).filter((k) => k.startsWith("compact"))).toEqual([]);
    ws.close();
  });

  it("due with a turn queued (its brain not connected yet): nothing is queued", async () => {
    const s = await setup({ idle: IDLE });
    await adminJson(`/v1/agents/${s.agent}/turns`, { body: { text: "waiting" } }, 201);
    await runInDurableObject(agentStub(s.agent), (_i: AgentDO, st) => {
      const info = JSON.parse(st.storage.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = 'info'").one().value);
      info.runner_compact = true;
      st.storage.sql.exec("UPDATE kv SET value = ? WHERE key = 'info'", JSON.stringify(info));
      st.storage.sql.exec("INSERT OR REPLACE INTO deadlines (key, at) VALUES ('compact', 0)");
    });
    await runDue(agentStub(s.agent));
    expect(await turnKinds(s.agent)).toEqual(["user:queued"]);
  });

  it("an agent whose only work is compacting has no work for a brain once its compact turn is gone, and wakes no sandbox", async () => {
    const s = await setup({ idle: IDLE });
    await runInDurableObject(agentStub(s.agent), async (i: AgentDO) => {
      const only = () => (i as any).onlyCompaction((i as any).load());
      expect(only()).toBe(false);
      await i.enqueueTurn({ kind: "compact", text: "" }, undefined, false, false);
      expect(only()).toBe(true);
      await i.enqueueTurn({ kind: "user", text: "real work" }, undefined, false, false);
      expect(only()).toBe(false);
    });
    // A compact turn its brain left running (it died meanwhile) is no work: it isn't redone.
    const t = await setup({ idle: IDLE });
    const ws = await runner(t);
    await runInDurableObject(agentStub(t.agent), (i: AgentDO) => i.enqueueTurn({ kind: "compact", text: "" }, undefined, false, false));
    await ws.next("run_turn");
    expect(await runInDurableObject(agentStub(t.agent), (i: AgentDO) => [(i as any).hasWork((i as any).load()), (i as any).onlyCompaction((i as any).load())])).toEqual([false, true]);
    ws.close();
  });

  it("a runner without compact (a previous release's) is sent none: not queued when due, dropped if one was queued", async () => {
    const s = await setup({ idle: IDLE });
    const ws = await runner(s, false);
    finish(ws, s, await userTurn(s.agent, ws, "first"), "user", 30_000);
    await eventually("compact to be armed", () => compactAt(s.agent));
    await fire(s.agent);
    expect((await turnKinds(s.agent)).filter((k) => k.startsWith("compact"))).toEqual([]);

    // One already queued (by a release whose runner could, before this one connected) is dropped, not sent.
    await runInDurableObject(agentStub(s.agent), (i: AgentDO) => i.enqueueTurn({ kind: "compact", text: "" }, undefined, false, false));
    const next = await userTurn(s.agent, ws, "next");
    expect(await turnKinds(s.agent)).toEqual(["user:done", "compact:done", "user:active"]);
    expect(next).toMatch(/^trn_/);
    ws.close();
  });

  it("a compact turn still queued when its brain connects is dropped if stale or if a turn waits behind it", async () => {
    // Stale: its brain took longer than COMPACT_STALE_MS to come, so the cache it was for is likely gone.
    const s = await setup({ idle: IDLE });
    await runInDurableObject(agentStub(s.agent), async (i: AgentDO, st) => {
      await i.enqueueTurn({ kind: "compact", text: "" }, undefined, false, false);
      st.storage.sql.exec("UPDATE turns SET created_ms = ?", Date.now() - 6 * 60_000);
    });
    const ws = await runner(s);
    await eventually("the stale compact turn to be dropped", async () => (await turnKinds(s.agent)).join() === "compact:done");
    expect(await ws.none("run_turn", 150)).toBe(true);
    ws.close();

    // A turn queued behind it: the compaction would only delay it.
    const t = await setup({ idle: IDLE });
    await runInDurableObject(agentStub(t.agent), (i: AgentDO) => i.enqueueTurn({ kind: "compact", text: "" }, undefined, false, false));
    await adminJson(`/v1/agents/${t.agent}/turns`, { body: { text: "the real work" } }, 201);
    const w2 = await runner(t);
    const sent = await w2.next("run_turn");
    expect(sent.input.kind).toBe("user");
    expect(await turnKinds(t.agent)).toEqual(["compact:done", "user:active"]);
    w2.close();
  });

});

describe("restarting with compaction", () => {
  it("is stored, returned, and the next brain starts with it; out of bounds is refused; null clears it", async () => {
    const s = await setup();
    const runnerWs = await runner(s);
    const bad = await admin(`/v1/agents/${s.agent}/start`, { method: "POST", body: { restart: true, launch: { compaction: { window_tokens: 50_000 } } } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toContain("window_tokens");
    // A misspelt field is refused, never dropped (which would turn idle compaction on with its defaults).
    for (const compaction of [{ idle: { afters: 600 } }, { windw_tokens: 200_000 }]) {
      expect((await admin(`/v1/agents/${s.agent}/start`, { method: "POST", body: { restart: true, launch: { compaction } } })).status, JSON.stringify(compaction)).toBe(400);
    }

    const compaction = { window_tokens: 200_000, instructions: "Keep the plan.", idle: { after_s: 1800 } };
    const res = await admin(`/v1/agents/${s.agent}/start`, { method: "POST", body: { restart: true, launch: { compaction } } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ launch: { model: null, effort: null, compaction } });
    await nextCommands(s.host.ws, isKillOf(s.agent));
    runnerWs.close();
    const seq = sendEvents(s.host.ws, [{ ts_ms: Date.now(), type: "agent_exited", agent: s.agent, reason: "stopped", epoch: s.start.epoch }]);
    await s.host.ws.next("ack", (m) => m.up_to >= seq);
    const start = (await nextCommands(s.host.ws, isStartOf(s.agent))).find(isStartOf(s.agent));
    expect(start.launch.compaction).toEqual(compaction);

    const cleared = await admin(`/v1/agents/${s.agent}/start`, { method: "POST", body: { restart: true, launch: { compaction: null } } });
    expect(await cleared.json()).toMatchObject({ launch: { compaction: null } });
  });
});
