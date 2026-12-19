// Templates, capabilities and spawn specs (docs/agents/capabilities/, docs/orchestration/): data, not
// code. A capability names platform tools, the permission rules they need and a prompt section; a
// template lists capabilities plus launch, hands and credential. Expanding a spawn spec
// against them gives the agent's stored spec. Everything here is pure and synchronous: the catalog
// is passed in, nothing is awaited, and errors are returned, not thrown.
import { z } from "zod";
import { type Compaction, Credential, LaunchConfig, LaunchInput, setupTokenSecret, ToolRule } from "../protocol/control";
import { capabilityNameClash, checkMcpUrl, grantOf, type McpGrant, McpSource } from "./mcp";
import { isClientMcpAuth } from "./mcp-auth";
import { ClientInjections, type HeldInjection, holdInjections, narrowInjections } from "./client-secrets";
import { actionOfTool, BROKERED_TOOL_NAMES, BrokeredSource, REMOVED_TOOL_NAMES, type BrokeredGrant, checkBrokered, grantOfEntry, StoredBrokeredSource } from "./brokered";
import { MIN_IDLE_TTL_MS, narrowTtl } from "./lifetimes";
import { ClientEgress, type EgressRule, narrowEgress } from "./client-egress";
import { ClientGuards, type HeldGuard, holdGuards } from "./client-guards";
import { SandboxEnv, unboundPlaceholders } from "./sandbox-env";

/** A catalog entry's name: lowercase, digits and `-`. */
export const CatalogName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "names are lowercase letters, digits and '-'");
/**
 * A reference to an entry: the operator's `<entry>`, or a client's `<client-name>/<entry>`
 * (docs/control-plane/api/clients/#the-clients-catalog).
 */
export const EntryName = z.string().regex(/^(?:[a-z][a-z0-9-]{1,30}\/)?[a-z][a-z0-9-]{0,62}$/, "names are lowercase letters, digits and '-', optionally <client>/<name>");

/**
 * The prefix of an mcp capability's tools (`<prefix>_<tool>`): its name, with a client's `/` as `-`
 * (tool names hold no `/`). Two capabilities of one spec with the same prefix are refused at expansion.
 */
export const mcpPrefix = (capability: string): string => capability.replace("/", "-");

export const HandsRule = z.enum(["required", "forbidden", "optional"]);

export const Capability = z.object({
  /** Platform tools (from `platform-tools.json`). */
  tools: z.array(z.string()).default([]),
  /** Permission rules the tools need, as the runner's hook rules (first match wins). */
  rules: z.array(ToolRule).default([]),
  /** Added to the system prompt (after the template's own text). */
  prompt: z.string().default(""),
  /** A remote MCP server whose tools it gives, as `<capability>_<tool>` (docs/agents/capabilities/mcp/). */
  mcp: McpSource.optional(),
  /** Brokered actions it grants, each scoped (docs/agents/capabilities/brokered/): http profiles. */
  brokered: BrokeredSource.optional(),
  /** The templates its `agent_spawn` may spawn from (the spawn grant; docs/agents/#spawning). */
  spawn: z.array(EntryName).optional(),
});
export type Capability = z.output<typeof Capability>;
/**
 * A capability as CatalogDO reads it back: as written, except that `brokered` entries naming a removed
 * action (written before it went) are dropped rather than failing the whole row (docs/agents/capabilities/brokered/#actions).
 */
export const StoredCapability = Capability.extend({ brokered: StoredBrokeredSource.optional() });

/** Why a field that left with nest's own repo tokens is refused when it would still grant something. */
const goneField = (field: string) =>
  `${field} is no longer accepted: nest mints no repo tokens (an app injects its own credential and guards its own writes); leave it out`;

/**
 * The fields templates, spawn overrides and sandbox layers held while the kernel minted GitHub tokens
 * (docs/sandbox/networking/egress/policy/#no-repo-tokens): a push allowlist (`repos`), read-only repos
 * (`read_repos`) and a push token's opt-ins (`github_push`). For one release a write may still name one
 * that grants nothing (an empty list, `workflows: false`: what an app narrowing to none sends), which is
 * dropped; one that grants anything is refused. A stored entry holding them reads without them.
 */
export const RemovedRepoFields = {
  repos: z.array(z.unknown()).max(0, goneField("repos")).optional(),
  read_repos: z.array(z.unknown()).max(0, goneField("read_repos")).optional(),
  github_push: z.object({ workflows: z.literal(false, { error: goneField("github_push.workflows") }).optional() }).optional(),
};
export type RemovedRepoField = keyof typeof RemovedRepoFields;
const REMOVED_REPO_FIELDS = Object.keys(RemovedRepoFields) as RemovedRepoField[];

/** `v` without the removed fields (`RemovedRepoFields`), as stored and used. */
export function withoutRemovedRepoFields<T extends object>(v: T): Omit<T, RemovedRepoField> {
  const out = { ...v } as Record<string, unknown>;
  for (const k of REMOVED_REPO_FIELDS) delete out[k];
  return out as Omit<T, RemovedRepoField>;
}

/**
 * The refusal for an object a caller of the previous release handed over unchecked (its schema still took
 * the fields): null when its removed fields grant nothing.
 */
export function removedRepoFieldsRefusal(v: unknown): string | null {
  const r = z.object(RemovedRepoFields).safeParse(v);
  return r.success ? null : r.error.issues.map((i) => i.message).join("; ");
}

export const Template = z.object({
  capabilities: z.array(EntryName),
  /** Model, effort, built-in tools and the base system prompt; capability prompts are appended to its text. */
  launch: LaunchConfig,
  /** Whether a spawn from it takes a sandbox. */
  hands: HandsRule,
  credential: Credential,
  /** Its agents stop themselves once their work is done (docs/agents/#lifetimes); a spawn may set it, never clear it. */
  ephemeral: z.boolean().optional(),
  /** The idle TTL of a sandbox `agent_spawn` creates for its agents (a spawn may only shorten it); absent: the cell default. */
  sandbox_idle_ttl_ms: z.number().int().min(MIN_IDLE_TTL_MS).optional(),
  /** A spawner may attach an agent of this template to the spawner's own sandbox (`agent_spawn{sandbox: share}`). */
  share_sandbox: z.boolean().optional(),
  /**
   * Injection bindings for its agents' sandboxes, naming its client's own secrets (docs/control-plane/api/clients/#injection):
   * only a template in a client's namespace declares them. Joined to the sandbox's bindings while attached.
   */
  inject: ClientInjections.optional(),
  /**
   * Allow rules its agents' sandboxes get while they are attached (docs/control-plane/api/clients/#egress):
   * in a client's subtree, within its grant's `egress_hosts`.
   */
  egress: ClientEgress.optional(),
  /**
   * Environment variables for its agents' processes in their sandbox (docs/control-plane/api/clients/#environment):
   * literals, or placeholders of its own `inject` bindings.
   */
  env: SandboxEnv.optional(),
  /**
   * Request guards its agents' sandboxes get while they are attached (docs/control-plane/api/clients/#request-guards):
   * they only refuse, so they need no grant.
   */
  guards: ClientGuards.optional(),
});
export type Template = z.output<typeof Template>;
/** A template as a route takes it: {@link Template}, and the removed fields only when they grant nothing (dropped). */
export const TemplateInput = Template.extend({ ...RemovedRepoFields, launch: LaunchInput }).transform((t): Template => withoutRemovedRepoFields(t));

/**
 * What the operator may change at spawn (the admin API only; it holds the root): replace the launch
 * or the rules, narrow the tools, and pick the setup token.
 */
export const OperatorOverrides = z.object({
  launch: LaunchConfig.optional(),
  rules: z.array(ToolRule).optional(),
  tools: z.array(z.string()).optional(),
  credential: Credential.optional(),
  ...RemovedRepoFields,
  /** Replaces the template's. */
  ephemeral: z.boolean().optional(),
  /** A narrowing of the template's injection bindings (see `narrowInjections`): the operator holds no client's secrets either. */
  inject: ClientInjections.optional(),
  /** Replaces the template's egress rules. */
  egress: ClientEgress.optional(),
  /** Set over the template's environment (a name in both takes this value). */
  env: SandboxEnv.optional(),
  /** Replaces the template's request guards. */
  guards: ClientGuards.optional(),
});
export type OperatorOverrides = z.output<typeof OperatorOverrides>;

/**
 * What an agent spawning another may change: it can only narrow. `tools` is a subset of the
 * template's, and `rules` only `deny` or `ask`, placed before the template's (first match wins), so
 * they can only take permissions away. No launch, built-in tools or credential: those
 * stay the template's. Lifetimes only shorten: `ephemeral` can be set, never cleared, and the sandbox's
 * idle TTL only lowered. Anything else is refused (`strict`).
 */
export const SpawnerOverrides = z.strictObject({
  tools: z.array(z.string()).optional(),
  rules: z.array(ToolRule.extend({ decision: z.enum(["deny", "ask"]) })).optional(),
  ...RemovedRepoFields,
  ephemeral: z.literal(true).optional(),
  sandbox_idle_ttl_ms: z.number().int().min(MIN_IDLE_TTL_MS).optional(),
  /** A narrowing of the template's injection bindings: each one of its, with a subset of its hosts and locations. */
  inject: ClientInjections.optional(),
  /** A narrowing of the template's egress rules: its hosts only, a subset of their ports. */
  egress: ClientEgress.optional(),
  /** Set over the template's environment: values are literals or the spec's own placeholders, so this grants nothing. */
  env: SandboxEnv.optional(),
  /** Request guards added to the template's (never replacing one): a guard only refuses, so this grants nothing. */
  guards: ClientGuards.optional(),
});
export type SpawnerOverrides = z.output<typeof SpawnerOverrides>;

/** An agent's expanded spec, as AgentDO stores it: nothing refers back to the template. */
export interface AgentSpec {
  /** The template it came from: shown, and the sender label of its inbox posts; never consulted again. */
  template: string;
  /** Platform tools, in registry order. */
  tools: string[];
  launch: LaunchConfig;
  /**
   * Its rules as last read (first match wins): what its runner's cache carries. With `rule_sources`
   * (and no `rules_set`), derived from them; otherwise fixed (docs/control-plane/durable-objects/agent/#rules).
   */
  rules: ToolRule[];
  /**
   * Where its rules come from, in order: rules of its own (a spawner's narrowing, or a capability outside
   * its subtree's namespace, as it was at spawn) and the capabilities whose rules it reads as they are
   * now. Absent: a spec from before them, whose `rules` stay as stored.
   */
  rule_sources?: RuleSource[];
  /** The operator replaced its rules (a spawn's `overrides.rules`, `PUT /v1/agents/<id>/rules`): `rules` stay as set until cleared. */
  rules_set?: true;
  credential: string;
  /** Its mcp capabilities' servers, in capability order; absent when it has none (as is every stored spec before them). */
  mcp?: McpGrant[];
  /** Its brokered action grants, in capability order; absent when it has none (as is every stored spec before them). */
  brokered?: BrokeredGrant[];
  /** The templates it may spawn from: the union of its capabilities' `spawn`; absent when none. */
  spawn?: string[];
  /** It stops itself once its work is done (docs/agents/#lifetimes); absent: it doesn't. */
  ephemeral?: true;
  /** The idle TTL of a sandbox created for it at spawn; absent: the cell default. */
  sandbox_idle_ttl_ms?: number;
  /** Its client's injection bindings, joined to its sandbox's while attached; absent when none (as in every spec before them). */
  inject?: HeldInjection[];
  /** Allow rules its sandbox gets while it is attached; absent when none (as in every spec before them). */
  egress?: { allow: EgressRule[] };
  /** Its processes' environment in its sandbox; absent when none. */
  env?: Record<string, string>;
  /** Request guards its sandbox gets while it is attached, each with whose it is; absent when none (as in every spec before them). */
  guards?: HeldGuard[];
}

/**
 * One source of an agent's rules (docs/control-plane/durable-objects/agent/#rules): rules of its own,
 * fixed, or a capability's, read as the capability is now.
 */
export type RuleSource = { rules: ToolRule[] } | { capability: string };

/** The capabilities whose rules `sources` read as they are now, in order, each once. */
export function liveCapabilities(sources: readonly RuleSource[]): string[] {
  return [...new Set(sources.flatMap((s) => ("capability" in s ? [s.capability] : [])))];
}

/**
 * An agent's rules from its sources, in order, each rule once (first occurrence kept): `current` holds
 * each capability's rules as they are now; one absent or null (deleted) gives none.
 */
export function joinRules(sources: readonly RuleSource[], current: Readonly<Record<string, readonly ToolRule[] | null>>): ToolRule[] {
  return dedupeRules(sources.flatMap((s) => ("rules" in s ? s.rules : Object.hasOwn(current, s.capability) ? current[s.capability] ?? [] : [])));
}

export interface Catalog {
  capabilities: Readonly<Record<string, Capability>>;
  templates: Readonly<Record<string, Template>>;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const err = <T>(error: string): Result<T> => ({ ok: false, error });

// --- The seed catalog ---------------------------------------------------------------------------------

const cap = (tools: readonly string[], rules: ToolRule[] = [], prompt = ""): Capability => ({ tools: [...tools], rules, prompt });

/** The first seed (version 1): what the `worker` and `captain` roles gave. Frozen: catalogs seeded with it are migrated from it. */
export const SEED_CATALOG_V1: Catalog = {
  capabilities: {
    // Every agent's nest MCP tools run without a prompt: the platform checks each call itself.
    nest: cap([], [{ pattern: "mcp__nest__*", decision: "allow" }]),
    hands: cap(["checkpoint", "expose_port"], [],
      "You work in a remote sandbox through the mcp__nest__* tools; they behave like Claude Code's built-ins."),
    // Claude Code's subagents (`Agent`, `Task` before 2.1) without an approval.
    subagents: cap([], [{ pattern: "Agent", decision: "allow" }, { pattern: "Task", decision: "allow" }]),
    messaging: cap(["notify", "ask"]),
    transcripts: cap(["read_transcript"]),
    events: cap(["emit"]),
    sandboxes: cap(["fork_sandbox"]),
    brokered: cap(["brokered"]),
    management: cap(["spawn_agent", "attach", "spawn_workstream", "send", "list_workstreams", "get_status", "wait_events", "approve", "deny",
      "merge", "kill", "delegate", "notify_user"]),
    memory: cap(["memory_read", "memory_write"]),
  },
  templates: {
    worker: {
      capabilities: ["nest", "hands", "subagents", "messaging", "transcripts", "events", "sandboxes", "brokered"],
      launch: { builtin_tools: ["TodoWrite", "Task", "WebSearch"], system_prompt: { mode: "append", text: "" } },
      hands: "required",
      credential: setupTokenSecret("worker"),
    },
    captain: {
      capabilities: ["nest", "messaging", "transcripts", "sandboxes", "brokered", "management", "memory"],
      launch: {
        builtin_tools: [],
        system_prompt: { mode: "replace", text: "You are a nest captain. You act only through mcp__nest__* platform tools." },
      },
      hands: "forbidden",
      credential: setupTokenSecret("captain"),
    },
  },
};

/**
 * Version 4: widening its own sandbox's egress, a sink (docs/sandbox/networking/egress/policy/#rules).
 * Not added to the seed templates: giving it to a template is the operator's step.
 */
export const EGRESS_CAPABILITIES: Readonly<Record<string, Capability>> = {
  egress: cap(["egress_policy"], [], [
    "To reach a host your sandbox's egress refuses (a 403 egress_denied), ask for it with mcp__nest__egress_policy {allow: [{host}], ttl_s}.",
    "From a session that read untrusted content the operator approves it first: end your turn and the decision arrives as your next input.",
  ].join(" ")),
};

/**
 * Version 9: timers (docs/agents/capabilities/timers/). Not in any seed template: adding it to one is
 * the operator's (or a client's, in its namespace) step.
 */
export const TIMER_CAPABILITIES: Readonly<Record<string, Capability>> = {
  timers: cap(["timer_set", "timer_cancel", "timer_list"], [], [
    "To wait (for a time, or for an answer that may not come), set a timer with mcp__nest__timer_set {name, after_s, note} and end your turn:",
    "whichever comes first, an inbox message or the timer, wakes you. There is no blocking wait. Cancel a timer you no longer need.",
  ].join(" ")),
};

/**
 * Version 5: spawning and stopping agents (docs/agents/#spawning, docs/agents/#lifetimes). Spawns from
 * `worker` only; adding it to a template, or another template to its `spawn`, is the operator's step.
 */
export const SPAWNING_CAPABILITIES: Readonly<Record<string, Capability>> = {
  spawning: {
    ...cap(["agent_spawn", "agent_stop"], [], [
      "Spawn an agent with mcp__nest__agent_spawn {template, task, sandbox?: new | share, ephemeral?}. It is yours: you",
      "stop it, and the agents it spawned, with mcp__nest__agent_stop {agent, destroy_sandbox?}; nothing reports its",
      "progress or its end to you. Say in every task when the work counts as done. An ephemeral agent stops itself once a",
      "turn ends with nothing waiting for it, destroying the sandbox it was given.",
    ].join(" ")),
    spawn: ["worker"],
  },
};

/** `spawning`'s prompt as version 5 seeded it, when its events reached the spawner on a channel (version 7 replaces it). */
export const SPAWNING_PROMPT_V5 = [
  "Spawn an agent with mcp__nest__agent_spawn {template, task, sandbox?: new | share, ephemeral?}. It is yours: its",
  "events (its final text, its exit) reach you, and you stop it, and the agents it spawned, with mcp__nest__agent_stop",
  "{agent, destroy_sandbox?}. Say in every task when the work counts as done. An ephemeral agent stops itself once a",
  "turn ends with nothing waiting for it, destroying the sandbox it was given.",
].join(" ");

/**
 * The built-ins a new catalog's `worker` launches with (docs/agents/runner/#launch): the task tools and
 * the web tools. No `TodoWrite` (inert beside the task tools) and no `Agent` (`Task` before Claude Code
 * 2.1): in `-p` mode a subagent's result arrives in a later turn, which turn tracking doesn't model.
 */
export const WORKER_BUILTIN_TOOLS: readonly string[] = ["TaskCreate", "TaskGet", "TaskUpdate", "TaskList", "WebSearch", "WebFetch"];

/**
 * The owner's decision (2026-11-11): the built-ins an agent launches, and the web, never ask. The seed's
 * `nest` capability, which every seed template lists, allows each built-in a seed `worker` launches by exact
 * name: {@link WORKER_BUILTIN_TOOLS}, and the first seed's `TodoWrite` and `WebSearch` (its `Task` is
 * `subagents`'). No specifier: `WebFetch` alone matches every URL. One a template doesn't launch is inert.
 */
export const SEED_BUILTIN_RULES: readonly ToolRule[] = [...new Set([...WORKER_BUILTIN_TOOLS, "TodoWrite"])]
  .map((pattern) => ({ pattern, decision: "allow" as const }));

/**
 * Tools the registry no longer has: `delegate` (inspecting without hands is a pattern,
 * docs/orchestration/captains/), `spawn_agent` and `kill` (stubs, replaced by `agent_spawn` and
 * `agent_stop`). A stored capability or spec naming one is read without it.
 */
export const RETIRED_TOOLS: readonly string[] = ["delegate", "spawn_agent", "kill"];

/**
 * Version 8: workstreams and the messaging tools left the platform (docs/README.md#principles): the
 * `messaging` (`notify`, `ask`) and `events` (`emit`) capabilities, and the workstream tools of
 * `management`, which no handler ever served.
 */
export const MESSAGING_CAPABILITIES_REMOVED: readonly string[] = ["messaging", "events"];
export const MESSAGING_TOOLS_REMOVED: readonly string[] = [
  "notify", "emit", "ask", "spawn_workstream", "send", "list_workstreams", "get_status", "wait_events", "merge", "notify_user",
];

/**
 * The seed of an empty catalog (the current version). Beyond version 1 it adds the later steps'
 * capabilities, leaves out what they removed, and, for new catalogs only (a seed step never edits an
 * entry a catalog already holds, but for a seed prompt or rules still as the seed left them):
 * `management` without the {@link RETIRED_TOOLS}, `captain` with `spawning`, `worker` without
 * `subagents` and with {@link WORKER_BUILTIN_TOOLS}, and `nest` with {@link SEED_BUILTIN_RULES}.
 */
export const SEED_CATALOG: Catalog = {
  capabilities: {
    ...Object.fromEntries(Object.entries(SEED_CATALOG_V1.capabilities).filter(([n]) => !MESSAGING_CAPABILITIES_REMOVED.includes(n))),
    nest: { ...SEED_CATALOG_V1.capabilities.nest!, rules: [...SEED_CATALOG_V1.capabilities.nest!.rules, ...SEED_BUILTIN_RULES] },
    management: {
      ...SEED_CATALOG_V1.capabilities.management!,
      tools: SEED_CATALOG_V1.capabilities.management!.tools.filter((t) => !RETIRED_TOOLS.includes(t) && !MESSAGING_TOOLS_REMOVED.includes(t)),
    },
    ...EGRESS_CAPABILITIES,
    ...SPAWNING_CAPABILITIES,
    ...TIMER_CAPABILITIES,
  },
  templates: {
    worker: {
      ...SEED_CATALOG_V1.templates.worker!,
      capabilities: SEED_CATALOG_V1.templates.worker!.capabilities.filter((c) => c !== "subagents" && !MESSAGING_CAPABILITIES_REMOVED.includes(c)),
      launch: { ...SEED_CATALOG_V1.templates.worker!.launch, builtin_tools: [...WORKER_BUILTIN_TOOLS] },
    },
    captain: {
      ...SEED_CATALOG_V1.templates.captain!,
      capabilities: [...SEED_CATALOG_V1.templates.captain!.capabilities.filter((c) => !MESSAGING_CAPABILITIES_REMOVED.includes(c)), "spawning"],
    },
  },
};

/**
 * Capabilities the platform took back, with the template parameters only they read: version 6 removed
 * the task ledger (`tasks`, `tasks-admin` and the `ledger` parameter), which left nest to become an
 * external integration (docs/README.md#principles).
 */
export const REMOVED_CAPABILITIES: readonly string[] = ["tasks", "tasks-admin"];
export const REMOVED_PARAMS: readonly string[] = ["ledger"];

/**
 * Version 7: channels left the platform (docs/README.md#principles): their capabilities (`channels`,
 * `messaging-tree`), their tools, and the channel grants a capability carried (`grants`).
 */
export const CHANNEL_CAPABILITIES_REMOVED: readonly string[] = ["channels", "messaging-tree"];
export const CHANNEL_TOOLS_REMOVED: readonly string[] = ["channel_create", "post", "read", "subscribe", "unsubscribe", "message"];
export const CHANNEL_FIELDS_REMOVED: readonly string[] = ["grants"];

/** What a seed step takes out of a stored catalog. */
export interface Removes {
  /** Capabilities deleted, by name, and dropped from every template's list (with the `params` they read). */
  capabilities: readonly string[];
  params: readonly string[];
  /** Platform tools dropped from every remaining capability's `tools`. */
  tools?: readonly string[];
  /** Capability fields dropped from every remaining capability. */
  fields?: readonly string[];
}

/** A seed capability's prompt a step replaces: only where the stored prompt is still `was` (an operator's edit stays). */
export interface PromptRewrite {
  capability: string;
  was: string;
  now: string;
}

/** A seed capability's rules a step replaces: only where the stored rules are still exactly `was` (an operator's edit stays). */
export interface RulesRewrite {
  capability: string;
  was: readonly ToolRule[];
  now: readonly ToolRule[];
}

export interface SeedStep {
  version: number;
  capabilities: Readonly<Record<string, Capability>>;
  templates: Readonly<Record<string, Template>>;
  removes?: Removes;
  prompts?: readonly PromptRewrite[];
  rules?: readonly RulesRewrite[];
}

/**
 * The entries each seed version introduced or removed, for a catalog seeded with an earlier one. A step
 * adds an entry only if the name is free, and runs once (CatalogDO records the version it reached), so an
 * entry the operator deletes later stays deleted. Adding never edits an existing entry: putting a step's
 * capabilities in the operator's templates is the operator's step (docs/control-plane/durable-objects/catalog/).
 * Removing does: the capability goes, and each template keeps its other capabilities. Versions only grow:
 * a release adds the next one.
 */
export const SEED_STEPS: readonly SeedStep[] = [
  // Added the channels' `channels` and `messaging-tree`, which version 7 removes: a catalog that skips
  // from before 2 to 7 never gains them.
  { version: 2, capabilities: {}, templates: {} },
  // Added the task ledger's `tasks` and `tasks-admin`, which version 6 removes: a catalog that skips
  // from before 3 to 6 never gains them.
  { version: 3, capabilities: {}, templates: {} },
  { version: 4, capabilities: EGRESS_CAPABILITIES, templates: {} },
  { version: 5, capabilities: SPAWNING_CAPABILITIES, templates: {} },
  { version: 6, capabilities: {}, templates: {}, removes: { capabilities: REMOVED_CAPABILITIES, params: REMOVED_PARAMS } },
  {
    version: 7, capabilities: {}, templates: {},
    removes: { capabilities: CHANNEL_CAPABILITIES_REMOVED, params: [], tools: CHANNEL_TOOLS_REMOVED, fields: CHANNEL_FIELDS_REMOVED },
    prompts: [{ capability: "spawning", was: SPAWNING_PROMPT_V5, now: SPAWNING_CAPABILITIES.spawning!.prompt }],
  },
  { version: 8, capabilities: {}, templates: {}, removes: { capabilities: MESSAGING_CAPABILITIES_REMOVED, params: [], tools: MESSAGING_TOOLS_REMOVED } },
  { version: 9, capabilities: TIMER_CAPABILITIES, templates: {} },
  // The built-ins a seed worker launches run without asking (`SEED_BUILTIN_RULES`), in catalogs whose
  // `nest` is still the seed's.
  {
    version: 10, capabilities: {}, templates: {},
    rules: [{ capability: "nest", was: SEED_CATALOG_V1.capabilities.nest!.rules, now: SEED_CATALOG.capabilities.nest!.rules }],
  },
];
export const SEED_VERSION = Math.max(1, ...SEED_STEPS.map((s) => s.version));

/**
 * What a catalog seeded at version `from`, holding entries named `have`, gains: the entries of every
 * later step whose names are free; what later steps remove (capabilities, the template parameters
 * they read, tools and capability fields); and the seed prompts they replace, in step order.
 * Pure: CatalogDO writes the result and the new version together.
 */
export function seedMigration(have: { capabilities: readonly string[]; templates: readonly string[] }, from: number): {
  capabilities: Record<string, Capability>; templates: Record<string, Template>; version: number;
  removes: { capabilities: string[]; params: string[]; tools: string[]; fields: string[] }; prompts: PromptRewrite[]; rules: RulesRewrite[];
} {
  const capabilities: Record<string, Capability> = {};
  const templates: Record<string, Template> = {};
  const removes = { capabilities: [] as string[], params: [] as string[], tools: [] as string[], fields: [] as string[] };
  const prompts: PromptRewrite[] = [];
  const rules: RulesRewrite[] = [];
  const add = (into: string[], items: readonly string[] | undefined) => {
    for (const x of items ?? []) if (!into.includes(x)) into.push(x);
  };
  for (const step of SEED_STEPS) {
    if (step.version <= from) continue;
    for (const [name, c] of Object.entries(step.capabilities)) if (!have.capabilities.includes(name)) capabilities[name] = c;
    for (const [name, t] of Object.entries(step.templates)) if (!have.templates.includes(name)) templates[name] = t;
    for (const name of step.removes?.capabilities ?? []) delete capabilities[name];
    add(removes.capabilities, step.removes?.capabilities);
    add(removes.params, step.removes?.params);
    add(removes.tools, step.removes?.tools);
    add(removes.fields, step.removes?.fields);
    prompts.push(...(step.prompts ?? []));
    rules.push(...(step.rules ?? []));
  }
  return { capabilities, templates, version: Math.max(from, SEED_VERSION), removes, prompts, rules };
}

/**
 * A stored capability's JSON without the tools and fields `removes` names; null when it has none of
 * them. Works on the raw row, as `pruneTemplate` does.
 */
export function pruneCapability(body: unknown, removes: Pick<Removes, "tools" | "fields">): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const c = body as Record<string, unknown>;
  const tools = removes.tools ?? [];
  const fields = (removes.fields ?? []).filter((f) => Object.hasOwn(c, f));
  const dropsTools = Array.isArray(c.tools) && c.tools.some((t) => tools.includes(t as string));
  if (!dropsTools && !fields.length) return null;
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(c).filter(([k]) => !fields.includes(k)));
  if (dropsTools) out.tools = (c.tools as unknown[]).filter((t) => !tools.includes(t as string));
  return out;
}

/** A stored capability's JSON with its prompt replaced, if it is still `r.was`; null otherwise. */
export function rewritePrompt(body: unknown, r: Pick<PromptRewrite, "was" | "now">): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const c = body as Record<string, unknown>;
  return c.prompt === r.was ? { ...c, prompt: r.now } : null;
}

/**
 * A stored capability's JSON with its rules replaced, if they are still exactly `r.was` (each rule's
 * fields compared in canonical order); null otherwise.
 */
export function rewriteRules(body: unknown, r: Pick<RulesRewrite, "was" | "now">): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const c = body as Record<string, unknown>;
  const canon = (rules: unknown) => Array.isArray(rules)
    ? JSON.stringify(rules.map((x) => (typeof x === "object" && x !== null ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x)))
    : null;
  return canon(c.rules) === canon(r.was) ? { ...c, rules: r.now.map((x) => ({ ...x })) } : null;
}

/**
 * A stored template's JSON without the capabilities `removes` names and, if it listed one, without the
 * parameters they read; null when it lists none. Works on the raw row, so fields this release doesn't
 * know survive, and a previous release reading it after a rollback finds no parameter its remaining
 * capabilities don't declare.
 */
export function pruneTemplate(body: unknown, removes: { capabilities: readonly string[]; params: readonly string[] }): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const t = body as Record<string, unknown>;
  if (!Array.isArray(t.capabilities) || !t.capabilities.some((c) => removes.capabilities.includes(c as string))) return null;
  const out: Record<string, unknown> = { ...t, capabilities: t.capabilities.filter((c) => !removes.capabilities.includes(c as string)) };
  if (typeof t.params === "object" && t.params !== null && !Array.isArray(t.params)) {
    out.params = Object.fromEntries(Object.entries(t.params).filter(([k]) => !removes.params.includes(k)));
  }
  return out;
}

// --- Validation of catalog entries -------------------------------------------------------------------

/**
 * A capability names only platform tools, each once. Its `mcp` source, if any, has a URL nest will call
 * (`allowLoopback`: local development only), a name no platform tool starts with, and its allowlist and
 * overrides name each tool once.
 */
export function checkCapability(
  cap: Capability, registry: readonly string[], mcp?: { name: string; allowLoopback: boolean; allowLoopbackBrokered?: boolean },
): Result<Capability> {
  const seen = new Set<string>();
  for (const t of cap.tools) {
    if (!registry.includes(t)) return err(`unknown platform tool ${t}`);
    if (seen.has(t)) return err(`tool ${t} listed twice`);
    seen.add(t);
  }
  if (cap.mcp) {
    if (!mcp) return err("an mcp capability is checked with its name");
    const url = checkMcpUrl(cap.mcp.url, mcp.allowLoopback);
    if (!url.ok) return err(`mcp.url: ${url.error}`);
    // Brokered actions' tools (`http_request`) are platform tools too, and the removed ones' stay reserved.
    const clash = capabilityNameClash(mcp.name, [...registry, ...BROKERED_TOOL_NAMES, ...REMOVED_TOOL_NAMES]);
    if (clash) return err(clash);
    const tools = cap.mcp.tools ?? [];
    if (new Set(tools).size !== tools.length) return err("mcp.tools lists a tool twice");
    const idem = cap.mcp.idempotent;
    if (Array.isArray(idem) && new Set(idem).size !== idem.length) return err("mcp.idempotent lists a tool twice");
    const auth = cap.mcp.auth;
    if (auth !== undefined && typeof auth !== "string" && "oauth" in auth && auth.client === auth.oauth) return err("mcp.auth: the client secret and the token record must be different names");
    if (cap.mcp.oauth_client !== undefined && !(isClientMcpAuth(auth) && "authorize" in auth)) return err("mcp.oauth_client goes with auth {authorize: true} only");
  }
  if (cap.brokered) {
    const b = checkBrokered(cap.brokered, mcp?.allowLoopbackBrokered ?? false);
    if (!b.ok) return err(`brokered: ${b.error}`);
  }
  return ok(cap);
}

/** A template lists only capabilities that exist, each once. */
export function checkTemplate(tpl: Template, capabilities: Readonly<Record<string, Capability>>): Result<Template> {
  const seen = new Set<string>();
  for (const c of tpl.capabilities) {
    if (!Object.hasOwn(capabilities, c)) return err(`unknown capability ${c}`);
    if (seen.has(c)) return err(`capability ${c} listed twice`);
    seen.add(c);
  }
  return ok(tpl);
}

/**
 * A launch's `model` and `effort` become arguments of the brain's command (`--model <m>`, `--effort <e>`),
 * so each is one plain token: letters, digits and `. _ : @ / [ ] -`, starting with a letter or digit (never
 * `-`, which would read as an option), at most 100 characters.
 */
export const LAUNCH_ARG = /^[A-Za-z0-9][A-Za-z0-9._:@/\[\]-]{0,99}$/;

/**
 * Why a launch can't be used, or null. Checked where a launch is written (a template put, the operator's
 * spawn override) and where it's used (expansion for a spawn, an agent's start), for every writer alike.
 * A stored one is still read as it is (a listing, a capability write over it): it only can't spawn or
 * start until it's written again.
 */
export function launchProblem(launch: { model?: string; effort?: string; compaction?: Compaction; max_turns?: number } | undefined): string | null {
  for (const k of ["model", "effort"] as const) {
    const v = launch?.[k];
    if (v !== undefined && !LAUNCH_ARG.test(v)) return `launch.${k} is letters, digits and . _ : @ / [ ] - (at most 100), starting with a letter or digit`;
  }
  const turns = launch?.max_turns;
  if (turns !== undefined && (turns < MAX_TURNS.min || turns > MAX_TURNS.max)) return `launch.max_turns is ${MAX_TURNS.min} to ${MAX_TURNS.max}`;
  return compactionProblem(launch?.compaction);
}

/**
 * A launch's `max_turns`, the per-turn backstop (docs/agents/runner/): Claude Code turns (model calls) within
 * one nest turn. AgentDO sends `DEFAULT_MAX_TURNS` in `agent_start` when the launch has none, so the default is
 * the control plane's; the runner's own (`claude::DEFAULT_MAX_TURNS`, the same number) is only for a Worker of
 * the previous release, which sends none. A launch may only lower it, and not below 100: it stays a backstop
 * against a runaway loop, never a step budget that ends ordinary work, and no template writer (a client's
 * included) can raise it.
 */
export const DEFAULT_MAX_TURNS = 10_000;
export const MAX_TURNS = { min: 100, max: DEFAULT_MAX_TURNS } as const;

/**
 * A launch's compaction bounds (docs/agents/compaction/). The window is Claude Code's own range for
 * `autoCompactWindow` (it caps it at the model's window); instructions stay well under the 10,000
 * characters Claude Code keeps of a `PreCompact` hook's output; an idle compaction comes while the
 * one-hour prompt cache is still warm.
 */
export const COMPACTION = {
  window_tokens: { min: 100_000, max: 1_000_000 },
  instructions_max: 4_000,
  after_s: { min: 60, max: 3_540, default: 3_300 },
  min_tokens: { min: 10_000, max: 1_000_000, default: 50_000 },
} as const;

/** Why a launch's `compaction` can't be used, or null (part of `launchProblem`). */
export function compactionProblem(c: Compaction | undefined): string | null {
  if (!c) return null;
  const range = (v: number | undefined, r: { min: number; max: number }, name: string) =>
    v !== undefined && (v < r.min || v > r.max) ? `launch.compaction.${name} is ${r.min} to ${r.max}` : null;
  if (c.instructions !== undefined && c.instructions.length > COMPACTION.instructions_max) {
    return `launch.compaction.instructions is at most ${COMPACTION.instructions_max} characters`;
  }
  // Claude Code reads hook stdout that starts with `{` and ends with `}` as JSON output, not as instructions.
  const t = c.instructions?.trim() ?? "";
  if (t.startsWith("{") && t.endsWith("}")) return "launch.compaction.instructions can't be a JSON object (Claude Code would read it as hook output)";
  return range(c.window_tokens, COMPACTION.window_tokens, "window_tokens")
    ?? range(c.idle?.after_s, COMPACTION.after_s, "idle.after_s")
    ?? range(c.idle?.min_tokens, COMPACTION.min_tokens, "idle.min_tokens");
}

/**
 * A change to an agent's launch by its owner (`POST /v1/agents/<id>/start {restart: true, launch}`): a
 * `model` or `effort` given replaces the stored one, `null` clears it (the brain then runs on Claude Code's
 * default), and one left out stays as it is. Nothing else of the launch changes.
 */
export interface LaunchChange {
  model?: string | null;
  effort?: string | null;
  /** Replaces the whole `compaction` (null clears it: Claude Code's defaults, no idle compaction). */
  compaction?: Compaction | null;
}

/** The launch `cur` with `change` applied (`LaunchChange`). Pure. */
export function changedLaunch<L extends { model?: string; effort?: string; compaction?: Compaction }>(cur: L, change: LaunchChange): L {
  const next = { ...cur };
  for (const k of ["model", "effort"] as const) {
    const v = change[k];
    if (v === null) delete next[k];
    else if (v !== undefined) next[k] = v;
  }
  if (change.compaction === null) delete next.compaction;
  else if (change.compaction !== undefined) next.compaction = change.compaction;
  return next;
}

/** Templates that list capability `name` (it can't be deleted while any does). */
export function templatesUsing(catalog: Catalog, name: string): string[] {
  return Object.entries(catalog.templates).filter(([, t]) => t.capabilities.includes(name)).map(([n]) => n).sort();
}

// --- Expansion ---------------------------------------------------------------------------------------

/** The first of each set of items with the same key, in order. */
function dedupeBy<T>(items: readonly T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((t) => {
    const k = key(t);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
const dedupeRules = (rules: readonly ToolRule[]) => dedupeBy(rules, (r) => JSON.stringify([r.pattern, r.decision, r.reason ?? null]));

/**
 * Where a capability's rules come from for an agent in namespace `ns`'s subtree (null: the operator's):
 * the operator's capabilities and its own namespace's are read as they are now; another namespace's (an
 * operator's agent from a template naming a client's capability) is fixed as it is at spawn, since that
 * client may not change what the operator's agent asks for.
 */
function ruleSource(name: string, cap: Capability, ns: string | null): RuleSource {
  const own = name.includes("/") ? name.slice(0, name.indexOf("/")) : null;
  return own === null || own === ns ? { capability: name } : { rules: cap.rules.map((r) => ({ ...r })) };
}

/**
 * The rule sources template `name` gives an agent in namespace `ns`'s subtree, from the catalog as it is
 * (`expandTemplate`'s, without the rest of the expansion).
 */
export function templateRuleSources(catalog: Catalog, name: string, ns: string | null): Result<RuleSource[]> {
  if (!Object.hasOwn(catalog.templates, name)) return err(`unknown template ${name}`);
  const out: RuleSource[] = [];
  for (const c of catalog.templates[name]!.capabilities) {
    if (!Object.hasOwn(catalog.capabilities, c)) return err(`template ${name}: unknown capability ${c}`);
    out.push(ruleSource(c, catalog.capabilities[c]!, ns));
  }
  return ok(out);
}

/**
 * Template `name` expanded as it stands: no overrides, no hands check. `clients` maps a catalog namespace
 * to its client's id: an mcp capability in a mapped namespace is that client's (`McpGrant.client`).
 * `ns`: the namespace of the client whose subtree the agent joins (null: the operator's), which decides
 * which capabilities' rules it reads as they are now ({@link ruleSource}).
 */
export function expandTemplate(
  catalog: Catalog, registry: readonly string[], name: string, clients: Readonly<Record<string, string>> = {}, ns: string | null = null,
): Result<AgentSpec> {
  if (!Object.hasOwn(catalog.templates, name)) return err(`unknown template ${name}`);
  const tpl = catalog.templates[name]!;
  const caps: Capability[] = [];
  const mcp: McpGrant[] = [];
  const brokered: BrokeredGrant[] = [];
  const spawn: string[] = [];
  for (const c of tpl.capabilities) {
    if (!Object.hasOwn(catalog.capabilities, c)) return err(`template ${name}: unknown capability ${c}`);
    const cap = catalog.capabilities[c]!;
    caps.push(cap);
    if (cap.mcp) {
      const capNs = c.includes("/") ? c.slice(0, c.indexOf("/")) : null;
      const owner = capNs !== null && Object.hasOwn(clients, capNs) ? clients[capNs] : undefined;
      if (isClientMcpAuth(cap.mcp.auth)) {
        // A client's own credential is that client's: never expanded where no client owns the namespace, and only
        // for an agent joining that client's own subtree (`ns`), so a person's consent to the app never serves
        // the operator's agents or another subtree's.
        if (owner === undefined) return err(`template ${name}: capability ${c} names a client's own credential, and no client is named ${capNs ?? "(the operator's namespace)"}`);
        if (ns !== capNs) return err(`template ${name}: capability ${c} holds ${capNs}'s own credential: only an agent of ${capNs}'s subtree uses it`);
      }
      const g = grantOf(mcpPrefix(c), cap.mcp, owner, capNs === null ? undefined : c.slice(capNs.length + 1));
      if (mcp.some((x) => x.capability === g.capability)) return err(`template ${name}: two mcp capabilities make tools named ${g.capability}_*`);
      mcp.push(g);
    }
    for (const t of cap.spawn ?? []) if (!spawn.includes(t)) spawn.push(t);
    for (const e of cap.brokered ?? []) brokered.push(grantOfEntry(c, e));
  }
  // A stored capability may name a tool the registry no longer has (`delegate`, in catalogs seeded
  // before it went): ignored, not a failed spawn. Writes still refuse one (`checkCapability`).
  const given = new Set(caps.flatMap((c) => c.tools).filter((t) => registry.includes(t)));
  const prompt = [tpl.launch.system_prompt.text, ...caps.map((c) => c.prompt)].filter((t) => t.length > 0).join("\n\n");
  // A template's bindings name its own namespace's secrets, so only a client's template has them.
  let inject: HeldInjection[] = [];
  if (tpl.inject?.length) {
    const ns = name.includes("/") ? name.slice(0, name.indexOf("/")) : null;
    if (ns === null) return err(`template ${name}: only a template in a client's namespace declares inject (the operator's bindings go in a sandbox's policy)`);
    if (!Object.hasOwn(clients, ns)) return err(`template ${name}: no client is named ${ns}`);
    inject = holdInjections(clients[ns]!, tpl.inject);
  }
  // A template's guards are its namespace's client's (the operator's: null), which decides the sandboxes they count in.
  let guards: HeldGuard[] = [];
  if (tpl.guards?.length) {
    const ns = name.includes("/") ? name.slice(0, name.indexOf("/")) : null;
    if (ns !== null && !Object.hasOwn(clients, ns)) return err(`template ${name}: no client is named ${ns}`);
    guards = holdGuards(ns === null ? null : clients[ns]!, tpl.guards);
  }
  // Its model and effort become arguments of the brain's command: a template stored before the rule
  // (`launchProblem`) expands into no spec, so nothing spawns from it until it's written again.
  const badLaunch = launchProblem(tpl.launch);
  if (badLaunch) return err(`template ${name}: ${badLaunch}`);
  const sources = templateRuleSources(catalog, name, ns);
  if (!sources.ok) return sources;
  return withEnv({
    template: name,
    tools: registry.filter((t) => given.has(t)),
    launch: { ...tpl.launch, system_prompt: { ...tpl.launch.system_prompt, text: prompt } },
    // In capability order, each once (first occurrence kept).
    rules: dedupeRules(caps.flatMap((c) => c.rules)),
    rule_sources: sources.value,
    credential: tpl.credential,
    ...(mcp.length ? { mcp } : {}),
    ...(brokered.length ? { brokered } : {}),
    ...(spawn.length ? { spawn } : {}),
    ...(tpl.ephemeral ? { ephemeral: true as const } : {}),
    ...(tpl.sandbox_idle_ttl_ms !== undefined ? { sandbox_idle_ttl_ms: tpl.sandbox_idle_ttl_ms } : {}),
    ...(inject.length ? { inject } : {}),
    ...(tpl.egress?.allow.length ? { egress: { allow: tpl.egress.allow.map((r) => ({ ...r })) } } : {}),
    ...(tpl.env && Object.keys(tpl.env).length ? { env: { ...tpl.env } } : {}),
    ...(guards.length ? { guards } : {}),
  }, name, undefined);
}

/** The spec with `env` set over its own; refused when a value holds a placeholder none of its bindings has. */
function withEnv(spec: AgentSpec, name: string, over: Readonly<Record<string, string>> | undefined): Result<AgentSpec> {
  const env = { ...(spec.env ?? {}), ...(over ?? {}) };
  const unbound = unboundPlaceholders(env, (spec.inject ?? []).map((b) => b.placeholder));
  if (unbound.length) return err(`template ${name}: ${unbound.join("; ")}`);
  const { env: _e, ...rest } = spec;
  return ok({ ...rest, ...(Object.keys(env).length ? { env } : {}) });
}

/**
 * A spec's tools narrowed to `subset`, which must not name a tool the spec lacks: platform tools by
 * name, a remote tool as `<capability>_<tool>`, a brokered action by its tool (`http_request`). A
 * given subset narrows each mcp grant's allowlist to the remote tools it names, and drops a grant it
 * names none of; it keeps only the brokered grants of the actions it names.
 */
function narrowTools(name: string, spec: AgentSpec, subset: readonly string[] | undefined): Result<Pick<AgentSpec, "tools" | "mcp" | "brokered">> {
  if (!subset) return ok({ tools: spec.tools, ...(spec.mcp ? { mcp: spec.mcp } : {}), ...(spec.brokered ? { brokered: spec.brokered } : {}) });
  const grants = spec.mcp ?? [];
  const remote = new Map<string, string[]>();
  const actions = new Set<string>();
  const wider: string[] = [];
  for (const t of subset) {
    if (spec.tools.includes(t)) continue;
    const action = actionOfTool(t);
    if (action && (spec.brokered ?? []).some((g) => g.action === action)) {
      actions.add(action);
      continue;
    }
    const g = grants.find((x) => t.startsWith(`${x.capability}_`));
    const tool = g ? t.slice(g.capability.length + 1) : "";
    if (!g || !tool || (g.tools && !g.tools.includes(tool))) {
      wider.push(t);
      continue;
    }
    remote.set(g.capability, [...(remote.get(g.capability) ?? []), tool]);
  }
  if (wider.length) return err(`template ${name} doesn't give ${wider.join(", ")}`);
  const mcp = grants.filter((g) => remote.has(g.capability)).map((g) => ({ ...g, tools: [...new Set(remote.get(g.capability))] }));
  const brokered = (spec.brokered ?? []).filter((g) => actions.has(g.action));
  return ok({ tools: spec.tools.filter((t) => subset.includes(t)), ...(mcp.length ? { mcp } : {}), ...(brokered.length ? { brokered } : {}) });
}

/**
 * A spawn spec: a template, whether a sandbox is given (hands), and overrides, from the operator (the
 * admin API) or from a spawning agent (which can only narrow; see {@link SpawnerOverrides}).
 */
export type SpawnSpec =
  | { template: string; hands: boolean; by: "operator"; overrides?: OperatorOverrides }
  /**
   * `share`: the hands are the spawner's own sandbox (the template must allow it: `share_sandbox`).
   * `cell_idle_ttl_ms`: the cell default a spawn's idle TTL may not exceed when the template sets none.
   */
  | { template: string; hands: boolean; by: "spawner"; share?: boolean; cell_idle_ttl_ms?: number; overrides?: SpawnerOverrides };

/**
 * Expand a spawn spec: the template's hands rule, the template, then the overrides its author may make
 * (`clients` and `ns`: as for `expandTemplate`).
 */
export function expandSpec(
  catalog: Catalog, registry: readonly string[], spec: SpawnSpec, clients: Readonly<Record<string, string>> = {}, ns: string | null = null,
): Result<AgentSpec> {
  const tpl = Object.hasOwn(catalog.templates, spec.template) ? catalog.templates[spec.template]! : undefined;
  if (!tpl) return err(`unknown template ${spec.template}`);
  if (tpl.hands === "required" && !spec.hands) return err(`template ${spec.template} needs a sandbox`);
  if (tpl.hands === "forbidden" && spec.hands) return err(`template ${spec.template} has no hands`);
  const base = expandTemplate(catalog, registry, spec.template, clients, ns);
  if (!base.ok) return base;
  if (spec.by === "spawner") {
    if (spec.share && !tpl.share_sandbox) return err(`template ${spec.template} doesn't share its spawner's sandbox`);
    // Parsed again: a caller's object that carries anything else is refused, whatever its type said.
    const o = SpawnerOverrides.safeParse(spec.overrides ?? {});
    if (!o.success) return err(`a spawner can only narrow tools and add deny or ask rules: ${o.error.issues.map((i) => i.message).join("; ")}`);
    const tools = narrowTools(spec.template, base.value, o.data.tools);
    if (!tools.ok) return tools;
    const inject = narrowInjections(base.value.inject ?? [], o.data.inject);
    if (!inject.ok) return err(`template ${spec.template}: ${inject.error}`);
    const egress = narrowEgress(base.value.egress?.allow ?? [], o.data.egress?.allow);
    if (!egress.ok) return err(`template ${spec.template}: ${egress.error}`);
    const { mcp: _mcp, brokered: _brokered, ephemeral: _e, sandbox_idle_ttl_ms: _t, inject: _i, egress: _x, guards: _gd, ...rest } = base.value;
    // Its guards join the template's, held as its subtree's client's: a spawner adds refusals, never removes one.
    if (o.data.guards?.length && ns !== null && !Object.hasOwn(clients, ns)) return err(`template ${spec.template}: no client is named ${ns}`);
    const guards = [...(base.value.guards ?? []), ...holdGuards(ns === null ? null : clients[ns]!, o.data.guards ?? [])];
    const extras = {
      ...(inject.value.length ? { inject: inject.value } : {}),
      ...(egress.value.length ? { egress: { allow: egress.value } } : {}), ...(guards.length ? { guards } : {}),
    };
    // Lifetimes only shorten: ephemeral once set stays, and the shorter TTL wins.
    const ephemeral = base.value.ephemeral || o.data.ephemeral;
    // The template's TTL (an operator's choice, longer than the cell's or not), else the cell default, bounds the spawn's.
    const asked = o.data.sandbox_idle_ttl_ms;
    const tplTtl = base.value.sandbox_idle_ttl_ms;
    const ttl = asked !== undefined ? narrowTtl(tplTtl ?? spec.cell_idle_ttl_ms ?? Infinity, asked) : tplTtl;
    const lifetimes = { ...(ephemeral ? { ephemeral: true as const } : {}), ...(ttl !== undefined ? { sandbox_idle_ttl_ms: ttl } : {}) };
    // Its narrowing first, kept apart from the capabilities' rules, which it reads as they are now.
    const narrowing: RuleSource[] = o.data.rules?.length ? [{ rules: o.data.rules.map((r) => ({ ...r })) }] : [];
    const rule_sources = [...narrowing, ...(base.value.rule_sources ?? [])];
    return withEnv({
      ...rest, ...tools.value, ...lifetimes, ...extras, rules: dedupeRules([...(o.data.rules ?? []), ...base.value.rules]), rule_sources,
    }, spec.template, o.data.env);
  }
  const o = spec.overrides ?? {};
  const tools = narrowTools(spec.template, base.value, o.tools);
  if (!tools.ok) return tools;
  const inject = narrowInjections(base.value.inject ?? [], o.inject);
  if (!inject.ok) return err(`template ${spec.template}: ${inject.error}`);
  const { mcp: _mcp, brokered: _brokered, ephemeral: _ephemeral, inject: _i, egress: _egress, guards: _gd, ...rest } = base.value;
  const ephemeral = o.ephemeral ?? base.value.ephemeral ?? false;
  const egress = o.egress ? o.egress.allow : base.value.egress?.allow ?? [];
  // The operator's replace the template's (the operator holds the root), held as the operator's.
  const guards = o.guards ? holdGuards(null, o.guards) : base.value.guards ?? [];
  // The operator's own launch is held to the same rule where it's used.
  const badLaunch = launchProblem(o.launch);
  if (badLaunch) return err(badLaunch);
  return withEnv({
    ...rest,
    ...tools.value,
    ...(inject.value.length ? { inject: inject.value } : {}),
    ...(egress.length ? { egress: { allow: egress.map((r) => ({ ...r })) } } : {}),
    ...(guards.length ? { guards } : {}),
    ...(ephemeral ? { ephemeral: true as const } : {}),
    launch: o.launch ?? base.value.launch,
    rules: o.rules ?? base.value.rules,
    // The operator's rules replace the capabilities' (today's meaning) until cleared; the sources stay for then.
    ...(o.rules ? { rules_set: true as const } : {}),
    credential: o.credential ?? base.value.credential,
  }, spec.template, o.env);
}

// --- Records stored with a role (the previous release) ----------------------------------------------

/**
 * What each role meant when records were stored with one, frozen here so editing the seed (or the
 * catalog) never changes how an old record is read. (A test checks the first seed still expands to it.)
 */
export const ROLE_SPECS: Readonly<Record<"worker" | "captain", Omit<AgentSpec, "launch" | "rules">>> = {
  // Without the tools the registry no longer has: the retired ones (`delegate`, `spawn_agent`, `kill`)
  // and those that left with workstreams ({@link MESSAGING_TOOLS_REMOVED}). A stored record naming
  // one lists a tool its runner is never offered.
  worker: {
    template: "worker",
    tools: ["fork_sandbox", "read_transcript", "checkpoint", "expose_port", "brokered"],
    credential: setupTokenSecret("worker"),
  },
  captain: {
    template: "captain",
    tools: ["fork_sandbox", "attach", "read_transcript", "brokered", "approve", "deny", "memory_read", "memory_write"],
    credential: setupTokenSecret("captain"),
  },
};

/** The fields an AgentInfo stored by the previous release carried instead of a spec. */
export interface RoleRecord {
  role: "worker" | "captain";
  grants?: string[] | null;
  launch: LaunchConfig;
  rules: ToolRule[];
}

/**
 * The spec a role-era record means: its role's frozen spec, with the launch and rules it stored
 * (they were already that role's defaults or the operator's overrides) and its grant list narrowing
 * the tools (names the role didn't offer are ignored, as they were).
 */
export function specFromRole(rec: RoleRecord): AgentSpec {
  const r = ROLE_SPECS[rec.role];
  const grants = rec.grants;
  return {
    ...r, tools: grants ? r.tools.filter((t) => grants.includes(t)) : [...r.tools], launch: rec.launch, rules: rec.rules,
  };
}
