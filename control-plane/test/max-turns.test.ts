// The per-turn backstop (docs/agents/runner/): a launch's optional `max_turns` is checked as the rest of the
// launch is and reaches the brain in `agent_start`; without it AgentDO sends the default, which is the control
// plane's. A turn the backstop ended completes like any other: nothing redoes it.
import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_TURNS, launchProblem, MAX_TURNS } from "../src/lib/spec";
import { admin, adminJson, connectHost, nextCommands, uniqueCell, Ws } from "./helpers";

const SESSION = "ses_3c9f5d2b-8e4a-4f0b-9d21-6b7c8d9e0f1a";
const LAUNCH = { builtin_tools: [], system_prompt: { mode: "append", text: "" } };
const rand = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);

describe("a launch's max_turns", () => {
  it("is 100 to the default when set: a launch may only lower it; absent is no problem", () => {
    expect(DEFAULT_MAX_TURNS).toBe(10_000);
    expect(launchProblem(undefined)).toBeNull();
    expect(launchProblem({ max_turns: 100 })).toBeNull();
    expect(launchProblem({ max_turns: DEFAULT_MAX_TURNS })).toBeNull();
    expect(MAX_TURNS.max).toBe(DEFAULT_MAX_TURNS);
    expect(launchProblem({ max_turns: 99 })).toBe("launch.max_turns is 100 to 10000");
    expect(launchProblem({ max_turns: 0 })).toBe("launch.max_turns is 100 to 10000");
    expect(launchProblem({ max_turns: 10_001 })).toBe("launch.max_turns is 100 to 10000");
  });

  it("is refused out of bounds in a template, and a template's reaches the brain; none sends the default", async () => {
    await adminJson("/v1/admin/secrets/claude_oauth_token", { method: "PUT", body: { value: "sk-ant-oat01-turns" } });
    const put = (name: string, launch: object) =>
      admin(`/v1/admin/templates/${name}`, { method: "PUT", body: { capabilities: ["nest"], launch, hands: "forbidden", credential: "claude_oauth_token" } });
    const bad = await put(`turns-bad-${rand()}`, { ...LAUNCH, max_turns: 0 });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("launch.max_turns is 100 to 10000");
    // Raising it is refused too, for any writer.
    expect((await put(`turns-high-${rand()}`, { ...LAUNCH, max_turns: 10_001 })).status).toBe(400);
    expect((await put(`turns-frac-${rand()}`, { ...LAUNCH, max_turns: 250.5 })).status).toBe(400);

    const cell = uniqueCell();
    const host = await connectHost(cell, "brain");
    const start = async (launch: object) => {
      const tpl = `turns-${rand()}`;
      expect((await put(tpl, launch)).status).toBe(200);
      const ag = await adminJson("/v1/agents", { body: { template: tpl, cell } }, 201);
      const [cmd] = await nextCommands(host.ws, (c) => c.type === "agent_start" && c.agent === ag.agent);
      return cmd.launch;
    };
    expect((await start({ ...LAUNCH, max_turns: 250 })).max_turns).toBe(250);
    expect((await start(LAUNCH)).max_turns).toBe(DEFAULT_MAX_TURNS);
  });
});

describe("a turn the backstop ended", () => {
  it("completes like any other: the agent goes idle and nothing redoes it", async () => {
    await adminJson("/v1/admin/secrets/claude_oauth_token", { method: "PUT", body: { value: "sk-ant-oat01-turns" } });
    const cell = uniqueCell();
    const host = await connectHost(cell, "brain");
    const ag = await adminJson("/v1/agents", { body: { role: "captain", cell } }, 201);
    const agent = ag.agent as string;
    const [cmd] = await nextCommands(host.ws, (c) => c.type === "agent_start" && c.agent === agent);
    const ws = await Ws.connect(`/v1/agents/${agent}/session`, host.host_token);
    ws.send({ type: "hello", protocol_version: 1, agent, host: host.host, instance_id: `rin_${rand()}`, epoch: cmd.epoch, session: SESSION });
    await ws.next("hello_ack");
    await adminJson(`/v1/agents/${agent}/turns`, { body: { text: "loop forever" } }, 201);
    const run = await ws.next("run_turn");
    ws.send({ type: "ack", up_to: run.seq });
    const base = { agent, epoch: cmd.epoch, ts_ms: Date.now(), turn: run.turn };
    ws.send({ type: "events", seq: 1, events: [
      { ...base, seq: 1, type: "turn_started", input_kind: "user" },
      { ...base, seq: 2, type: "turn_completed", stop_reason: "error_max_turns" },
      { ...base, seq: 3, type: "state_changed", state: "idle" },
    ] });
    await ws.next("ack");
    expect(await ws.none("run_turn", 500)).toBe(true);
    // Done, not interrupted or requeued: no recovery turn comes of it.
    expect((await adminJson(`/v1/agents/${agent}/turns`)).map((t: { status: string }) => t.status)).toEqual(["done"]);
    const info = await adminJson(`/v1/agents/${agent}`);
    expect(info.state).toBe("idle");
    // The next input runs as a turn of its own.
    await adminJson(`/v1/agents/${agent}/turns`, { body: { text: "next" } }, 201);
    expect((await ws.next("run_turn")).input.text).toBe("next");
  });
});
