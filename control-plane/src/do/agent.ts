// AgentDO: authority for one agent (docs/control-plane/durable-objects/agent/). The session WebSocket
// (docs/interfaces/control-host/session/): native session segments into R2 (acked by offset only once
// durable), canonical events and state, the turn queue, inbox and interrupts, caches for local hook
// answers, and the platform tool relay.
//
// Concurrency: the input gate opens across awaits on R2 and other Durable Objects, so state is never
// saved from a copy loaded before an await (`update()` loads, mutates and saves synchronously), and
// inbound session messages are processed one at a time, in order (`SerialQueue`).
import { DurableObject } from "cloudflare:workers";
import { healthRead, isHealthInstance } from "../lib/health";
import { num, type Env } from "../env";
import { inboxTurnText, moveNoteDue, TurnQueue, type TurnStatus } from "../lib/turns";
import { SYSTEM_SENDER } from "../lib/senders";
import { everyText, nextFiring, type Timer, TIMER_DEADLINE, TIMER_SENDER, timerDue, timerFiredText, TimerName, TimerSetArgs, TimerStore, TIMERS_MAX, TIMERS_REPEATING_MAX } from "../lib/timers";
import { PLATFORM_TOOL_NAMES, toolDef, toolDefs } from "../lib/registry";
import { connectorName, type McpGrant, mcpTarget, mcpToolDefs, needsApproval, NEST_TOOL_PREFIX, sameConnector } from "../lib/mcp";
import { approves, argsDigest, canonicalJson, describeArgs, gated, sessionTaint, type SinkCall, visible } from "../lib/sinks";
import {
  actionDef, actionOfTool, authorize, checkBaseUrl, type Authorized, BROKERED_TOOL_NAMES, type BrokeredAction, BrokeredJournal, brokeredToolDefs,
  type JournalEntry, type JournalRow, keyDigest, liveGrants, naturalKey, stringsOf,
} from "../lib/brokered";
import { type McpConnector, McpProxy, mcpToken } from "../lib/mcp-proxy";
import { meteredFetch, type OutboundRecord } from "../lib/outbound";
import { type IdentitySubject, IdentityTokens } from "../lib/identity";
import { isAgentId, Labels } from "../lib/clients";
import {
  AGENT_ID, attenuates, entryWithin, type HeldGrant, inScope, parseGrantRequests, reaches, type Resource, type ResolvedGrant, resolveChain, storedGrant,
  type Target,
} from "../lib/grants";
import type { MemberFacts } from "./client";
import { secretRef } from "./broker";
import { type ClientEvent, ClientOutbox, EVENT_TEXT_MAX } from "../lib/client-events";
import { field, TRACE_PING, TRACE_PONG, TRACE_SOCKETS_MAX, type TraceBody, type TraceControl, TraceRing, traceOf } from "../lib/trace";
import { decodeCursor, encodeCursor, HISTORY_DEFAULT_LIMIT, type HistoryCursor, type HistoryPage, historyPage } from "../lib/trace-history";
import { Deadlines, ReliableChannels, SerialQueue } from "../lib/reliable";
import {
  type AgentSpec, changedLaunch, COMPACTION, DEFAULT_MAX_TURNS, joinRules, type LaunchChange, launchProblem, liveCapabilities, type RoleRecord, type RuleSource, type SpawnerOverrides, specFromRole,
  withoutRemovedRepoFields,
} from "../lib/spec";
import {
  AGENT_RECORD_RETENTION_MS, cellIdleTtlMs, END_GRACE_MS, END_RETRY_MS, type Ended, type EndReason, ephemeralDone, MAX_OWNER_HOPS, narrowTtl, ownsVia,
  spawnRefusal,
} from "../lib/lifetimes";
import { signBlobUrl } from "../lib/tokens";
import {
  delivery, displayName, FILE_ID, FILE_URL_TTL_MS, fileKey, FileStore, type ListedFile, mediaType, pickRef, sha256Hex, signBlobUrlSync,
  type StoredFiles, withFileLines,
} from "../lib/files";
import { asNestError, b64ToBytes, clip, compatWorkstream, concatBytes, errorBody, keyedId, NestError, newId } from "../lib/util";
import type { EgressPolicy } from "../protocol/model";
import { addColumn, storedEnum } from "../lib/stored";
import { type ApprovalKind, approvalExpiry, askRoute, CallLedger, type OpenAsk } from "../lib/calls";
import {
  agentState, type Brain, type BrainFields, type BrainPatch, brainRelease, epochlessExit, escalation, liveBrainStart, mergeIntent, NO_INTENT,
  phaseDeadlines, type PhaseDeadline, quietSinceStop, splitState, startFailure, type StartIntent, stoppedBrain, unresponsive, wakeDecision,
} from "../lib/brain";
import type { AgentFacts } from "../lib/abandoned";
import {
  type AgentCache, type AgentExitReason, type AgentStart, type AgentToRunner, type ApprovalOutcome, type Compaction, type FileRef, type FileUploadOutcome, handsResolved,
  type InboxMessage, MAX_FILE_BYTES, MAX_FILE_CHUNK_BYTES, MAX_INBOX_FILES, RunnerToAgent, type SegmentRef, type ToolDef, type ToolOutcome, type ToolRule,
  type TurnInput,
} from "../protocol/control";
import {
  type AgentEvent, type AgentState, type CliCommand, type CliResult, ErrorCodes, type GenerationRecord, PROTOCOL_VERSION,
  type TaskInfo,
} from "../protocol/model";

const CHAN = "runner";
/** Flush buffered session bytes after this long while the agent works / otherwise. */
const FLUSH_WORKING_MS = 5_000;
const FLUSH_IDLE_MS = 30_000;
/** Flush immediately once this much is buffered. */
const FLUSH_BYTES = 1024 * 1024;
const SIGNED_URL_TTL_MS = 15 * 60_000;
const WORKING_STATES: AgentState[] = ["working", "compacting", "waiting_permission", "waiting_input"];
const START_RETRY_MS = 5_000;
/**
 * A brain without a hello this long after `agent_start` is condemned. Above the runner's budget before
 * its hello (session rebuild 120 s, auth 20 s, version 10 s, channel open 10 s); doubled per
 * consecutive timeout, `START_BACKOFF_STEPS` times.
 */
const START_DEADLINE_MS = 240_000;
const START_BACKOFF_STEPS = 2;
/** A live brain with no current session this long (and no exit) is condemned. */
const NO_SESSION_MS = 10 * 60_000;
/** A failed `SandboxDO.agentActivity` is tried again after this long. */
const ACTIVITY_RETRY_MS = 5_000;
/** States with no brain running. */
const WAKE_STATES: AgentState[] = ["detached", "errored"];
/** A wake that found no host (or failed transiently) retries this often. */
const WAKE_RETRY_MS = 30_000;
/**
 * A restart whose intent run fails retryably this many times in a row while its brain is live is refused
 * (about 2.5 minutes at WAKE_RETRY_MS): turns are held while a restart is pending (`pump`), so a restart
 * that can't get past FleetDO must not hold them for good. The brain stays, and the turns run on it.
 */
export const RESTART_MAX_FAILURES = 5;
/** `hands_resolved{error}` hint when the sandbox isn't ready: how long the runner waits before asking again. */
const HANDS_RETRY_MS = 2_000;
const RETENTION_MS = 7 * 86_400_000;
/** A failed read of its capabilities' rules (CatalogDO unreachable) is tried again after this long. */
export const RULES_RETRY_MS = 30_000;
/** A capability whose stored row this release can't read is read again after this long (a write nudges sooner). */
const RULES_UNREADABLE_RETRY_MS = 3_600_000;

const PRUNE_EVERY_MS = 3_600_000;
/** read_transcript: entries per call by default / at most, and a response size cap. */
const TRANSCRIPT_DEFAULT_LIMIT = 200;
const TRANSCRIPT_MAX_LIMIT = 500;
const TRANSCRIPT_MAX_BYTES = 256 * 1024;
/** Asks one `askInputs` call reads at most: 32 inputs of at most 32 KiB, a page's whole input budget (`GET /v1/asks`). */
const ASK_INPUTS_MAX = 32;
/** `list`: rows per page by default / at most. */
const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 200;
const iso = (ms: number) => new Date(ms).toISOString();

/** An agent, as AgentDO stores it, with its expanded spec copied in at spawn. */
export interface AgentInfo extends AgentSpec, BrainFields {
  agent: string;
  /**
   * Compat, for one release (dev/deploy.md): the `ws_` value `agent_start` carries to runners of the
   * previous release, which the previous release also reads here. A real workstream id for an agent
   * created before workstreams left, `compatWorkstream(agent)` for one created since. Not shown.
   */
  workstream?: string;
  cell: string;
  /**
   * Who owns this one, a principal fixed at spawn: the agent that spawned it (or the one the operator
   * or a client named), a client (`cli_…`) for one a client created, or null for the operator (`user`).
   */
  owner: string | null;
  /**
   * The API client whose subtree it is in (docs/control-plane/api/clients/): the client that created
   * it or its root ancestor; every spawn inherits it. Absent: the operator's.
   */
  client?: string;
  /** Set by its creator and fixed after; not inherited. Absent: none. */
  labels?: Labels;
  /** The bound sandbox, by id only: its epoch is SandboxDO's, never copied here. */
  hands: { sandbox: string } | null;
  /** Session of the committed base (what `--resume` restores). */
  session: string | null;
  current_turn: string | null;
  cache_version: number;
  /**
   * The cache version that carries the agent's current rules (`pushCache({rulesChanged})`): a rule's check
   * from a runner whose cache is older is refused, so a rule changed since (a new `deny`) wins. Absent:
   * the rules haven't changed since the agent was made.
   */
  rules_version?: number;
  /** Committed base: its generation and the bytes durable in R2 (what resume and transcripts read). */
  base_gen: number;
  durable_bytes: number;
  /** The stream being received: above `base_gen` while a rewritten file arrives (the base stays resumable until it's durable). */
  recv_base: number;
  recv_session: string | null;
  recv_durable: number;
  /** The receive stream's rewrite length, from its base segment's `total_bytes`; absent: unknown (an older runner), or no rewrite. */
  recv_total?: number;
  /** The highest receive-stream number ever used, so a dropped stream's number is never given to a new one; absent: `recv_base`. */
  recv_high?: number;
  /** Logical end of the receive stream so far (durable + buffered). */
  received_bytes: number;
  /** Runner process (session `hello.instance_id`); a change starts a new channel lineage. */
  runner_instance: string | null;
  /**
   * That runner process's hello had `files`: it puts `files` in the sandbox, so messages and turns sent to it carry
   * them (signed when sent). Absent: it didn't, or it said hello before this release (each hello sets it again).
   */
  runner_files?: boolean;
  /**
   * That runner process's hello had `compact`: it runs a `compact` turn (docs/agents/compaction/). Absent: it
   * didn't, and is sent none (each hello sets it again).
   */
  runner_compact?: boolean;
  /** Claude Code `system/init.capabilities`, from the latest `capabilities` event. */
  capabilities?: string[];
  /** When the transcript was last made durable (a recovery turn says where it ends). */
  durable_ms?: number;
  /** When the bound sandbox last moved to a new lease (it was restored from its head). */
  hands_moved_ms?: number;
  /** What SandboxDO last acknowledged from `agentActivity`; absent = unknown (tell it again). */
  activity_sent?: boolean;
  /** The sandbox epoch the brain was last told of: a turn starting at another begins with what the move lost. */
  told_sandbox_epoch?: number;
  /** Stopped for good (docs/agents/#lifetimes): no turn, start or wake after it. Absent: it hasn't ended. */
  ended?: Ended;
  /** How many spawns deep: 0 for the operator's agents (absent: 0), its spawner's plus one. */
  depth?: number;
  /**
   * Why its last start was refused for good (the start never issued): a credential its client's grant
   * doesn't name or that isn't stored, say. Shown with the record and sent as `agent.error`
   * (`start_refused`); cleared by the next start issued. Absent: none.
   */
  start_error?: { code: string; message: string; ms: number };
  /** Why the last restart was given up while its brain stayed live (`RESTART_MAX_FAILURES`); cleared by the next restart asked for. */
  restart_error?: { code: string; message: string; ms: number };
}

/** Tools that spawn or end agents: never from a sandbox. */
const LIFECYCLE_TOOLS = ["agent_spawn", "agent_stop", "exit"];
/** Timers wake the brain: set from it, never from inside a sandbox. */
const TIMER_TOOLS = ["timer_set", "timer_cancel", "timer_list"];
/** The tools an agent is offered: its spec's, and `exit`, which every agent has (it only gives up authority). */
const offered = (info: Pick<AgentSpec, "tools">): string[] => (info.tools.includes("exit") ? info.tools : [...info.tools, "exit"]);
/**
 * Tools a grant offers whatever the spec says (docs/agents/tools/#grants): `read_transcript` with a
 * `read_transcript` grant, and `list` with any grant. Only grants unexpired now count; the call checks
 * the whole chain again.
 */
const GRANT_TOOLS: Readonly<Record<string, (g: HeldGrant) => boolean>> = {
  read_transcript: (g) => g.action === "read_transcript",
  list: () => true,
};

/** What `info()` answers: the record plus the derived brain host and `state`. */
export type AgentView = Omit<AgentInfo, "client" | "labels"> & {
  host: string | null; state: AgentState; client: string | null; labels: Labels;
  /** The grants it holds (docs/agents/tools/#grants), as conferred; absent when none. */
  grants?: HeldGrant[];
};

/** Fields of records stored by the previous release, which `load()` migrates. */
interface PreviousReleaseFields {
  /** Still written by `save()`, for the previous release. */
  state?: AgentState;
  host?: string | null;
  role?: RoleRecord["role"];
  grants?: string[] | null;
  captain?: string | null;
  /** Spec fields until workstreams left: kept as stored, never read. */
  escalate_to?: string;
  subscribe?: string[];
}

/** AgentDO's alarm keys (each needs a handler in `alarm()`). */
type AgentDeadline = PhaseDeadline | "flush" | "activity" | "wake" | "wake_after_exit" | "intent" | "prune" | "end" | "reap" | "registry" | "client_events" | "seg_trash" | "rules" | "timer_notices" | "files" | "compact" | "compact_wait";
/**
 * A `sync` ask's window, `ask:<ask id>`: armed only by the previous release's `ask` tool, which left the
 * platform. One it armed still ends its waiting call here (`askWindowLapsed`); dropped next release.
 */
const ASK_DEADLINE = "ask:";
/** An approved sink call may be made once within this long (a rule's approval never expires: `approvalExpiry`). */
const APPROVAL_TTL_MS = 60 * 60_000;
/** How long until a failed delete of dropped segments is tried again. */
const SEG_TRASH_RETRY_MS = 60_000;
type AskDeadline = `${typeof ASK_DEADLINE}${string}`;
/** A timer's deadline (lib/timers.ts), `timer:<name>`. */
type TimerDeadline = `${typeof TIMER_DEADLINE}${string}`;

/** Points where a test can force an interleaving (`testHooks`). */
export type HookPoint =
  | "intent:beforeCommit" | "resolveHands:afterResolve" | "dispatch:beforeWrite" | "sandboxMoved:enter" | "kill:beforeIssue"
  | "hostLost:enter" | "exited:enter" | "start:afterCommit" | "release:afterCommit" | "event:afterApply" | "escalate:afterProgress" | "escalate:afterStatus" | "pump:beforeSend"
  | "flush:beforePut" | "segTrash:beforeDelete" | "approvalCheck:afterDigest" | "fileUpload:beforePut";

export interface CreateAgent {
  agent: string;
  cell: string;
  /** The expanded spawn spec (CatalogDO checked the template's hands rule against `sandbox`). */
  spec: AgentSpec;
  owner?: string | null;
  sandbox?: string | null;
  /** The owner is the caller (`agent_spawn`): it exists by construction, so not asked (it awaits this call). */
  owner_is_caller?: boolean;
  /** Spawn depth (`agent_spawn`: its spawner's plus one). */
  depth?: number;
  /** It starts with its spawner's taint (docs/agents/tools/#taint-and-sinks). */
  tainted?: boolean;
  /** The client whose subtree it joins (it was admitted there first). */
  client?: string | null;
  labels?: Labels;
  /**
   * Grants its creator conferred on it (docs/agents/tools/#grants), checked by the creator: each scoped
   * to `client` (null: the operator's). Stored with the record, in its step.
   */
  grants?: Omit<HeldGrant, "id" | "conferred_ms">[];
}

/** How an agent is ended (`Ended` without the steps it records later). */
export interface EndOptions {
  by: string;
  reason: EndReason;
  kill: boolean;
  destroy_sandbox: boolean;
  note?: string;
}

/** What ending an agent did: it ended now, or had already. */
export interface EndResult {
  status: "stopped" | "already_stopped";
  ended: Ended;
}

interface Attachment {
  host: string;
  epoch: number;
  helloed: boolean;
  stale: boolean;
  instance: string;
  /** The runner acts on `tools_changed` (its hello said so); absent on older attachments. */
  tools_changed?: boolean;
}

/** A trace socket's attachment: the order it was opened in (`n`), and whether it was closed from this side. */
interface TraceAttachment {
  n: number;
  closed?: boolean;
}
/** The tag of a trace socket (the runner's is `session`). */
const TRACE_TAG = "trace";
/** On every answer to a trace request: the object runs a release that has it (the Worker answers 503 when it's missing). */
export const TRACE_HEADER = "x-nest-trace";

type DispatchResult = ToolOutcome | "wait";
/** When the brain of `epoch` last asked for its tool list (`kv.tools_listed`); a change at or after `ms` isn't in it. */
interface ToolsListed { epoch: number; ms: number }
/** What `start()` did: issued, waiting for the condemned brain on `waiting_for` to be released, or nothing. */
export type StartResult =
  | { kind: "started"; host: string; cmd: string }
  | { kind: "waiting"; host: string | null; cmd: null; waiting_for: string }
  | { kind: "none"; host: string | null; cmd: null };
/** A restart on a changed launch (`restartWith`): what the start did, and the launch now stored. */
export type RestartResult = StartResult & { launch: { model: string | null; effort: string | null; compaction: Compaction | null } };
/** A compact turn not sent within this long of being queued is dropped (`pump`). */
const COMPACT_STALE_MS = 5 * 60_000;
/** A queued compaction found not yet stale is looked at again this much later. */
const COMPACT_RECHECK_MS = 30_000;
/** A condemned brain's escalation runs this long after its kill was sent, and again every so often. */
const EXIT_WAIT_MS = 60_000;
/** A kill that couldn't be sent is sent again after this long. */
const KILL_RETRY_MS = 5_000;
/** A condemned brain whose kill was processed but which is still indexed is waited for this long, then its host is wedged. */
const ESCALATION_CAP_MS = 15 * 60_000;
/** What AgentDO sends: `epoch` is required here, optional on the wire only for the previous release's commands. */
type AgentStartBody = Omit<AgentStart, "type" | "epoch"> & { epoch: number };

export interface TranscriptPage {
  lines: string[];
  /** Entry number (1-based JSONL line) of the last line returned, or `since_seq` if none. */
  next_seq: number;
  more: boolean;
  /** The transcript base the entry numbers belong to. A rewrite (compaction trim, new session) starts a new one. */
  base: number;
  /** The caller's cursor was for another base: this page starts again from entry 1. */
  reset?: boolean;
}

/** The retry of the `n`th consecutive start that found no brain host with room: 30 s doubling to 5 min. */
export function capacityRetryMs(n: number): number {
  return Math.min(WAKE_RETRY_MS * 2 ** Math.max(0, n - 1), CAPACITY_RETRY_MAX_MS);
}
const CAPACITY_RETRY_MAX_MS = 5 * 60_000;

/** The same record (a brain, an intent): equal as stored. */
const same = <T>(a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);

/** A rewritten file or another session starts a new receive stream; the committed base stays resumable until it is durable. */
function newStream(i: AgentInfo, session: string, total?: number): void {
  // Never a number a dropped stream used (`dropUncommittedStream`): its stored segments may still be going.
  i.recv_base = Math.max(i.recv_base, i.base_gen, i.recv_high ?? 0) + 1;
  i.recv_high = i.recv_base;
  i.recv_durable = 0;
  i.received_bytes = 0;
  i.recv_session = session;
  if (total === undefined) delete i.recv_total;
  else i.recv_total = total;
}

/**
 * Forget a receive stream that never became the base (a rewrite cut off part-way): the receive state is
 * the committed base's again, so the next runner is told the base's durable bytes and appends to the
 * file the base describes, never into the half-received rewrite. True when there was one to forget; the
 * caller then deletes its buffered and stored segments (`AgentDO.deleteStreamsAbove`).
 */
export function dropUncommittedStream(i: AgentInfo): boolean {
  if (i.recv_base === i.base_gen) return false;
  i.recv_high = Math.max(i.recv_high ?? 0, i.recv_base);
  i.recv_base = i.base_gen;
  i.recv_durable = i.durable_bytes;
  i.received_bytes = i.durable_bytes;
  i.recv_session = i.session;
  delete i.recv_total;
  return true;
}

/**
 * Whether the receive stream may become the committed base (what `--resume` and transcripts read): all
 * it received is durable, and, when its base segment said how long the rewrite is, at least that much.
 * So a rewrite that arrives in several segments is never committed part-way, where a brain dying before
 * the rest came would resume from a truncated session.
 */
export const streamCommittable = (i: Pick<AgentInfo, "recv_durable" | "received_bytes" | "recv_total">): boolean =>
  i.recv_durable >= i.received_bytes && (i.recv_total === undefined || i.recv_durable >= i.recv_total);

function adoptSession(i: AgentInfo, session: string): void {
  i.recv_session = session;
  if (i.recv_base === i.base_gen && !i.session) i.session = session;
}

export class AgentDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  // `!`: set in the constructor, except on the health instance, which serves only `health()`.
  private readonly rel!: ReliableChannels;
  private readonly deadlines!: Deadlines<AgentDeadline | AskDeadline | TimerDeadline>;
  private readonly inbound = new SerialQueue();
  /** The run of the intent in flight (single-flight, in memory only: the intent itself is stored). */
  private intentRun: Promise<StartResult | null> | null = null;
  /** Someone stored an intent while a run was in flight: run again (from the alarm) once it ends. */
  private intentDirty = false;
  /** The flush in flight (single-flight, see `flush`). */
  private flushing: Promise<void> | null = null;

  /** `GET /v1/health`'s read-only round trip (lib/health.ts). */
  async health(): Promise<true> {
    return healthRead(this.sql);
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // The health instance (`GET /v1/health`) stores nothing: no schema, no alarm.
    if (isHealthInstance(ctx, env.AGENT)) return;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.queue = new TurnQueue(this.sql);
    this.calls = new CallLedger(this.sql);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS segments (base INTEGER NOT NULL, offset INTEGER NOT NULL, len INTEGER NOT NULL,
      key TEXT NOT NULL, PRIMARY KEY (base, offset))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS seg_buffer (base INTEGER NOT NULL, offset INTEGER NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY (base, offset))`);
    // R2 keys of dropped receive streams still to delete (`trashSegments`): retried until R2 took the delete.
    this.sql.exec("CREATE TABLE IF NOT EXISTS seg_trash (key TEXT PRIMARY KEY)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)`);
    this.rel = new ReliableChannels(this.sql);
    this.deadlines = new Deadlines(this.sql, ctx.storage);
    // The agents it spawned (an index: each child's `owner` decides), and whether each has ended.
    this.sql.exec("CREATE TABLE IF NOT EXISTS children (agent TEXT PRIMARY KEY, created_ms INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0)");
    // Its end was asked for (`ended` comes with the child's `childEnded`, once its end is done).
    addColumn(this.sql, "children", "asked", "INTEGER NOT NULL DEFAULT 0");
    // The grants it holds (docs/agents/tools/#grants): one JSON row each (`HeldGrant`), fixed once conferred.
    this.sql.exec("CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
    this.mcp = new McpProxy({
      sql: this.sql,
      agent: () => this.load().agent,
      bearer: (g, refused) => mcpToken(env, g, refused),
      // The stub's RPC types can't see that ListedTool's `unknown` schema is plain JSON; it is.
      connector: (g) => env.MCP_CONNECTOR.get(env.MCP_CONNECTOR.idFromName(connectorName(g))) as unknown as McpConnector,
      identity: {
        ensure: (aud, epoch, tainted) => this.identities.ensure(this.identitySubject(aud, epoch, tainted)),
        current: (aud, epoch, tainted) => this.identities.current(this.identitySubject(aud, epoch, tainted)),
      },
      background: (p) => ctx.waitUntil(p),
      outbound: (r) => this.outbound(r),
      callTimeoutMs: num(env.MCP_CALL_TIMEOUT_MS, 45_000),
      admitWaitMs: num(env.MCP_ADMIT_WAIT_MS, 10_000),
      allowLoopback: env.ALLOW_LOOPBACK_MCP === "1",
    });
    this.journal = new BrokeredJournal(this.sql);
    this.timerStore = new TimerStore(this.sql);
    // Timers a rolled-back release left without their deadline are armed again at once (the alarm does too).
    if (this.timerStore.names().length || this.timerStore.notices().length) void ctx.blockConcurrencyWhile(() => this.rearmTimers());
    this.outbox = new ClientOutbox(this.sql);
    this.traceRing = new TraceRing(this.sql);
    this.files = new FileStore(this.sql);
    // A trace client's keepalive, answered by the runtime without waking this object. The runner sends only JSON objects, never this.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(TRACE_PING, TRACE_PONG));
  }

  private readonly queue!: TurnQueue;
  private readonly calls!: CallLedger;
  /** The client of its mcp capabilities' servers (docs/agents/capabilities/mcp/). */
  private readonly mcp!: McpProxy;
  /** Its caller identities (`Nest-Identity`), signed by BrokerDO and reused for most of their 5 minutes. */
  private readonly identities = new IdentityTokens((s) => this.env.BROKER.get(this.env.BROKER.idFromName("broker")).signIdentity(s));

  /**
   * What its caller identity to `aud` names (docs/control-plane/api/clients/#caller-identity-for-mcp-servers):
   * the agent, its owner (`user`: the operator), its client and labels when its record has them, and
   * the calling brain's epoch and the session's taint. Derived from the record as it is now, so a
   * cached token never names state that has changed.
   */
  private identitySubject(aud: string, epoch: number, tainted: boolean): IdentitySubject {
    const i = this.load();
    return {
      aud, sub: i.agent, owner: i.owner ?? "user",
      ...(i.client ? { client: i.client } : {}),
      ...(i.labels && Object.keys(i.labels).length ? { labels: i.labels } : {}),
      epoch, tainted,
    };
  }
  /** Every brokered action it ran or was refused (docs/agents/tools/#taint-and-sinks). */
  private readonly journal!: BrokeredJournal;
  /** Its timers (lib/timers.ts): each row has its deadline, `timer:<name>`. */
  private readonly timerStore!: TimerStore;
  /** Events for its client, until ClientDO has them (docs/control-plane/api/clients/#events-to-the-owner). */
  private readonly outbox!: ClientOutbox;
  /** Its live trace's recent events (docs/control-plane/api/#live-trace). */
  private readonly traceRing!: TraceRing;
  /** Its files in R2 (docs/control-plane/durable-objects/agent/#sandbox-files). */
  private readonly files!: FileStore;
  /** Runner uploads being put to R2, by `call` (single-flight: a restarted upload of the same call waits for this one). */
  private readonly publishing = new Map<string, Promise<FileUploadOutcome>>();
  /** Runner uploads refused, by `call`: the refusal is answered once, and the rest of that upload's chunks are dropped. */
  private readonly refusedUploads = new Set<string>();

  // ---------------------------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------------------------

  /** Work for a brain: a turn running or queued. */
  private hasWork(info: AgentInfo): boolean {
    return info.current_turn !== null || this.queue.hasQueued();
  }

  /** The agent's only work is compacting (no hands): its sandbox isn't woken for it. */
  private onlyCompaction(info: AgentInfo): boolean {
    const kinds = [...(info.current_turn ? [this.queue.kindOf(info.current_turn)] : []), ...this.queue.queuedKinds()];
    return kinds.length > 0 && kinds.every((k) => k === "compact");
  }

  private load(): AgentInfo {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = 'info'").toArray()[0];
    if (!row) throw new NestError(ErrorCodes.UNKNOWN_AGENT, "unknown agent", 404);
    const info = JSON.parse(row.value) as Partial<AgentInfo> & AgentInfo & PreviousReleaseFields;
    // Stored before the agent epoch: `hands.epoch` was the session epoch of the running brain.
    const legacy = info.hands as { sandbox: string; epoch?: number } | null;
    const agentEpoch = info.agent_epoch ?? legacy?.epoch ?? 0;
    // `escalate_to` and `subscribe` were spec fields until workstreams left (stage 3): kept in the row, not read.
    const { host, role, grants, captain, state, escalate_to: _e, subscribe: _s, ...rest } = info;
    // Stored with a role (the previous release): its seed template, expanded; `captain` is its owner.
    let spec: AgentSpec | undefined;
    if (info.tools === undefined) {
      spec = specFromRole({ role: role ?? (legacy ? "worker" : "captain"), grants, launch: info.launch, rules: info.rules });
    }
    let brain = info.brain;
    let migrated = false;
    if (brain === undefined) {
      // Stored by the previous release, which kept `host` after the brain exited: a detached or
      // errored one may still run, so it is condemned (its escalation proves it gone).
      brain = null;
      if (host) {
        const doubtful = state === "detached" || state === "errored";
        brain = doubtful
          ? { host, epoch: agentEpoch, phase: "condemned", since_ms: Date.now() }
          : { host, epoch: agentEpoch, phase: state === "starting" ? "starting" : "live", since_ms: Date.now() };
      }
      migrated = true;
    }
    const out: AgentInfo = {
      ...rest,
      ...spec,
      owner: info.owner !== undefined ? info.owner : captain ?? null,
      brain,
      intent: info.intent ?? null,
      hands: legacy ? { sandbox: legacy.sandbox } : null,
      agent_epoch: agentEpoch,
      recv_base: info.recv_base ?? info.base_gen,
      recv_session: info.recv_session ?? info.session,
      recv_durable: info.recv_durable ?? info.durable_bytes,
      runner_instance: info.runner_instance ?? null,
      start_attempts: info.start_attempts ?? 0,
      // `state` alone, or rewritten by the previous release since (a rollback), is the authority.
      ...(state !== undefined && (info.lifecycle === undefined || agentState(info) !== state) ? splitState(state) : {}),
    };
    if (migrated) {
      this.save(out);
      this.ctx.waitUntil(this.armPhase(out.brain, START_DEADLINE_MS, false));
    } else if (spec) {
      this.save(out);
    }
    return out;
  }

  private save(info: AgentInfo): void {
    const legacy: PreviousReleaseFields = { state: agentState(info) };
    this.sql.exec("INSERT INTO kv (key, value) VALUES ('info', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify({ ...info, ...legacy }));
  }

  /** Load, mutate and save synchronously (never across an await). */
  private update(fn: (info: AgentInfo) => void): AgentInfo {
    const info = this.load();
    const was = info.lifecycle;
    const wasState = agentState(info);
    const wasStartError = JSON.stringify(info.start_error ?? null);
    fn(info);
    // `start_error` says why this step entered `errored`, so it is kept only when this step set it:
    // entered another way (a start deadline, a crash loop), an older refusal's reason goes.
    const why = was !== "errored" && info.lifecycle === "errored" && JSON.stringify(info.start_error ?? null) !== wasStartError
      ? info.start_error : undefined;
    if (was !== "errored" && info.lifecycle === "errored" && !why) delete info.start_error;
    this.save(info);
    // Every change of its state is in its trace, in the same step.
    const state = agentState(info);
    if (state !== wasState) this.traceEmit({ type: "state", state }, Date.now(), info.current_turn);
    // Every way into `errored` goes through here: its client hears of it in the same step.
    if (was !== "errored" && info.lifecycle === "errored") {
      // A start refused for good says why (`start_refused`); otherwise the general note.
      this.emit(info, `${info.agent}/errored/${newId("evt_")}`, why
        ? { type: "agent.error", agent: info.agent, code: "start_refused", message: `its brain could not be started: ${why.message}; it waits for new input` }
        : {
          type: "agent.error", agent: info.agent, code: "errored",
          message: "its brain could not be started, or kept exiting without completing a turn; it waits for new input",
        });
    }
    return info;
  }

  /**
   * Record an event for its client (none without one) in the caller's synchronous step, with the
   * `client_events` deadline that hands it to ClientDO: nothing on the agent's own path waits on
   * ClientDO or the webhook. `id` is the event's for good: derived from what it reports where that
   * can repeat (a resent event batch), so a repeat is the same event.
   */
  private emit(info: AgentInfo, id: string, ev: ClientEvent): void {
    if (!info.client) return;
    this.outbox.add(info.client, id, ev);
    // The row and the alarm are written now (`set`'s synchronous part); only its promise is left.
    this.deadlines.set("client_events", Date.now(), true).catch((e) => console.error(`agent ${info.agent}: arming client_events failed`, e));
  }

  /** The last assistant text of turn `turn`, if the runner reported one. */
  private turnText(turn: string | null): string {
    const t = this.kvGet<{ turn: string; text: string }>("turn_text");
    return t && (turn === null || t.turn === turn) ? t.text : "";
  }

  private exists(): boolean {
    return this.sql.exec("SELECT 1 FROM kv WHERE key = 'info'").toArray().length > 0;
  }

  async create(req: CreateAgent): Promise<AgentInfo> {
    if (this.exists()) return this.load();
    // A grant never leaves the subtree it is conferred in (its creator checked the rest).
    for (const g of req.grants ?? []) {
      if (g.scope !== (req.client ?? null)) throw new NestError(ErrorCodes.FORBIDDEN, "a grant is confined to its agent's subtree", 403);
    }
    // An agent owner must exist (`info()` refuses one never created); a client owner was checked by its caller.
    const owner = req.owner ?? null;
    if (isAgentId(owner) && !req.owner_is_caller) await this.env.AGENT.get(this.env.AGENT.idFromName(owner)).info();
    let hands: AgentInfo["hands"] = null;
    if (req.sandbox) {
      // An agent's cell is its sandbox's (its FleetDO).
      const stub = this.sandboxStub(req.sandbox);
      const cur = await stub.info();
      if (cur.cell !== req.cell) {
        throw new NestError(ErrorCodes.INVALID_MESSAGE, `${req.sandbox} is in cell ${cur.cell}; the agent must be too`, 409);
      }
      // Its client's bindings, egress rules and request guards join the sandbox's while attached
      // (docs/control-plane/api/clients/#injection, #egress, #request-guards). The two empty lists are the
      // previous release's repo parameters, which a SandboxDO of that release reads positionally.
      await stub.attach(req.agent, undefined, [], [], {
        ...(req.spec.inject?.length ? { inject: req.spec.inject } : {}),
        ...(req.spec.egress?.allow.length ? { egress: req.spec.egress.allow } : {}),
        ...(req.spec.env && Object.keys(req.spec.env).length ? { env: req.spec.env } : {}),
        ...(req.spec.guards?.length ? { guards: req.spec.guards } : {}),
      });
      hands = { sandbox: req.sandbox };
    }
    if (this.exists()) return this.load();
    const info: AgentInfo = {
      ...req.spec,
      agent: req.agent,
      workstream: compatWorkstream(req.agent),
      cell: req.cell,
      owner,
      hands,
      agent_epoch: 0,
      brain: null,
      intent: null,
      session: null,
      lifecycle: "detached",
      activity: null,
      current_turn: null,
      cache_version: 1,
      base_gen: 0,
      durable_bytes: 0,
      recv_base: 0,
      recv_session: null,
      recv_durable: 0,
      received_bytes: 0,
      runner_instance: null,
      start_attempts: 0,
      ...(req.depth ? { depth: req.depth } : {}),
      ...(req.client ? { client: req.client } : {}),
      ...(req.labels && Object.keys(req.labels).length ? { labels: req.labels } : {}),
    };
    this.save(info);
    const conferred = Date.now();
    for (const g of req.grants ?? []) {
      const held: HeldGrant = { ...g, id: newId("grt_"), conferred_ms: conferred };
      this.sql.exec("INSERT INTO grants (id, body) VALUES (?, ?)", held.id, JSON.stringify(held));
    }
    if (req.tainted) this.kvPut("read_tainted", true);
    await this.deadlines.set("prune", Date.now() + PRUNE_EVERY_MS, true);
    await this.deadlines.set("registry", Date.now(), true);
    // Registered with the catalog, which reads its capabilities' rules again: one changed since its expansion is seen.
    if (info.rule_sources && !info.rules_set) this.kvPut("rules_derived", JSON.stringify(info.rules));
    if (this.liveRuleNames(info).length) await this.deadlines.set("rules", Date.now(), true);
    return info;
  }

  /** The record as the API shows it (without the compat `workstream`), plus its brain host and state. */
  async info(): Promise<AgentView> {
    // A spec stored while nest minted repo tokens may hold `repos`, `read_repos` and `github_push`: they stay in
    // the record (a rollback reads them again) and mean nothing here, so the view leaves them out.
    const { workstream: _, brokered: stored, ...info } = withoutRemovedRepoFields(this.load());
    const grants = this.heldGrants();
    // Grants of a removed action stay in the record (a rollback runs them again), never in the view.
    const brokered = liveGrants(stored);
    return {
      ...info, ...(brokered.length ? { brokered } : {}), client: info.client ?? null, labels: info.labels ?? {}, host: info.brain?.host ?? null, state: agentState(info),
      ...(grants.length ? { grants } : {}),
    };
  }

  /** The grants it holds, in the order conferred; a row this release can't read fully is left out (it authorizes nothing). */
  private heldGrants(): HeldGrant[] {
    // Inserted in the order conferred (one spawn's share a `conferred_ms`, and ids aren't ordered within a millisecond).
    return this.sql.exec<{ body: string }>("SELECT body FROM grants ORDER BY rowid").toArray()
      .map((r) => storedGrant(r.body)).filter((g): g is HeldGrant => g !== null);
  }

  /**
   * Its grant `id`, for a grant derived from it (`resolveChain`): null once gone, and whether this agent
   * has ended, from the moment its end is asked for, so what it conferred lapses with it.
   */
  async grantFor(id: string): Promise<{ grant: HeldGrant | null; ended: boolean; client: string | null }> {
    const info = this.load();
    const row = this.sql.exec<{ body: string }>("SELECT body FROM grants WHERE id = ?", id).toArray()[0];
    return { grant: row ? storedGrant(row.body) : null, ended: !!info.ended, client: info.client ?? null };
  }

  /** The tools it is offered now: its spec's, `exit`, and those its unexpired grants offer (`GRANT_TOOLS`). */
  private offeredNow(info: AgentInfo, now = Date.now()): string[] {
    const tools = offered(info);
    const live = this.heldGrants().filter((g) => g.expires_ms === undefined || g.expires_ms > now);
    const extra = Object.entries(GRANT_TOOLS).filter(([t, by]) => !tools.includes(t) && live.some(by)).map(([t]) => t);
    return extra.length ? [...tools, ...extra] : tools;
  }

  /** `g` if its whole chain holds now (docs/agents/tools/#grants). */
  private resolveGrant(info: AgentInfo, g: HeldGrant): Promise<ResolvedGrant | null> {
    return resolveChain(g, info.client ?? null, Date.now(), {
      agentGrant: async (agent, grant) => {
        try {
          return await this.agentStub(agent).grantFor(grant);
        } catch {
          // Gone (pruned), or a release without grants: nothing derived from it holds.
          return null;
        }
      },
      clientLive: async (client) => {
        try {
          await this.clientStub(client).scope();
          return true;
        } catch {
          return false;
        }
      },
    });
  }

  /** Its grants of `action` whose chains hold now. */
  private async resolvedGrants(info: AgentInfo, action: HeldGrant["action"]): Promise<ResolvedGrant[]> {
    const now = Date.now();
    const out: ResolvedGrant[] = [];
    for (const g of this.heldGrants()) {
      if (g.action !== action || (g.expires_ms !== undefined && g.expires_ms <= now)) continue;
      const r = await this.resolveGrant(info, g);
      if (r) out.push(r);
    }
    return out;
  }

  /** Whose subtree it is in, and whether its end is done (a client's routes answer 404 outside its own). */
  async subtree(): Promise<{ client: string | null; ended: boolean }> {
    const info = this.load();
    // Ended once its end is done, as its client's registry counts it.
    return { client: info.client ?? null, ended: !!info.ended?.done_ms };
  }

  /** What its client's registry records of it (`ClientDO.report`). */
  private memberFacts(info: AgentInfo): MemberFacts {
    return { kind: "agent", id: info.agent, cell: info.cell, owner: info.owner, labels: info.labels ?? {} };
  }

  private clientStub(client: string) {
    return this.env.CLIENT.get(this.env.CLIENT.idFromName(client));
  }

  private sandboxStub(id: string) {
    return this.env.SANDBOX.get(this.env.SANDBOX.idFromName(id));
  }

  private fleet(cell: string) {
    return this.env.FLEET.get(this.env.FLEET.idFromName(cell));
  }

  /** Rule 1: a session at `epoch` is current iff there is a brain, it isn't condemned, and `epoch` is its epoch. */
  private isCurrent(info: AgentInfo, epoch: number): boolean {
    const b = info.brain;
    return !!b && b.phase !== "condemned" && epoch === b.epoch;
  }


  /** Working, for the sandbox's idle refcount: a brain busy or in a turn (SessionStart says `ready` mid-turn). */
  private working(info: AgentInfo): boolean {
    // A compaction uses no hands: it neither keeps the sandbox up nor ends in a turn-end checkpoint.
    if (info.current_turn && this.queue.kindOf(info.current_turn) === "compact") return false;
    const state = agentState(info);
    return !WAKE_STATES.includes(state) && (WORKING_STATES.includes(state) || info.current_turn !== null);
  }

  /**
   * Tell SandboxDO "working" (an idempotent "set to") when it differs from what it acknowledged, or
   * with `force`. Never throws: a failed call retries from the alarm, so a lost one can't strand it.
   */
  private async syncActivity(force = false): Promise<void> {
    for (let n = 0; n < 3; n++) {
      const info = this.load();
      if (!info.hands) return;
      const want = this.working(info);
      if (!force && info.activity_sent === want) return;
      force = false;
      try {
        await this.sandboxStub(info.hands.sandbox).agentActivity(info.agent, want);
      } catch (e) {
        console.warn(`agent ${info.agent}: telling ${info.hands.sandbox} working=${want} failed; retrying`, e);
        this.update((i) => {
          delete i.activity_sent;
        });
        await this.deadlines.set("activity", Date.now() + ACTIVITY_RETRY_MS, true);
        return;
      }
      this.update((i) => {
        i.activity_sent = want;
      });
    }
    // Still changing under us: check again shortly.
    await this.deadlines.set("activity", Date.now() + ACTIVITY_RETRY_MS, true);
  }

  // ---------------------------------------------------------------------------------------------
  // Brain lifecycle (docs/control-plane/durable-objects/agent/; rules in lib/brain.ts). A start is
  // made only from `intent`; `brain` is cleared only by `release`. Every transition arms the alarm
  // that carries it on in the same synchronous step (the deadline row is written before any await).
  // ---------------------------------------------------------------------------------------------

  /** Test seam: awaited at named points so a test can force an interleaving there. */
  testHooks: Partial<Record<HookPoint, () => Promise<void>>> = {};

  private async hook(point: HookPoint): Promise<void> {
    const h = this.testHooks[point];
    if (h) await h();
  }

  /** An operator's start (optionally on a chosen host), recorded as the intent and run. */
  async start(hostHint?: string, avoid?: string, restart = false): Promise<StartResult> {
    const info = this.load();
    this.refuseEnded(info, "starts");
    // Hands still go through the sandbox's gateway, wherever the brain runs.
    if (hostHint) await this.requireBrainHost(info.cell, hostHint);
    await this.setIntent({ ...(hostHint ? { host_hint: hostHint } : {}), ...(avoid ? { avoid } : {}), reason: restart ? "restart" : "operator" });
    const r = await this.runIntent(true);
    return r ?? this.startStatus();
  }

  /**
   * Its owner restarts the brain on a changed launch (`POST /start {restart: true, launch}`; lib/spec.ts
   * `LaunchChange`): the new launch is stored in the step that records the restart intent, so neither is
   * ever without the other, and checked there as a whole (`launchProblem`), so a stored launch is never
   * one no brain can start with. The restart is the existing one: a live brain is condemned (killed, a turn
   * it was running cut and redone by the next brain as a recovery turn), and the next start resumes the
   * same session with the stored launch, which `issueStart` reads in its own commit step: of several
   * changes, the last stored is the one the brain starts with. Answers what was stored.
   */
  async restartWith(change: LaunchChange, hostHint?: string): Promise<RestartResult> {
    return this.restartOn(change, hostHint, undefined);
  }

  /**
   * As `restartWith`, only between turns (`POST /start {restart: true, when: "idle"}`): refused with
   * `busy` (409, retryable, naming the turn) while a turn runs or is queued to start, with nothing
   * stored. A method of its own, so a Worker of this release never sends it to an AgentDO of the
   * previous one, which would restart regardless (it answers "does not implement": a 503).
   */
  async restartWhenIdle(change: LaunchChange, hostHint?: string): Promise<RestartResult> {
    return this.restartOn(change, hostHint, "idle");
  }

  private async restartOn(change: LaunchChange, hostHint: string | undefined, when: "idle" | undefined): Promise<RestartResult> {
    if (hostHint) await this.requireBrainHost(this.load().cell, hostHint);
    // From here to the intent's write, no await: the checks are of what is stored with it.
    const info = this.load();
    this.refuseEnded(info, "starts");
    const bad = launchProblem(changedLaunch(info.launch, change));
    if (bad) throw new NestError(ErrorCodes.INVALID_MESSAGE, `the agent's ${bad}`);
    // Only between turns, when asked: nothing runs and nothing is queued to start, checked in the step
    // that records the restart, so no turn can be admitted between the check and the restart that would cut it.
    if (when === "idle") {
      // A compaction never makes the agent busy: a queued one is dropped, a running one is cut by the restart.
      this.queue.dropQueuedCompact();
      const running = info.current_turn !== null && this.queue.kindOf(info.current_turn) !== "compact" ? info.current_turn : null;
      const next = running === null ? this.queue.nextQueued() : undefined;
      if (running !== null || next !== undefined) {
        throw new NestError(ErrorCodes.BUSY, running !== null ? `turn ${running} is running` : `turn ${next} is queued to start`, 409, true);
      }
    }
    await this.setIntent({ ...(hostHint ? { host_hint: hostHint } : {}), reason: "restart" }, change);
    const r = await this.runIntent(true);
    const now = this.load().launch;
    return { ...(r ?? this.startStatus()), launch: { model: now.model ?? null, effort: now.effort ?? null, compaction: now.compaction ?? null } };
  }

  /** FleetDO saw room for a brain: run a waiting intent now instead of at its backed-off retry. */
  async pokeIntent(): Promise<boolean> {
    if (!this.load().intent) return false;
    await this.deadlines.set("intent", Date.now(), true);
    return true;
  }

  /** What a start that issued nothing answers: where the brain is, and what it waits for. */
  private startStatus(): StartResult {
    const info = this.load();
    const b = info.brain;
    if (b?.phase === "condemned") return { kind: "waiting", host: info.intent?.host_hint ?? null, cmd: null, waiting_for: b.host };
    return { kind: "none", host: b?.host ?? null, cmd: null };
  }

  /**
   * Merge a start request into the intent, with a backstop alarm in the same step (an eviction mid-start),
   * and a restart's launch change (`restartWith`) in that same step.
   */
  private async setIntent(patch: StartIntent, launch?: LaunchChange): Promise<void> {
    // Nothing starts an agent that ended for good.
    if (this.load().ended) return;
    this.update((i) => {
      // A restart first recorded (none pending before) counts its failures from zero: a count left by an
      // earlier one (cleared by a release that didn't reset it) never shortens its bound. A restart asked
      // again while one is pending keeps the count: asking again doesn't extend the bound.
      if (patch.reason === "restart" && i.intent?.reason !== "restart") delete i.restart_failures;
      i.intent = mergeIntent(i.intent, patch);
      if (launch) i.launch = changedLaunch(i.launch, launch);
      if (patch.reason === "restart") delete i.restart_error;
    });
    await this.deadlines.set("intent", Date.now() + WAKE_RETRY_MS, true);
  }

  /**
   * Single-flight over `processIntent`. A caller finding a run in flight waits and runs again (`wait`;
   * never from inside a run), or leaves its intent to the alarm armed when the run ends (`wake()`).
   */
  private runIntent(wait: boolean): Promise<StartResult | null> {
    if (this.intentRun) {
      this.intentDirty = true;
      if (!wait) return Promise.resolve(null);
      return this.intentRun.then(() => this.runIntent(true), () => this.runIntent(true));
    }
    const p = this.processIntent();
    this.intentRun = p;
    const done = async () => {
      if (this.intentRun !== p) return;
      this.intentRun = null;
      if (this.intentDirty) {
        this.intentDirty = false;
        await this.deadlines.set("intent", Date.now(), true);
      }
    };
    p.then(done, done);
    return p;
  }

  /**
   * Act on the intent against the brain record (design rule 2): a lost host's brain is released first
   * (A2, A3); a condemned brain is waited for; a live one is decided by `liveBrainStart`; with none, a
   * start is issued. Decided from a snapshot, committed only if the brain and intent are unchanged.
   */
  private async processIntent(): Promise<StartResult | null> {
    for (let round = 0; round < 3; round++) {
      const snap = this.load();
      const intent = snap.intent;
      if (!intent) return null;
      const brain = snap.brain;
      try {
        if (brain && (await this.hostGone(snap.cell, brain.host))) {
          await this.release(brain.host, brain.epoch, "host_lost");
          continue;
        }
        if (brain?.phase === "condemned") {
          if (!this.deadlines.has("condemned")) await this.deadlines.set("condemned", Date.now(), true);
          return this.startStatus();
        }
        if (brain) {
          // Healthy by the host's status (N24): a brief socket drop isn't a reason to move a brain.
          const st = await this.fleet(snap.cell).hostStatus(brain.host);
          const healthy = !!st && st.status === "active" && !st.lost && !st.wedged;
          const decided = liveBrainStart(intent, brain, healthy);
          await this.hook("intent:beforeCommit");
          if (!this.unchanged(snap)) continue;
          if (decided === "condemn") {
            // Condemned only because a restart was asked for: a start that can't be issued (below) leaves
            // the brain running, and the restart is refused with why. A move or an unhealthy host condemns
            // it all the same (a brain is never pinned to a host it must leave); its start then fails.
            if (intent.reason === "restart" && liveBrainStart({ ...intent, reason: "operator" }, brain, healthy) !== "condemn") this.requireLaunch(snap);
            await this.condemn(intent.reason === "restart" ? "restarting" : `starting on ${intent.host_hint ?? "another host"}`, brain.epoch);
          } else if (decided === "drop") {
            this.update((i) => Object.assign(i, NO_INTENT));
            await this.deadlines.clear("intent");
          }
          return this.startStatus();
        }
        // A start is issued from here, with the agent's stored launch: its model and effort become arguments
        // of the brain's command, so a spec stored before the rule (lib/spec.ts `launchProblem`) starts no
        // brain. Refused for good, as any start a host would refuse: the agent is `errored`, with why.
        this.requireLaunch(snap);
        const host = await this.pickHost(snap, intent);
        const oauthRef = await this.startCredential(snap);
        // `--resume` reads R2 only: make what's still buffered durable first, or the new brain would
        // resume from up to a flush interval ago.
        await this.flush();
        const resume = this.load().session ? await this.sessionResume(this.load()) : undefined;
        await this.hook("intent:beforeCommit");
        if (!this.unchanged(snap)) continue;
        return await this.issueStart(host, oauthRef, resume, intent);
      } catch (e) {
        await this.intentFailed(intent, e);
        throw e;
      }
    }
    // Changed under us three times: the alarm looks again.
    await this.deadlines.set("intent", Date.now() + START_RETRY_MS, true);
    return this.startStatus();
  }

  /**
   * A restart given up while its brain stays live: the intent goes, why is on the record (`restart_error`,
   * in `GET /v1/agents/<id>`) and sent to its client as `agent.error` (`restart_refused`), all in one step;
   * then the turns held behind it run. A launch the restart stored stays the agent's: its next start uses it.
   */
  private async restartGivenUp(code: string, message: string): Promise<void> {
    const info = this.update((i) => {
      Object.assign(i, NO_INTENT);
      i.restart_error = { code, message, ms: Date.now() };
    });
    this.emit(info, `${info.agent}/restart_refused/${newId("evt_")}`, { type: "agent.error", agent: info.agent, code: "restart_refused", message });
    await this.deadlines.clear("intent");
    await this.pump();
  }

  /** The stored launch is one a brain can be started with (lib/spec.ts `launchProblem`), or a refusal for good. */
  private requireLaunch(info: AgentInfo): void {
    const bad = launchProblem(info.launch);
    if (bad) throw new NestError(ErrorCodes.INVALID_MESSAGE, `the agent's ${bad}: no brain is started with it`);
  }

  /**
   * The setup token a start names (`credentialFor`, docs/control-plane/durable-objects/broker/): the
   * operator's agents may fall back to the default; an API client's agent runs only on the credential
   * its spec names, while its client's grant (read now) names it. Never across authority.
   */
  private async startCredential(info: AgentInfo): Promise<string> {
    const broker = this.env.BROKER.get(this.env.BROKER.idFromName("broker"));
    if (!info.client) return await broker.credentialRef(info.credential);
    let credentials: string[] | null = null;
    try {
      credentials = (await this.clientStub(info.client).scope()).grant.credentials;
    } catch (e) {
      // Deleted (403): its grant names nothing now.
      if (asNestError(e)?.code !== ErrorCodes.FORBIDDEN) throw e;
    }
    const ref = await broker.credentialRef(info.credential, { client: info.client, credentials });
    // A BrokerDO of the previous release ignores the principal and may fall back: only the spec's own goes out.
    if (ref !== secretRef(info.credential)) {
      throw new NestError(ErrorCodes.FORBIDDEN, `the Claude setup token ${info.credential} isn't configured or has expired; an API client's agent runs only on the credential its spec names (no fallback)`, 409);
    }
    return ref;
  }

  /** The brain record and intent are still what `snap` saw. */
  private unchanged(snap: AgentInfo): boolean {
    const now = this.load();
    return same(now.brain, snap.brain) && same(now.intent, snap.intent);
  }

  /**
   * A brain host of this release for a start: the hint, else FleetDO's `placeBrain`; where the sandbox
   * runs plays no part. Throws (retryable) when no host has room.
   */
  private async pickHost(info: AgentInfo, intent: StartIntent): Promise<string> {
    const fleet = this.fleet(info.cell);
    let host: string | null;
    if (intent.host_hint) {
      await this.requireBrainHost(info.cell, intent.host_hint);
      host = intent.host_hint;
    } else {
      host = await fleet.placeBrain({ prev: info.prev_host ?? null, avoid: intent.avoid ?? null, agent: info.agent });
      if (!host) throw new NestError(ErrorCodes.CAPACITY_EXHAUSTED, "no brain host available for this agent", 503, true);
    }
    // The sandbox wakes alongside, so hands are ready sooner; the brain never waits for it. Only one
    // that can never run again stops the start.
    if (info.hands && !this.onlyCompaction(info)) {
      try {
        await this.sandboxStub(info.hands.sandbox).wake();
      } catch (e) {
        if (!(asNestError(e)?.retryable ?? true)) throw e;
        console.warn(`agent ${info.agent}: waking ${info.hands.sandbox} alongside its brain failed; hands_resolve retries`, e);
      }
    }
    return host;
  }

  /** `host` is an active, connected brain host of this release, or the start is refused. */
  private async requireBrainHost(cell: string, host: string): Promise<void> {
    const st = await this.fleet(cell).hostStatus(host);
    if (!(st && st.status === "active" && st.connected && st.current && st.role === "brain")) {
      throw new NestError(ErrorCodes.FORBIDDEN, `${host} is not an active, connected brain host of this release in ${cell}`, 409);
    }
  }

  private startDeadline(info: AgentInfo): number {
    return START_DEADLINE_MS * 2 ** Math.min(info.start_timeouts ?? 0, START_BACKOFF_STEPS);
  }

  /** Arm the phase deadlines of the record `b` just entered; the rows are written before this returns. */
  private armPhase(b: Brain | null, startMs = START_DEADLINE_MS, connected = true): Promise<unknown> {
    const at = phaseDeadlines(b, Date.now(), startMs, NO_SESSION_MS, connected);
    return Promise.all((Object.keys(at) as PhaseDeadline[]).map((k) => {
      const t = at[k];
      return t === null ? this.deadlines.clear(k) : this.deadlines.set(k, t, k !== "starting");
    }));
  }

  /**
   * Commit a start on `host` (new epoch, brain `starting`, intent consumed, deadline armed) in one
   * step, then send `agent_start`. A failed send may still have been queued: the brain is condemned
   * and the intent kept.
   */
  private async issueStart(host: string, oauthRef: string, resume: AgentStartBody["resume"], intent: StartIntent): Promise<StartResult> {
    let dropped = false;
    const started = this.update((i) => {
      i.agent_epoch += 1;
      Object.assign(i, NO_INTENT, { brain: { host, epoch: i.agent_epoch, phase: "starting", since_ms: Date.now() }, lifecycle: "starting", activity: null });
      delete i.start_error;
      // The new brain resumes from the committed base (`resume`): a rewrite the last one left half-received goes.
      dropped = dropUncommittedStream(i);
    });
    if (dropped) this.deleteStreamsAbove(started);
    const armed = Promise.all([this.deadlines.clear("intent"), this.armPhase(started.brain, this.startDeadline(started))]);
    await this.hook("start:afterCommit");
    await armed;
    const epoch = started.agent_epoch;
    const body: AgentStartBody = {
      agent: started.agent,
      // Compat: runners of the previous release require it.
      workstream: started.workstream ?? compatWorkstream(started.agent),
      epoch,
      ...(resume ? { resume } : {}),
      ...(started.hands ? { hands: { sandbox: started.hands.sandbox } } : {}),
      // The turn limit's default is ours (lib/spec.ts `DEFAULT_MAX_TURNS`); a launch may only lower it.
      launch: { ...started.launch, max_turns: started.launch.max_turns ?? DEFAULT_MAX_TURNS },
      oauth_token: oauthRef,
      session_ws_url: `${this.env.PUBLIC_BASE_URL.replace(/^http/, "ws")}/v1/agents/${started.agent}/session`,
    };
    let cmd: string;
    try {
      [cmd] = (await this.fleet(started.cell).issueCommands(host, [{ type: "agent_start", ...body }])) as [string];
    } catch (e) {
      console.warn(`agent ${started.agent}: sending agent_start@${epoch} to ${host} failed; condemning it`, e);
      if (this.load().brain?.epoch === epoch) {
        // Still wanted unless a stop ended it meanwhile: it runs again once this one is released.
        await this.condemn("its start could not be confirmed sent", epoch, (i) => {
          if (!stoppedBrain(i, epoch)) i.intent = i.intent ?? intent;
        });
      }
      throw e;
    }
    return { kind: "started", host, cmd };
  }

  /**
   * A run of the intent failed. A retryable failure keeps it and retries; otherwise a failing hint is
   * dropped, and anything else ends the intent (`errored` if no brain is left).
   */
  private async intentFailed(intent: StartIntent, e: unknown): Promise<void> {
    const now = this.load();
    const ne = asNestError(e);
    if (!now.intent) {
      // A stop ended the intent meanwhile; a capacity wait this run recorded after the stop's notice goes too.
      if (ne?.code === ErrorCodes.CAPACITY_EXHAUSTED) await this.brainWaitEnded(now);
      return;
    }
    // A newer start merged in meanwhile: its own run (`intentDirty`) decides.
    if (!same(now.intent, intent)) return;
    if (ne?.retryable ?? true) {
      // A restart held up before its condemn (FleetDO not answering, anything unexpected): bounded, since
      // turns wait while it is pending. Past the bound it's refused, and the brain that stays runs them.
      if (intent.reason === "restart" && now.brain && now.brain.phase !== "condemned") {
        const n = this.update((i) => {
          i.restart_failures = (i.restart_failures ?? 0) + 1;
        }).restart_failures ?? 1;
        if (n >= RESTART_MAX_FAILURES) {
          await this.restartGivenUp(ne?.code ?? ErrorCodes.INTERNAL, `the restart failed ${n} times in a row and was given up; the brain keeps running on the launch it started with, and a launch the restart stored takes effect at its next start: ${clip(ne?.detail ?? String(e), 800)}`);
          return;
        }
      }
      // No brain host with room: back off, so a cell at its cap isn't polled by every waiting agent.
      let delay = WAKE_RETRY_MS;
      if (ne?.code === ErrorCodes.CAPACITY_EXHAUSTED) {
        const n = this.update((i) => {
          i.capacity_waits = (i.capacity_waits ?? 0) + 1;
        }).capacity_waits ?? 1;
        delay = capacityRetryMs(n);
      }
      await this.deadlines.set("intent", Date.now() + delay, true);
      return;
    }
    if (intent.host_hint) {
      this.update((i) => {
        if (i.intent && i.intent.host_hint === intent.host_hint) delete i.intent.host_hint;
      });
      await this.deadlines.set("intent", Date.now() + START_RETRY_MS, true);
      return;
    }
    this.update((i) => {
      Object.assign(i, NO_INTENT);
      // Only when this step makes it `errored` (with a live brain it stays as it is): why, on the record
      // and in the `agent.error` this step sends.
      if (!i.brain && (i.lifecycle === "starting" || i.lifecycle === "detached")) {
        i.start_error = { code: ne?.code ?? ErrorCodes.INTERNAL, message: clip(ne?.detail ?? String(e), 1000), ms: Date.now() };
        i.lifecycle = "errored";
      }
    });
    await this.deadlines.clear("intent");
    // A refused restart leaves the brain as it was: turns held back while it was pending run now.
    await this.pump();
  }

  /**
   * Condemn the brain at `epoch` (design rule 2): none of its sessions is current from here on, they
   * are closed, and its kill is owed with the `condemned` alarm armed in the same step (A1), so it is
   * sent until FleetDO stores it; escalation takes over from there.
   */
  private async condemn(why: string, epoch: number, also?: BrainPatch | ((i: AgentInfo) => void)): Promise<void> {
    let condemned: Brain | null = null;
    this.update((i) => {
      if (typeof also === "function") also(i);
      else Object.assign(i, also);
      // Only the brain at `epoch` (N7).
      if (i.brain && i.brain.phase !== "condemned" && i.brain.epoch === epoch) {
        i.brain = { host: i.brain.host, epoch: i.brain.epoch, phase: "condemned", since_ms: Date.now() };
        condemned = i.brain;
      }
    });
    if (!condemned) return;
    const armed = this.armPhase(condemned);
    this.fenceSessions(why);
    await armed;
    await this.sendKill(condemned, why);
  }

  /** Issue the condemned brain's kill (idempotent in FleetDO) and record it once stored. */
  private async sendKill(b: Brain, why: string): Promise<void> {
    const info = this.load();
    let cmd: string;
    try {
      await this.hook("kill:beforeIssue");
      cmd = await this.fleet(info.cell).issueKill(b.host, info.agent, b.epoch, why);
    } catch (e) {
      console.warn(`agent ${info.agent}: sending the kill for ${b.host}@${b.epoch} failed; retrying`, e);
      await this.deadlines.set("condemned", Date.now() + KILL_RETRY_MS, true);
      return;
    }
    const now = Date.now();
    let killMs: number | null = null;
    this.update((i) => {
      const cur = i.brain;
      if (cur && cur.phase === "condemned" && cur.host === b.host && cur.epoch === b.epoch) {
        if (cur.kill?.cmd !== cmd) i.brain = { ...cur, kill: { cmd, ms: now } };
        killMs = (i.brain as Extract<Brain, { phase: "condemned" }>).kill?.ms ?? now;
      }
    });
    if (killMs !== null) await this.deadlines.set("condemned", killMs + EXIT_WAIT_MS);
  }

  /**
   * A condemned brain whose exit hasn't come (design rule 4): released if its host is gone, its kill
   * re-sent if not stored, else `escalation`'s verdict. A wedged host is released only by STONITH.
   */
  private async escalate(): Promise<void> {
    const info = this.load();
    const b = info.brain;
    if (!b || b.phase !== "condemned") return;
    if (await this.hostGone(info.cell, b.host)) {
      await this.release(b.host, b.epoch, "host_lost");
      return;
    }
    if (!b.kill) {
      await this.sendKill(b, "condemned");
      return;
    }
    const st = await this.fleet(info.cell).hostStatus(b.host);
    await this.hook("escalate:afterStatus");
    // Re-checked after the await (N13).
    if (!same(this.load().brain, b)) return;
    if (!st?.current) {
      // A previous-release host's brain is released only by its loss; past the cap it is wedged
      // (N21), and its nestd kills every brain when its lease lapses (`self_fence`).
      if (Date.now() - b.kill.ms >= ESCALATION_CAP_MS) {
        await this.fleet(info.cell).hostWedged(b.host, `${info.agent}@${b.epoch} on a previous-release host outlived its kill`);
      } else {
        console.warn(`agent ${info.agent}: ${b.host}@${b.epoch} is on a previous-release host; waiting for its loss`);
      }
      await this.deadlines.set("condemned", Date.now() + EXIT_WAIT_MS);
      return;
    }
    const p = await this.fleet(info.cell).killProgress(b.kill.cmd, info.agent, b.host, b.epoch);
    await this.hook("escalate:afterProgress");
    // Decided only against the record it was asked for.
    if (!same(this.load().brain, b)) return;
    const age = Date.now() - b.kill.ms;
    const verdict = escalation(p, age, EXIT_WAIT_MS, ESCALATION_CAP_MS);
    if (verdict === "release") {
      await this.release(b.host, b.epoch, "stopped");
      return;
    }
    if (verdict !== "recheck") {
      const why = verdict === "stuck" ? `${b.host} processed no command in the ${age} ms since the kill for ${info.agent}@${b.epoch}` : `${info.agent}@${b.epoch} outlived its kill by ${age} ms`;
      await this.fleet(info.cell).hostWedged(b.host, why);
    }
    await this.deadlines.set("condemned", Date.now() + EXIT_WAIT_MS);
  }

  /** FleetDO says `host`'s brains are proven gone (A6): lease expired, death confirmed, or no such host. */
  private async hostGone(cell: string, host: string): Promise<boolean> {
    const st = await this.fleet(cell).hostStatus(host);
    return !st || st.lost;
  }

  /** Release the brain on `host` at `epoch` or later (`brainRelease`), with the alarm that carries on in the same step. */
  private async release(host: string, epoch: number, reason: AgentExitReason): Promise<boolean> {
    let d: ReturnType<typeof brainRelease> = null;
    const info = this.update((i) => {
      // A compaction its brain didn't finish ends with it: nothing redoes one. Before the release is decided, so
      // what was mirrored to it, back as a turn, is work that wakes the agent.
      if (!i.ended && i.current_turn && this.queue.kindOf(i.current_turn) === "compact" && brainRelease(i, host, epoch, reason, false)) {
        this.queue.complete(i.current_turn);
        i.current_turn = null;
      }
      d = brainRelease(i, host, epoch, reason, this.hasWork(i));
      if (d) Object.assign(i, d.patch);
      // Ended for good: the turn it was in is dropped with it (no brain will recover it).
      if (d && i.ended && i.current_turn) {
        this.queue.dropAll(i.current_turn);
        i.current_turn = null;
      }
    });
    if (!d) return false;
    const { next } = d as NonNullable<typeof d>;
    // An ended agent's remaining steps (its sandbox, its owner) wait for this release.
    const armed = Promise.all([this.armPhase(null), next ? this.deadlines.set(next, Date.now(), true) : undefined,
      info.ended && !info.ended.done_ms ? this.deadlines.set("end", Date.now(), true) : undefined]);
    await this.hook("release:afterCommit");
    await armed;
    console.log(`agent ${info.agent}: brain on ${host}@${epoch} released (${reason})`);
    this.fenceSessions(`brain released (${reason})`, host);
    await this.syncActivity();
    if (next === "wake" || next === "wake_after_exit") await this.wake(next === "wake_after_exit");
    return true;
  }

  /** An operator's stop: the brain finishes its turn and its exit releases it; nothing it ends restarts (`stop_epoch`). */
  async stop(reason: string): Promise<void> {
    // Every start wanted before the stop ends here, with its alarm (N20); a run in flight finds the
    // intent changed at its re-check (`unchanged`).
    const waited = this.load().intent !== null;
    const info = this.update((i) => {
      // A compaction queued before the stop is for a cache the stop lets go: dropped, so it holds up nothing.
      this.queue.dropQueuedCompact();
      Object.assign(i, NO_INTENT, { stop_epoch: i.agent_epoch, stop_quiet: true });
    });
    // Wakes armed before the stop (a release's, a sandbox move's) are for work the stop ends too.
    await Promise.all([this.deadlines.clear("intent"), this.deadlines.clear("wake"), this.deadlines.clear("wake_after_exit"), this.deadlines.clear("compact")]);
    if (waited) await this.brainWaitEnded(info);
    const b = info.brain;
    if (!b || b.phase === "condemned") return;
    await this.fleet(info.cell).issueCommands(b.host, [{ type: "agent_stop", agent: info.agent, reason, mode: "graceful", epoch: b.epoch }]);
  }

  // ---------------------------------------------------------------------------------------------
  // Ending for good (docs/agents/#lifetimes; lib/lifetimes.ts). An end is recorded in one synchronous
  // step with the `end` deadline: it is a stop (`stop_epoch`, quiet) that no input lifts, its queued
  // turns dropped. The steps after it (the brain, the agents it owns, its sandbox, its owner) run
  // from that deadline, each recorded once done, until `done_ms`; its records go after the retention.
  // ---------------------------------------------------------------------------------------------

  private agentStub(id: string) {
    return this.env.AGENT.get(this.env.AGENT.idFromName(id));
  }

  /**
   * An ended agent takes no more `what`. As a recipient (turns, messages) it is gone, `unknown_agent`
   * (404), which every sender already reads as "drop it"; a start or a spawn it
   * would make is refused (409).
   */
  private refuseEnded(info: AgentInfo, what: "turns" | "messages" | "starts" | "spawns" | "timers" | "files"): void {
    if (!info.ended) return;
    const message = `${info.agent} has ended (${info.ended.reason}); it takes no more ${what}`;
    if (what === "turns" || what === "messages" || what === "files") throw new NestError(ErrorCodes.UNKNOWN_AGENT, message, 404);
    throw new NestError(ErrorCodes.FORBIDDEN, message, 409);
  }

  /** End this agent for good: `agent_stop` from an agent that owns it, its owner's end, or the operator. Idempotent. */
  async end(o: EndOptions): Promise<EndResult> {
    return this.endAgent(o);
  }

  private async endAgent(o: EndOptions): Promise<EndResult> {
    const before = this.load();
    if (before.ended) return { status: "already_stopped", ended: before.ended };
    const now = Date.now();
    const ended: Ended = {
      ms: now, by: o.by, reason: o.reason, kill: o.kill, destroy_sandbox: o.destroy_sandbox || !!before.ephemeral,
      ...(o.destroy_sandbox ? { destroy_asked: true as const } : {}),
      ...(o.note ? { note: clip(o.note, 500) } : {}),
    };
    let dropped = 0;
    // One step: the stop that nothing lifts, its queued turns (and with no brain, the turn it was in), and its deadline.
    const info = this.update((i) => {
      Object.assign(i, NO_INTENT, { stop_epoch: i.agent_epoch, stop_quiet: true, ended });
      dropped = this.queue.dropAll(i.brain ? null : i.current_turn);
      if (!i.brain) i.current_turn = null;
    });
    await Promise.all([this.deadlines.clear("intent"), this.deadlines.clear("wake"), this.deadlines.clear("wake_after_exit"), this.deadlines.set("end", now)]);
    await this.dropTimers();
    console.log(`agent ${info.agent}: ended (${o.reason}) by ${o.by}${dropped ? `; ${dropped} turns dropped` : ""}`);
    if (before.intent !== null) await this.brainWaitEnded(info);
    await this.endBrain();
    return { status: "stopped", ended };
  }

  /**
   * An ended agent's brain: killed (condemned) for a kill; for a graceful end, stopped once its turn
   * is done (or killed past `END_GRACE_MS`). Its release carries the end on.
   */
  private async endBrain(): Promise<void> {
    const info = this.load();
    const e = info.ended;
    const b = info.brain;
    if (!e || !b || b.phase === "condemned") return;
    if (e.kill || Date.now() - e.ms >= END_GRACE_MS) {
      await this.condemn(`ended (${e.reason})`, b.epoch);
      return;
    }
    if (info.current_turn || e.stop_sent === b.epoch) return;
    await this.fleet(info.cell).issueCommands(b.host, [{ type: "agent_stop", agent: info.agent, reason: `ended (${e.reason})`, mode: "graceful", epoch: b.epoch }]);
    this.update((i) => {
      if (i.ended) i.ended.stop_sent = b.epoch;
    });
  }

  /** The `end` deadline: each remaining step of an end, recorded once done; re-armed until all are. */
  private async finishEnd(): Promise<void> {
    const e = this.load().ended;
    if (!e || e.done_ms) return;
    await this.endBrain();
    await this.endChildren(e);
    const info = this.load();
    // Its sandbox and its owner wait for the brain to be gone (a graceful end's turn still uses its hands),
    // and for the agents it owns to finish ending (one sharing its sandbox detaches only then).
    const waiting = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM children WHERE ended = 0").one().n;
    if (info.brain || waiting) {
      await this.deadlines.set("end", Date.now() + END_RETRY_MS, true);
      return;
    }
    if (info.hands && !info.ended!.sandbox) {
      // The ender's authority reaches only a destroy it asked for: an ephemeral agent's own default destroys
      // only a sandbox made for it, whoever ended it.
      const e = info.ended!;
      const r = await this.sandboxStub(info.hands.sandbox).release(info.agent, e.destroy_sandbox, e.destroy_asked ? e.by : undefined);
      this.update((i) => {
        if (i.ended) i.ended.sandbox = r.destroyed ? "destroyed" : "detached";
      });
    }
    // Only an agent owner hears of it (a client hears through its registry, the operator through the API).
    if (isAgentId(info.owner) && !info.ended!.owner_told) {
      try {
        await this.agentStub(info.owner).childEnded(info.agent);
      } catch (err) {
        // An owner that is gone (its records pruned) has nobody to tell.
        if (asNestError(err)?.code !== ErrorCodes.UNKNOWN_AGENT) throw err;
      }
      this.update((i) => {
        if (i.ended) i.ended.owner_told = true;
      });
    }
    const done = this.update((i) => {
      if (i.ended) i.ended.done_ms = Date.now();
    });
    // Its files go with its end, in the same step (their objects from the `files` deadline).
    this.files.endAll();
    this.armFiles();
    // Nothing more will happen to it: its trace says so, and its trace sockets close.
    this.traceEmit({ type: "ended", reason: done.ended!.reason });
    this.closeTraceSockets(1000, "agent ended");
    // Its client hears once its end is done (as its registry does): the note it gave, or its last words.
    this.emit(done, `${done.agent}/exited`, {
      type: "agent.exited", agent: done.agent, reason: done.ended!.reason, text: done.ended!.note ?? this.turnText(null),
    });
    await this.deadlines.set("reap", done.ended!.ms + AGENT_RECORD_RETENTION_MS);
    await this.deadlines.set("registry", Date.now(), true);
    // It reads no capability's rules any more: the catalog stops telling it of changes.
    await this.deadlines.set("rules", Date.now(), true);
  }

  /** Ask every agent it owns that hasn't ended to end (each ends its own in turn, and says so: `childEnded`). */
  private async endChildren(e: Ended): Promise<void> {
    const me = this.load().agent;
    const rows = this.sql.exec<{ agent: string }>("SELECT agent FROM children WHERE ended = 0 AND asked = 0").toArray();
    const results = await Promise.allSettled(rows.map(async ({ agent }) => {
      try {
        // An ephemeral parent's default reaches its children as asked, with `by` this parent: harmless only because a
        // sandbox this parent owns is its own hands, which it stays attached to until its children end. Don't rely on it.
        await this.agentStub(agent).end({ by: me, reason: "owner_ended", kill: true, destroy_sandbox: e.destroy_sandbox });
        this.sql.exec("UPDATE children SET asked = 1 WHERE agent = ?", agent);
      } catch (err) {
        // Indexed but never created (its spawn failed; one still being made checks again: `spawnChild`), or pruned.
        if (asNestError(err)?.code !== ErrorCodes.UNKNOWN_AGENT) throw err;
        this.sql.exec("UPDATE children SET ended = 1 WHERE agent = ?", agent);
      }
    }));
    for (const r of results) if (r.status === "rejected") console.warn(`agent ${me}: ending an agent it owns failed; retrying`, r.reason);
  }

  /** An agent it owns finished ending (its end's last steps): it no longer counts against `MAX_LIVE_CHILDREN`, and an end waiting for it goes on. */
  async childEnded(child: string): Promise<void> {
    if (!this.exists()) return;
    this.sql.exec("UPDATE children SET ended = 1 WHERE agent = ?", child);
    const e = this.load().ended;
    if (e && !e.done_ms) await this.deadlines.set("end", Date.now(), true);
  }

  /** The agents it spawned, with whether each has ended (display, tests). */
  async children(): Promise<{ agent: string; ended: boolean }[]> {
    return this.sql.exec<{ agent: string; ended: number }>("SELECT agent, ended FROM children ORDER BY created_ms").toArray()
      .map((r) => ({ agent: r.agent, ended: r.ended === 1 }));
  }

  /** What the operator's lifetimes view reads (lib/abandoned.ts `AgentFacts`): a read, never a decision. */
  async lifetimeFacts(): Promise<AgentFacts> {
    const info = this.load();
    const e = info.ended;
    return {
      agent: info.agent,
      template: info.template ?? null,
      owner: info.owner,
      sandbox: info.hands?.sandbox ?? null,
      brain: info.brain !== null,
      starting: info.intent !== null,
      current_turn: info.current_turn !== null,
      queued: this.queue.queuedCount(),
      // A row from before `created_ms` reads 0: unknown, so counted as none.
      last_turn_ms: this.queue.lastTurnMs() || null,
      stopped_by_operator: !e && quietSinceStop(info),
      live_children: this.sql.exec<{ agent: string }>("SELECT agent FROM children WHERE ended = 0 ORDER BY created_ms").toArray().map((r) => r.agent),
      ended: e ? { ms: e.ms, reason: e.reason, done_ms: e.done_ms ?? null } : null,
    };
  }

  /**
   * What its registries should hold for it: its cell, and when it ended once its end is done; with a
   * client or labels, those too (its client's registry is told as well).
   */
  private registryWanted(): string {
    const info = this.load();
    const meta = info.client || info.labels ? { client: info.client ?? null, labels: info.labels ?? {} } : {};
    return JSON.stringify({ cell: info.cell, ended_ms: info.ended?.done_ms ? info.ended.ms : null, ...meta });
  }

  /**
   * The `registry` deadline: tell its cell's FleetDO, and its client's ClientDO (what `max_agents`
   * counts), that it exists (and its end, once done), if they haven't been told. Retried until both answer.
   */
  private async register(): Promise<void> {
    if (!this.exists()) return;
    const want = this.registryWanted();
    if (this.kvGet<string>("registry") === want) return;
    const info = this.load();
    const ended = info.ended?.done_ms ? info.ended.ms : null;
    await this.fleet(info.cell).registerAgent(info.agent, ended, { client: info.client ?? null, labels: info.labels ?? null });
    if (info.client) await this.clientStub(info.client).report({ ...this.memberFacts(info), ended_ms: ended });
    this.kvPut("registry", want);
  }

  /**
   * The `reap` deadline, `AGENT_RECORD_RETENTION_MS` after the end: its R2 session segments, then its
   * storage. A brain never proven gone holds it (its release still needs the record).
   */
  private async reap(): Promise<void> {
    const info = this.load();
    const e = info.ended;
    if (!e?.done_ms) return;
    if (info.brain || Date.now() < e.ms + AGENT_RECORD_RETENTION_MS) {
      await this.deadlines.set("reap", Math.max(Date.now() + END_RETRY_MS, e.ms + AGENT_RECORD_RETENTION_MS));
      return;
    }
    // Its files too: their rows went at its end, but an object whose writer died before its row knew it may be left.
    for (const prefix of [`sessions/${info.agent}/`, `files/${info.agent}/`]) {
      let cursor: string | undefined;
      do {
        const page = await this.env.BUCKET.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
        if (page.objects.length) await this.env.BUCKET.delete(page.objects.map((o) => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    if ((this.kvGet<string>("rules_watched") ?? "[]") !== "[]") {
      try {
        await this.catalogStub().watchRules(info.agent, []);
      } catch (err) {
        // The catalog drops the watch of an agent it finds gone.
        console.warn(`agent ${info.agent}: leaving the catalog's rule watch failed`, err);
      }
    }
    try {
      await this.fleet(info.cell).unregisterAgent(info.agent);
    } catch (err) {
      // The lifetimes view drops a registered agent it finds gone.
      console.warn(`agent ${info.agent}: leaving FleetDO's agent registry failed`, err);
    }
    console.log(`agent ${info.agent}: records pruned ${Math.round((Date.now() - e.ms) / 86_400_000)} days after it ended`);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // Empty again but readable: `load()` answers `unknown_agent`, and the alarm run that called this ends cleanly.
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS deadlines (key TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  }

  /**
   * Whether it may read `target`'s transcript, and within which limits: an agent it owns (transitively),
   * none; else the first of its `read_transcript` grants (in the order conferred) whose chain holds and
   * reaches the target. Forbidden otherwise, and for an id naming nobody too: an agent that doesn't
   * exist and one it may not read answer the same, so a grant's holder can't probe ids.
   */
  private async transcriptAuthority(info: AgentInfo, target: string): Promise<{ max_age_ms?: number; max_entries?: number }> {
    const refused = () => new NestError(ErrorCodes.FORBIDDEN, `${target} isn't an agent you own or one a grant of yours covers`, 403);
    try {
      if (ownsVia(info.agent, await this.ownerChain(target))) return {};
      const now = Date.now();
      const held = this.heldGrants().filter((g) => g.action === "read_transcript" && (g.expires_ms === undefined || g.expires_ms > now));
      if (held.length) {
        const t = await this.targetOf(target);
        for (const g of held) {
          const r = await this.resolveGrant(info, g);
          if (r && reaches(r, t)) return r.limits;
        }
      }
    } catch (e) {
      if (asNestError(e)?.code === ErrorCodes.UNKNOWN_AGENT) throw refused();
      throw e;
    }
    throw refused();
  }

  /** What a grant is checked against, from the target's own record. */
  private async targetOf(agent: string): Promise<Target> {
    const v = await this.agentStub(agent).info();
    return { agent, client: v.client, labels: v.labels };
  }

  /**
   * `list {kind: agent, labels?, state?, limit?, cursor?}`: the agents its grants cover, one grant per
   * page, in the order conferred (an agent two grants cover is listed under each). From its client's
   * registry, or for the operator's own agents this cell's; every row checked against the grant again.
   */
  private async listTool(info: AgentInfo, a: Record<string, unknown>): Promise<ToolOutcome> {
    const filter = Labels.safeParse(a.labels ?? {});
    if (!filter.success) throw new NestError(ErrorCodes.INVALID_MESSAGE, `labels: ${filter.error.issues.map((i) => i.message).join("; ")}`);
    const state = a.state === "ended" || a.state === "all" ? a.state : "live";
    // An integer before it reaches a registry's SQL LIMIT (the schema says so; checked here too).
    if (a.limit !== undefined && !Number.isSafeInteger(a.limit)) throw new NestError(ErrorCodes.INVALID_MESSAGE, "limit must be an integer");
    const limit = typeof a.limit === "number" ? Math.min(Math.max(1, a.limit), LIST_MAX_LIMIT) : LIST_DEFAULT_LIMIT;
    const cursor = typeof a.cursor === "string" ? /^(\d+):(.*)$/s.exec(a.cursor) : null;
    if (typeof a.cursor === "string" && !cursor) throw new NestError(ErrorCodes.INVALID_MESSAGE, "bad cursor");
    const now = Date.now();
    const grants: ResolvedGrant[] = [];
    for (const g of this.heldGrants()) {
      if (g.expires_ms !== undefined && g.expires_ms <= now) continue;
      const r = await this.resolveGrant(info, g);
      if (r) grants.push(r);
    }
    const i = cursor ? Number(cursor[1]) : 0;
    const inner = cursor && cursor[2] ? cursor[2] : undefined;
    type Row = { agent: string; client: string | null; labels: Labels; created_ms: number | null; ended_ms: number | null; by_agent: boolean };
    let rows: Row[] = [];
    let next: string | null = null;
    const r = grants[i];
    if (r) {
      const want = Object.entries(filter.data);
      const ids = r.resources.filter((x): x is Extract<Resource, { id: string }> => "id" in x);
      if (ids.length) {
        // An id: that agent alone, when every link names it.
        const id = ids[0]!.id;
        try {
          const v = await this.agentStub(id).info();
          const ended = !!v.ended;
          if (state === "all" || (state === "ended") === ended) {
            rows = [{ agent: id, client: v.client, labels: v.labels, created_ms: null, ended_ms: v.ended?.ms ?? null, by_agent: isAgentId(v.owner) }];
          }
        } catch (e) {
          if (asNestError(e)?.code !== ErrorCodes.UNKNOWN_AGENT) throw e;
        }
      } else {
        // Every link's labels, and the caller's filter: a key asked for twice with two values matches nothing.
        const asks = [...r.resources.flatMap((x) => ("labels" in x ? x.labels : [])), ...want];
        const labels = new Map<string, string>();
        let none = false;
        for (const [k, v] of asks) {
          if (labels.has(k) && labels.get(k) !== v) none = true;
          labels.set(k, v);
        }
        if (!none) {
          const q: { labels: [string, string][]; state: "live" | "ended" | "all"; limit: number; cursor?: string } = {
            labels: [...labels], state, limit, ...(inner ? { cursor: inner } : {}),
          };
          if (r.scope) {
            const page = await this.clientStub(r.scope).list("agent", q);
            rows = page.items.map((m) => ({ agent: m.id, client: r.scope, labels: m.labels, created_ms: m.created_ms, ended_ms: m.ended_ms, by_agent: isAgentId(m.owner) }));
            next = page.next_cursor;
          } else {
            // The operator's own agents: this cell's registry, without any client's. The registry has no
            // owner, so each row's comes from its record (who wrote its labels decides the taint), and its
            // client and labels too; one gone meanwhile is left out.
            const page = await this.fleet(info.cell).listRegistry("agent", q);
            const found = await Promise.all(page.items.filter((m) => m.client === null).map(async (m): Promise<Row | null> => {
              try {
                const v = await this.agentStub(m.id).info();
                return { agent: m.id, client: v.client, labels: v.labels, created_ms: m.created_ms, ended_ms: m.ended_ms, by_agent: isAgentId(v.owner) };
              } catch (e) {
                if (asNestError(e)?.code !== ErrorCodes.UNKNOWN_AGENT) throw e;
                return null;
              }
            }));
            rows = found.filter((x): x is Row => x !== null);
            next = page.next_cursor;
          }
        }
      }
      // The grant again, on each row's own client and labels: an index that disagrees reveals nothing.
      rows = rows.filter((x) => reaches(r, { agent: x.agent, client: x.client, labels: x.labels }) && want.every(([k, v]) => x.labels[k] === v));
    }
    const cont = next !== null ? `${i}:${next}` : i + 1 < grants.length ? `${i + 1}:` : null;
    // Labels an agent wrote (agent_spawn's) are another agent's text: they taint, as its transcript would.
    if (rows.some((x) => x.by_agent && Object.keys(x.labels).length)) this.kvPut("read_tainted", true);
    const action = r?.grant.action;
    const agents = rows.map((x) => ({ agent: x.agent, labels: x.labels, created_ms: x.created_ms, ended_ms: x.ended_ms, actions: action ? [action] : [] }));
    const text = agents.length
      ? agents.map((x) => `${x.agent} ${JSON.stringify(x.labels)}${x.ended_ms !== null ? " (ended)" : ""}`).join("\n")
      : grants.length ? "No agents on this page." : "No grants: nothing to list.";
    return { status: "ok", content: [{ type: "text", text }, { type: "json", value: { agents, next_cursor: cont } }] };
  }

  /** `agent`'s owner, that owner's owner, and so on (`MAX_OWNER_HOPS` at most), stopping at this agent. */
  private async ownerChain(agent: string): Promise<(string | null)[]> {
    const me = this.load().agent;
    const chain: (string | null)[] = [];
    let cur = agent;
    for (let hop = 0; hop < MAX_OWNER_HOPS; hop++) {
      let owner: string | null;
      try {
        owner = (await this.agentStub(cur).info()).owner;
      } catch (e) {
        // The target itself must exist; a pruned ancestor ends the chain.
        if (hop === 0 || asNestError(e)?.code !== ErrorCodes.UNKNOWN_AGENT) throw e;
        break;
      }
      chain.push(owner);
      // A client or the operator owns the root: the chain ends there.
      if (!isAgentId(owner) || owner === me) break;
      cur = owner;
    }
    return chain;
  }

  /** `exit`, or `agent_stop` on itself: ended once this turn finishes. Never gated: it only gives up authority. */
  private async exitTool(info: AgentInfo, destroySandbox: boolean, note: string | undefined, live: () => Promise<void>): Promise<ToolOutcome> {
    await live();
    const r = await this.endAgent({ by: info.agent, reason: "exited", kill: false, destroy_sandbox: destroySandbox, ...(note ? { note } : {}) });
    const t = r.status === "already_stopped"
      ? "You have already ended."
      : "Ended: finish this turn and stop. No more turns, wakes or messages will come; the agents you own are stopped.";
    return { status: "ok", content: [{ type: "text", text: t }] };
  }

  /**
   * `agent_spawn` (docs/agents/#spawning): from a template its capabilities spawn from (`spec.spawn`),
   * with overrides that only narrow, a sandbox created for it (it owns it), the spawner's own (the
   * template allowing it), or none. The caller owns the child. Every id is derived from the call key,
   * so a re-run creates nothing twice.
   */
  private async spawnTool(info: AgentInfo, a: Record<string, unknown>, key: string, live: () => Promise<void>): Promise<ToolOutcome> {
    this.refuseEnded(info, "spawns");
    const template = String(a.template);
    if (!(info.spawn ?? []).includes(template)) throw new NestError(ErrorCodes.FORBIDDEN, `your capabilities don't spawn from template ${template}`, 403);
    const mode = a.sandbox === "new" || a.sandbox === "share" ? a.sandbox : null;
    if (mode === "share" && !info.hands) throw new NestError(ErrorCodes.INVALID_MESSAGE, "you have no sandbox to share");
    const child = await keyedId("agt_", key);
    const known = this.sql.exec("SELECT 1 FROM children WHERE agent = ?", child).toArray().length > 0;
    if (!known) {
      const live_ = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM children WHERE ended = 0").one().n;
      const refusal = spawnRefusal(info.depth ?? 0, live_);
      if (refusal) throw spawnRefused(refusal);
    }
    const overrides: SpawnerOverrides = {
      ...(Array.isArray(a.tools) ? { tools: a.tools.map(String) } : {}),
      ...(a.ephemeral === true ? { ephemeral: true as const } : {}),
      ...(typeof a.sandbox_idle_ttl_s === "number" ? { sandbox_idle_ttl_ms: a.sandbox_idle_ttl_s * 1000 } : {}),
    };
    // Labels are the spawner's to give (not inherited): to the child, and to a sandbox created for it.
    const parsedLabels = Labels.safeParse(a.labels ?? {});
    if (!parsedLabels.success) throw new NestError(ErrorCodes.INVALID_MESSAGE, `labels: ${parsedLabels.error.issues.map((i) => i.message).join("; ")}`);
    const labels = parsedLabels.data;
    // Grants for the child: each attenuating one it holds (docs/agents/tools/#grants).
    const grants = await this.conferGrants(info, a.grants);
    // In a client's subtree, the client's grant bounds the child whatever the template gives
    // (docs/control-plane/api/clients/): only what the client sees expands, and within its grant.
    const scope = info.client ? await this.clientStub(info.client).scope() : undefined;
    const catalog = this.env.CATALOG.get(this.env.CATALOG.idFromName("catalog"));
    const spec = await catalog.expand({
      template, hands: mode !== null, by: "spawner", share: mode === "share", overrides, cell_idle_ttl_ms: cellIdleTtlMs(this.env, info.cell),
    }, scope);
    const tainted = this.tainted(info);
    const sandbox = mode === "new" ? await keyedId("sbx_", key) : mode === "share" ? info.hands!.sandbox : null;
    await live();
    // Indexed (in the fence's step) before anything is made: the index may name a child that never was
    // (its end finds none), never miss one. A refusal for good before the child exists takes the row back.
    if (!known && this.sql.exec("SELECT 1 FROM children WHERE agent = ?", child).toArray().length === 0) {
      // Checked again in the insert's step: two spawns in flight can't both take the last place.
      const refusal = spawnRefusal(info.depth ?? 0, this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM children WHERE ended = 0").one().n);
      if (refusal) throw spawnRefused(refusal);
    }
    this.sql.exec("INSERT OR IGNORE INTO children (agent, created_ms) VALUES (?, ?)", child, Date.now());
    try {
      // Its client's places, taken before anything is made (its grant's max_agents and max_sandboxes, counted across the subtree).
      if (info.client) {
        const client = this.clientStub(info.client);
        await client.admit({ kind: "agent", id: child, cell: info.cell, owner: info.agent, labels });
        if (sandbox && mode === "new") await client.admit({ kind: "sandbox", id: sandbox, cell: info.cell, owner: child, labels });
        await live();
      }
      return await this.spawnChild(info, child, sandbox, mode === "new", template, spec, String(a.task), key, tainted, live, labels, grants);
    } catch (e) {
      // A refusal for good takes its row and places back, as does `at_capacity`: retryable, but by a new
      // call once there is room (its own id), so this call's row and places would only hold room.
      const ne = asNestError(e);
      if ((!ne?.retryable || ne.code === ErrorCodes.AT_CAPACITY) && !(await this.agentExists(child))) {
        this.sql.exec("DELETE FROM children WHERE agent = ? AND ended = 0", child);
        if (info.client) {
          // Places reserved for what was never made go back (the reservation check would find them too).
          const client = this.clientStub(info.client);
          await client.release(child).catch(() => undefined);
          if (sandbox && mode === "new") {
            const made = await this.sandboxStub(sandbox).info().then(() => true, () => false);
            if (!made) await client.release(sandbox).catch(() => undefined);
          }
        }
      }
      throw e;
    }
  }

  /**
   * `agent_spawn`'s `grants`: each must attenuate a grant this agent holds whose chain holds now (the
   * same action, a resource within it, limits and expiry no wider), and is derived from it, so it
   * lapses with it. An id must name an agent in this agent's subtree.
   */
  private async conferGrants(info: AgentInfo, raw: unknown): Promise<NonNullable<CreateAgent["grants"]>> {
    const parsed = parseGrantRequests(raw, Date.now());
    if (!parsed.ok) throw new NestError(ErrorCodes.INVALID_MESSAGE, parsed.error);
    const scope = info.client ?? null;
    const out: NonNullable<CreateAgent["grants"]> = [];
    for (const { req, resource } of parsed.value) {
      let target: Target | null = null;
      if ("id" in resource) {
        try {
          target = await this.targetOf(resource.id);
        } catch (e) {
          if (asNestError(e)?.code !== ErrorCodes.UNKNOWN_AGENT) throw e;
        }
        if (!target || !inScope(scope, target)) throw new NestError(ErrorCodes.FORBIDDEN, `${resource.id} isn't an agent in your subtree`, 403);
      }
      const held = await this.resolvedGrants(info, req.action);
      const parent = held.find((r) => attenuates(req, resource, r, target));
      if (!parent) throw new NestError(ErrorCodes.FORBIDDEN, `you hold no ${req.action} grant that covers ${req.resource} with these limits and expiry`, 403);
      out.push({
        action: req.action, resource: req.resource, ...(req.limits ? { limits: req.limits } : {}), ...(req.expires_ms !== undefined ? { expires_ms: req.expires_ms } : {}),
        scope, parent: { kind: "agent", agent: info.agent, grant: parent.grant.id },
      });
    }
    return out;
  }

  /** Whether `agent` was created (its `info()` answers); a failure to ask counts as yes, so nothing is forgotten. */
  private async agentExists(agent: string): Promise<boolean> {
    try {
      await this.agentStub(agent).info();
      return true;
    } catch (e) {
      return asNestError(e)?.code !== ErrorCodes.UNKNOWN_AGENT;
    }
  }

  /** `agent_spawn`'s writes, each behind the epoch fence: the sandbox (owned by the child), the child, its task. */
  private async spawnChild(
    info: AgentInfo, child: string, sandbox: string | null, fresh: boolean, template: string, spec: AgentSpec, task: string, key: string, tainted: boolean,
    live: () => Promise<void>, labels: Labels, grants: NonNullable<CreateAgent["grants"]>,
  ): Promise<ToolOutcome> {
    // Its client's subtree, whatever it spawns: the child and a sandbox created for it.
    const client = info.client ? { client: info.client } : {};
    if (sandbox && fresh) {
      await this.sandboxStub(sandbox).create({
        sandbox, cell: info.cell, owner: child, ...client, labels,
        ...(spec.sandbox_idle_ttl_ms !== undefined ? { idle_ttl_ms: spec.sandbox_idle_ttl_ms } : {}),
      });
      await live();
    }
    const stub = this.agentStub(child);
    await stub.create({
      agent: child, cell: info.cell, spec, owner: info.agent, sandbox, owner_is_caller: true,
      depth: (info.depth ?? 0) + 1, tainted, ...client, labels, ...(grants.length ? { grants } : {}),
    });
    // Ended meanwhile (its owner's end may have looked for this child before it existed): the child ends too.
    if (this.load().ended) {
      this.sql.exec("UPDATE children SET ended = 0, asked = 0 WHERE agent = ?", child);
      await this.deadlines.set("end", Date.now(), true);
      throw new NestError(ErrorCodes.FORBIDDEN, `${info.agent} ended while spawning ${child}; it ends too`, 409);
    }
    await live();
    await stub.postInbox(`${info.template}:${info.agent}`, task, false, `spawn/${key}`, tainted);
    const value = { agent: child, template, ...(sandbox ? { sandbox } : {}), ...(spec.ephemeral ? { ephemeral: true } : {}) };
    return {
      status: "ok",
      content: [
        { type: "text", text: `Spawned ${child} from ${template}${sandbox ? ` with sandbox ${sandbox}` : ""}${spec.ephemeral ? " (ephemeral)" : ""}. Its events reach you.` },
        { type: "json", value },
      ],
    };
  }

  /** Best effort: a row left behind lapses when this agent no longer retries (12 min). */
  private async brainWaitEnded(info: AgentInfo): Promise<void> {
    try {
      await this.fleet(info.cell).brainWaitEnded(info.agent);
    } catch (e) {
      console.warn(`agent ${info.agent}: telling FleetDO its wait for a brain host ended failed`, e);
    }
  }

  /** A write for agent epoch `epoch` goes out only while that epoch is current. */
  private assertEpoch(epoch: number): void {
    if (!this.isCurrent(this.load(), epoch)) {
      throw new NestError(ErrorCodes.STALE_EPOCH, `agent epoch ${epoch} is not the current brain's`, 409);
    }
  }

  /** Mark every session (on `host`, if given) stale and close it: nothing it sends is accepted from here on. */
  private fenceSessions(reason: string, host?: string): void {
    for (const ws of this.ctx.getWebSockets("session")) {
      const a = ws.deserializeAttachment() as Attachment;
      if (host !== undefined && a.host !== host) continue;
      ws.serializeAttachment({ ...a, helloed: false, stale: true });
      ws.close(4409, reason);
    }
  }

  /** The brain's host is draining: condemned at once with an intent that avoids the host (rule 5: never released by fiat). */
  async onHostDraining(host: string): Promise<void> {
    if (!this.exists()) return;
    const info = this.load();
    const b = info.brain;
    if (!b || b.host !== host || b.phase === "condemned") return;
    // A stopped brain leaves without moving.
    if (stoppedBrain(info, b.epoch)) {
      await this.condemn(`its host ${host} is draining (stopped)`, b.epoch);
      return;
    }
    await this.setIntent({ avoid: host, reason: "drain" });
    try {
      await this.runIntent(true);
    } catch (e) {
      console.warn(`agent ${this.load().agent}: moving off draining ${host} failed`, e);
    }
  }

  /** `agent_start` at `epoch` failed on `host`: never a release (A4), but a condemn with its retry (`startFailure`) in one step. */
  async startFailed(host: string, error: { code: string; message: string; retryable?: boolean }, epoch?: number): Promise<void> {
    if (!this.exists()) return;
    const info = this.load();
    const b = info.brain;
    if (!b || b.host !== host || epoch === undefined || epoch !== b.epoch) return;
    console.warn(`agent ${info.agent}: start on ${host}@${epoch} failed: ${error.code} ${error.message}`);
    const { patch, retry } = startFailure(info, epoch, !!error.retryable);
    const condemned = this.condemn(`its start failed (${error.code})`, epoch, patch);
    const armed = retry ? this.deadlines.set("intent", Date.now() + WAKE_RETRY_MS, true) : undefined;
    await Promise.all([condemned, armed]);
  }

  /** A brain on `host` exited at `epoch` (rule 3); without one (a previous-release row), `epochlessExit`. */
  async onExited(host: string, reason: AgentExitReason, epoch?: number): Promise<void> {
    if (!this.exists()) return;
    await this.hook("exited:enter");
    const rec = this.load();
    // A previous-release host's exits prove nothing: only its loss releases its brain.
    if (rec.brain?.host === host && !(await this.fleet(rec.cell).hostStatus(host))?.current) return;
    if (epoch !== undefined) {
      await this.release(host, epoch, reason);
      return;
    }
    const now = this.load();
    const b = now.brain;
    if (!b || b.host !== host || b.phase === "condemned") return;
    const { patch, wake, afterExit } = epochlessExit(now, b, reason);
    await this.condemn(`an exit without an agent epoch (${reason})`, b.epoch, patch);
    if (wake) await this.wake(afterExit);
  }

  /** The brain's host is lost: released if `epoch` (the index row's) reaches it and FleetDO still says lost. */
  async onHostLost(host: string, epoch?: number): Promise<boolean> {
    if (!this.exists()) return true;
    await this.hook("hostLost:enter");
    const info = this.load();
    const b = info.brain;
    // Moot: no record on that host at or below the notice's epoch.
    if (!b || b.host !== host || (epoch !== undefined && epoch < b.epoch)) return true;
    // Declined (N6): the host isn't lost any more; FleetDO keeps the row.
    if (!(await this.hostGone(info.cell, host))) return false;
    await this.release(host, epoch ?? b.epoch, "host_lost");
    return true;
  }

  /** Input from outside the agent arrived (never the platform's `system` notes): a stop before it no longer quiets wakes. */
  private inputArrived(): void {
    const info = this.load();
    if (info.stop_quiet && !info.ended) {
      this.update((i) => {
        delete i.stop_quiet;
      });
    }
  }

  /** Start a brain for waiting work through the intent (`wakeDecision`). Never throws: the work stays queued. */
  private async wake(afterExit = false): Promise<void> {
    const info = this.load();
    if (info.ended) return;
    const decided = wakeDecision(info, this.hasWork(info), afterExit);
    if (decided === "none") return;
    if (decided === "errored") {
      this.update((i) => {
        i.lifecycle = "errored";
      });
      console.warn(`agent ${info.agent}: exited ${info.exit_restarts} times without completing a turn; waiting for new input`);
      return;
    }
    this.update((i) => {
      i.start_attempts = 0;
    });
    await this.setIntent({ reason: "wake" });
    if (info.brain) {
      // Condemned: runs once it is released.
      if (!this.deadlines.has("condemned")) await this.deadlines.set("condemned", Date.now(), true);
      return;
    }
    try {
      await this.runIntent(false);
    } catch (e) {
      console.warn(`agent ${info.agent}: wake failed`, e);
    }
  }

  /** The host reported this brain in its hello. One the record doesn't place there is an orphan (N1), killed at the highest epoch. */
  async hostReport(host: string, state: AgentState): Promise<void> {
    if (!this.exists()) return;
    const info = this.update((i) => {
      if (i.brain?.host === host && i.brain.phase !== "condemned" && agentState(i) === "detached") {
        i.lifecycle = "ready";
        i.activity = state;
      }
    });
    if (info.brain?.host === host) return;
    console.error(`agent ${info.agent}: ${host} reports a brain the record doesn't place there; killing it`);
    await this.fleet(info.cell).issueKill(host, info.agent, info.agent_epoch, "orphan: not this agent's recorded brain");
  }

  /** The bound sandbox got a new lease. The brain survives it (it resolves fresh hands); a stopped one with work wakes. */
  async onSandboxMoved(sandbox: string, epoch: number, host: string | null): Promise<void> {
    if (!this.exists()) return;
    await this.hook("sandboxMoved:enter");
    const info = this.load();
    if (!info.hands || info.hands.sandbox !== sandbox) return;
    this.update((i) => {
      i.hands_moved_ms = Date.now();
    });
    if (!host) return;
    // Mid-turn, the brain hears what the restore lost now; otherwise its next turn starts with it (`pump`).
    if (info.current_turn && info.told_sandbox_epoch !== undefined && info.told_sandbox_epoch !== epoch) {
      const note = await this.movedNote(info);
      // Only forward: a newer move told meanwhile says it all.
      let news = false;
      this.update((i) => {
        news = (i.told_sandbox_epoch ?? -1) < epoch;
        if (news) i.told_sandbox_epoch = epoch;
      });
      if (news) await this.systemNote(note);
    }
    // Never a start from here: this may run inside a start that placed the sandbox.
    await this.deadlines.set("wake", Date.now(), true);
  }

  /** What a sandbox restored from its head after a move lost, as told to the model. */
  private async movedNote(info: AgentInfo): Promise<string> {
    let head: GenerationRecord | null = null;
    try {
      if (info.hands) head = await this.sandboxStub(info.hands.sandbox).headGeneration();
    } catch (e) {
      console.warn(`agent ${info.agent}: reading the sandbox head failed`, e);
    }
    return head
      ? `Your sandbox moved to another machine and was restored from its state saved at ${iso(head.created_ms)}${head.kind === "disk_only" ? "; running processes stopped" : ""}. File changes after that were lost.`
      : "Your sandbox moved to another machine; it may have lost recent file changes and running processes.";
  }

  /** A fresh hands target from SandboxDO, or why there is none; it travels only here, never in a host command. */
  private async resolveHands(request: string): Promise<AgentToRunner> {
    const info = this.load();
    if (!info.hands) return handsResolved(request, { status: "error", error: errorBody(ErrorCodes.NOT_BOUND, "agent has no hands") });
    // A brain whose only work is compacting uses no hands, and the runner resolves at its start: resolving would wake
    // a suspended sandbox (`SandboxDO.resolve` does, placed or not). Not ready yet: a later turn's call resolves again.
    if (this.onlyCompaction(info)) {
      return handsResolved(request, {
        status: "error", error: errorBody(ErrorCodes.SANDBOX_NOT_READY, "the agent is only compacting: its sandbox isn't woken for that", true), retry_after_ms: HANDS_RETRY_MS,
      });
    }
    const stub = this.sandboxStub(info.hands.sandbox);
    try {
      // A suspended, unplaced sandbox is placed on demand: no brain start will place it.
      const cur = await stub.info();
      if (!cur.host && cur.placing === null && cur.state === "suspended") await stub.wake();
    } catch (e) {
      console.warn(`agent ${info.agent}: waking ${info.hands.sandbox} for hands failed`, e);
    }
    try {
      const hands = await stub.resolve(info.agent);
      return handsResolved(request, { status: "ok", hands });
    } catch (e) {
      const ne = asNestError(e);
      const error = ne ? ne.body() : errorBody(ErrorCodes.INTERNAL, "resolving hands failed", true);
      return handsResolved(request, { status: "error", error, ...(error.retryable ? { retry_after_ms: HANDS_RETRY_MS } : {}) });
    }
  }

  /** Segments for `claude --resume`: signed GET URLs for the committed base, in offset order. */
  /**
   * The buffered and stored segments of receive streams that aren't the committed base nor the current
   * receive stream (a dropped rewrite's): rows in this step, their R2 objects behind it (`trashSegments`;
   * their numbers are never reused, so a late delete can't take a newer stream's bytes).
   */
  private deleteStreamsAbove(info: AgentInfo): void {
    const keep = [info.base_gen, info.recv_base];
    const rows = this.sql.exec<{ key: string; base: number }>("SELECT key, base FROM segments WHERE base > ?", info.base_gen).toArray().filter((r) => !keep.includes(r.base));
    this.sql.exec("DELETE FROM seg_buffer WHERE base > ? AND base <> ?", info.base_gen, info.recv_base);
    this.sql.exec("DELETE FROM segments WHERE base > ? AND base <> ?", info.base_gen, info.recv_base);
    this.trashSegments(rows.map((r) => r.key));
  }

  /**
   * R2 objects nothing refers to any more: recorded in this step, deleted behind it, and tried again from
   * the `seg_trash` deadline until R2 took the delete.
   */
  private trashSegments(keys: string[]): void {
    if (!keys.length) return;
    for (const key of keys) this.sql.exec("INSERT OR IGNORE INTO seg_trash (key) VALUES (?)", key);
    const armed = this.deadlines.set("seg_trash", Date.now() + SEG_TRASH_RETRY_MS, true);
    this.ctx.waitUntil(armed.then(() => this.emptySegTrash()).catch((e: unknown) => console.warn(`agent ${this.load().agent}: emptying the segment trash failed`, e)));
  }

  private async emptySegTrash(): Promise<void> {
    // R2 deletes at most 1000 keys a call.
    const keys = this.sql.exec<{ key: string }>("SELECT key FROM seg_trash LIMIT 1000").toArray().map((r) => r.key);
    if (keys.length) {
      try {
        await this.hook("segTrash:beforeDelete");
        await this.env.BUCKET.delete(keys);
        for (const key of keys) this.sql.exec("DELETE FROM seg_trash WHERE key = ?", key);
      } catch (e) {
        console.warn(`agent ${this.load().agent}: deleting ${keys.length} dropped segments failed; tried again later`, e);
      }
    }
    if (this.sql.exec("SELECT 1 FROM seg_trash LIMIT 1").toArray().length) await this.deadlines.set("seg_trash", Date.now() + SEG_TRASH_RETRY_MS);
    else await this.deadlines.clear("seg_trash");
  }

  private async sessionResume(info: AgentInfo) {
    if (!info.session || info.durable_bytes === 0) return undefined;
    const exp = Date.now() + SIGNED_URL_TTL_MS;
    const rows = this.sql
      .exec<{ offset: number; len: number; key: string }>(
        "SELECT offset, len, key FROM segments WHERE base = ? AND offset < ? ORDER BY offset", info.base_gen, info.durable_bytes)
      .toArray();
    const segments: SegmentRef[] = [];
    for (const [i, r] of rows.entries()) {
      segments.push({
        offset: r.offset,
        len: r.len,
        base: i === 0,
        url: await signBlobUrl(this.env.HOST_TOKEN_SECRET, this.env.PUBLIC_BASE_URL, r.key, exp),
      });
    }
    return { session: info.session, segments, total_bytes: info.durable_bytes, fork: false };
  }

  // ---------------------------------------------------------------------------------------------
  // Session WebSocket
  // ---------------------------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/trace")) return this.traceSocket(request, url);
    const host = request.headers.get("x-nest-host");
    const cell = request.headers.get("x-nest-cell");
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket" || !host) {
      return new Response("expected websocket upgrade", { status: 400 });
    }
    if (!this.exists()) return new Response("unknown agent", { status: 404 });
    const info = this.load();
    // Only the brain record's host, live and in the agent's cell. A condemned brain may still
    // connect: its hello is stale, so its bytes go to the orphan branch.
    if (!info.brain || info.brain.host !== host) return new Response("agent is not assigned to this host", { status: 403 });
    if (cell !== null && cell !== info.cell) return new Response("host is in another cell", { status: 403 });
    const status = await this.fleet(info.cell).hostStatus(host);
    if (!status || (status.status !== "active" && status.status !== "draining")) {
      return new Response("host is not live", { status: 403 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["session"]);
    pair[1].serializeAttachment({ host, epoch: -1, helloed: false, stale: false, instance: "" } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    // A trace client has nothing to say (its keepalive is answered without waking this object).
    if (this.isTraceSocket(ws)) return;
    let msg: RunnerToAgent;
    try {
      const r = RunnerToAgent.safeParse(JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)));
      if (!r.success) throw new Error(r.error.message);
      msg = r.data;
    } catch (e) {
      this.send(ws, { type: "error", error: errorBody(ErrorCodes.INVALID_MESSAGE, e instanceof Error ? e.message : String(e)) });
      return;
    }
    const pre = ws.deserializeAttachment() as Attachment;
    if (!pre.helloed && msg.type !== "hello") {
      this.send(ws, { type: "error", error: errorBody(ErrorCodes.INVALID_MESSAGE, "first frame must be hello") });
      ws.close(4400, "expected hello");
      return;
    }
    if (msg.type === "ack") {
      this.rel.ack(CHAN, msg.up_to);
      return;
    }
    if (msg.type === "tools_list_request") {
      const info = this.load();
      const start = Date.now();
      const remote = await this.mcpToolDefs(info);
      this.send(ws, { type: "tools_list", request: msg.request, tools: [...toolDefs(this.offeredNow(info)), ...brokeredToolDefs(info.brokered ?? []), ...remote] });
      const att = ws.deserializeAttachment() as Attachment;
      if (this.current(att)) {
        this.kvPut("tools_listed", { epoch: att.epoch, ms: start } satisfies ToolsListed);
        // A change that landed while this list was being made may not be in it: list again.
        if ((this.kvGet<number>("mcp_changed_ms") ?? 0) >= start) this.sendToolsChanged(ws);
      }
      return;
    }
    if (msg.type === "hands_resolve") {
      // Only the current runner process at the current epoch gets a binding, checked again after
      // resolving (a start or condemn may land meanwhile).
      const current = () => this.current(ws.deserializeAttachment() as Attachment);
      let answer = current() ? await this.resolveHands(msg.request) : null;
      if (answer) await this.hook("resolveHands:afterResolve");
      if (!answer || !current()) {
        answer = handsResolved(msg.request, { status: "error", error: errorBody(ErrorCodes.STALE_EPOCH, "not the current runner process or epoch") });
      }
      this.send(ws, answer);
      return;
    }
    if (msg.type === "approval_check") {
      this.send(ws, { type: "approval_checked", request: msg.request, outcome: await this.approvalCheck(ws, msg) });
      return;
    }
    if (msg.type === "file_upload") {
      // Not queued: each chunk is handled in one synchronous step (they arrive in order), and only the last awaits R2.
      let outcome: FileUploadOutcome | null;
      try {
        outcome = await this.fileUpload(ws, msg);
      } catch (e) {
        console.error("AgentDO: file_upload failed", e);
        try {
          this.files.drop(msg.call);
        } catch {
          // its storage is gone (reaped)
        }
        outcome = { status: "error", error: errorBody(ErrorCodes.INTERNAL, "storing the chunk failed; upload again from offset 0", true) };
      }
      if (outcome) this.send(ws, { type: "file_uploaded", request: msg.request, outcome });
      return;
    }
    // Everything else is processed strictly one at a time, in arrival order.
    const m = msg;
    return this.inbound.run(async () => {
      const att = ws.deserializeAttachment() as Attachment;
      try {
        switch (m.type) {
          case "hello":
            return await this.onHello(ws, att, m);
          case "segment":
            return await this.onSegment(ws, att, m);
          case "events":
            return await this.onEvents(ws, att, m.seq, m.events);
          case "tool_call":
            return await this.onToolCall(ws, att, m);
          case "cancel_call":
            return this.onCancelCall(ws, att, m);
        }
      } catch (e) {
        // Not acked: close so the runner reconnects and resends from what was acknowledged.
        const ne = asNestError(e);
        console.error("AgentDO: message handling failed", e);
        this.send(ws, { type: "error", error: ne ? ne.body() : errorBody(ErrorCodes.INTERNAL, "internal error; reconnect and resend", true) });
        try {
          ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), helloed: false, stale: true });
          ws.close(4500, "message handling failed; reconnect and resend");
        } catch {
          // already closed
        }
      }
    });
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    if (this.isTraceSocket(ws)) {
      try {
        ws.close(code === 1005 ? 1000 : code, "closing");
      } catch {
        // already closed
      }
      return;
    }
    const att = ws.deserializeAttachment() as Attachment | null;
    try {
      ws.close(code === 1005 ? 1000 : code, "closing");
    } catch {
      // already closed
    }
    // The live brain's session went away: condemned unless a session or an exit follows.
    if (att && this.exists() && att.helloed && this.current(att) && this.load().brain?.phase === "live") {
      await this.deadlines.set("no_session", Date.now() + NO_SESSION_MS, true);
    }
  }

  // --- Live trace (docs/control-plane/api/#live-trace) ------------------------------------
  //
  // Trace sockets are tagged `trace` and never in `getWebSockets("session")`: nothing about the
  // runner's session reads them, and nothing on the runner's path awaits them. A send is a
  // synchronous `ws.send` after the row is written; the output gate holds it until the write is
  // durable, so a client never sees an event the ring could lose.

  /** Test seam: replaces `ws.send` for trace sockets; whatever it returns is never awaited. */
  testTraceSend: ((ws: WebSocket, data: string) => unknown) | null = null;

  private isTraceSocket(ws: WebSocket): boolean {
    return this.ctx.getTags(ws).includes(TRACE_TAG);
  }

  /** Its open trace sockets, oldest first. */
  private traceSockets(): WebSocket[] {
    return this.ctx.getWebSockets(TRACE_TAG)
      .map((ws) => ({ ws, a: ws.deserializeAttachment() as TraceAttachment | null }))
      .filter((x) => !x.a?.closed)
      .sort((x, y) => (x.a?.n ?? 0) - (y.a?.n ?? 0))
      .map((x) => x.ws);
  }

  /** Record a trace event and hand it to every trace socket, fire-and-forget. `src` dedups a resent runner event. */
  private traceEmit(body: TraceBody, tsMs = Date.now(), turn?: string | null, src?: string): void {
    const ev = this.traceRing.append(body, tsMs, turn, Date.now(), src);
    if (!ev) return;
    const data = JSON.stringify(ev);
    for (const ws of this.traceSockets()) this.traceSendTo(ws, data);
  }

  /** Send on one trace socket; one that throws is closed (its client reconnects with `after`). */
  private traceSendTo(ws: WebSocket, data: string): boolean {
    try {
      if (this.testTraceSend) void this.testTraceSend(ws, data);
      else ws.send(data);
      return true;
    } catch {
      this.closeTraceSocket(ws, 1011, "trace send failed");
      return false;
    }
  }

  private closeTraceSocket(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.serializeAttachment({ ...(ws.deserializeAttachment() as TraceAttachment), closed: true } satisfies TraceAttachment);
    } catch {
      // gone already
    }
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  private closeTraceSockets(code: number, reason: string): void {
    for (const ws of this.traceSockets()) this.closeTraceSocket(ws, code, reason);
  }

  /**
   * `GET /v1/agents/<id>/trace?after=<seq>`, its caller already checked by the Worker: a hibernatable
   * socket that gets the gap (if events after `after` are gone), the backlog after `after`, `live`, then
   * live events, and `ended` and a close once the agent's end is done. Every answer carries `TRACE_HEADER`,
   * which tells the Worker this object runs a release that has the trace.
   */
  private traceSocket(request: Request, url: URL): Response {
    const headers = { [TRACE_HEADER]: "1", "content-type": "application/json" };
    const refuse = (status: number, code: string, message: string) =>
      new Response(JSON.stringify({ error: errorBody(code, message) }), { status, headers });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return refuse(426, ErrorCodes.INVALID_MESSAGE, "expected a WebSocket upgrade");
    if (!this.exists()) return refuse(404, ErrorCodes.UNKNOWN_AGENT, "unknown agent");
    const raw = url.searchParams.get("after");
    if (raw !== null && !/^\d{1,15}$/.test(raw)) return refuse(400, ErrorCodes.INVALID_MESSAGE, "after must be a non-negative integer");
    const after = raw === null ? 0 : Number(raw);
    const info = this.load();
    // All in one synchronous step: no event can land between the backlog and the first live send.
    const n = (this.kvGet<number>("trace_sockets") ?? 0) + 1;
    this.kvPut("trace_sockets", n);
    const pair = new WebSocketPair();
    const ws = pair[1];
    this.ctx.acceptWebSocket(ws, [TRACE_TAG]);
    ws.serializeAttachment({ n } satisfies TraceAttachment);
    // Past the cap, the oldest go (each reconnects with `after` if its client still wants it).
    const open = this.traceSockets();
    for (const old of open.slice(0, Math.max(0, open.length - TRACE_SOCKETS_MAX))) this.closeTraceSocket(old, 4008, "too many trace sockets");
    const { gap, events } = this.traceRing.after(after, Date.now());
    const control = (m: TraceControl) => this.traceSendTo(ws, JSON.stringify(m));
    // Older than the ring (pruned, or from before it began): the trace history, from its seam back.
    const seam = this.traceRing.seam();
    const before = info.durable_bytes > 0 && after < (seam?.seq ?? this.traceRing.head() + 1) ? encodeCursor(this.historyCursor(info, seam)) : null;
    let ok = gap ? control({ type: "gap", ...gap, ...(before ? { before } : {}) }) : true;
    if (ok && before) ok = control({ type: "history", before });
    for (const ev of events) {
      if (!ok) break;
      ok = this.traceSendTo(ws, JSON.stringify(ev));
    }
    if (ok && info.ended?.done_ms) {
      // A client that had read past its `ended` hears it again, without a seq.
      if (!events.some((e) => e.type === "ended")) control({ type: "ended", reason: info.ended.reason });
      this.closeTraceSocket(ws, 1000, "agent ended");
    } else if (ok) {
      // The backlog is done: what follows happens as the client watches.
      control({ type: "live" });
    }
    return new Response(null, { status: 101, webSocket: pair[0], headers: { [TRACE_HEADER]: "1" } });
  }

  /**
   * Where the trace history ends: before the ring's seam (its oldest event the transcript has too), or
   * now when the ring has none. `c`: the seam starts a turn (or none runs), so the last turn before it
   * is complete.
   */
  private historyCursor(info: AgentInfo, seam = this.traceRing.seam()): HistoryCursor {
    return { b: info.base_gen, o: null, t: seam?.ts_ms ?? Date.now(), c: seam ? seam.type === "turn_started" : info.current_turn === null };
  }

  /**
   * `GET /v1/agents/<id>/trace/history?before=<cursor>&limit=<n>` (docs/control-plane/api/#trace-history):
   * the older events, from the committed transcript in R2, newest page first. Reads only: no brain, no
   * sandbox. A cursor from another base (the transcript was rewritten since) starts over (`reset`).
   */
  async traceHistory(before?: string, limit = HISTORY_DEFAULT_LIMIT): Promise<HistoryPage & { reset?: true }> {
    const info = this.load();
    const cur = before === undefined ? this.historyCursor(info) : decodeCursor(before);
    if (!cur) throw new NestError(ErrorCodes.INVALID_MESSAGE, "before is not a cursor the trace gave", 400);
    if (cur.b !== info.base_gen) return { events: [], next_before: encodeCursor({ ...cur, b: info.base_gen, o: null }), reset: true };
    const segments = this.sql
      .exec<{ offset: number; len: number; key: string }>("SELECT offset, len, key FROM segments WHERE base = ? AND offset < ? ORDER BY offset", info.base_gen, info.durable_bytes)
      .toArray();
    const read = async (key: string) => {
      const obj = await this.env.BUCKET.get(key);
      return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
    };
    return historyPage(segments, info.durable_bytes, cur, limit, this.traceRing.identity(), read);
  }

  private send(ws: WebSocket, msg: AgentToRunner): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket gone: reliable messages are resent after the next hello.
    }
  }

  /** The live, non-stale session socket of the current runner process at the current agent epoch, if any. */
  private socket(): WebSocket | undefined {
    const info = this.load();
    return this.ctx.getWebSockets("session").find((ws) => {
      const a = ws.deserializeAttachment() as Attachment;
      return a.helloed && !a.stale && a.instance === info.runner_instance && this.isCurrent(info, a.epoch);
    });
  }

  /** Persist a reliable message and send it if the runner is connected. */
  private pushReliable(make: (seq: number) => AgentToRunner & { seq: number }): void {
    const msg = this.rel.push(CHAN, make);
    const ws = this.socket();
    if (ws) this.send(ws, msg);
  }

  /** Only the current runner process at the current agent epoch is heard, even before a newer brain's hello. */
  private current(att: Attachment): boolean {
    const info = this.load();
    return !att.stale && att.instance === info.runner_instance && this.isCurrent(info, att.epoch);
  }

  private async onHello(ws: WebSocket, att: Attachment, hello: Extract<RunnerToAgent, { type: "hello" }>): Promise<void> {
    if (hello.protocol_version !== PROTOCOL_VERSION) {
      this.send(ws, { type: "error", error: errorBody(ErrorCodes.UNSUPPORTED_VERSION, `server speaks ${PROTOCOL_VERSION}`) });
      ws.close(4426, "unsupported protocol version");
      return;
    }
    // A new runner process drops a rewrite the old one left unfinished (below). One that was received
    // whole (the runner stated its length) and only waits to be made durable is flushed first, so it
    // becomes the base instead: the file the new process tails is the rewritten one. A rewrite of
    // unstated length (a previous release's runner) can't be known whole, and is dropped. Everything
    // after this await reads the record again.
    const pre = this.load();
    if (pre.recv_base !== pre.base_gen && pre.recv_total !== undefined && pre.received_bytes >= pre.recv_total) {
      await this.flush().catch((e: unknown) => console.warn(`agent ${pre.agent}: flushing a received rewrite at a new runner's hello failed; it is dropped`, e));
    }
    const before = this.load();
    if (hello.agent !== before.agent || hello.host !== att.host || before.brain?.host !== att.host) {
      this.send(ws, { type: "error", error: errorBody(ErrorCodes.UNAUTHORIZED, "hello does not match agent/host") });
      ws.close(4401, "unauthorized");
      return;
    }
    // A stale epoch is still accepted, but its segments go to the orphan branch and nothing else flows.
    const stale = !this.isCurrent(before, hello.epoch);
    ws.serializeAttachment({
      host: att.host, epoch: hello.epoch, helloed: true, stale, instance: hello.instance_id, ...(hello.tools_changed ? { tools_changed: true } : {}),
    } satisfies Attachment);
    if (stale) {
      this.send(ws, {
        type: "hello_ack", protocol_version: PROTOCOL_VERSION, durable_bytes: hello.local_bytes ?? 0,
      });
      this.send(ws, { type: "error", error: errorBody(ErrorCodes.STALE_EPOCH, `expected epoch ${before.agent_epoch}`) });
      return;
    }
    for (const old of this.ctx.getWebSockets("session")) {
      if (old === ws) continue;
      // Never pick a superseded socket for sending, even while its close is in flight.
      old.serializeAttachment({ ...(old.deserializeAttachment() as Attachment), helloed: false, stale: true });
      old.close(4000, "superseded by a new connection");
    }

    // A new runner process starts a new channel lineage: forget what the old one was sent and sent us.
    const newLineage = before.runner_instance !== null && before.runner_instance !== hello.instance_id;
    if (newLineage) {
      this.rel.reset(CHAN);
      this.sql.exec("DELETE FROM events");
    }
    const recovered = newLineage ? before.current_turn : null;
    let dropped = false;
    const info = this.update((i) => {
      i.runner_instance = hello.instance_id;
      // Set at every hello, so what a message is sent with follows the runner process it goes to.
      if (hello.files) i.runner_files = true;
      else delete i.runner_files;
      if (hello.compact) i.runner_compact = true;
      else delete i.runner_compact;
      i.start_attempts = 0;
      if (recovered && i.current_turn === recovered) i.current_turn = null;
      // A new runner process tails its file from what it is told is durable: a rewrite the old one left
      // half-received is forgotten, so that is the committed base's, never the partial stream's.
      if (newLineage) dropped = dropUncommittedStream(i);
      if (hello.session && i.recv_session && hello.session !== i.recv_session) newStream(i, hello.session);
      else if (hello.session && !i.recv_session) adoptSession(i, hello.session);
      if (["starting", "detached", "errored"].includes(agentState(i))) {
        i.lifecycle = "ready";
        i.activity = null;
      }
      if (i.brain && i.brain.phase === "starting") i.brain = { ...i.brain, phase: "live" };
      i.start_timeouts = 0;
    });
    // Q4, in the step that cleared `current_turn`: nothing can start another turn ahead of it.
    // A compaction isn't redone: it ends (what was mirrored to it comes back as a turn, which the pump below sends).
    if (recovered && this.queue.kindOf(recovered) === "compact") this.queue.complete(recovered);
    else if (recovered) this.queue.recover(recovered, this.recoveryNotes(info));
    const armed = this.armPhase(info.brain);
    this.sql.exec("DELETE FROM seg_buffer WHERE base < ?", info.recv_base);
    if (dropped) this.deleteStreamsAbove(info);

    this.send(ws, {
      type: "hello_ack",
      protocol_version: PROTOCOL_VERSION,
      durable_bytes: info.recv_durable,
      ...(this.rel.lastIn(CHAN) !== undefined ? { last_seq: this.rel.lastIn(CHAN) } : {}),
      // This AgentDO answers `approval_check`: the runner holds a rule's `ask` with it instead of `escalation`.
      rule_approvals: true,
      // And takes `file_upload` (docs/interfaces/control-host/session/#sandbox-files).
      files: true,
    });
    if (!newLineage && hello.last_seq !== undefined) this.rel.ack(CHAN, hello.last_seq);
    // A resend carries files' URLs signed now: the ones it was first sent with may have expired since.
    for (const m of this.rel.pendingAfter(CHAN, newLineage ? undefined : hello.last_seq)) this.send(ws, this.resigned(m as AgentToRunner, info.agent));
    // A tool list change this brain wasn't told of (it was disconnected): tell it now.
    if (this.toolsOwed(info)) this.sendToolsChanged(ws);
    this.pushCache();
    await armed;
    // Re-assert working to SandboxDO: a call lost before this session must not outlive it.
    await this.syncActivity(true);
    await this.pump();
  }

  /**
   * A recovery turn's notes: what the model can't know from its transcript (where its durable part
   * ends). The only way an interrupted turn continues: the runner never sets
   * `CLAUDE_CODE_RESUME_INTERRUPTED_TURN`. A sandbox move is `pump`'s to say.
   */
  private recoveryNotes(info: AgentInfo): string[] {
    const notes = ["Your session restarted while you were working on a turn."];
    if (info.durable_ms) {
      notes.push(`Your saved transcript ends at ${iso(info.durable_ms)}. Anything you did after that may be missing from it but may still have taken effect: check the workspace (e.g. git status) before redoing work.`);
    }
    notes.push("If the turn isn't finished, continue it.");
    return notes;
  }

  // --- session segments ---------------------------------------------------------------------------

  private async onSegment(ws: WebSocket, att: Attachment, seg: Extract<RunnerToAgent, { type: "segment" }>): Promise<void> {
    const data = b64ToBytes(seg.data_b64);
    const agent = this.load().agent;
    if (att.stale) {
      // Fenced connection: keep the bytes on the orphan branch, never in the live session.
      await this.env.BUCKET.put(`sessions/${agent}/orphan/e${att.epoch}/${seg.offset}`, data.slice().buffer);
      this.send(ws, { type: "segment_ack", session: seg.session, durable_bytes: seg.offset + data.length });
      return;
    }
    if (!this.current(att)) return;
    if (seg.base) {
      if (seg.offset !== 0) throw new NestError(ErrorCodes.INVALID_MESSAGE, "a base segment must start at offset 0");
      const i2 = this.update((i) => newStream(i, seg.session, seg.total_bytes));
      this.sql.exec("DELETE FROM seg_buffer WHERE base < ?", i2.recv_base);
    } else {
      const cur = this.load();
      if (cur.recv_session && seg.session !== cur.recv_session) {
        throw new NestError(ErrorCodes.INVALID_MESSAGE, `segment for session ${seg.session}, expected ${cur.recv_session}`);
      }
      if (!cur.recv_session) this.update((i) => adoptSession(i, seg.session));
    }
    const info = this.load();
    const end = info.received_bytes;
    if (seg.offset > end) {
      throw new NestError(ErrorCodes.INVALID_MESSAGE, `gap in session stream: expected offset ${end}, got ${seg.offset}`, 400, true);
    }
    if (seg.offset + data.length <= end) {
      this.send(ws, { type: "segment_ack", session: seg.session, durable_bytes: info.recv_durable });
      return; // duplicate
    }
    const fresh = data.subarray(end - seg.offset);
    this.sql.exec("INSERT INTO seg_buffer (base, offset, data) VALUES (?, ?, ?)", info.recv_base, end, fresh.slice().buffer);
    const after = this.update((i) => {
      i.received_bytes = end + fresh.length;
    });
    if (after.received_bytes - after.recv_durable >= FLUSH_BYTES) {
      await this.flush();
    } else {
      const delay = WORKING_STATES.includes(agentState(after)) ? FLUSH_WORKING_MS : FLUSH_IDLE_MS;
      await this.deadlines.set("flush", Date.now() + delay, true);
    }
  }

  /**
   * Write the buffered bytes to R2 as one segment, then ack the new durable offset; a pending base is
   * committed once durable and caught up. Single-flight: two flushes of the same rows write one key
   * twice, and the slower, shorter put could land last, losing acked bytes.
   */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing.catch(() => undefined);
    const p = this.flushOnce();
    this.flushing = p;
    try {
      await p;
    } finally {
      if (this.flushing === p) this.flushing = null;
    }
  }

  private async flushOnce(): Promise<void> {
    const info = this.load();
    const base = info.recv_base;
    const rows = this.sql
      .exec<{ offset: number; data: ArrayBuffer }>("SELECT offset, data FROM seg_buffer WHERE base = ? ORDER BY offset", base)
      .toArray();
    if (!rows.length) return;
    const start = rows[0]!.offset;
    const last = rows[rows.length - 1]!.offset;
    const bytes = concatBytes(rows.map((r) => new Uint8Array(r.data)));
    const key = `sessions/${info.agent}/b${base}/${start}`;
    await this.hook("flush:beforePut");
    await this.env.BUCKET.put(key, bytes.slice().buffer);
    // State may have moved on during the put: apply only what this flush made durable.
    const now = this.load();
    if (base !== now.base_gen && base !== now.recv_base) {
      // The stream was dropped (or superseded) during the put: nothing will ever read this object.
      this.sql.exec("DELETE FROM seg_buffer WHERE base = ?", base);
      this.trashSegments([key]);
    } else {
      this.sql.exec("INSERT OR REPLACE INTO segments (base, offset, len, key) VALUES (?, ?, ?, ?)", base, start, bytes.length, key);
      this.sql.exec("DELETE FROM seg_buffer WHERE base = ? AND offset <= ?", base, last);
    }
    const after = this.update((i) => {
      if (i.recv_base !== base) return; // a newer stream started meanwhile; this one is superseded
      i.recv_durable = Math.max(i.recv_durable, start + bytes.length);
      i.durable_ms = Date.now();
      if (i.base_gen === base) {
        i.durable_bytes = i.recv_durable;
      } else if (streamCommittable(i)) {
        i.base_gen = base;
        i.durable_bytes = i.recv_durable;
        i.session = i.recv_session;
      }
    });
    if (this.sql.exec("SELECT 1 FROM seg_buffer WHERE base = ?", after.recv_base).toArray().length) {
      await this.deadlines.set("flush", Date.now() + FLUSH_WORKING_MS, true);
    } else {
      await this.deadlines.clear("flush");
    }
    const ws = this.socket();
    if (ws && after.recv_base === base && after.recv_session) {
      this.send(ws, { type: "segment_ack", session: after.recv_session, durable_bytes: after.recv_durable });
    }
  }

  /** Durable transcript bytes of the committed base (admin and tests). */
  async transcript(): Promise<string> {
    const info = this.load();
    const rows = this.sql
      .exec<{ key: string }>("SELECT key FROM segments WHERE base = ? AND offset < ? ORDER BY offset", info.base_gen, info.durable_bytes)
      .toArray();
    const parts: Uint8Array[] = [];
    for (const r of rows) {
      const obj = await this.env.BUCKET.get(r.key);
      if (obj) parts.push(new Uint8Array(await obj.arrayBuffer()));
    }
    return new TextDecoder().decode(concatBytes(parts));
  }

  /**
   * Entries (1-based JSONL lines of the committed base) after `since`, streamed segment by segment:
   * never more than `limit` entries or about 256 KiB.
   */
  /**
   * Entries after `since` (1-based), at most `limit` and `TRANSCRIPT_MAX_BYTES`. `notBefore`: only entries
   * whose `timestamp` is at or after it (an entry with none is skipped), counted all the same.
   */
  async readTranscript(since = 0, limit = TRANSCRIPT_DEFAULT_LIMIT, base?: number, notBefore?: number): Promise<TranscriptPage> {
    const info = this.load();
    // A cursor from another base would skip or repeat entries: start the new base from the top.
    const reset = base !== undefined && base !== info.base_gen && since > 0;
    if (reset) since = 0;
    const page = (lines: string[], next_seq: number, more: boolean): TranscriptPage =>
      ({ lines, next_seq, more, base: info.base_gen, ...(reset ? { reset } : {}) });
    const max = Math.max(1, Math.min(limit, TRANSCRIPT_MAX_LIMIT));
    const rows = this.sql
      .exec<{ key: string }>("SELECT key FROM segments WHERE base = ? AND offset < ? ORDER BY offset", info.base_gen, info.durable_bytes)
      .toArray();
    const decoder = new TextDecoder();
    const lines: string[] = [];
    let carry = "";
    let n = 0;
    let bytes = 0;
    const take = (line: string): boolean => {
      if (!line) return false;
      n += 1;
      if (n <= since || !entryWithin(line, notBefore)) return false;
      lines.push(line);
      bytes += line.length;
      return lines.length >= max || bytes >= TRANSCRIPT_MAX_BYTES;
    };
    for (const r of rows) {
      const obj = await this.env.BUCKET.get(r.key);
      if (!obj) continue;
      const parts = (carry + decoder.decode(new Uint8Array(await obj.arrayBuffer()), { stream: true })).split("\n");
      carry = parts.pop() ?? "";
      for (const p of parts) if (take(p)) return page(lines, n, true);
    }
    take(carry + decoder.decode());
    // Past what it skipped too (entries outside the window), never back before `since`.
    return page(lines, Math.max(n, since), false);
  }

  // --- events ---------------------------------------------------------------------------------------

  private async onEvents(ws: WebSocket, att: Attachment, seq: number, events: AgentEvent[]): Promise<void> {
    if (!this.current(att)) return;
    if (this.inOrder(seq) === "duplicate") {
      this.send(ws, { type: "ack", up_to: this.rel.lastIn(CHAN)! });
      return;
    }
    for (const ev of events) {
      // Rule 1 after every await: a brain condemned mid-batch applies nothing more, unacked.
      if (!this.current(ws.deserializeAttachment() as Attachment)) return;
      await this.applyEvent(ev, att.epoch);
      await this.hook("event:afterApply");
    }
    if (!this.current(ws.deserializeAttachment() as Attachment)) return;
    this.rel.markProcessed(CHAN, seq);
    this.send(ws, { type: "ack", up_to: seq });
  }

  private async applyEvent(ev: AgentEvent, sessionEpoch: number): Promise<void> {
    const before = this.load();
    // A cheap guard against a runner stamping another epoch than its session's.
    if (ev.agent !== before.agent || ev.epoch !== sessionEpoch) return;
    // Recorded as seen only after its side effects, each safe to repeat, succeeded: a throw leaves the batch unacked.
    if (this.sql.exec("SELECT 1 FROM events WHERE seq = ?", ev.seq).toArray().length) return;
    // Its trace row first, in this step, before the state it changes: a batch resent after a throw
    // below applies the event again, and `src` (the runner's own stamp) records it once.
    const traced = traceOf(ev);
    if (traced) this.traceEmit(traced, ev.ts_ms, ev.turn, `${ev.epoch}.${ev.seq}.${ev.ts_ms}.${ev.type}`);
    const completed = ev.type === "turn_completed" && !!ev.turn && ev.turn === before.current_turn;
    // A compact turn is the platform's own (docs/agents/compaction/): its client hears nothing of it.
    const compactTurn = completed && this.queue.kindOf(ev.turn!) === "compact";
    // A turn's trailing `idle` may arrive while the next turn runs: an event stamped with another turn changes no state.
    const stale = !!ev.turn && ev.turn !== before.current_turn;
    const info = this.update((i) => {
      switch (ev.type) {
        case "turn_started":
          if (!stale) i.activity = "working";
          break;
        case "state_changed":
          if (!stale) i.activity = ev.state;
          break;
        case "rate_limited":
          i.activity = "quota_parked";
          break;
        case "capabilities":
          i.capabilities = ev.capabilities;
          break;
        case "turn_completed":
          if (completed) {
            this.queue.complete(ev.turn!);
            i.current_turn = null;
            i.activity = "idle";
            i.exit_restarts = 0;
          }
          break;
      }
    });
    // Idle compaction is armed (or cleared) in the step that ends the turn; at its time it runs only if the
    // agent is still idle (`idleCompact`).
    const compacting = completed ? this.compactDeadline(info, compactTurn, ev.type === "turn_completed" ? ev.context_tokens : undefined) : null;
    // Its client's events, in this step (`emit`); each id repeats with a resent batch.
    if (ev.type === "assistant_text" && !stale && before.current_turn) {
      this.kvPut("turn_text", { turn: before.current_turn, text: clip(ev.text, EVENT_TEXT_MAX) });
    } else if (completed && !compactTurn) {
      this.emit(info, `${info.agent}/turn/${ev.turn!}`, { type: "agent.turn_completed", agent: info.agent, turn: ev.turn!, text: this.turnText(ev.turn!) });
    } else if (ev.type === "error" && !(ev.turn && this.queue.kindOf(ev.turn) === "compact")) {
      this.emit(info, `${info.agent}/error/${ev.epoch}.${ev.seq}.${ev.ts_ms}`, {
        type: "agent.error", agent: info.agent, code: ev.error.code, message: clip(ev.error.message, 2048),
      });
    }
    // The emptied mirror goes before any later `run_turn` (one may start while this awaits): a requeued
    // message must not be shown again from the runner's old cache.
    if (completed) this.pushCache();
    if (ev.type === "rate_limited") {
      console.log(`agent ${info.agent}: quota parked${ev.retry_after_ms !== undefined ? ` for ${ev.retry_after_ms} ms` : ""}`);
    } else if (ev.type === "inbox_delivered") {
      if (this.queue.confirm(ev.message)) this.pushCache();
    } else if (ev.type === "escalation") {
      // A runner that can't check approvals (a previous release's, or one whose AgentDO didn't say
      // `rule_approvals`) denied the call as pending approval (a tool rule in `ask` mode): held for the
      // operator as a plain question, whose answer comes as the next turn. Its approval can't let the
      // call through (that runner asks again): `approvalCheck` is what can.
      this.recordAsk(info, ev.call, ev.epoch, `Allow ${visible(ev.tool)}? (request ${visible(ev.call)})\n${describeArgs(ev.input ?? null)}`);
    }
    await compacting;
    await this.syncActivity();
    if (completed) {
      // An ephemeral agent whose turn ended with nothing waiting is done (docs/agents/#lifetimes).
      const now = this.load();
      const liveChildren = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM children WHERE ended = 0").one().n;
      if (ephemeralDone({
        ephemeral: !!now.ephemeral, ended: !!now.ended, current: now.current_turn !== null, queued: this.queue.hasQueued(), openAsks: this.calls.openAsks(), liveChildren,
      })) {
        await this.endAgent({ by: now.agent, reason: "done", kill: false, destroy_sandbox: true });
      } else if (now.ended) {
        // A graceful end waited for this turn.
        await this.endBrain();
      }
      await this.pump();
    }
    this.sql.exec("INSERT OR IGNORE INTO events (seq, body) VALUES (?, ?)", ev.seq, JSON.stringify(ev));
    this.sql.exec("DELETE FROM events WHERE seq < ?", ev.seq - 500);
  }

  // ---------------------------------------------------------------------------------------------
  // Turns, inbox, interrupt, caches
  // ---------------------------------------------------------------------------------------------

  /** Queue a turn, once per `requestId`. */
  async enqueueTurn(input: TurnInput & StoredFiles, requestId?: string, tainted = false, external = true): Promise<string> {
    const info = this.load(); // an agent never created (a subscriber id naming nobody) is refused
    const prior = requestId ? this.queue.turnFor(requestId) : undefined;
    if (prior) return prior;
    this.refuseEnded(info, "turns");
    // A brain started only to compact didn't wake the sandbox: real work does, alongside (best effort, as at a start).
    const wakeSandbox = !!info.hands && input.kind !== "compact" && this.onlyCompaction(info);
    const turn = this.queue.enqueue(input, requestId);
    if (tainted) this.kvPut("read_tainted", true);
    if (external) this.inputArrived();
    await this.pump();
    await this.wake();
    if (wakeSandbox) {
      await this.sandboxStub(info.hands!.sandbox).wake().catch((e: unknown) => console.warn(`agent ${info.agent}: waking ${info.hands!.sandbox} for a turn failed`, e));
    }
    return turn;
  }

  /** Send the next queued turn when the runner is connected and no turn is running. */
  private async pump(): Promise<void> {
    const at = this.load();
    // Not while a restart is pending (verification/tla/agent-brain `PUMP_GUARD`): the restart condemns this
    // brain after awaits on FleetDO, and a turn sent meanwhile would be cut. Queued turns run on the next
    // brain, or on this one if the restart is refused (`intentFailed` pumps once it clears the intent).
    if (!this.socket() || at.current_turn || at.intent?.reason === "restart") return;
    const next = this.queue.claimNext();
    if (!next) return;
    const compact = next.input.kind === "compact";
    // Dropped, not sent: for a runner that can't compact (no `compact` in its hello), which would read it as a
    // prompt; with a turn queued behind it, which it would only delay; or stale (its brain took long to come, so the
    // prompt cache it was for has likely gone, and the next turn would wait for a cold compaction).
    if (compact && (!at.runner_compact || this.queue.hasQueued() || Date.now() - next.created_ms > COMPACT_STALE_MS)) {
      this.queue.dropClaimed(next.turn);
      return this.pump();
    }
    const info = this.update((i) => {
      i.current_turn = next.turn;
      i.activity = "working";
    });
    const { turn, recovers } = next;
    const continued = recovers ? this.queue.startOf(recovers) : undefined;
    let epoch: number | null = null;
    if (info.hands && !compact) {
      try {
        epoch = (await this.sandboxStub(info.hands.sandbox).info()).epoch;
      } catch (e) {
        console.warn(`agent ${info.agent}: reading the sandbox epoch at turn start failed`, e);
      }
    }
    // A compact turn carries no prompt to put a note in: the next turn says it.
    const due = !!info.hands && !compact && moveNoteDue({ epoch, told: info.told_sandbox_epoch, continued, movedMs: info.hands_moved_ms });
    const note = due ? await this.movedNote(info) : null;
    await this.hook("pump:beforeSend");
    // Re-checked: a new runner process may have recovered this turn meanwhile (its work would run twice).
    if (this.load().current_turn !== turn) return;
    if (epoch !== null) {
      const e = epoch;
      // Only forward: a move notice sent during the awaits above told the brain of a newer epoch.
      this.update((i) => {
        i.told_sandbox_epoch = Math.max(i.told_sandbox_epoch ?? e, e);
      });
      this.queue.recordHandsEpoch(turn, e);
    }
    const stored: TurnInput & StoredFiles = note ? { ...next.input, text: `${note}\n\n${next.input.text}` } : next.input;
    const input = this.wireInput(stored);
    this.pushReliable((seq) => ({ type: "run_turn", seq, turn, input }));
    await this.syncActivity();
  }

  // --- idle compaction (docs/agents/compaction/) -------------------------------------------------

  /**
   * At a turn's end: arm `compact` for `idle.after_s` from now if the launch asks for idle compaction and the
   * context (`context_tokens`, which the runner reports) reached `idle.min_tokens`; otherwise clear it. A compact
   * turn's own end clears it, so a compaction never schedules another.
   */
  private compactDeadline(info: AgentInfo, compactTurn: boolean, context: number | undefined): Promise<void> {
    const idle = info.launch?.compaction?.idle;
    const min = idle?.min_tokens ?? COMPACTION.min_tokens.default;
    if (!idle || compactTurn || info.ended) return this.deadlines.clear("compact");
    // A turn that made no model request (an API error, an interrupt before the first response) reports no
    // context: the context is as the turn before left it, and so is its deadline.
    if (context === undefined) return Promise.resolve();
    if (context < min) return this.deadlines.clear("compact");
    return this.deadlines.set("compact", Date.now() + (idle.after_s ?? COMPACTION.after_s.default) * 1000);
  }

  /** `compact` is due: an agent still idle since the turn that armed it is compacted, as a turn of its own. */
  private async idleCompact(): Promise<void> {
    if (!this.exists()) return;
    const info = this.load();
    // Only for a runner that can (its last hello said `compact`); `pump` checks again at send.
    // Not after an operator's stop either: nothing would run it, and it would hold up a `when: "idle"` restart.
    // Nor for an errored agent: its start would fail again, and tell its client of work it never asked for.
    if (info.ended || quietSinceStop(info) || agentState(info) === "errored" || !info.launch?.compaction?.idle || !info.runner_compact || info.current_turn || this.queue.hasQueued()) return;
    // Its give-up, armed before the turn is queued: lost in between, it finds nothing to give up.
    await this.deadlines.set("compact_wait", Date.now() + COMPACT_STALE_MS + 1000);
    await this.enqueueTurn({ kind: "compact", text: "" }, undefined, false, false);
  }

  /**
   * `compact_wait` is due: a compaction still waiting for a brain `COMPACT_STALE_MS` after it was queued (no brain
   * host had room, or none came up) is given up, with its `wake` start when nothing else waits, so it never keeps
   * a brain host wanted for long (`pump` would drop it by then anyway). It only ever drops: a compaction is queued
   * by `compact` alone, which a turn's end arms.
   */
  private async compactWait(): Promise<void> {
    if (!this.exists()) return;
    let info = this.load();
    if (!info.current_turn && this.queue.queuedKinds().includes("compact")) {
      let dropped = 0;
      let waited = false;
      info = this.update((i) => {
        dropped = this.queue.dropQueuedCompact(Date.now() - COMPACT_STALE_MS);
        // Only a start that was for work (`wake`, or its `retry`): an operator's, a restart's or a drain's stands.
        if (dropped === 0 || this.hasWork(i) || (i.intent?.reason !== "wake" && i.intent?.reason !== "retry") || i.brain) return;
        waited = true;
        Object.assign(i, NO_INTENT);
      });
      // Early (an alarm may fire early): it looks again.
      if (dropped === 0) await this.deadlines.set("compact_wait", Date.now() + COMPACT_RECHECK_MS);
      else if (waited) {
        await this.deadlines.clear("intent");
        await this.brainWaitEnded(info);
      }
    }
  }

  // --- timers (docs/agents/capabilities/timers/) -------------------------------------------------

  /**
   * Set (or replace) a timer: its row and its deadline in one synchronous step, so a timer that is
   * stored is always armed. A new name past `TIMERS_MAX` is refused.
   */
  private async setTimer(t: Timer, id: string): Promise<Timer> {
    const info = this.load();
    this.refuseEnded(info, "timers");
    const row = this.timerStore.set(t, id);
    if (row === "full") throw new NestError(ErrorCodes.FORBIDDEN, `at most ${TIMERS_MAX} timers: cancel one first (timer_list)`, 409);
    if (row === "repeating") throw new NestError(ErrorCodes.FORBIDDEN, `at most ${TIMERS_REPEATING_MAX} repeating timers: cancel one first (timer_list)`, 409);
    const armed = this.deadlines.set(`${TIMER_DEADLINE}${t.name}`, t.at_ms);
    this.traceEmit({ type: "timer_set", name: t.name, at_ms: t.at_ms, note: t.note, ...(t.every_ms !== undefined ? { every_ms: t.every_ms } : {}) });
    await armed;
    return t;
  }

  /** Cancel a timer (the agent's own, or its owner's route); whether there was one. */
  private async cancelTimer(name: string, by: string): Promise<boolean> {
    const gone = this.timerStore.delete(name);
    const cleared = this.deadlines.clear(`${TIMER_DEADLINE}${name}`);
    if (gone) this.traceEmit({ type: "timer_cancelled", name, by });
    await cleared;
    return gone;
  }

  /** Its timers, soonest first (`GET /v1/agents/<id>/timers`). */
  async timers(): Promise<Timer[]> {
    this.load();
    return this.timerStore.list();
  }

  /** The owner cancels one (`DELETE /v1/agents/<id>/timers/<name>`): 404 when there is none. */
  async cancelTimerFor(name: string, by: string): Promise<void> {
    this.load();
    if (!(await this.cancelTimer(name, by))) throw new NestError(ErrorCodes.NOT_FOUND, `no timer ${name}`, 404);
  }

  /**
   * Arm every timer that has no deadline (a release without the handler dropped it): late, never lost. First,
   * repeats a release without them left behind (a rollback) are forgotten, in one synchronous step. Nothing that
   * release leaves says what the agent did with the name afterwards (set it again, cancelled it), so none is
   * restored: one whose timer that release fired as a one-shot (its input `timer/<id>` is in the inbox) is told to
   * the agent instead, once, so it can set it again.
   */
  private async rearmTimers(): Promise<void> {
    const live = this.exists() && !this.load().ended;
    for (const r of this.timerStore.orphanedRepeats()) {
      if (live && this.queue.messageFor(`timer/${r.id}`) !== undefined) this.timerStore.stopRepeat(r);
      else this.timerStore.forgetRepeat(r.name, r.id);
    }
    // Told from the alarm (never from here, which may run inside the constructor's blockConcurrencyWhile, where
    // waiting on another object could deadlock), armed in the same step as the notices were queued.
    if (this.timerStore.notices().length && !this.deadlines.has("timer_notices")) await this.deadlines.set("timer_notices", Date.now());
    for (const t of this.timerStore.list()) {
      const key = `${TIMER_DEADLINE}${t.name}` as const;
      if (!this.deadlines.has(key)) await this.deadlines.set(key, t.at_ms);
    }
  }

  /** Tell the agent of each repeat a rollback ended (`rearmTimers`), once each: posted, then forgotten. */
  private async timerNotices(): Promise<void> {
    for (const n of this.timerStore.notices()) {
      // Read each time: the agent may end during an earlier notice's delivery.
      const live = this.exists() && !this.load().ended;
      // A platform note, not input: it doesn't lift an operator's stop (it waits for real input then), as a
      // system note doesn't. Once, by its request id.
      const rid = `timer/${n.id}/stopped`;
      if (live && !this.queue.messageFor(rid)) {
        await this.deliver(TIMER_SENDER, `timer "${n.name}" stopped repeating (every ${everyText(n.every_ms)}) during a platform rollback, after firing once: set it again with every_s if you still want it.`,
          false, rid, false, false);
      }
      this.timerStore.noticeDone(n.id);
    }
  }

  /** An end drops every timer: nobody would hear it. */
  private async dropTimers(): Promise<void> {
    for (const name of this.timerStore.names()) {
      this.timerStore.delete(name);
      await this.deadlines.clear(`${TIMER_DEADLINE}${name}`);
    }
  }

  /**
   * A timer's deadline came: its input goes to the agent as an inbox message does (mid-turn, into the
   * running turn; otherwise a turn of its own, which wakes a brain), keyed by the timer's id (and, for a
   * repeating one, this firing's time) so a retried alarm posts it once. Only then is a one-shot timer's row
   * deleted, or a repeating one moved to its next firing and armed for it, in one synchronous step. One
   * cancelled or ended is dropped; one set again for later (its row's time ahead) is armed for that time.
   */
  private async timerFired(name: string): Promise<void> {
    if (!this.exists()) return;
    const row = this.timerStore.get(name);
    if (!row) return;
    if (row.at_ms > Date.now()) {
      await this.deadlines.set(`${TIMER_DEADLINE}${name}`, row.at_ms);
      return;
    }
    const info = this.load();
    if (info.ended) {
      this.timerStore.delete(name, row.id);
      return;
    }
    const every = row.every_ms;
    const firing = every === undefined ? `timer/${row.id}` : `timer/${row.id}/${row.at_ms}`;
    // A repeating timer with an earlier firing not yet taken in (a queued turn no brain could run: no capacity,
    // a failing start; or a message pushed into a running turn and never confirmed) isn't posted again: it moves
    // on, so an outage costs one turn, not one per interval. This firing's own post (an alarm retried after it)
    // isn't one: it goes again, deduplicated by its request id, and its trace and event are emitted.
    const waiting = every !== undefined && this.queue.pendingFiring(`timer/${row.id}/`, firing);
    // While an operator's stop holds, a repeating timer moves on without waking the agent: the stop holds
    // whatever its timers say (a one-shot timer still wakes it, once, as any input does).
    const stopped = every !== undefined && quietSinceStop(info);
    // A firing already posted (an alarm retried after its post) completes as posted, whatever came since.
    const skip = (waiting || stopped) && !this.queue.messageFor(firing);
    if (!skip) await this.postInbox(TIMER_SENDER, timerFiredText(name, row.note, Date.now(), every), false, firing);
    // Re-read: only this timer moves on or goes (one set again or cancelled during the post is left as it is).
    let next: number | undefined;
    if (every === undefined) {
      if (!this.timerStore.delete(name, row.id)) return;
    } else {
      next = nextFiring(row.at_ms, every, Date.now());
      if (!this.timerStore.advance(name, row.id, row.at_ms, next)) return;
    }
    const armed = next !== undefined ? this.deadlines.set(`${TIMER_DEADLINE}${name}`, next) : null;
    const after = this.load();
    if (!skip) {
      this.traceEmit({ type: "timer_fired", name, note: row.note, ...(next !== undefined ? { next_ms: next } : {}) });
      this.emit(after, `${after.agent}/${firing}`, { type: "agent.timer_fired", agent: after.agent, timer: name, note: row.note, ...(next !== undefined ? { next_ms: next } : {}) });
    }
    await armed;
  }

  async turns(): Promise<{ turn: string; status: TurnStatus; input: TurnInput }[]> {
    // The stored input without its files' refs (the text a client posted is what it sees).
    return this.queue.list().map((t) => ({ ...t, input: { kind: t.input.kind, text: t.input.text } }));
  }

  /**
   * Mid-turn: pushed to the runner and its hook cache (unconfirmed, it comes back as a turn:
   * `TurnQueue.complete`); between turns, the next turn. Once per `requestId`.
   */
  /**
   * A message from outside the agent: the API's (whose route names the sender), a spawner's task, a fired
   * timer. Input, whatever it says it is from. An ended agent refuses it (404).
   */
  async postInbox(from: string, text: string, interrupt = false, requestId?: string, tainted = false): Promise<string> {
    return this.postInboxFiles(from, text, interrupt, requestId, tainted, []);
  }

  /**
   * `postInbox` with files (`fil_` ids, at most `MAX_INBOX_FILES`), each one its client uploaded (`in`) and not
   * expired; anything else is refused (400). A method of its own: a Worker reaching an AgentDO still on the
   * previous release gets a retryable 503, never a message whose files were silently dropped.
   */
  async postInboxFiles(from: string, text: string, interrupt: boolean, requestId: string | undefined, tainted: boolean, files: string[]): Promise<string> {
    const prior = requestId ? this.queue.messageFor(requestId) : undefined;
    if (prior) return prior;
    this.refuseEnded(this.load(), "messages");
    return this.deliver(from, text, interrupt, requestId, tainted, true, this.inboxFiles(files));
  }

  /** The platform's own note about the agent's work (a sandbox move, a task's exit): not input, and dropped once it has ended. */
  private async systemNote(text: string): Promise<void> {
    if (this.load().ended) return;
    await this.deliver(SYSTEM_SENDER, text, false, undefined, false, false);
  }

  private async deliver(
    from: string, text: string, interrupt: boolean, requestId: string | undefined, tainted: boolean, external: boolean, files: FileRef[] = [],
  ): Promise<string> {
    const info = this.load();
    // Stored with its files' refs (`file_refs`, never sent): their lines and signed URLs are made each time it is sent.
    const message: InboxMessage & StoredFiles = { id: newId("msg_"), from, text, interrupt, ts_ms: Date.now(), ...(files.length ? { file_refs: files } : {}) };
    // Another agent's text reaches the model inline: when it may be tainted, so is the session.
    if (tainted) this.kvPut("read_tainted", true);
    if (external) this.inputArrived();
    if (info.current_turn) {
      const compacting = !!info.hands && this.queue.kindOf(info.current_turn) === "compact";
      this.queue.mirror(message, info.current_turn, requestId);
      const wire = this.wireMessage(message);
      this.pushReliable((seq) => ({ type: "inbox", seq, message: wire }));
      this.pushCache();
      // It comes back as a turn when the compaction ends: its sandbox, not woken for the compaction, wakes now.
      if (compacting) await this.sandboxStub(info.hands!.sandbox).wake().catch((e: unknown) => console.warn(`agent ${info.agent}: waking ${info.hands!.sandbox} for a message failed`, e));
    } else {
      this.queue.recordAsTurn(message, requestId);
      const input = { kind: "inbox" as const, text: inboxTurnText(message), ...(files.length ? { file_refs: files } : {}) };
      await this.enqueueTurn(input, requestId && `inbox/${requestId}`, false, external);
    }
    return message.id;
  }

  async interrupt(): Promise<void> {
    const turn = this.load().current_turn;
    this.pushReliable((seq) => ({ type: "interrupt", seq, ...(turn ? { turn } : {}) }));
  }

  /**
   * The operator's rules (`PUT /v1/agents/<id>/rules`): they replace what its sources give, and stay
   * until cleared (`clearRules`); its capabilities' changes don't reach it meanwhile.
   */
  async setRules(rules: ToolRule[]): Promise<void> {
    this.update((i) => {
      i.rules = rules;
      i.rules_set = true;
    });
    this.pushCache({ rulesChanged: true });
    // The catalog stops telling it of changes it no longer reads.
    await this.deadlines.set("rules", Date.now(), true);
  }

  /**
   * Clear the operator's rules (`DELETE /v1/agents/<id>/rules`): its rules come from its sources again,
   * read now. A record from before rule sources gets its template's as a spawn would now, after the deny
   * and ask rules it holds (kept as its own: they may be a spawner's narrowing). Its `rules` change when
   * the read lands (`refreshRules`).
   */
  async clearRules(): Promise<{ rule_sources: RuleSource[] }> {
    const info = this.load();
    if (info.ended) throw new NestError(ErrorCodes.INVALID_MESSAGE, "the agent has ended", 409);
    let sources = info.rule_sources;
    if (!sources) {
      const ns = info.client ? (await this.clientStub(info.client).scope()).name : null;
      const fromTemplate = await this.catalogStub().ruleSources(info.template, ns);
      const own = info.rules.filter((r) => r.decision !== "allow");
      sources = [...(own.length ? [{ rules: own }] : []), ...fromTemplate];
    }
    // One step from here: a source another call set meanwhile stays.
    const done = this.update((i) => {
      delete i.rules_set;
      i.rule_sources ??= sources;
    });
    // The rules it holds are the operator's, not derived: the next read replaces them.
    this.sql.exec("DELETE FROM kv WHERE key = 'rules_derived'");
    await this.deadlines.set("rules", Date.now(), true);
    return { rule_sources: done.rule_sources! };
  }

  /**
   * CatalogDO: a capability it reads rules from changed or went (docs/control-plane/durable-objects/catalog/#live-rules).
   * Answered once the read is armed (durable), so a nudge it took is never lost; `unknown_agent` once its
   * record is pruned, which ends the catalog's watch.
   */
  async rulesChanged(): Promise<void> {
    this.load();
    await this.deadlines.set("rules", Date.now(), true);
  }

  /** The capabilities whose rules it reads now: none once it has ended, while the operator's rules stand, or without sources. */
  private liveRuleNames(info: AgentInfo): string[] {
    return info.ended || info.rules_set || !info.rule_sources ? [] : liveCapabilities(info.rule_sources);
  }

  private catalogStub() {
    return this.env.CATALOG.get(this.env.CATALOG.idFromName("catalog"));
  }

  /**
   * The `rules` deadline: set the catalog's watch to the capabilities it reads, read their rules as they
   * are now in the same call, and, if its rules come out different, store them and push them with
   * `rulesChanged` in one step (so a rule approval checked against the old ones gets `conflict`). Every
   * guard is read again after the await; a change meanwhile reads again.
   */
  private async refreshRules(): Promise<void> {
    if (!this.exists()) return;
    const info = this.load();
    const names = this.liveRuleNames(info);
    const want = JSON.stringify(names);
    const read = names.length || (this.kvGet<string>("rules_watched") ?? "[]") !== want
      ? await this.catalogStub().watchRules(info.agent, names)
      : { rules: {}, unreadable: [] };
    if (!this.exists()) return;
    const cur = this.load();
    if (JSON.stringify(this.liveRuleNames(cur)) !== want) {
      await this.deadlines.set("rules", Date.now(), true);
      return;
    }
    this.kvPut("rules_watched", want);
    if (cur.ended || cur.rules_set || !cur.rule_sources) return;
    const derived = this.kvGet<string>("rules_derived");
    if (derived !== undefined && derived !== JSON.stringify(cur.rules)) {
      // Rules it didn't derive: the previous release's `setRules` (it sets no `rules_set`) after a rollback.
      // They're the operator's, and stand as `setRules` would leave them.
      this.update((i) => {
        i.rules_set = true;
      });
      await this.deadlines.set("rules", Date.now(), true);
      return;
    }
    if (read.unreadable.length) {
      // A row this release can't read (a later release's): the rules it has stay, rather than lose that capability's.
      console.warn(`agent ${cur.agent}: capabilities ${read.unreadable.join(", ")} don't parse; its rules stay as they are`);
      await this.deadlines.set("rules", Date.now() + RULES_UNREADABLE_RETRY_MS, true);
      return;
    }
    const rules = joinRules(cur.rule_sources, read.rules);
    this.kvPut("rules_derived", JSON.stringify(rules));
    if (JSON.stringify(rules) === JSON.stringify(cur.rules)) return;
    this.update((i) => {
      i.rules = rules;
    });
    this.pushCache({ rulesChanged: true });
  }

  private currentCache(info: AgentInfo): AgentCache {
    return { version: info.cache_version, rules: info.rules, inbox: this.queue.mirrored().map((m) => this.wireMessage(m, info)), max_stop_continuations: 5 };
  }

  /**
   * Replace the runner's hook caches (rules + inbox mirror); the version only ever grows. `rulesChanged`:
   * this cache carries rules that differ from the last one's, so it becomes `rules_version` in the same
   * step, and a rule's check against an older cache is refused (`approvalCheck`). Every path that changes
   * the rules a cache carries must say so here.
   */
  private pushCache(opts: { rulesChanged?: boolean } = {}): void {
    const info = this.update((i) => {
      i.cache_version += 1;
      if (opts.rulesChanged) i.rules_version = i.cache_version;
    });
    const cache = this.currentCache(info);
    this.pushReliable((seq) => ({ type: "cache_update", seq, cache }));
  }

  // ---------------------------------------------------------------------------------------------
  // Taint and remote MCP tool lists
  // ---------------------------------------------------------------------------------------------

  private kvGet<T>(key: string): T | undefined {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray()[0];
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  private kvPut(key: string, value: unknown): void {
    this.sql.exec("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }

  /** The session's taint as far as it is tracked (`sessionTaint`). */
  private tainted(info: AgentInfo): boolean {
    return sessionTaint({ hands: !!info.hands, builtin_tools: info.launch.builtin_tools, read_tainted: this.kvGet<boolean>("read_tainted") ?? false });
  }

  /**
   * Its mcp capabilities' tools (each server's cached `tools/list`, filtered by the allowlist). A server
   * that can't be listed contributes nothing this time. An untrusted server's descriptions and schemas
   * are its text in the model's context, so handing them out taints the session.
   */
  private async mcpToolDefs(info: AgentInfo): Promise<ToolDef[]> {
    const lists = await Promise.all((info.mcp ?? []).map(async (g) => ({ g, listed: await this.mcp.list(g, true).catch(() => null) })));
    const out: ToolDef[] = [];
    for (const { g, listed } of lists) {
      const defs = listed ? mcpToolDefs(g, listed, [...PLATFORM_TOOL_NAMES, ...BROKERED_TOOL_NAMES]) : [];
      if (defs.length && !g.trusted) this.kvPut("read_tainted", true);
      out.push(...defs);
    }
    return out;
  }

  /**
   * A connector's notice (docs/agents/capabilities/mcp/#list_changed): the tool list of a server this
   * agent's brain was handed changed (`changed`), or a probe (`!changed`) asking whether it still wants
   * notices. Answers whether it does: it has a brain and that server is still in its spec. Synchronous
   * (the connector awaits this from its alarm): it records the change and tells the runner, which has
   * Claude Code list again; it never calls the connector back.
   */
  async mcpToolsChanged(server: Pick<McpGrant, "url" | "auth" | "client">, changed: boolean): Promise<boolean> {
    if (!this.exists()) return false;
    const info = this.load();
    if (!info.brain || !(info.mcp ?? []).some((g) => sameConnector(g, server))) return false;
    if (changed) {
      this.kvPut("mcp_changed_ms", Date.now());
      const ws = this.socket();
      if (ws) this.sendToolsChanged(ws);
    }
    return true;
  }

  /** Whether the current brain listed its tools before the last change it was told of (or should have been). */
  private toolsOwed(info: AgentInfo): boolean {
    const listed = this.kvGet<ToolsListed>("tools_listed");
    if (!listed || listed.epoch !== info.agent_epoch) return false; // this brain hasn't listed yet: its first list is current
    return (this.kvGet<number>("mcp_changed_ms") ?? 0) >= listed.ms;
  }

  /** `tools_changed`, to a runner that said it acts on it (an older one lists again at its next start). */
  private sendToolsChanged(ws: WebSocket): void {
    if ((ws.deserializeAttachment() as Attachment).tools_changed) this.send(ws, { type: "tools_changed" });
  }

  // ---------------------------------------------------------------------------------------------
  // Platform tool relay
  // ---------------------------------------------------------------------------------------------

  /**
   * Marked processed only once the call ran (or waits for an ask), so one cut short by an eviction is
   * run again; its writes carry the key `<agent>/<epoch>/<call>`, so a re-run repeats no side effect.
   */
  private async onToolCall(ws: WebSocket, att: Attachment, call: Extract<RunnerToAgent, { type: "tool_call" }>): Promise<void> {
    const verdict = this.admitCallMessage(ws, att, call.seq);
    if (!verdict) return;
    const prior = this.calls.call(call.call);
    const epoch = prior?.epoch ?? att.epoch;
    const resend = () => {
      const outcome = prior?.outcome;
      if (outcome) this.pushReliable((seq) => ({ type: "tool_result", seq, call: call.call, outcome }));
    };
    if (verdict === "duplicate") {
      this.send(ws, { type: "ack", up_to: this.rel.lastIn(CHAN)! });
      resend();
      return;
    }
    if (prior?.outcome) {
      resend();
    } else if (prior?.status !== "waiting") {
      if (!prior) this.calls.begin(epoch, call.call, call.name);
      else this.calls.redispatch(epoch, call.call);
      let result: DispatchResult;
      try {
        result = await this.dispatch(epoch, call.call, call.name, call.arguments, undefined, att.epoch);
      } catch (e) {
        const ne = asNestError(e);
        if (!ne) console.error(`AgentDO: tool ${call.name} failed`, e);
        result = { status: "error", error: ne ? ne.body() : errorBody(ErrorCodes.INTERNAL, `${call.name} failed`, true) };
      }
      if (result === "wait") this.calls.wait(epoch, call.call);
      else this.finishCall(epoch, call.call, result);
    }
    this.rel.markProcessed(CHAN, call.seq);
    this.send(ws, { type: "ack", up_to: call.seq });
  }

  /** The runner gave up on a call (its outcome unknown to the model): `CallLedger.cancel`; no `tool_result`. */
  private onCancelCall(ws: WebSocket, att: Attachment, m: Extract<RunnerToAgent, { type: "cancel_call" }>): void {
    const verdict = this.admitCallMessage(ws, att, m.seq);
    if (!verdict) return;
    if (verdict === "process") {
      const outcome: ToolOutcome = { status: "error", error: errorBody(ErrorCodes.OUTCOME_UNKNOWN, `cancelled by the runner: ${m.reason}`) };
      const prior = this.calls.call(m.call);
      this.calls.cancel(prior?.epoch ?? att.epoch, m.call, outcome, prior);
      this.rel.markProcessed(CHAN, m.seq);
    }
    this.send(ws, { type: "ack", up_to: this.rel.lastIn(CHAN)! });
  }

  /** A call message's admission: null for a stale (told) or non-current session; a gap throws. */
  private admitCallMessage(ws: WebSocket, att: Attachment, seq: number): "process" | "duplicate" | null {
    if (att.stale) {
      this.send(ws, { type: "error", error: errorBody(ErrorCodes.STALE_EPOCH, "stale epoch") });
      return null;
    }
    if (!this.current(att)) return null;
    return this.inOrder(seq);
  }

  /** A reliable runner message's place in order: new or a duplicate; a gap throws (the runner resends). */
  private inOrder(seq: number): "process" | "duplicate" {
    const verdict = this.rel.classify(CHAN, seq);
    if (verdict === "gap") {
      throw new NestError(ErrorCodes.INVALID_MESSAGE, `message ${seq} out of order; expected ${this.rel.lastIn(CHAN)! + 1}`, 400, true);
    }
    return verdict;
  }

  /** Whether the result was sent: a call that already has its outcome (finished, or cancelled by the runner), or has no row, keeps what it has and nothing is sent. */
  private finishCall(epoch: number, call: string, outcome: ToolOutcome): boolean {
    if (!this.calls.finish(epoch, call, outcome)) return false;
    this.pushReliable((seq) => ({ type: "tool_result", seq, call, outcome }));
    return true;
  }

  /**
   * `sandboxEpoch`: a guest CLI call's sandbox epoch, verified by FleetDO's lease check, which fences
   * it instead of the agent epoch (a brain start mid-call must not fail it).
   */
  private async dispatch(epoch: number, call: string, name: string, args: unknown, sandboxEpoch?: number, fence: number = epoch): Promise<DispatchResult> {
    const guest = sandboxEpoch !== undefined;
    const info = this.load();
    const def = toolDef(name);
    if (!def) {
      // A brokered action's own tool, when its spec grants that action; else a remote MCP tool.
      const action = actionOfTool(name);
      if (action && (info.brokered ?? []).some((g) => g.action === action)) return await this.brokeredTool(info, epoch, call, action, args, guest, fence);
      return await this.mcpTool(info, epoch, call, name, args, guest, fence);
    }
    // Checked again here (docs/agents/tools/#grants): the list the brain holds may predate a grant's expiry.
    if (!this.offeredNow(info).includes(name)) {
      throw new NestError(ErrorCodes.FORBIDDEN, `${name} is not granted to this agent`, 403);
    }
    // Spawning and ending need a brain: nothing inside a sandbox may ask for them.
    if (guest && (LIFECYCLE_TOOLS.includes(name) || TIMER_TOOLS.includes(name))) throw new NestError(ErrorCodes.FORBIDDEN, `${name} isn't callable from a sandbox`, 403);
    const a = validateArgs(def.input_schema, args);
    const text = (t: string): ToolOutcome => ({ status: "ok", content: [{ type: "text", text: t }] });
    // A guest call is keyed by the sandbox lease it was relayed under.
    const key = guest ? `${info.agent}/s${sandboxEpoch}/${call}` : `${info.agent}/${epoch}/${call}`;
    // A newer start or a condemn may land during any await: no write goes out for a brain that isn't current.
    const live = async () => {
      await this.hook("dispatch:beforeWrite");
      if (!guest) this.assertEpoch(fence);
    };

    switch (name) {
      case "read_transcript": {
        const target = String(a.agent);
        if (!AGENT_ID.test(target)) throw new NestError(ErrorCodes.INVALID_MESSAGE, `${target} is not an agent id`);
        const since = typeof a.since_seq === "number" ? Math.max(0, a.since_seq) : 0;
        const asked = typeof a.limit === "number" ? a.limit : TRANSCRIPT_DEFAULT_LIMIT;
        const base = typeof a.base === "number" ? a.base : undefined;
        // Its own and those it owns: no limits. Any other only through a grant, within the grant's limits.
        const limits = target === info.agent ? {} : await this.transcriptAuthority(info, target);
        const ages = [
          ...(typeof a.since_ms === "number" ? [a.since_ms] : []),
          ...(limits.max_age_ms !== undefined ? [Date.now() - limits.max_age_ms] : []),
        ];
        const notBefore = ages.length ? Math.max(...ages) : undefined;
        const limit = limits.max_entries !== undefined ? Math.min(asked, limits.max_entries) : asked;
        let page: TranscriptPage;
        if (target === info.agent) {
          page = await this.readTranscript(since, limit, base, notBefore);
        } else {
          const stub = this.env.AGENT.get(this.env.AGENT.idFromName(target));
          page = await stub.readTranscript(since, limit, base, notBefore);
          // The window again here: a target of the previous release ignores it.
          if (notBefore !== undefined) page = { ...page, lines: page.lines.filter((l) => entryWithin(l, notBefore)) };
          // Another agent's transcript (its taint unknown here): this session is tainted from now on.
          this.kvPut("read_tainted", true);
        }
        return {
          status: "ok",
          content: [
            { type: "text", text: page.lines.join("\n") },
            { type: "json", value: { entries: page.lines.length, next_seq: page.next_seq, more: page.more, base: page.base, ...(page.reset ? { reset: true } : {}) } },
          ],
        };
      }
      case "list":
        return await this.listTool(info, a);
      case "expose_port": {
        if (!info.hands) throw new NestError(ErrorCodes.NOT_BOUND, "agent has no sandbox", 409);
        if (a.share === true) {
          // A public link bypasses Cloudflare Access: agents can't mint one; an operator can.
          throw new NestError(ErrorCodes.FORBIDDEN, "public share links need operator approval; ask the user to share the port", 403);
        }
        await live();
        const r = await this.sandboxStub(info.hands.sandbox).exposePort(
          Number(a.port), false, a.host_header === "preserve" ? "preserve" : "localhost");
        return { status: "ok", content: [{ type: "text", text: r.url }, { type: "json", value: r }] };
      }
      case "agent_spawn":
        return await this.spawnTool(info, a, key, live);
      case "agent_stop": {
        const target = String(a.agent);
        if (!/^agt_[a-z0-9]+$/.test(target)) throw new NestError(ErrorCodes.INVALID_MESSAGE, `${target} is not an agent id`);
        const reason = typeof a.reason === "string" ? a.reason : undefined;
        if (target === info.agent) return await this.exitTool(info, a.destroy_sandbox === true, reason, live);
        // Ownership is transitive (the grant on an agent covers what it owns): the target's owner chain must reach the caller.
        if (!ownsVia(info.agent, await this.ownerChain(target))) throw new NestError(ErrorCodes.FORBIDDEN, `${target} isn't an agent you own`, 403);
        await live();
        const r = await this.agentStub(target).end({ by: info.agent, reason: "stopped", kill: true, destroy_sandbox: a.destroy_sandbox === true, ...(reason ? { note: reason } : {}) });
        return text(r.status === "already_stopped" ? `${target} had already ended (${r.ended.reason}).` : `${target} stopped${a.destroy_sandbox === true ? "; its sandbox is destroyed once its brain is gone, unless another agent is attached" : ""}.`);
      }
      case "exit":
        return await this.exitTool(info, a.destroy_sandbox === true, typeof a.reason === "string" ? a.reason : undefined, live);
      case "brokered":
        return await this.brokeredTool(info, epoch, call, String(a.action), a.args, guest, fence);
      case "egress_policy":
        return await this.egressTool(info, epoch, call, a, guest, fence, live);
      case "timer_set": {
        const p = TimerSetArgs.safeParse(a);
        if (!p.success) throw new NestError(ErrorCodes.INVALID_MESSAGE, p.error.issues.map((i) => i.message).join("; "));
        const due = timerDue(p.data, Date.now());
        if (!due.ok) throw new NestError(ErrorCodes.INVALID_MESSAGE, due.error);
        await live();
        const t = await this.setTimer({ name: p.data.name, at_ms: due.at_ms, note: p.data.note ?? "", set_ms: Date.now(), ...(due.every_ms !== undefined ? { every_ms: due.every_ms } : {}) }, key);
        const repeats = t.every_ms !== undefined ? `, then every ${everyText(t.every_ms)} until you cancel it (timer_cancel)` : "";
        return { status: "ok", content: [
          { type: "text", text: `Timer ${t.name} fires at ${new Date(t.at_ms).toISOString()} (in ${Math.round((t.at_ms - Date.now()) / 1000)} s)${repeats}, as an inbox message. End your turn to wait for it; an inbox message may wake you first.` },
          { type: "json", value: t },
        ] };
      }
      case "timer_cancel": {
        const n = TimerName.safeParse(a.name);
        if (!n.success) throw new NestError(ErrorCodes.INVALID_MESSAGE, n.error.issues[0]!.message);
        await live();
        const gone = await this.cancelTimer(n.data, info.agent);
        return text(gone ? `Timer ${n.data} cancelled.` : `No timer ${n.data}.`);
      }
      case "timer_list": {
        const timers = this.timerStore.list();
        return { status: "ok", content: [
          { type: "text", text: timers.length ? timers.map((t) => `${t.name}: ${new Date(t.at_ms).toISOString()}${t.every_ms !== undefined ? `, then every ${everyText(t.every_ms)}` : ""}${t.note ? ` (${t.note})` : ""}`).join("\n") : "No timers." },
          { type: "json", value: { timers } },
        ] };
      }
      default:
        throw new NestError(ErrorCodes.NOT_IMPLEMENTED, `${name} is not implemented yet`, 501);
    }
  }

  /**
   * A remote tool (`<capability>_<tool>`) of one of its mcp capabilities, through the proxy
   * (docs/agents/capabilities/mcp/): only for a capability in its spec and a tool on its allowlist,
   * never from a sandbox. An untrusted server's answer taints the session.
   */
  private async mcpTool(info: AgentInfo, epoch: number, call: string, name: string, args: unknown, guest: boolean, fence: number): Promise<ToolOutcome> {
    const target = mcpTarget(info.mcp ?? [], name);
    if (!target) throw new NestError(ErrorCodes.UNKNOWN_TOOL, `unknown tool ${name}`);
    if (target === "forbidden") throw new NestError(ErrorCodes.FORBIDDEN, `${name} is not on its capability's allowlist`, 403);
    if (guest) throw new NestError(ErrorCodes.FORBIDDEN, "remote MCP tools aren't callable from a sandbox", 403);
    if (typeof args !== "object" || args === null || Array.isArray(args)) throw new NestError(ErrorCodes.INVALID_MESSAGE, "arguments must be an object");
    const key = `${info.agent}/${epoch}/${call}`;
    if (!this.mcp.forwarded(key)
      && needsApproval(target.grant, target.tool, await this.mcp.listed(target.grant, target.tool), this.tainted(this.load()))) {
      const held = await this.sinkGate(info, epoch, call, key, { name, tool: `${NEST_TOOL_PREFIX}${name}`, what: `${name} to ${new URL(target.grant.url).host}`, args }, fence);
      if (held) return held;
    }
    const r = await this.mcp.call(target.grant, target.tool, args as Record<string, unknown>, {
      agent: info.agent, epoch, key,
      live: async () => {
        await this.hook("dispatch:beforeWrite");
        this.assertEpoch(fence);
      },
      tainted: () => this.tainted(this.load()),
    });
    if (r.from_server && !target.grant.trusted) this.kvPut("read_tainted", true);
    return r.outcome;
  }

  /**
   * The sink gate (lib/sinks.ts) for a call `gated` holds: an unexpired approval of exactly this call
   * lets it through (spent on `key`, before the call's own awaits: a call fenced before it leaves
   * wastes its approval); otherwise the operator is asked and the call answers `pending`.
   */
  private async sinkGate(info: AgentInfo, epoch: number, call: string, key: string, s: SinkCall, fence: number): Promise<ToolOutcome | null> {
    const digest = await argsDigest(s.args);
    if (this.calls.takeApproval(s.name, digest, key, Date.now()) !== undefined) return null;
    return await this.askApproval(info, epoch, call, s, digest, fence);
  }

  /**
   * A sink call from a tainted session (docs/agents/tools/#taint-and-sinks): it isn't sent; the operator
   * is asked, once per exact call, and the decision comes as a turn. An approval lets one call with the
   * same sink and arguments through within `APPROVAL_TTL_MS`.
   */
  private async askApproval(info: AgentInfo, epoch: number, call: string, s: SinkCall, digest: string, fence: number): Promise<ToolOutcome> {
    const pending = this.calls.pendingApproval(s.name, digest);
    let ask = pending?.ask;
    if (!ask) {
      const question = `Approve ${visible(s.what)} from a tainted session? (options: approve | deny)\n${describeArgs(s.args)}`;
      this.assertEpoch(fence);
      ask = this.recordAsk(info, call, epoch, question, { name: s.name, digest, tool: s.tool, input: canonicalJson(s.args ?? null) });
    }
    return {
      status: "pending", ask,
      message: `Not sent: ${s.tool} from a tainted session needs the operator's approval (${ask}). End your turn; the decision arrives as your next input.`,
    };
  }

  /**
   * `approval_check`: a call a tool rule in `ask` mode holds, its `PreToolUse` hook waiting on this answer.
   * An approval of exactly this call (the Claude Code tool and its input's canonical digest) is spent on
   * it, and the runner lets it through; otherwise it is held as an ask (the one already open for this
   * call, if any), and the decision comes as a turn. One approval lets one call through: it is spent here,
   * durably, before the runner allows anything, on a key unique to this check. Only the current runner
   * process at the current epoch is answered, and only for rules as current as the agent's
   * (`rules_version`: a rule changed since, say to `deny`, wins), checked in the same synchronous step as
   * the spend.
   */
  private async approvalCheck(ws: WebSocket, m: Extract<RunnerToAgent, { type: "approval_check" }>): Promise<ApprovalOutcome> {
    const digest = await argsDigest(m.input ?? null);
    await this.hook("approvalCheck:afterDigest");
    // From here on, synchronous: the guard, the spend and the ask are one step.
    const att = ws.deserializeAttachment() as Attachment;
    if (!this.exists() || !this.current(att)) {
      return { status: "error", error: errorBody(ErrorCodes.STALE_EPOCH, "not the current runner process or epoch") };
    }
    if (m.cache_version < (this.load().rules_version ?? 0)) {
      return { status: "error", error: errorBody(ErrorCodes.CONFLICT, "the agent's tool rules changed since this call was checked against them") };
    }
    const held = this.calls.checkRule(m.tool, digest, `rule/${att.epoch}/${m.request}`, Date.now());
    if (held) {
      if (held.status === "approved") console.log(`agent ${this.load().agent}: ${m.tool} call ${m.call} runs on approval ${held.ask}`);
      return held;
    }
    const question = `Allow ${visible(m.tool)}? (request ${visible(m.call)}; options: approve | deny)\n${describeArgs(m.input ?? null)}`;
    const ask = this.recordAsk(this.load(), m.call, att.epoch, question, { name: m.tool, digest, tool: m.tool, kind: "rule", input: canonicalJson(m.input ?? null) });
    return { status: "pending", ask };
  }

  // Brokered actions and egress widening (docs/agents/tools/#taint-and-sinks)
  // ---------------------------------------------------------------------------------------------

  // ---------------------------------------------------------------------------------------------
  // Sandbox files (docs/control-plane/durable-objects/agent/#sandbox-files)
  // ---------------------------------------------------------------------------------------------

  /** Signs blob URLs for files, valid `FILE_URL_TTL_MS` from now. */
  private signer(): (key: string) => string {
    const exp = Date.now() + FILE_URL_TTL_MS;
    return (key) => signBlobUrlSync(this.env.HOST_TOKEN_SECRET, this.env.PUBLIC_BASE_URL, key, exp);
  }

  /**
   * A stored message as its runner gets it, decided when it is sent: a line per file in its text, and, for a
   * runner whose hello had `files`, the files with URLs signed now. Its `file_refs` stay here.
   */
  private wireMessage(m: InboxMessage & StoredFiles, info = this.load()): InboxMessage {
    const { file_refs, files: _sent, ...rest } = m;
    const refs = file_refs ?? [];
    if (!refs.length) return rest;
    const on = info.runner_files === true;
    const sign = this.signer();
    return { ...rest, text: withFileLines(rest.text, refs, on), ...(on ? { files: refs.map((f) => delivery(f, info.agent, sign)) } : {}) };
  }

  /** A stored turn input as its runner gets it (as `wireMessage`). */
  private wireInput(input: TurnInput & StoredFiles): TurnInput {
    const { file_refs, files: _sent, ...rest } = input;
    const refs = file_refs ?? [];
    if (!refs.length) return rest;
    const info = this.load();
    const on = info.runner_files === true;
    const sign = this.signer();
    return { ...rest, text: withFileLines(rest.text, refs, on), ...(on ? { files: refs.map((f) => delivery(f, info.agent, sign)) } : {}) };
  }

  /** A reliable message being sent again, its files' URLs signed now (the first send's may have expired). */
  private resigned(m: AgentToRunner, agent: string): AgentToRunner {
    const sign = this.signer();
    const fresh = <T extends { files?: { id: string; url: string }[] }>(x: T): T =>
      x.files?.length ? { ...x, files: x.files.map((f) => ({ ...f, url: sign(fileKey(agent, f.id)) })) } : x;
    switch (m.type) {
      case "inbox":
        return { ...m, message: fresh(m.message) };
      case "run_turn":
        return { ...m, input: fresh(m.input) };
      case "cache_update":
        return { ...m, cache: { ...m.cache, inbox: m.cache.inbox.map(fresh) } };
      default:
        return m;
    }
  }

  /** An inbox post's files: each an `in` file of this agent, readable now; anything else refused (400). */
  private inboxFiles(ids: string[]): FileRef[] {
    if (ids.length > MAX_INBOX_FILES) throw new NestError(ErrorCodes.INVALID_MESSAGE, `a message carries at most ${MAX_INBOX_FILES} files`);
    if (new Set(ids).size !== ids.length) throw new NestError(ErrorCodes.INVALID_MESSAGE, "a file is named twice");
    return ids.map((id) => {
      const f = FILE_ID.test(id) ? this.files.readable(id) : undefined;
      if (!f || f.direction !== "in") {
        throw new NestError(ErrorCodes.INVALID_MESSAGE, `${id} isn't a file uploaded to this agent (POST /v1/agents/<id>/files), or it has expired`);
      }
      return pickRef(f);
    });
  }

  /** Arm the `files` deadline for the next row due (keeping an earlier one); its synchronous part writes it in the caller's step. */
  private armFiles(): void {
    const next = this.files.nextDue();
    if (next === null) return;
    this.deadlines.set("files", next, true).catch((e: unknown) => console.error(`agent ${this.load().agent}: arming files failed`, e));
  }

  /**
   * The `files` deadline: rows past retention, reservations never committed, stale upload buffers, and every
   * file once the agent's end is done, go. Each row is marked `deleting` (gone to readers) before its object's
   * delete, and is removed only once R2 took it; a failed delete is tried again.
   */
  private async sweepFiles(): Promise<void> {
    if (!this.exists()) return;
    const now = Date.now();
    this.files.markDue(now, !!this.load().ended?.done_ms);
    this.files.dropStale(now);
    const rows = this.files.deleting();
    if (rows.length) {
      await this.env.BUCKET.delete(rows.map((r) => r.r2_key));
      this.files.forget(rows.map((r) => r.id));
    }
    const next = this.files.nextDue();
    if (next !== null) await this.deadlines.set("files", Math.max(next, now));
  }

  /**
   * One `file_upload` chunk (docs/interfaces/control-host/session/#sandbox-files). Chunks are buffered in
   * `file_parts` in one synchronous step each; the last is checked (size, sha256) and put to R2 once. A call
   * that already produced a file answers it again; one being put is waited for (single-flight). The answer, or
   * null for a chunk that needs none.
   */
  private async fileUpload(ws: WebSocket, m: Extract<RunnerToAgent, { type: "file_upload" }>): Promise<FileUploadOutcome | null> {
    // An upload restarted from 0 is a new attempt; after a refusal, the rest of that attempt's chunks get no answer.
    if (m.offset === 0) this.refusedUploads.delete(m.call);
    else if (this.refusedUploads.has(m.call)) return null;
    const refuse = (code: string, message: string): FileUploadOutcome => {
      this.files.drop(m.call);
      if (this.refusedUploads.size >= 1000) this.refusedUploads.clear();
      this.refusedUploads.add(m.call);
      return { status: "error", error: errorBody(code, message) };
    };
    // Not `refuse`: a stale process's chunk touches nothing of the current one's (which may use the same call).
    if (!this.current(ws.deserializeAttachment() as Attachment)) return { status: "error", error: errorBody(ErrorCodes.STALE_EPOCH, "not the current runner process or epoch") };
    const flight = this.publishing.get(m.call);
    if (flight) return m.last ? flight : null;
    const dedup = `call:${m.call}`;
    const prior = this.files.byDedup(dedup);
    if (prior?.state === "ready") return m.last ? { status: "ok", file: pickRef(prior) } : null;
    // A reservation no put is in flight for (this object restarted mid-put) or a file going: the call starts afresh.
    if (prior) this.files.release(prior.id);
    if (m.size > MAX_FILE_BYTES) return refuse(ErrorCodes.TOO_LARGE, `file is ${m.size} bytes, over the ${MAX_FILE_BYTES}-byte limit`);
    if (!/^[0-9a-f]{64}$/.test(m.sha256)) return refuse(ErrorCodes.INVALID_MESSAGE, "sha256 must be 64 lowercase hex digits");
    let data: Uint8Array;
    try {
      data = b64ToBytes(m.data_b64);
    } catch {
      return refuse(ErrorCodes.INVALID_MESSAGE, "data_b64 isn't base64");
    }
    if (data.length > MAX_FILE_CHUNK_BYTES) return refuse(ErrorCodes.INVALID_MESSAGE, `a chunk carries at most ${MAX_FILE_CHUNK_BYTES} bytes`);
    if (m.offset === 0) {
      this.files.begin({ call: m.call, name: displayName(m.name), size: m.size, ...(mediaType(m.media_type) ? { media_type: mediaType(m.media_type) } : {}), sha256: m.sha256 });
      this.armFiles();
    } else {
      const u = this.files.upload(m.call);
      if (!u) return refuse(ErrorCodes.INVALID_MESSAGE, `no upload of ${m.call} is in progress: start again from offset 0`);
      if (u.next !== m.offset) return refuse(ErrorCodes.INVALID_MESSAGE, `expected offset ${u.next}, got ${m.offset}: start again from offset 0`);
      if (u.size !== m.size || u.sha256 !== m.sha256) return refuse(ErrorCodes.INVALID_MESSAGE, "size or sha256 differs from the upload's first chunk");
    }
    const end = m.offset + data.length;
    if (end > m.size) return refuse(ErrorCodes.INVALID_MESSAGE, `${end} bytes for a ${m.size}-byte file`);
    this.files.append(m.call, m.offset, data);
    if (!m.last) return null;
    if (end !== m.size) return refuse(ErrorCodes.INVALID_MESSAGE, `the last chunk ends at ${end}, but the file is ${m.size} bytes`);
    const u = this.files.upload(m.call)!;
    const bytes = this.files.bytes(m.call);
    if (sha256Hex(bytes) !== m.sha256) return refuse(ErrorCodes.INVALID_MESSAGE, "sha256 doesn't match the bytes");
    // One step: the reservation (with its sweep armed), and the buffer gone; then the one put.
    const agent = this.load().agent;
    const id = newId("fil_");
    this.files.reserve({ id, agent, direction: "out", name: u.name, ...(u.media_type ? { media_type: u.media_type } : {}), dedup });
    this.files.drop(m.call);
    this.armFiles();
    const put = this.putFile(agent, id, bytes, u.size, u.sha256, u.media_type);
    this.publishing.set(m.call, put);
    try {
      return await put;
    } finally {
      this.publishing.delete(m.call);
    }
  }

  /** A runner's checked upload into R2, then its row `ready` and its client told (`agent.file_published`). */
  private async putFile(agent: string, id: string, bytes: Uint8Array, size: number, sha256: string, media?: string): Promise<FileUploadOutcome> {
    const key = fileKey(agent, id);
    try {
      await this.hook("fileUpload:beforePut");
      await this.env.BUCKET.put(key, bytes, { sha256, ...(media ? { httpMetadata: { contentType: media } } : {}) });
    } catch (e) {
      console.warn(`agent ${agent}: storing file ${id} failed`, e);
      // The call may upload again; this reservation is swept with whatever reached R2.
      this.files.release(id);
      return { status: "error", error: errorBody(ErrorCodes.INTERNAL, "storing the file failed; upload it again", true) };
    }
    // Re-read after the put: the agent's end may have marked its files to go meanwhile.
    if (!this.files.commit(id, size, sha256)) {
      await this.env.BUCKET.delete(key).catch((e: unknown) => console.warn(`agent ${agent}: deleting file ${id} after its end failed`, e));
      return { status: "error", error: errorBody(ErrorCodes.UNKNOWN_AGENT, "the agent has ended") };
    }
    const file = pickRef(this.files.get(id)!);
    const info = this.load();
    this.emit(info, `${agent}/file/${id}`, { type: "agent.file_published", agent, file });
    return { status: "ok", file };
  }

  /**
   * A client's upload (`POST /v1/agents/<id>/files`), reserved before the Worker puts its bytes in R2: the
   * reservation and its sweep in one step. An `Idempotency-Key` that already produced a file answers it.
   */
  async reserveFile(name: string, media_type: string | undefined, key: string | undefined): Promise<{ id: string; file?: FileRef }> {
    const info = this.load();
    this.refuseEnded(info, "files");
    const dedup = key === undefined ? null : `key:${key}`;
    if (dedup) {
      const prior = this.files.byDedup(dedup);
      if (prior && this.files.readable(prior.id)) return { id: prior.id, file: pickRef(prior) };
      // Expired, or a reservation still in flight (or abandoned): this upload takes the key, the other stays a file of its own.
      if (prior) this.files.release(prior.id);
    }
    const id = newId("fil_");
    this.files.reserve({ id, agent: info.agent, direction: "in", name: displayName(name), ...(mediaType(media_type) ? { media_type: mediaType(media_type) } : {}), dedup });
    this.armFiles();
    return { id };
  }

  /** The reserved upload's bytes are in R2: its file, or null if it is gone meanwhile (the agent ended; the Worker deletes the object). */
  async commitFile(id: string, size: number, sha256: string): Promise<FileRef | null> {
    if (!this.exists() || !this.files.commit(id, size, sha256)) return null;
    return pickRef(this.files.get(id)!);
  }

  /** A file to download: stored, this agent's, not expired; null otherwise. An ended agent answers `unknown_agent`. */
  async fileFor(id: string): Promise<(FileRef & { r2_key: string }) | null> {
    this.refuseEnded(this.load(), "files");
    const f = FILE_ID.test(id) ? this.files.readable(id) : undefined;
    return f ? { ...pickRef(f), r2_key: f.r2_key } : null;
  }

  /** Its files, oldest first. */
  async listFiles(): Promise<ListedFile[]> {
    this.refuseEnded(this.load(), "files");
    return this.files.list();
  }

  private broker() {
    return this.env.BROKER.get(this.env.BROKER.idFromName("broker"));
  }

  /** A request sent for one of its tools, on its live trace (lib/outbound.ts): where, the outcome, sizes, never a query or body. */
  private outbound(r: OutboundRecord): void {
    this.traceEmit(r, Date.now(), this.exists() ? this.load().current_turn : null);
  }

  /** The fetch a brokered action sends with: each request it makes is recorded (`outbound`). */
  private brokeredFetch(action: string): typeof fetch {
    return meteredFetch((m) => this.outbound({ type: "outbound", via: "brokered", name: action, ...m }));
  }

  /**
   * A brokered action, through the pipeline: the grant (an action its spec's capabilities give, for the
   * profile asked for) → the hourly cap → the stored-value scan → the sink gate → the request under the
   * action's natural idempotency key → the journal. Never from a sandbox. A redelivered call key skips
   * the checks it passed already.
   */
  private async brokeredTool(info: AgentInfo, epoch: number, call: string, action: string, args: unknown, guest: boolean, fence: number): Promise<ToolOutcome> {
    if (guest) throw new NestError(ErrorCodes.FORBIDDEN, "brokered actions aren't callable from a sandbox", 403);
    const def = actionDef(action);
    if (!def) throw new NestError(ErrorCodes.INVALID_MESSAGE, `unknown brokered action ${action}`);
    const a = validateArgs(def.input_schema, args);
    const auth = authorize(info.brokered ?? [], action as BrokeredAction, a);
    if (!auth.ok) throw new NestError(ErrorCodes.FORBIDDEN, auth.error, 403);
    const key = `${info.agent}/${epoch}/${call}`;
    const prior = this.journal.get(key);
    if (prior?.outcome) return prior.outcome;
    // Refused before: the same refusal (the journal's detail names stored secrets, which the model isn't told).
    if (prior?.status === "refused") throw secretRefusal("a credential");
    const kd = await keyDigest(key);
    const row: JournalRow = {
      key, action, target: auth.value.target, idem: naturalKey(action as BrokeredAction, a, kd), digest: await argsDigest(a),
      args: JSON.stringify(a), tainted: this.tainted(this.load()),
    };
    if (!prior) {
      const since = Date.now() - 3_600_000;
      if (this.journal.sentSince(action, since) >= auth.value.per_hour) {
        const frees = (this.journal.oldestSince(action, since) ?? Date.now()) + 3_600_000;
        throw new NestError(ErrorCodes.RATE_LIMITED, `${action}: at most ${auth.value.per_hour} an hour for this agent; the next one is free at ${iso(frees)}`, 429, true);
      }
      // A stored secret's exact value (no credential shapes): the journal names which, the model isn't told.
      const names = await this.broker().scanSecrets(stringsOf(a));
      if (names.length) {
        this.journal.refuse(row, names.map((n) => `the value of ${n}`).join(", "));
        throw secretRefusal("a credential nest holds");
      }
      if (gated({ sink: auth.value.sink, when_tainted: auth.value.when_tainted, tainted: this.tainted(this.load()) })) {
        const held = await this.sinkGate(info, epoch, call, key, {
          name: action, tool: `${NEST_TOOL_PREFIX}${def.tool}`, what: `${action} on ${auth.value.target}`, args: a,
        }, fence);
        if (held) return held;
      }
    }
    const live = async () => {
      await this.hook("dispatch:beforeWrite");
      this.assertEpoch(fence);
    };
    return await this.runHttp(a, auth.value, row, kd, !!prior, live);
  }

  private unknownOutcome(row: JournalRow, why: string): ToolOutcome {
    const outcome: ToolOutcome = {
      status: "error", error: errorBody(ErrorCodes.OUTCOME_UNKNOWN, `${why}; it may or may not have taken effect. Check before calling again.`),
    };
    return this.journalSettle(row, "unknown", outcome, why);
  }

  /**
   * Settle a brokered call in its journal. The outcome that stands: this one, or the one the row already
   * had (another delivery of the call settled it first; `journalStep` keeps a settled row).
   */
  private journalSettle(row: JournalRow, status: "done" | "failed" | "unknown", outcome: ToolOutcome, detail: string): ToolOutcome {
    if (this.journal.settle(row, status, outcome, detail)) return outcome;
    return this.journal.get(row.key)?.outcome ?? outcome;
  }

  /**
   * The write-ahead record of an attempt, in the step the request leaves in. Null: recorded, send it.
   * Otherwise the call settled meanwhile (another delivery of it): its outcome, and nothing is sent.
   */
  private journalSend(row: JournalRow): ToolOutcome | null {
    if (this.journal.sending(row)) return null;
    const settled = this.journal.get(row.key);
    if (settled?.outcome) return settled.outcome;
    throw secretRefusal("a credential");
  }

  /**
   * `http.request` through an operator's profile: the base URL, methods and paths it allows, its
   * credential attached here. Redirects aren't followed (the credential never goes elsewhere), and a
   * reflected credential is masked. A lost answer is retried once for an idempotent method (or a
   * profile with an idempotency header). Its answer taints unless the profile is trusted.
   */
  private async runHttp(a: Record<string, unknown>, auth: Authorized, row: JournalRow, kd: string, redelivered: boolean, live: () => Promise<void>): Promise<ToolOutcome> {
    const g = auth.profile;
    // Checked again at each use, as when the capability was written.
    const base = checkBaseUrl(g.base_url, this.env.ALLOW_LOOPBACK_BROKERED === "1");
    if (!base.ok) throw new NestError(ErrorCodes.FORBIDDEN, `profile ${g.profile}: ${base.error}`, 403);
    const method = String(a.method);
    const body = typeof a.body === "string" ? a.body : undefined;
    if (body !== undefined && (method === "GET" || method === "HEAD")) throw new NestError(ErrorCodes.INVALID_MESSAGE, `${method} takes no body`);
    if (body !== undefined && body.length > HTTP_BODY_MAX) throw new NestError(ErrorCodes.INVALID_MESSAGE, `body is over ${HTTP_BODY_MAX} bytes`);
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries((a.query ?? {}) as Record<string, unknown>)) {
      if (!["string", "number", "boolean"].includes(typeof v)) throw new NestError(ErrorCodes.INVALID_MESSAGE, `query.${k} must be a string, number or boolean`);
      query.append(k, String(v));
    }
    const secret = g.auth ? await this.broker().brokeredSecret(g.auth.secret) : null;
    if (g.auth && secret === null) throw new NestError(ErrorCodes.FORBIDDEN, `profile ${g.profile}: no credential is stored (${g.auth.secret})`, 409);
    const retryable = IDEMPOTENT_METHODS.has(method) || g.idempotency_header !== null;
    if (redelivered && !retryable) return this.unknownOutcome(row, `http.request ${g.profile}: an earlier attempt of this call left with no answer`);
    const url = `${g.base_url}${String(a.path)}${query.size ? `?${query}` : ""}`;
    const headers: Record<string, string> = { accept: "*/*", "user-agent": "nest-control-plane" };
    if (body !== undefined) headers["content-type"] = typeof a.content_type === "string" ? a.content_type.slice(0, 128) : "application/json";
    if (g.auth && secret !== null) headers[g.auth.header.toLowerCase()] = g.auth.scheme ? `${g.auth.scheme} ${secret}` : secret;
    if (g.idempotency_header) headers[g.idempotency_header.toLowerCase()] = kd;
    const timeoutMs = num(this.env.BROKERED_TIMEOUT_MS, 30_000);
    const send = this.brokeredFetch("http.request");
    let why = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      await live();
      const settled = this.journalSend(row);
      if (settled) return settled;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        // Metered (the platform's fetch underneath), called as a plain function: as a method of another object it throws in workerd.
        const res = await send(url, { method, headers, ...(body !== undefined ? { body } : {}), redirect: "manual", signal: ctl.signal });
        const answer = await readText(res, HTTP_ANSWER_MAX);
        const text = { text: mask(answer.text, secret), truncated: answer.truncated };
        if (!g.trusted) this.kvPut("read_tainted", true);
        const value = {
          status: res.status, content_type: res.headers.get("content-type") ?? null,
          ...(res.headers.get("location") ? { location: mask(res.headers.get("location")!, secret) } : {}),
          ...(text.truncated ? { truncated: true } : {}),
        };
        const outcome: ToolOutcome = { status: "ok", content: [{ type: "text", text: text.text }, { type: "json", value }] };
        return this.journalSettle(row, "done", outcome, `HTTP ${res.status}`);
      } catch (e) {
        why = ctl.signal.aborted ? `no answer within ${timeoutMs} ms` : `network: ${e instanceof Error ? e.message : String(e)}`;
      } finally {
        clearTimeout(timer);
      }
      if (!retryable) break;
    }
    return this.unknownOutcome(row, `http.request ${g.profile}: ${why}`);
  }

  /**
   * `egress_policy` on its own bound sandbox: read it, widen it (temporary grants, a sink: gated), or
   * narrow it (revoke hosts it was widened to: never gated). SandboxDO's grant machinery applies it.
   */
  private async egressTool(info: AgentInfo, epoch: number, call: string, a: Record<string, unknown>, guest: boolean, fence: number, live: () => Promise<void>): Promise<ToolOutcome> {
    if (!info.hands) throw new NestError(ErrorCodes.NOT_BOUND, "agent has no sandbox", 409);
    if (guest) throw new NestError(ErrorCodes.FORBIDDEN, "egress_policy isn't callable from a sandbox", 403);
    const stub = this.sandboxStub(info.hands.sandbox);
    const allow = (a.allow ?? []) as unknown[];
    const revoke = (a.revoke ?? []) as unknown[];
    if (allow.length && revoke.length) throw new NestError(ErrorCodes.INVALID_MESSAGE, "widen (allow) and narrow (revoke) in separate calls");
    const shown = (p: EgressPolicy, what: string): ToolOutcome => ({
      status: "ok",
      content: [{ type: "text", text: what }, {
        type: "json", value: { version: p.version, allow: p.allow.map((r) => ({ host: r.host, ports: r.ports, layer: r.layer, ...(r.expires_ms ? { expires_ms: r.expires_ms } : {}) })) },
      }],
    });
    if (revoke.length) {
      const hosts = revoke.map((h) => egressHost(h));
      await live();
      return shown(await stub.narrowEgress(hosts), `Revoked ${hosts.join(", ")}.`);
    }
    if (!allow.length) return shown(await stub.policy(), "The effective egress policy.");
    const rules = allow.map(egressRule);
    const ttl = typeof a.ttl_s === "number" ? a.ttl_s : EGRESS_DEFAULT_TTL_S;
    const request = { allow: rules, ttl_s: ttl };
    const key = `${info.agent}/${epoch}/${call}`;
    // Widening is a sink, `approve` when tainted (the template default; docs/agents/tools/#taint-and-sinks).
    if (gated({ sink: true, when_tainted: "approve", tainted: this.tainted(this.load()) })) {
      const held = await this.sinkGate(info, epoch, call, key, {
        name: "egress_policy", tool: `${NEST_TOOL_PREFIX}egress_policy`,
        what: `egress_policy widening ${info.hands.sandbox}'s egress to ${rules.map((r) => r.host).join(", ")} for ${ttl} s`, args: request,
      }, fence);
      if (held) return held;
    }
    await live();
    const p = await stub.widenEgress(key, rules, ttl * 1000);
    return shown(p, `Allowed ${rules.map((r) => r.host).join(", ")} for ${ttl} s.`);
  }

  /** The operator's view of its brokered actions, newest first (`GET /v1/agents/:agent/brokered`). */
  async brokeredJournal(limit = 100, before?: number): Promise<JournalEntry[]> {
    return this.journal.list(limit, before);
  }

  /**
   * Hold a question for the operator (an approval, or a call a tool rule in `ask` mode denied): listed by
   * `openAsks` (`GET /v1/agents/:agent/asks`) until `answerAsk`, whose decision comes as a turn. A re-run
   * for the same call holds the same ask. Synchronous: the ask (and its approval) is recorded in one step.
   */
  private recordAsk(
    info: AgentInfo, call: string, epoch: number, question: string,
    approval?: { name: string; digest: string; tool: string; kind?: ApprovalKind; input?: string },
  ): string {
    const prior = this.calls.askOf(call, epoch);
    if (prior) return prior.ask;
    const ask = newId("ask_");
    this.calls.recordAsk({ ask, call, epoch, question, status: "async", deadline: 0 });
    if (approval) this.calls.requestApproval(ask, approval.name, approval.digest, approval.tool, approval.kind ?? "sink", approval.input);
    this.traceEmit({ type: "ask", ask, question: field(question) }, Date.now(), info.current_turn);
    this.emit(info, `${info.agent}/ask/${ask}`, {
      type: "agent.ask", agent: info.agent, ask, question, ...(approval ? { approval: { name: approval.name, tool: approval.tool } } : {}),
    });
    console.log(`agent ${info.agent}: ${ask} waits for the operator: ${clip(question, 300)}`);
    return ask;
  }

  /**
   * Questions waiting for the operator, oldest first (`GET /v1/agents/:agent/asks`): all of them, or the first
   * `limit` (`GET /v1/asks` asks for one more than it shows, to know there are more, and for no `input`).
   */
  async openAsks(limit?: number, o?: { input?: boolean }): Promise<OpenAsk[]> {
    this.load(); // an unknown agent is a 404
    return this.calls.open(limit, o);
  }

  /** The kept inputs of those of `asks` still open, by ask (`GET /v1/asks?include=input`, within its page's budget). */
  async askInputs(asks: string[]): Promise<Record<string, unknown>> {
    this.load();
    return Object.fromEntries(this.calls.inputs(asks.slice(0, ASK_INPUTS_MAX)));
  }

  /**
   * A `nest` CLI command from this agent's sandbox, mapped onto the platform tools. `epoch` is the
   * sandbox's: FleetDO relays only from the host holding that lease (`holds()`), which is the fence.
   */
  async guestCli(sandbox: string, epoch: number, command: CliCommand): Promise<CliResult> {
    const info = this.load();
    if (!info.hands || info.hands.sandbox !== sandbox) {
      return { status: "error", error: errorBody(ErrorCodes.NOT_BOUND, `${info.agent} is not bound to ${sandbox}`) };
    }
    const call = newId("cal_cli-");
    const key = info.agent_epoch;
    const run = async (name: string, args: Record<string, unknown>): Promise<CliResult> => {
      const r = await this.dispatch(key, call, name, args, epoch);
      if (r === "wait") return { status: "error", error: errorBody(ErrorCodes.INTERNAL, "unexpected wait", true) };
      if (r.status === "error") return { status: "error", error: r.error };
      return { status: "ok", data: r.status === "ok" ? (r.content.find((c) => c.type === "json") as { value?: unknown } | undefined)?.value ?? null : null };
    };
    try {
      switch (command.command) {
        // `notify`, `emit` and `ask` left with their tools: only a guest of the previous release sends them.
        case "notify":
        case "emit":
        case "ask":
          return { status: "error", error: errorBody(ErrorCodes.UNKNOWN_TOOL, `nest ${command.command} is no longer supported`) };
        case "expose":
          if (command.port < 1) return { status: "error", error: errorBody(ErrorCodes.INVALID_MESSAGE, "port must be 1-65535") };
          if (!command.exposed) {
            await this.sandboxStub(sandbox).unexposePort(command.port);
            return { status: "ok", data: { port: command.port, exposed: false } };
          }
          return await run("expose_port", { port: command.port });
        case "whoami":
          return { status: "error", error: errorBody(ErrorCodes.INVALID_MESSAGE, "whoami is answered by the guest agent") };
      }
    } catch (e) {
      const ne = asNestError(e);
      return { status: "error", error: ne ? ne.body() : errorBody(ErrorCodes.INTERNAL, "nest CLI command failed", true) };
    }
  }

  /** A background hands task exited (fenced by FleetDO's `holds()`): surfaced mid-turn. */
  async onTaskExited(sandbox: string, _epoch: number, task: TaskInfo): Promise<void> {
    if (!this.exists()) return;
    const info = this.load();
    if (!info.hands || info.hands.sandbox !== sandbox) return;
    const how = task.status === "exited" ? `exited with code ${task.exit_code ?? "?"}` : task.status.replace("_", " ");
    const what = task.description ? `${task.task_id} (${task.description})` : task.task_id;
    if (info.current_turn) await this.systemNote(`Background task ${what} ${how}.`);
  }

  /**
   * Answer an open ask (`askRoute`): an approval's decision, or an answer, comes as the agent's next
   * turn. A `sync` ask the previous release's `ask` tool left still completes its call while its brain waits.
   */
  async answerAsk(ask: string, answer: string): Promise<"sync" | "async" | "already_answered"> {
    const row = this.calls.ask(ask);
    if (!row) throw new NestError(ErrorCodes.INVALID_MESSAGE, "unknown ask", 404);
    const route = askRoute(row.status, this.isCurrent(this.load(), row.epoch));
    if (route === "already_answered") return route;
    this.calls.answer(ask, answer);
    this.traceEmit({ type: "ask_answered", ask }, Date.now(), this.load().current_turn);
    const approval = this.calls.approvalOf(ask);
    if (approval) {
      const ok = approves(answer);
      this.calls.decide(ask, ok, approvalExpiry(approval.kind, Date.now(), APPROVAL_TTL_MS));
      // Rows written before `tool` was kept are remote MCP tools'.
      const tool = approval.tool ?? `${NEST_TOOL_PREFIX}${approval.name}`;
      const within = approval.kind === "rule" ? "" : `, within ${APPROVAL_TTL_MS / 60_000} minutes`;
      await this.enqueueTurn({
        kind: "ask_answer",
        text: ok
          ? `Approved (${ask}): call ${tool} again with exactly the same arguments. The approval is for that one call${within}.`
          : `Denied (${ask}): ${tool} with those arguments wasn't sent and won't be. The operator answered: ${answer}`,
      });
      return "async";
    }
    if (row.status === "sync") {
      // Its result if its brain still waits, else ended unsent (the answer becomes a turn).
      const outcome: ToolOutcome = { status: "ok", content: [{ type: "text", text: answer }] };
      // Not sent (its call is gone, or already has an outcome): the answer isn't lost, it comes as a turn.
      const sent = route === "result" ? this.finishCall(row.epoch, row.call, outcome) : (this.calls.finish(row.epoch, row.call, outcome), false);
      await this.deadlines.clear(`${ASK_DEADLINE}${ask}`);
      if (sent) return "sync";
    }
    await this.enqueueTurn({ kind: "ask_answer", text: `Answer to your question ${ask}: ${answer}` });
    return "async";
  }

  // ---------------------------------------------------------------------------------------------

  override async alarm(): Promise<void> {
    const handlers: Record<AgentDeadline, () => Promise<void>> = {
      flush: () => this.flush(),
      seg_trash: () => this.emptySegTrash(),
      starting: () => this.unresponsiveBrain("starting"),
      no_session: () => this.unresponsiveBrain("no_session"),
      activity: () => this.syncActivity(),
      wake: () => this.wake(),
      // Counted by the crash-loop guard (a no-op once the inline wake started one).
      wake_after_exit: () => this.wake(true),
      condemned: () => this.escalate(),
      intent: async () => {
        try {
          await this.runIntent(true);
        } catch (e) {
          // `intentFailed` armed any retry.
          console.warn(`agent ${this.load().agent}: running the start intent failed`, e);
        }
      },
      prune: async () => {
        this.prune();
        await this.deadlines.set("prune", Date.now() + PRUNE_EVERY_MS);
        // Its capabilities' rules are read again hourly too: a change no nudge reached (one a rolled-back
        // release wrote, which sends none) still arrives.
        if (this.exists() && this.liveRuleNames(this.load()).length) await this.deadlines.set("rules", Date.now(), true);
      },
      end: () => this.finishEnd(),
      reap: () => this.reap(),
      registry: () => this.register(),
      rules: async () => {
        try {
          await this.refreshRules();
        } catch (e) {
          console.warn(`agent ${this.load().agent}: reading its capabilities' rules failed; retrying`, e);
          await this.deadlines.set("rules", Date.now() + RULES_RETRY_MS);
        }
      },
      timer_notices: () => this.timerNotices(),
      client_events: async () => {
        if (await this.outbox.handOff(this.env)) await this.deadlines.set("client_events", Date.now());
      },
      files: () => this.sweepFiles(),
      compact: () => this.idleCompact(),
      compact_wait: () => this.compactWait(),
    };
    // An end's deadlines a rolled-back release dropped (it has no handler for them) come back here: the
    // hourly `prune` keeps the alarm running.
    if (this.exists()) {
      const e = this.load().ended;
      if (e && !e.done_ms && !this.deadlines.has("end")) await this.deadlines.set("end", Date.now());
      if (e?.done_ms && !this.deadlines.has("reap")) await this.deadlines.set("reap", e.ms + AGENT_RECORD_RETENTION_MS);
      // An agent from before the registry (or whose registration failed) registers at its next alarm.
      if (this.kvGet<string>("registry") !== this.registryWanted() && !this.deadlines.has("registry")) await this.deadlines.set("registry", Date.now());
      // A watch a rolled-back release never set or cleared (no handler for `rules`): set at its next alarm.
      const watching = JSON.stringify(this.liveRuleNames(this.load()));
      if ((this.kvGet<string>("rules_watched") ?? "[]") !== watching && !this.deadlines.has("rules")) await this.deadlines.set("rules", Date.now());
      // Timers whose deadline a rolled-back release dropped (no handler for `timer:`): armed again.
      await this.rearmTimers();
      // Dropped segments whose retry a rolled-back release dropped (no handler for `seg_trash`): collected again.
      if (!this.deadlines.has("seg_trash") && this.sql.exec("SELECT 1 FROM seg_trash LIMIT 1").toArray().length) await this.deadlines.set("seg_trash", Date.now());
      // Events whose hand-off a rolled-back release dropped (no handler for `client_events`).
      if (this.outbox.waiting() && !this.deadlines.has("client_events")) await this.deadlines.set("client_events", Date.now());
      // Files whose retention a rolled-back release dropped (no handler for `files`).
      const filesDue = this.files.nextDue();
      if (filesDue !== null && !this.deadlines.has("files")) await this.deadlines.set("files", filesDue);
      // A queued compaction's give-up a rolled-back release dropped (no handler for `compact_wait`): it only drops a stale one.
      if (!this.deadlines.has("compact_wait") && this.queue.queuedKinds().includes("compact")) await this.deadlines.set("compact_wait", Date.now());
    }
    await this.deadlines.runDue(Date.now(), async (key) => {
      if (key.startsWith(ASK_DEADLINE)) return this.askWindowLapsed(key.slice(ASK_DEADLINE.length));
      if (key.startsWith(TIMER_DEADLINE)) return this.timerFired(key.slice(TIMER_DEADLINE.length));
      const run = handlers[key as AgentDeadline] as (() => Promise<void>) | undefined;
      if (run) await run();
      else console.error(`agent ${this.load().agent}: no handler for deadline ${key}; dropped`);
    });
  }

  /** No hello within the start deadline, or no session for `NO_SESSION_MS`: condemned (`unresponsive`). */
  private async unresponsiveBrain(kind: "starting" | "no_session"): Promise<void> {
    const info = this.load();
    const b = info.brain;
    if (b?.phase !== (kind === "starting" ? "starting" : "live") || this.socket()) return;
    console.warn(kind === "starting"
      ? `agent ${info.agent}: no brain connected within ${this.startDeadline(info)} ms of agent_start@${b.epoch}`
      : `agent ${info.agent}: brain ${b.host}@${b.epoch} had no session for ${NO_SESSION_MS} ms`);
    const { patch, wake } = unresponsive(info, b, kind);
    await this.condemn(kind === "starting" ? "no hello before the start deadline" : "no session", b.epoch, patch);
    if (wake) await this.wake(true);
  }

  /** A `sync` ask's window (the previous release's) lapsed: the call answers `pending`, and the answer comes as a turn. */
  private async askWindowLapsed(ask: string): Promise<void> {
    const row = this.calls.ask(ask);
    if (row?.status === "sync") {
      this.calls.toAsync(ask, "sync");
      this.finishCall(row.epoch, row.call, {
        status: "pending",
        ask,
        message: "Question posted. End your turn; the answer arrives as your next input.",
      });
    }
  }

  /** Finished calls, asks, turns and inbox messages older than a week go. */
  private prune(): void {
    const cutoff = Date.now() - RETENTION_MS;
    this.calls.prune(cutoff);
    this.mcp.prune(cutoff);
    this.journal.prune(cutoff);
    this.queue.prune(cutoff, this.load().current_turn);
  }
}

/** Minimal JSON-schema check for platform tool arguments (required, additionalProperties, types, enums, bounds, item types). */
export function validateArgs(schema: unknown, args: unknown): Record<string, unknown> {
  type Prop = { type?: string | string[]; enum?: unknown[]; minimum?: number; maximum?: number; items?: { type?: string } };
  const s = schema as { properties?: Record<string, Prop>; required?: string[]; additionalProperties?: boolean };
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new NestError(ErrorCodes.INVALID_MESSAGE, "arguments must be an object");
  }
  const a = args as Record<string, unknown>;
  for (const k of s.required ?? []) {
    if (!(k in a)) throw new NestError(ErrorCodes.INVALID_MESSAGE, `missing argument ${k}`);
  }
  const typeOk = (t: string | string[] | undefined, v: unknown): boolean =>
    t === undefined ||
    (Array.isArray(t) && t.some((x) => typeOk(x, v))) ||
    (t === "null" && v === null) ||
    (t === "string" && typeof v === "string") ||
    (t === "integer" && Number.isInteger(v)) ||
    (t === "number" && typeof v === "number" && Number.isFinite(v)) ||
    (t === "boolean" && typeof v === "boolean") ||
    (t === "array" && Array.isArray(v)) ||
    (t === "object" && typeof v === "object" && v !== null && !Array.isArray(v));
  for (const [k, v] of Object.entries(a)) {
    const p = s.properties?.[k];
    if (!p) {
      if (s.additionalProperties === false) throw new NestError(ErrorCodes.INVALID_MESSAGE, `unknown argument ${k}`);
      continue;
    }
    if (!typeOk(p.type, v)) throw new NestError(ErrorCodes.INVALID_MESSAGE, `argument ${k} must be ${[p.type].flat().join(" or ")}`);
    if (p.enum && !p.enum.includes(v)) throw new NestError(ErrorCodes.INVALID_MESSAGE, `argument ${k} must be one of ${p.enum.join(", ")}`);
    if (typeof v === "number") {
      if (p.minimum !== undefined && v < p.minimum) throw new NestError(ErrorCodes.INVALID_MESSAGE, `argument ${k} must be >= ${p.minimum}`);
      if (p.maximum !== undefined && v > p.maximum) throw new NestError(ErrorCodes.INVALID_MESSAGE, `argument ${k} must be <= ${p.maximum}`);
    }
    if (Array.isArray(v) && p.items?.type && !v.every((x) => typeOk(p.items!.type, x))) {
      throw new NestError(ErrorCodes.INVALID_MESSAGE, `argument ${k} must be an array of ${p.items.type}`);
    }
  }
  return a;
}

/** A spawn `spawnRefusal` refuses: `at_capacity` (429, retryable) while only its live children are in the way, else `forbidden`. */
function spawnRefused(r: { message: string; full: boolean }): NestError {
  return r.full ? new NestError(ErrorCodes.AT_CAPACITY, `can't spawn: ${r.message}`, 429, true) : new NestError(ErrorCodes.FORBIDDEN, `can't spawn: ${r.message}`, 403);
}

/** The refusal of a call whose arguments hold a stored secret's value: never the value or which secret. */
function secretRefusal(kind: string): NestError {
  return new NestError(ErrorCodes.FORBIDDEN, `Not sent: the arguments contain ${kind}. Remove it and call again.`, 403);
}

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE"]);
const HTTP_BODY_MAX = 1024 * 1024;
/** How much of an http profile's answer reaches the model. */
const HTTP_ANSWER_MAX = 64 * 1024;
const EGRESS_DEFAULT_TTL_S = 3600;
const EGRESS_HOST = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

/** A host an agent may widen its egress to: a DNS name or `*.` and one, lowercase (no IP literals). */
function egressHost(h: unknown): string {
  const v = typeof h === "string" ? h.trim().toLowerCase() : "";
  if (v.length > 253 || !EGRESS_HOST.test(v)) throw new NestError(ErrorCodes.INVALID_MESSAGE, `${String(h)} isn't a host name (a DNS name or *.domain)`);
  return v;
}

function egressRule(r: unknown): { host: string; ports?: number[] } {
  const o = (r && typeof r === "object" ? r : {}) as { host?: unknown; ports?: unknown };
  const host = egressHost(o.host);
  if (o.ports === undefined) return { host };
  if (!Array.isArray(o.ports) || o.ports.length > 8 || !o.ports.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535)) {
    throw new NestError(ErrorCodes.INVALID_MESSAGE, `${host}: ports must be up to 8 integers 1-65535`);
  }
  return { host, ports: [...new Set(o.ports as number[])].sort((x, y) => x - y) };
}

/** A body as text, at most `max` bytes. */
async function readText(res: Response, max: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > max) {
      chunks.push(value.subarray(0, max - n));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    n += value.byteLength;
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(concatBytes(chunks)), truncated };
}

/** A credential the answer reflects, replaced with `*` of its length. */
function mask(v: string, secret: string | null): string {
  return secret ? v.split(secret).join("*".repeat(secret.length)) : v;
}
