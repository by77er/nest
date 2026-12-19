// Control plane <-> host wire types. Mirrors crates/nest-protocol/src/control.rs.
// Spec: docs/interfaces/control-host/.
import { z } from "zod";
import {
  AgentEvent, AgentId, AgentRole, AgentState, AskId, CallId, CliCommand, CliResult, CommandId, CommitReason, Epoch, ErrorBody,
  EgressPolicy, ForkMode, GenerationId, GenerationKind, GenerationRecord, HostId, HostRole, InjectionSecret,
  FileId, ManifestHash, MessageId, openEnum, RequestId, Resources, SandboxId, SandboxState, Seq, SessionId, SuspendMode,
  TaskInfo, TimestampMs, TurnId, TurnInputKind, SandboxEvent, WorkstreamId,
} from "./model";
import { BindingKey, GuestInfo, HandsTarget } from "./gateway";
export { GuestInfo, HandsTarget };

export const HEARTBEAT_INTERVAL_MS = 5_000;
export const HOST_FENCE_AFTER_MS = 20_000;
export const CP_LEASE_EXPIRY_MS = 30_000;

const U16 = z.number().int().min(0).max(65535);
const U64 = z.number().int().nonnegative();

// --- Enrollment ------------------------------------------------------------------------------------

export const EnrollmentProof = z.discriminatedUnion("type", [
  z.object({ type: z.literal("aws_identity_document"), document_b64: z.string(), pkcs7_b64: z.string() }),
  z.object({ type: z.literal("enrollment_token"), token: z.string() }),
]);

export const EnrollRequest = z.object({
  protocol_version: z.number().int(),
  role: HostRole,
  cell: z.string(),
  proof: EnrollmentProof,
  /** Required from a sandbox host; a brain host runs no proxy and sends none (see FleetDO `enroll`). */
  proxy_ca_csr_pem: z.string().optional(),
});
export type EnrollRequest = z.output<typeof EnrollRequest>;

export const CaCertificate = z.object({
  cert_pem: z.string(),
  chain_pem: z.string(),
  expires_ms: TimestampMs,
});
export type CaCertificate = z.output<typeof CaCertificate>;

export const EnrollResponse = z.object({
  host: HostId,
  host_token: z.string(),
  host_token_expires_ms: TimestampMs,
  fleet_ws_url: z.string(),
  /** Signed from the request's CSR; absent when it had none (a brain host). */
  proxy_ca: CaCertificate.optional(),
  /** The host's Cloudflare Tunnel token when the control plane created one for it; never on a command line. */
  tunnel_token: z.string().optional(),
  /** What clients will be told for this host's gateway; the control plane is the authority. */
  gateway_url: z.string().optional(),
});
export type EnrollResponse = z.output<typeof EnrollResponse>;

// --- Fleet channel ---------------------------------------------------------------------------------

export const ComponentVersions = z.object({
  nestd: z.string(),
  nest_proxy: z.string(),
  agent_runner: z.string(),
  claude_code: z.string(),
});

export const SandboxReport = z.object({
  sandbox: SandboxId,
  epoch: Epoch,
  state: SandboxState,
  head: GenerationId.optional(),
  dirty: z.boolean().default(false),
  guest: GuestInfo.optional(),
});
export type SandboxReport = z.output<typeof SandboxReport>;

/**
 * The sandbox an agent's hands act in, by id only; the runner fetches the target with `hands_resolve`.
 * `epoch` is deprecated: a copy of `agent_start.epoch` that earlier releases sent for runners that took
 * their session epoch from it. It is parsed but no longer sent.
 */
export const HandsBinding = z.object({ sandbox: SandboxId, epoch: Epoch.optional() });
export type HandsBinding = z.output<typeof HandsBinding>;
/** Default working directory of an agent's slot (`agent_attach.cwd`). */
export const DEFAULT_CWD = "/workspace";

export const AgentReport = z.object({ agent: AgentId, state: AgentState });

export const LeaseClaim = z.object({ sandbox: SandboxId, epoch: Epoch });
export type LeaseClaim = z.output<typeof LeaseClaim>;

export const Capacity = z.object({
  vcpus_free: z.number().int().nonnegative(),
  memory_mib_free: z.number().int().nonnegative(),
  /** The host's memory (`MemTotal`); absent from a nestd before the field. */
  memory_mib_total: z.number().int().nonnegative().optional(),
  hugepages_mib_free: z.number().int().nonnegative(),
  /** The pool's size; 0 or absent means regular pages (placement packs by `memory_mib_free`). */
  hugepages_mib_total: z.number().int().nonnegative().optional(),
  sandboxes: z.number().int().nonnegative(),
  agents: z.number().int().nonnegative(),
  warm: z.array(GenerationId).default([]),
});
export type Capacity = z.output<typeof Capacity>;

/**
 * What the host says about its Cloudflare Tunnel: `none` (no token, no cloudflared binary, or a
 * nestd that predates the field), `connecting` (cloudflared runs but reports no ready connection
 * on its `/ready` endpoint) or `connected`. FleetDO advertises the tunnel hostname only on `connected`.
 */
export const TunnelState = z.enum(["none", "connecting", "connected"]);
export type TunnelState = z.output<typeof TunnelState>;

export const HostHello = z.object({
  protocol_version: z.number().int(),
  host: HostId,
  /** Random per nestd process; a change resets both seq lineages. */
  instance_id: z.string(),
  role: HostRole,
  cell: z.string(),
  versions: ComponentVersions,
  /** `ws://` or `wss://` base URL of this host's sandbox gateway; absent on a host without sandboxes. */
  gateway_url: z.string().optional(),
  /** Absent from a nestd that predates the field: `none`. */
  tunnel: TunnelState.optional(),
  last_command_seq: Seq.optional(),
  /** Set when nestd's VMMs should run in its delegated unit cgroup and that setup failed. */
  cgroup_delegation_error: z.string().optional(),
  /** This nestd keys brains by agent epoch (absent from nestd of the previous release). */
  brain_epochs: z.boolean().optional(),
  /** This host's nest-proxy bounds guarded requests (absent from a host of the previous release, whose cell refuses client guards). */
  guard_bounds: z.boolean().optional(),
  /** This host's nest-proxy reads a guard's `injected: "*"` as any binding (absent from a host of the previous release, which reads it as a name). */
  guard_injected_any: z.boolean().optional(),
  /**
   * Its nest-proxy writes a binding's Basic `username` with the secret and takes a Basic substitution as whole
   * (`at`) only then (docs/sandbox/networking/egress/policy/#any-injected-credential). Absent: the previous
   * release, which keeps the request's username and takes any Basic substitution as whole.
   */
  guard_basic_user: z.boolean().optional(),
  /**
   * Its nest-proxy matches a guard's exception against no path segment holding `/` or `\` once decoded, other
   * than under `**`. With `guard_basic_user`, what makes `at` trusted on this host. Absent: an earlier release.
   */
  guard_sealed_segments: z.boolean().optional(),
  sandboxes: z.array(SandboxReport),
  agents: z.array(AgentReport),
  capacity: Capacity,
});

export const LeaseTiming = z.object({
  heartbeat_ms: U64,
  host_fence_ms: U64,
  cp_expiry_ms: U64,
});
export const DEFAULT_LEASE_TIMING = {
  heartbeat_ms: HEARTBEAT_INTERVAL_MS,
  host_fence_ms: HOST_FENCE_AFTER_MS,
  cp_expiry_ms: CP_LEASE_EXPIRY_MS,
};

export const HelloAck = z.object({
  protocol_version: z.number().int(),
  server_ms: TimestampMs,
  last_event_seq: Seq.optional(),
  lease: LeaseTiming,
  host_token_expires_ms: TimestampMs,
  /** Seq of the first `commands` batch sent on this connection; no batch sent on it has a lower one. */
  next_command_seq: Seq.optional(),
});

// --- Commands ----------------------------------------------------------------------------------------

export const HostHeaderMode = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("localhost") }),
  z.object({ mode: z.literal("preserve") }),
  z.object({ mode: z.literal("custom"), value: z.string() }),
]);

export const CommitOutcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("committed"), generation: GenerationRecord }),
  z.object({ status: z.literal("orphaned"), generation: GenerationRecord }),
  z.object({ status: z.literal("rejected"), reason: z.string(), head: GenerationId.optional() }),
]);
export type CommitOutcome = z.output<typeof CommitOutcome>;

export const SegmentRef = z.object({
  offset: U64,
  len: U64,
  base: z.boolean().default(false),
  url: z.string(),
});
export type SegmentRef = z.output<typeof SegmentRef>;

export const SessionResume = z.object({
  session: SessionId,
  segments: z.array(SegmentRef),
  total_bytes: U64,
  fork: z.boolean().default(false),
});

export const SystemPrompt = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("append"), text: z.string() }),
  z.object({ mode: z.literal("replace"), text: z.string() }),
]);

/**
 * How Claude Code compacts an agent's context (docs/agents/compaction/). Every field is optional: absent
 * is Claude Code's default. Bounds are `compactionProblem`'s (lib/spec.ts), checked where a launch is
 * written and used, so a stored value still parses.
 */
export const Compaction = z.object({
  /** `false`: Claude Code never compacts on its own (`autoCompactEnabled: false`). */
  auto: z.boolean().optional(),
  /** The window automatic compaction is measured against (`autoCompactWindow`). */
  window_tokens: z.number().int().optional(),
  /** What every summary must keep: the `PreCompact` hook's output. */
  instructions: z.string().optional(),
  /** AgentDO compacts an idle agent's context while its prompt cache is still warm. */
  idle: z.object({ after_s: z.number().int().optional(), min_tokens: z.number().int().optional() }).optional(),
});
export type Compaction = z.output<typeof Compaction>;
/** As a caller writes it (an owner's restart): unknown fields refused, so a misspelt one isn't silently dropped. */
export const CompactionInput = z.strictObject({
  ...Compaction.shape,
  idle: z.strictObject({ after_s: z.number().int().optional(), min_tokens: z.number().int().optional() }).optional(),
});

export const LaunchConfig = z.object({
  model: z.string().optional(),
  effort: z.string().optional(),
  builtin_tools: z.array(z.string()),
  system_prompt: SystemPrompt,
  compaction: Compaction.optional(),
  /**
   * The per-turn backstop (`--max-turns`): the most model calls one turn may make before Claude Code ends it.
   * Stored absent, AgentDO sends `DEFAULT_MAX_TURNS` in `agent_start`; absent there (a Worker of the previous
   * release), the runner's own default (docs/agents/runner/). Bounds are `launchProblem`'s (lib/spec.ts).
   */
  max_turns: z.number().int().optional(),
});
export type LaunchConfig = z.output<typeof LaunchConfig>;
/** A launch as a caller writes it (a template, an operator's spawn): `compaction` strict, as `CompactionInput`. */
export const LaunchInput = LaunchConfig.extend({ compaction: CompactionInput.optional() });

/** BrokerDO's name of the default Claude setup token; a named one is `<this>:<name>`. */
export const SETUP_TOKEN_SECRET = "claude_oauth_token";
/** The BrokerDO name of setup token `name` (the default one without a name). */
export const setupTokenSecret = (name?: string): string => (name ? `${SETUP_TOKEN_SECRET}:${name}` : SETUP_TOKEN_SECRET);
/**
 * An agent spec's `credential`: a Claude setup token's BrokerDO name, and nothing else. Its value is
 * resolved into `agent_start` and sent to a brain host, so it must never name another kind of secret.
 */
export const Credential = z.string().regex(/^claude_oauth_token(:[A-Za-z0-9_.-]{1,64})?$/,
  "a credential is claude_oauth_token or claude_oauth_token:<name>");

/** How a brain stops (`host::runner::StopMode`). */
export const StopMode = z.enum(["graceful", "kill"]);

const AgentStartFields = {
  agent: AgentId,
  /**
   * Deprecated, for one release: runners of the previous release require it (and ignore it). An
   * agent's tools, hands and prompt come from its spec, never from a role.
   */
  role: AgentRole.optional(),
  /** Compat: runners of the previous release require it (and ignore it); workstreams left the platform. */
  workstream: WorkstreamId.optional(),
  /** The agent epoch AgentDO issued for this brain start; absent only from the previous release. */
  epoch: Epoch.optional(),
  resume: SessionResume.optional(),
  hands: HandsBinding.optional(),
  launch: LaunchConfig,
  oauth_token: z.string(),
  session_ws_url: z.string(),
};

export const CommandBodyVariants = [
  z.object({
    type: z.literal("sandbox_create"), sandbox: SandboxId,
    /** Compat: hosts of the previous release require it (and ignore it); workstreams left the platform. */
    workstream: WorkstreamId.optional(), epoch: Epoch, image: z.string(),
    resources: Resources, policy: EgressPolicy, from: GenerationRecord.optional(),
  }),
  z.object({ type: z.literal("sandbox_suspend"), sandbox: SandboxId, epoch: Epoch, mode: SuspendMode }),
  z.object({ type: z.literal("sandbox_resume"), sandbox: SandboxId, epoch: Epoch }),
  z.object({ type: z.literal("sandbox_archive"), sandbox: SandboxId, epoch: Epoch }),
  z.object({ type: z.literal("sandbox_checkpoint"), sandbox: SandboxId, epoch: Epoch, reason: CommitReason }),
  z.object({
    type: z.literal("sandbox_fork"), parent: SandboxId, parent_epoch: Epoch, child: SandboxId, child_epoch: Epoch,
    /** Compat, as `sandbox_create.workstream`. */
    child_workstream: WorkstreamId.optional(), mode: ForkMode, policy: EgressPolicy,
  }),
  z.object({ type: z.literal("sandbox_destroy"), sandbox: SandboxId, epoch: Epoch }),
  z.object({ type: z.literal("policy_update"), sandbox: SandboxId, epoch: Epoch, policy: EgressPolicy }),
  z.object({ type: z.literal("secrets_update"), sandbox: SandboxId, epoch: Epoch, secrets: z.array(InjectionSecret) }),
  z.object({ type: z.literal("port_expose"), sandbox: SandboxId, epoch: Epoch, port: U16, host_header: HostHeaderMode }),
  z.object({ type: z.literal("port_unexpose"), sandbox: SandboxId, epoch: Epoch, port: U16 }),
  z.object({ type: z.literal("commit_result"), request: RequestId, sandbox: SandboxId, outcome: CommitOutcome }),
  z.object({ type: z.literal("guest_cli_result"), request: RequestId, result: CliResult }),
  z.object({ type: z.literal("agent_start"), ...AgentStartFields }),
  z.object({ type: z.literal("agent_attach"), sandbox: SandboxId, epoch: Epoch, agent: AgentId, cwd: z.string().optional(), env: z.record(z.string(), z.string()).optional() }),
  z.object({ type: z.literal("agent_detach"), sandbox: SandboxId, epoch: Epoch, agent: AgentId, kill_processes: z.boolean().default(false) }),
  /**
   * `mode`: absent = graceful (all the previous release's nestd does); `kill` is applied on arrival.
   * `epoch`: the newest agent epoch it ends; nestd refuses a later start at or below it.
   */
  z.object({ type: z.literal("agent_stop"), agent: AgentId, reason: z.string(), mode: StopMode.optional(), epoch: Epoch.optional() }),
  z.object({ type: z.literal("fence"), sandboxes: z.array(SandboxId), reason: z.string() }),
  z.object({ type: z.literal("drain"), reason: z.string(), deadline_ms: TimestampMs }),
] as const;
export const CommandBody = z.discriminatedUnion("type", CommandBodyVariants);
export type CommandBody = z.output<typeof CommandBody>;
export type AgentStart = Extract<CommandBody, { type: "agent_start" }>;

const commandBase = { cmd: CommandId, issued_ms: TimestampMs };
export const Command = z.discriminatedUnion(
  "type",
  CommandBodyVariants.map((v) => v.extend(commandBase)) as unknown as typeof CommandBodyVariants,
);
export type Command = CommandBody & { cmd: string; issued_ms: number };

// --- Host events -----------------------------------------------------------------------------------

export const CommandOutcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), detail: z.unknown().optional() }),
  z.object({ status: z.literal("error"), error: ErrorBody }),
]);
export type CommandOutcome = z.output<typeof CommandOutcome>;

export const EgressVerdict = z.enum(["allow", "passthrough", "deny", "alert"]);
export const EgressVia = z.enum(["dns", "http_transparent", "https_transparent", "explicit", "tcp_exception"]);

export const EgressAuditRecord = z.object({
  sandbox: SandboxId,
  epoch: Epoch,
  agent: AgentId.optional(),
  ts_ms: TimestampMs,
  via: EgressVia.optional(),
  host: z.string(),
  port: U16,
  method: z.string().optional(),
  path: z.string().optional(),
  status: U16.optional(),
  bytes_up: U64,
  bytes_down: U64,
  /** From the decision (or the connection's start) to the record; absent from an aggregated record and an older proxy's. */
  duration_ms: U64.optional(),
  verdict: EgressVerdict,
  binding: z.string().optional(),
  reason: z.string().optional(),
  /** Aggregated records: how many requests this record stands for (absent = 1). */
  count: z.number().int().nonnegative().optional(),
});
export type EgressAuditRecord = z.output<typeof EgressAuditRecord>;

/**
 * Why a brain process ended (`agent_exited.reason`); AgentDO decides restarts from it. `host_lost`
 * is the control plane's own (a host reconnected without reporting the brain). Open: a reason this
 * build doesn't know, including an older nestd's free text, parses as `unknown`.
 */
export const AGENT_EXIT_REASONS = ["idle", "stopped", "fenced", "auth_failed", "crashed", "host_lost", "unknown"] as const;
export const AgentExitReason = openEnum(AGENT_EXIT_REASONS, "unknown");
export type AgentExitReason = z.output<typeof AgentExitReason>;

const hostEventBase = { ts_ms: TimestampMs };
export const HostEventVariants = [
  z.object({ ...hostEventBase, type: z.literal("command_result"), cmd: CommandId, outcome: CommandOutcome }),
  z.object({
    ...hostEventBase, type: z.literal("sandbox_state"), sandbox: SandboxId, epoch: Epoch, state: SandboxState,
    suspend_mode: SuspendMode.optional(), detail: z.string().optional(), guest: GuestInfo.optional(),
  }),
  /** A fenced or superseded incarnation is gone from the host (salvaged, nothing to salvage, or refused for good). */
  z.object({ ...hostEventBase, type: z.literal("incarnation_retired"), sandbox: SandboxId, epoch: Epoch }),
  z.object({
    ...hostEventBase, type: z.literal("commit_request"), request: RequestId, sandbox: SandboxId, epoch: Epoch,
    parent: GenerationId.optional(), kind: GenerationKind, disk_manifest: ManifestHash,
    mem_manifest: ManifestHash.optional(), reason: CommitReason,
    /** When the disk was cut (a reflink cut read in the background); absent for a disk read in place. */
    cut_ms: TimestampMs.optional(),
  }),
  /** What a host saw about a sandbox it holds; the tag `workstream` is historical (a rename is two releases). */
  z.object({ ...hostEventBase, type: z.literal("workstream"), event: SandboxEvent }),
  z.object({ ...hostEventBase, type: z.literal("egress_audit"), records: z.array(EgressAuditRecord) }),
  z.object({ ...hostEventBase, type: z.literal("capacity"), capacity: Capacity }),
  /** Sent on every change of the host's tunnel state. */
  z.object({ ...hostEventBase, type: z.literal("tunnel_state"), state: TunnelState }),
  z.object({ ...hostEventBase, type: z.literal("spot_notice"), deadline_ms: TimestampMs }),
  z.object({
    ...hostEventBase, type: z.literal("agent_exited"), agent: AgentId, exit_code: z.number().int().optional(),
    signal: z.number().int().optional(), reason: AgentExitReason, epoch: Epoch.optional(),
  }),
  z.object({
    ...hostEventBase, type: z.literal("guest_cli"), request: RequestId, sandbox: SandboxId, epoch: Epoch,
    agent: AgentId.optional(), command: CliCommand,
  }),
  z.object({ ...hostEventBase, type: z.literal("task_exited"), sandbox: SandboxId, epoch: Epoch, agent: AgentId, task: TaskInfo }),
] as const;
export const HostEvent = z.discriminatedUnion("type", HostEventVariants);
export type HostEvent = z.output<typeof HostEvent>;
export type CommitRequestEvent = Extract<HostEvent, { type: "commit_request" }>;

export const HostToFleetVariants = [
  HostHello.extend({ type: z.literal("hello") }),
  z.object({ type: z.literal("heartbeat"), sent_ms: TimestampMs, leases: z.array(LeaseClaim) }),
  z.object({ type: z.literal("events"), seq: Seq, events: z.array(HostEvent) }),
  z.object({ type: z.literal("ack"), up_to: Seq }),
  z.object({ type: z.literal("ca_renew"), csr_pem: z.string() }),
] as const;
export const HostToFleet = z.discriminatedUnion("type", HostToFleetVariants);
export type HostToFleet = z.output<typeof HostToFleet>;

/**
 * What FleetDO parses a frame with: `HostToFleet`, except that an `events` batch's events stay
 * unparsed for `parseHostEvents`, so one bad event (say, a malformed id that came from inside a
 * sandbox) is quarantined on its own instead of rejecting the batch and stalling the host's stream.
 */
export const HostToFleetFrame = z.discriminatedUnion("type", [
  HostToFleetVariants[0],
  HostToFleetVariants[1],
  z.object({ type: z.literal("events"), seq: Seq, events: z.array(z.unknown()) }),
  HostToFleetVariants[3],
  HostToFleetVariants[4],
]);
export type HostToFleetFrame = z.output<typeof HostToFleetFrame>;

/** One event of a batch that failed its schema: logged and skipped, never retried. */
export type QuarantinedEvent = { index: number; type: string; error: string };

/** Parse a batch's events one by one: the valid ones in order, and the rest quarantined. */
export function parseHostEvents(raw: readonly unknown[]): { events: HostEvent[]; quarantined: QuarantinedEvent[] } {
  const events: HostEvent[] = [];
  const quarantined: QuarantinedEvent[] = [];
  raw.forEach((value, index) => {
    const r = HostEvent.safeParse(value);
    if (r.success) {
      events.push(r.data);
      return;
    }
    const t = (value as { type?: unknown } | null)?.type;
    quarantined.push({ index, type: typeof t === "string" ? t.slice(0, 64) : "?", error: r.error.message.slice(0, 500) });
  });
  return { events, quarantined };
}

export const FleetToHostVariants = [
  HelloAck.extend({ type: z.literal("hello_ack") }),
  z.object({
    type: z.literal("heartbeat_ack"), sent_ms: TimestampMs, server_ms: TimestampMs, revoked: z.array(LeaseClaim).default([]),
  }),
  z.object({ type: z.literal("commands"), seq: Seq, commands: z.array(Command) }),
  z.object({ type: z.literal("ack"), up_to: Seq }),
  z.object({ type: z.literal("host_token"), token: z.string(), expires_ms: TimestampMs }),
  /** Every binding verification key still valid, for the sandbox gateway; replaces the set. */
  z.object({ type: z.literal("binding_key"), keys: z.array(BindingKey) }),
  CaCertificate.extend({ type: z.literal("proxy_ca") }),
  z.object({ type: z.literal("error"), error: ErrorBody }),
] as const;
export const FleetToHost = z.discriminatedUnion("type", FleetToHostVariants);
export type FleetToHost = z.output<typeof FleetToHost>;

// --- Session channel -------------------------------------------------------------------------------

/** Largest sandbox file the runner and AgentDO move (`file_upload`, `InboxMessage.files`). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Largest raw (decoded) `data_b64` of one `file_upload` chunk. */
export const MAX_FILE_CHUNK_BYTES = 1024 * 1024;
/** Most files one inbox message carries. */
export const MAX_INBOX_FILES = 10;

/** A stored sandbox file (`files/<agent>/<id>` in R2). `name` is a display name, never a sandbox path; `sha256` is lowercase hex. */
export const FileRef = z.object({
  id: FileId,
  name: z.string(),
  size: U64,
  media_type: z.string().optional(),
  sha256: z.string(),
});
export type FileRef = z.output<typeof FileRef>;

/** A file delivered with an inbox message: a Worker-signed `url` (about an hour) and the sandbox `path` AgentDO chose. */
export const FileDelivery = FileRef.extend({ url: z.string(), path: z.string() });
export type FileDelivery = z.output<typeof FileDelivery>;

export const RunnerHello = z.object({
  protocol_version: z.number().int(),
  agent: AgentId,
  host: HostId,
  instance_id: z.string(),
  epoch: Epoch,
  session: SessionId.optional(),
  local_bytes: U64.optional(),
  last_seq: Seq.optional(),
  /** The runner acts on `tools_changed` (has Claude Code list again); absent from older runners, which are never sent it. */
  tools_changed: z.boolean().optional(),
  /** The runner puts `InboxMessage.files` in the sandbox and may send `file_upload`; absent from older runners, which are sent no `files`. */
  files: z.boolean().optional(),
  /** The runner runs a `compact` turn; absent from older runners, which are sent none. */
  compact: z.boolean().optional(),
});

export const ToolCall = z.object({
  seq: Seq,
  call: CallId,
  turn: TurnId.optional(),
  name: z.string(),
  arguments: z.unknown(),
});

export const RunnerToAgentVariants = [
  RunnerHello.extend({ type: z.literal("hello") }),
  // `total_bytes` (a base segment's): the bytes its rewrite carries in all; absent from a runner of the previous release.
  z.object({ type: z.literal("segment"), session: SessionId, offset: U64, base: z.boolean(), total_bytes: U64.optional(), data_b64: z.string() }),
  z.object({ type: z.literal("events"), seq: Seq, events: z.array(AgentEvent) }),
  ToolCall.extend({ type: z.literal("tool_call") }),
  z.object({ type: z.literal("tools_list_request"), request: RequestId }),
  /** The runner's binding aged out or a gateway refused it: ask for the sandbox's current placement. */
  z.object({ type: z.literal("hands_resolve"), request: RequestId }),
  /** The runner abandoned a platform call (timed out locally); never run it if it hasn't started. */
  z.object({ type: z.literal("cancel_call"), seq: Seq, call: CallId, reason: z.string() }),
  /**
   * A call a tool rule in `ask` mode holds (its `PreToolUse` hook waits): may it run? Spends an approval
   * of exactly this call, or holds it as an ask. Not reliable; sent only after a `hello_ack` with `rule_approvals`.
   */
  /** `cache_version`: the `AgentCache` whose rules held the call; AgentDO refuses a check against rules changed since. */
  z.object({ type: z.literal("approval_check"), request: RequestId, call: CallId, tool: z.string(), input: z.unknown(), cache_version: U64 }),
  /**
   * One chunk of a file the runner moves out of the sandbox (`publish_file`): in order from offset 0, at most
   * `MAX_FILE_CHUNK_BYTES` decoded, each repeating the file's metadata; `last` marks the final one. Not reliable.
   * A reconnect restarts from offset 0 with the same `call` (the dedup key). Sent only after a `hello_ack` with `files`.
   */
  z.object({
    type: z.literal("file_upload"), request: RequestId, call: CallId, name: z.string(), size: U64, media_type: z.string().optional(),
    sha256: z.string(), offset: U64, data_b64: z.string(), last: z.boolean(),
  }),
  z.object({ type: z.literal("ack"), up_to: Seq }),
] as const;
export const RunnerToAgent = z.discriminatedUnion("type", RunnerToAgentVariants);
export type RunnerToAgent = z.output<typeof RunnerToAgent>;

export const TurnInput = z.object({
  kind: TurnInputKind,
  text: z.string(),
  /**
   * The files of the inbox messages the turn carries (a message that arrived between turns, mirrored ones the model
   * never saw, or the turn a recovery continues), as `InboxMessage.files`: put in the sandbox before the turn starts.
   * Sent only to a runner whose hello had `files` (`text` has a line for each either way); absent when none.
   */
  files: z.array(FileDelivery).optional(),
});
export type TurnInput = z.output<typeof TurnInput>;

export const InboxMessage = z.object({
  id: MessageId,
  from: z.string(),
  text: z.string(),
  interrupt: z.boolean().default(false),
  ts_ms: TimestampMs,
  /** At most `MAX_INBOX_FILES`; sent only to a runner whose hello had `files` (`text` has a line for each either way). */
  files: z.array(FileDelivery).optional(),
});
export type InboxMessage = z.output<typeof InboxMessage>;

export const RuleDecision = z.enum(["allow", "deny", "ask"]);
export const ToolRule = z.object({ pattern: z.string(), decision: RuleDecision, reason: z.string().optional() });
export type ToolRule = z.output<typeof ToolRule>;

export const AgentCache = z.object({
  version: U64,
  rules: z.array(ToolRule),
  inbox: z.array(InboxMessage),
  max_stop_continuations: z.number().int().nonnegative(),
});
export type AgentCache = z.output<typeof AgentCache>;

export const ToolContent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), media_type: z.string(), data_b64: z.string() }),
  z.object({ type: z.literal("json"), value: z.unknown() }),
]);
export type ToolContent = z.output<typeof ToolContent>;

export const ToolOutcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), content: z.array(ToolContent) }),
  z.object({ status: z.literal("error"), error: ErrorBody }),
  z.object({ status: z.literal("pending"), ask: AskId, message: z.string() }),
]);
export type ToolOutcome = z.output<typeof ToolOutcome>;

export const ToolDef = z.object({
  name: z.string(),
  description: z.string(),
  input_schema: z.unknown(),
  /** Deprecated, for one release: sent as `[]` because runners of the previous release require it. */
  roles: z.array(AgentRole).optional(),
  requires_approval: z.boolean().default(false),
});
export type ToolDef = z.output<typeof ToolDef>;

/** What `hands_resolve` produced: a fresh target, or the reason there is none (with a retry hint). */
export const HandsOutcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), hands: HandsTarget }),
  z.object({ status: z.literal("error"), error: ErrorBody, retry_after_ms: z.number().int().nonnegative().optional() }),
]);
export type HandsOutcome = z.output<typeof HandsOutcome>;

/** What `approval_check` decided: an approval spent on this call (allow), an ask holding it (deny), or not decided. */
export const ApprovalOutcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("approved"), ask: AskId }),
  z.object({ status: z.literal("pending"), ask: AskId }),
  z.object({ status: z.literal("error"), error: ErrorBody }),
]);
export type ApprovalOutcome = z.output<typeof ApprovalOutcome>;

/** What a `file_upload` produced: the stored file (again, for a repeated `call`), or why not (`too_large`, `invalid_message`, `stale_epoch`). */
export const FileUploadOutcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), file: FileRef }),
  z.object({ status: z.literal("error"), error: ErrorBody }),
]);
export type FileUploadOutcome = z.output<typeof FileUploadOutcome>;

/**
 * A `hands_resolved` carrying `outcome` and, for runners of the previous release (one release), the
 * same answer in their three-optional shape.
 */
export function handsResolved(request: string, outcome: HandsOutcome): Extract<AgentToRunner, { type: "hands_resolved" }> & { outcome: HandsOutcome } {
  const legacy = outcome.status === "ok"
    ? { hands: outcome.hands }
    : { error: outcome.error, ...(outcome.retry_after_ms !== undefined ? { retry_after_ms: outcome.retry_after_ms } : {}) };
  return { type: "hands_resolved", request, outcome, ...legacy };
}

export const AgentToRunnerVariants = [
  /** `rule_approvals`: this AgentDO answers `approval_check`; `files`: it accepts `file_upload` (both absent from the previous release's). */
  z.object({
    type: z.literal("hello_ack"), protocol_version: z.number().int(), durable_bytes: U64, last_seq: Seq.optional(),
    rule_approvals: z.boolean().optional(), files: z.boolean().optional(),
  }),
  z.object({ type: z.literal("segment_ack"), session: SessionId, durable_bytes: U64 }),
  z.object({ type: z.literal("run_turn"), seq: Seq, turn: TurnId, input: TurnInput }),
  z.object({ type: z.literal("inbox"), seq: Seq, message: InboxMessage }),
  z.object({ type: z.literal("interrupt"), seq: Seq, turn: TurnId.optional() }),
  z.object({ type: z.literal("cache_update"), seq: Seq, cache: AgentCache }),
  z.object({ type: z.literal("tool_result"), seq: Seq, call: CallId, outcome: ToolOutcome }),
  z.object({ type: z.literal("tools_list"), request: RequestId, tools: z.array(ToolDef) }),
  /** The agent's tool list changed (a remote MCP server's did): list again. Sent only to a runner whose hello has `tools_changed`. */
  z.object({ type: z.literal("tools_changed") }),
  /**
   * Answer to `hands_resolve`: `outcome`. `hands` / `error` / `retry_after_ms` are the previous
   * release's shape of the same answer, sent alongside it for one release (see `handsResolved`).
   */
  z.object({
    type: z.literal("hands_resolved"), request: RequestId, outcome: HandsOutcome.optional(),
    hands: HandsTarget.optional(), error: ErrorBody.optional(), retry_after_ms: z.number().int().nonnegative().optional(),
  }),
  /** Answer to `approval_check`. */
  z.object({ type: z.literal("approval_checked"), request: RequestId, outcome: ApprovalOutcome }),
  /** Answer to `file_upload`: after its `last` chunk, or at the first chunk refused. */
  z.object({ type: z.literal("file_uploaded"), request: RequestId, outcome: FileUploadOutcome }),
  z.object({ type: z.literal("ack"), up_to: Seq }),
  z.object({ type: z.literal("error"), error: ErrorBody }),
] as const;
export const AgentToRunner = z.discriminatedUnion("type", AgentToRunnerVariants);
export type AgentToRunner = z.output<typeof AgentToRunner>;

/** Reliable AgentToRunner messages carry a `seq` assigned by the outbox. */
export type ReliableAgentToRunner = Extract<AgentToRunner, { seq: number }>;
export type ReliableAgentToRunnerBody = ReliableAgentToRunner extends infer M
  ? M extends { seq: number } ? Omit<M, "seq"> : never
  : never;

