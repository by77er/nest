# nest control plane

Cloudflare Worker plus Durable Objects that implement [docs/control-plane/](../docs/control-plane/) and
the [control-host contract](../docs/interfaces/control-host/). Wire types are in `src/protocol/` (zod,
mirroring `crates/nest-protocol`). Every fixture in `protocol/fixtures/control/` must round-trip.

| Path | What |
|---|---|
| `src/index.ts` | Worker: enrollment, WebSocket routing (host-token auth), signed blob URLs, admin API |
| `src/do/fleet.ts` | **FleetDO** (one per cell): enrollment, fleet channel, leases, expiry, STONITH, placement, commands |
| `src/do/fleet-rekey.ts` | The one schema change that renames and drops (`host_agents` rekeyed by `(agent, host)`), fenced to this file (docs/control-plane/#upgrades) |
| `src/do/broker-legacy-github.ts` | BrokerDO's drop of the kernel's GitHub minting tables at start (phase C5), fenced to this file (docs/control-plane/#upgrades) |
| `src/do/sandbox.ts` | **SandboxDO**: epoch, commit compare-and-set, generations, layered policy and expiring grants, idle refcount, ports |
| `src/do/agent.ts` | **AgentDO**: session channel, segments to R2 (acked after the put), turns, inbox, interrupts, hook caches, tool relay, the sink gate (`src/lib/sinks.ts`), the MCP client of its mcp capabilities (`src/lib/mcp-proxy.ts` over `src/lib/mcp.ts`; docs/agents/capabilities/mcp/), brokered actions and their journal (`src/lib/brokered.ts`; docs/agents/capabilities/brokered/), `egress_policy`, and the grants it holds, checked down their chain for `read_transcript` and `list` (`src/lib/grants.ts`, pure but for the chain's two lookups; docs/agents/tools/#grants) |
| `src/do/mcp-connector.ts` | **McpConnectorDO**: one per remote MCP server and credential: the shared tool list, change notices to agents, call admission (docs/control-plane/durable-objects/mcp-connector/) |
| `src/do/broker.ts` | **BrokerDO**: Claude setup tokens, injection secrets, capability credentials (`cap:<name>`, read by AgentDO only), MCP OAuth tokens (`OAuthStore`, `src/lib/mcp-auth.ts`), http profile credentials (`http:<name>`), the argument secret scan, the caller identity keys and signer (`src/lib/identity.ts`, served at `/.well-known/jwks.json`), and the issuance audit in R2 |
| `src/do/catalog.ts` | **CatalogDO** (one): templates and capabilities, seeded with `worker` and `captain` and migrated once per later seed version (new entries; the task ledger's and the channel capabilities removed), and API clients' namespaces (`<client>/<entry>`); expansion is `src/lib/spec.ts` (pure), held to a client's grant in its subtree |
| `src/do/client.ts` | **ClientDO** (one per API client, plus the `directory` of names): the record, grant and token hash, the registry of its subtree that its maximums count and it lists, and its webhook with the backlog of events it delivers (`src/lib/client-events.ts`); grants, tokens and labels are `src/lib/clients.ts` (pure) (docs/control-plane/durable-objects/client/) |
| `src/env.ts` | The Worker's bindings, secrets and vars (below) |
| `src/protocol/` | Wire types (zod): `control.ts` (fleet and session channels), `gateway.ts` (hands targets and bindings), `model.ts` (shared ids, enums, error codes) |
| `src/lib/` pure cores | One per state machine, each applied by its DO in one synchronous step: `sandbox-lease.ts`, `slots.ts`, `host-lifecycle.ts`, `command-result.ts`, `brain.ts`, `turns.ts` (`TurnQueue`), `calls.ts` (`CallLedger`), `members.ts`, `client-names.ts`, `retention.ts`, `lifetimes.ts`, `abandoned.ts`, `placement.ts`, `retry.ts`, `credentials.ts`, `spec.ts` |
| `src/lib/` plumbing | `reliable.ts` (strict in-order channels, serial queue, `Deadlines`), `tokens.ts` (host tokens, signed blob URLs, share links), `binding.ts` (binding tokens), `stored.ts` (closed enums read back from storage), `registry.ts` (platform tools), `outbound.ts` (outbound request records), `files.ts` (`FileStore`), `senders.ts` (inbox senders), `build.ts` (the deploy's config digest), `util.ts` |
| `src/lib/` AWS and Cloudflare | `aws.ts` (bounded signed calls), `ec2.ts` (launches, STONITH), `kms.ts` and `ca.ts` (the proxy root CA and intermediates), `ssm.ts` (the host AMI parameter), `aws-identity.ts` (instance identity verifier), `enroll-breaker.ts`, `cloudflare.ts` (tunnels) |
| `test/regressions.test.ts` | One regression test per finding of the control-plane review |

## Commands

```bash
npm install
npm test           # vitest in workerd (@cloudflare/vitest-plugin): fixtures, enrollment, fleet, tunnel, hands, session, policy, regressions
npm run typecheck  # tsc --noEmit
npm run dev        # wrangler dev --local, state persisted in .wrangler/state
```

## Local end-to-end with the Rust host components

1. `cp .dev.vars.example .dev.vars`, then `npm run dev`. It serves `http://127.0.0.1:8787`, with
   `ALLOW_DEV_CA=1` so FleetDO mints a development root CA.
2. Mint an enrollment token per host, `sandbox` for the host that runs sandboxes and `brain` for the one that
   runs brains (every brain starts on a brain host):
   `curl -s -XPOST localhost:8787/v1/admin/enrollment-tokens -H 'authorization: Bearer dev-admin-token' -d '{"role":"sandbox","cell":"local"}'`.
   The host then enrolls with `POST /v1/hosts/enroll` (proof `enrollment_token`) and dials
   `ws://127.0.0.1:8787/v1/fleet` with the returned host token.
3. Fetch the root certificate to trust in test sandboxes: `GET /v1/admin/root-ca`.
4. Store a Claude setup token: `PUT /v1/admin/secrets/claude_oauth_token {"value": "..."}`. A template's
   `credential` may name another, `claude_oauth_token:<name>` (the seeds use `:worker` and `:captain`), which
   falls back to `claude_oauth_token` while it isn't set.
5. Create work (all admin endpoints use `Authorization: Bearer $ADMIN_TOKEN`):
   - `GET /v1/admin/catalog` · `PUT|DELETE /v1/admin/capabilities/<name> {tools, rules, prompt}` ·
     `PUT|DELETE /v1/admin/templates/<name> {capabilities, launch, hands, credential}`
   - `POST /v1/sandboxes {cell, policy?, idle_ttl_ms?}` (a `workstream` is accepted and ignored for one release): placed on a connected sandbox host (201), or accepted unplaced (202) and retried every 30 s while an autoscaled cell launches one. `policy` is the
     operator's layer: `{allow: [{host, ports?}], passthrough: [host], inject: [InjectionBinding], tcp: [{host, port}]}`. `idle_ttl_ms`: destroyed once dormant this long
     (no agent attached, no VM up; default the cell's, 1 day); `PUT /v1/sandboxes/<id>/lifetime {idle_ttl_ms | null}` changes it ([lifetime](../docs/control-plane/durable-objects/sandbox/#lifetime))
   - `PUT /v1/sandboxes/<id>/policy` (same layer) · `GET /v1/sandboxes/<id>/policy` (effective policy; each allow rule has `source`: `base`, `operator`, `client`, `grant`)
   - `POST /v1/sandboxes/<id>/place`: place an unplaced sandbox, or re-place a `failed` one under a new epoch
     (409 if it's placed)
   - `POST /v1/sandboxes/<id>/ports {port, share?, host_header?}` · `DELETE /v1/sandboxes/<id>/ports/<port>`:
     the only way to mint a public share link (agents can't)
   - `POST /v1/agents {template, sandbox?, owner?, overrides?, cell?, start?}`: expands the template
     (operator overrides: `launch`, `rules`, `tools` (narrows only), `credential`, `ephemeral`; an agent's own
     spawn, `agent_spawn`, takes only `SpawnerOverrides`, which narrow) and sends `agent_start` to
     the host; an agent with a sandbox takes its cell (a mismatch is refused with 409), and an `owner` must name an
     agent. `grants` confers [grants](../docs/agents/tools/#grants) on the agent (a list of tool names is refused). For one release
     `workstream` is accepted and ignored, `role` is read as the same-named template, `captain` as `owner`, and top-level
     `launch` and `rules` as overrides.
     Answers 201 with the agent and `started`; a start that can't run yet (no brain host, a cold cell) keeps its
     intent and runs when room appears, and the answer says why in `start_waiting` (an error body) with `started: null`
   - `POST /v1/agents/<id>/start {host?, restart?, launch?, when?}`: start the brain. Answers `{kind, host, cmd}`: `started`;
     `none` when it already runs (nothing sent); `waiting, waiting_for: <host>` when it runs elsewhere and is being
     condemned there (the start, kept as the agent's intent, runs once that brain is released). `restart: true` restarts
     it, with `launch: {model?, effort?, compaction?}` on another launch and `when: "idle"` only between turns
     ([restarting on another model](../docs/control-plane/api/#restarting-on-another-model)); `host` (the operator's, for
     a test) picks an active, connected brain host of the cell
   - `POST /v1/agents/<id>/turns {text}` · `/inbox` · `/interrupt` · `GET /v1/agents/<id>/turns`
   - `POST|GET /v1/agents/<id>/files`, `GET /v1/agents/<id>/files/<file>`: files to and from the agent's sandbox ([files](../docs/control-plane/api/clients/#files))
   - `PUT /v1/agents/<id>/rules [ToolRule]` replaces an agent's rules until `DELETE /v1/agents/<id>/rules` clears them; otherwise an agent reads its capabilities' rules as they are now, after its spawner's narrowing, so a capability write reaches it ([rules](../docs/control-plane/durable-objects/agent/#rules))
   - `POST /v1/agents` and `POST /v1/sandboxes` take an `Idempotency-Key` header ([idempotency keys](../docs/control-plane/api/#idempotency-keys)).
     Only a cell's own routes read `?cell=` ([which routes take a cell](../docs/control-plane/api/#which-routes-take-a-cell))
   - `GET /v1/agents?cell=&label=k=v&state=live|ended|all&limit=&cursor=` and the same for `GET /v1/sandboxes`: the cell's
     registry (FleetDO), or `?client=cli_…` a client's subtree (ClientDO); `label` repeats, each must hold. `POST /v1/agents`
     and `POST /v1/sandboxes` take `labels` (up to 16, fixed once set), and `owner` may be `user`
   - `GET /v1/agents/<id>/asks` · `POST /v1/agents/<id>/asks/<ask>/answer {answer}` · `GET /v1/asks?label=&limit=&cursor=&include=input`:
     calls held for the operator, one agent's or a page of live agents' ([approvals](../docs/control-plane/api/),
     [open asks across agents](../docs/control-plane/api/#open-asks-across-agents))
   - `POST /v1/sandboxes/<id>/grants {host, ttl_ms, ports?}`
   - `GET /v1/agents/<id>/transcript` (whole committed base) · `?since=<entry>&limit=<n>` (a page:
     `{lines, next_seq, more}`)
   - `GET /v1/agents/<id>/trace?after=<seq>`: a WebSocket of the agent's live trace (turns, assistant text, tool calls
     and results, state, asks, `ended`), resumed after a seq, with a `gap` first when the ring no longer reaches back
     (`src/lib/trace.ts`; docs/control-plane/api/#live-trace)
   - `GET /v1/agents/<id>/trace/history?before=<cursor>&limit=<n>`: the trace's older events from the stored transcript,
     `{events, next_before}`, meeting the ring at its seam (`src/lib/trace-history.ts`; docs/control-plane/api/#trace-history)
   - `POST /v1/admin/hosts/<id>/drain`: an operator's drain, the forced drain of a spot notice asked for by hand: the
     host takes no new work, its sandboxes are suspended to the object store and leave, its brains move, and it is
     retired once empty. It can't be undone: drain one host at a time, and the next only once a replacement is active.
     Returns the host's status and `leases`, how many sandboxes it still holds: watch `GET /v1/admin/fleet`, and ask
     again if a sandbox stays `running` (a suspend whose commit failed isn't retried while an agent works in it). 404
     for a host the cell doesn't have; 409 for a brain host, or one neither active nor draining
   - `GET /v1/admin/hosts/<id>`: one host's status. `POST /v1/admin/fleet/enroll-breakers/reset {role?, type?}`: close the cell's
     [enrolment breakers](../docs/compute/autoscaling/)
   - `GET /v1/admin/gc`, `POST /v1/admin/gc/run`, `POST /v1/admin/gc/register {sandboxes}`: object-store GC's status, a run now
     (dry until one completes), and registering sandboxes the registry lacks ([GC](../docs/sandbox/state/object-store/#garbage-collection));
     `GET /v1/sandboxes/<id>/generations`: a sandbox's generation chain
   - `POST /v1/admin/hosts/<id>/confirm-dead`: manual STONITH (also releases the host's tunnel and record; a host
     still running cloudflared keeps its tunnel undeletable until the instance is gone, and the sweep finishes it)
   - `POST /v1/admin/tunnels/sweep?cell=<cell>`: run the daily tunnel sweep now; returns what it deleted, retried,
     failed and left alone (`unknown`: nest-named tunnels and records this cell did not create), and how many of
     its own records of creating a tunnel it forgot (`forgotten`: no host row, and two complete listings show nothing)
   - `PUT /v1/admin/secrets/access:gateway {"value": "{\"client_id\":...,\"client_secret\":...}"}`: the Cloudflare
     Access service token `resolve` hands out as `edge` on every target that points at a host's connected tunnel
   - `GET /v1/admin/fleet?cell=<cell>`: hosts (status, tunnel state, capacity, resident sandboxes and brains, idle since),
     launched instances (outcome) and every live sandbox with its lease; `GET /v1/admin/images?cell=<cell>`: the
     cell's host AMIs and the one the launch template resolves to (the dashboard reads both)
   - `GET /v1/admin/lifetimes?cell=<cell>[&cursor=&limit=&quiet_ms=]`: what is left lying around, a page of the
     registry at a time (`next_cursor`): dormant sandboxes and when their TTL destroys them, sandboxes held only by
     agents nobody uses, quiet or stuck-ending agents with what they hold, the rest counted
     ([what counts](../docs/control-plane/dashboard/#abandoned); the dashboard reads it)
   - `GET /v1/admin/egress/base?cell=<cell>` (`{allow, guards, version, pending}`) and `PUT …/egress/base?cell=<cell>
     {allow, guards?}`: the cell's base egress layer, operator data seeded with the hosts nest had built in; a write
     reaches every live sandbox of the cell as a new policy version (docs/sandbox/networking/egress/policy/#base-layer)
   - `POST /v1/admin/launched {instance_id, role, account_id?, region?, cell}`: record an instance we
     launched so it may enroll with its AWS identity document (as that role, from that account and region)
   - `DELETE /v1/admin/secrets/<name>` removes a secret ([BrokerDO](../docs/control-plane/durable-objects/broker/))
   - Injection secrets: `PUT /v1/admin/secrets/inject:<binding>` (or `inject:<binding>:<sandbox>`; `inject:<binding>:<ws_…>` is still read for older secrets)
   - A remote MCP server: its bearer token with `PUT /v1/admin/secrets/cap:<name>`, then
     `PUT /v1/admin/capabilities/<name> {"mcp": {"url": "https://…/mcp", "auth": "cap:<name>", "tools": [...]}}` and the capability
     added to a template (`docs/agents/capabilities/mcp/`); without `auth`, no bearer is sent and the server verifies `Nest-Identity`
   - Over OAuth: `"auth": {"oauth": "cap:<name>", "client"?: "cap:<name>-client", "scopes"?: [...]}`, then
     `POST /v1/admin/capabilities/<name>/oauth {scopes?}` (answers `authorize_url`: open it and approve), which lands on the public
     `GET /v1/oauth/callback`; `GET /v1/admin/capabilities/<name>/oauth` shows the state, never a token, and `DELETE` revokes it. nest's client ID metadata
     document is the public `GET /v1/oauth/client.json` (`docs/agents/capabilities/mcp/#oauth`)
   - Brokered actions (`docs/agents/capabilities/brokered/`): a profile's credential with `PUT /v1/admin/secrets/http:<name>`, then a capability
     `{"brokered": [{"action": "http.request", "profile": "<name>", "base_url": "https://…", "methods": ["GET"], "auth": {"secret": "http:<name>"}}, …]}`
     added to a template. `GET /v1/agents/<id>/brokered?limit=&before=` is the agent's journal, newest first

## API clients

External systems ([docs/control-plane/api/clients/](../docs/control-plane/api/clients/), which owns the routes and their checks):
- **The operator's:** `POST /v1/admin/clients {name, grant}` (answers the token once: `nest_cli_<id>_<secret>`) ·
  `GET /v1/admin/clients` · `GET|PATCH /v1/admin/clients/<cli> {grant}` · `POST /v1/admin/clients/<cli>/rotate` ·
  `DELETE /v1/admin/clients/<cli>` (409 while its subtree lives) · `GET /v1/admin/clients/<cli>/secrets`. A grant is
  `{cells, credentials, mcp_urls, secrets, inject_hosts, egress_hosts, max_agents, max_sandboxes}` (`mcp_urls` is ignored;
  a stored grant's GitHub fields are dropped on read).
- **With its token** a client calls the owner routes (`auth: "owner"` in `src/index.ts`) on its own subtree only (anything
  else answers as an unknown id, 404), with `SpawnerOverrides`, and writes its catalog namespace
  (`GET /v1/catalog`, `GET|PUT|DELETE /v1/catalog/{templates,capabilities}/<client-name>/<entry>`, and
  `POST|GET|DELETE /v1/catalog/capabilities/<client-name>/<entry>/oauth` with its own public
  `GET /v1/oauth/clients/<cli>.json` and `GET /v1/oauth/callback/<cli>`).
- **Its own, with a client token only:** `GET /v1/clients/self`; its secrets (`src/lib/client-secrets.ts`),
  `PUT|DELETE /v1/clients/self/secrets/<name> {value, description?, expires_at?}` and `GET /v1/clients/self/secrets`
  (never a value); its webhook, `PUT /v1/clients/self/webhook {url}` (https; answers the signing secret once), to which
  ClientDO POSTs its agents' and sandboxes' events, signed (`Nest-Signature`), with retries (`src/lib/client-events.ts`).
- **Its sandboxes' additions,** in its templates, overrides, `POST /v1/sandboxes` and the live sandbox's client layer
  (`GET|PUT /v1/sandboxes/<id>/client-policy {egress?, inject?, env?, guards?}`): injection bindings naming its secrets
  within `inject_hosts`, egress rules within `egress_hosts`, env, and request guards that only refuse
  (`src/lib/client-egress.ts`, `src/lib/sandbox-env.ts`, `src/lib/client-guards.ts`).
- **Its agents' timers** (`src/lib/timers.ts`): `GET /v1/agents/<id>/timers`, `DELETE /v1/agents/<id>/timers/<name>`.

## Secrets and vars

| Name | Purpose |
|---|---|
| `ADMIN_TOKEN` | Admin API bearer token (Cloudflare Access replaces it later) |
| `HOST_TOKEN_SECRET` | HMAC key for host tokens, signed blob URLs and share links |
| `ROOT_CA_CERT_PEM`, `ROOT_CA_KEY_PEM` | Development proxy root CA (PKCS#8 ECDSA P-256 key), for a cell with no KMS key. Without them, `ALLOW_DEV_CA=1` mints a dev root. A cell with a KMS key derives its certificate instead and ignores them (`docs/sandbox/networking/egress/tls/`) |
| `AWS_IDENTITY_CERT_PEM` | AWS public certificate for the `rsa2048` identity signature (enables AWS enrollment) |
| `AWS_CELL_CREDENTIALS` | Secret: JSON object of cell → `{access_key_id, secret_access_key}` of `nest-<cell>-control-plane` (STONITH, the autoscaler, KMS). Without an entry the cell has no AWS access (no global fallback): STONITH waits for the host to fence, or for an operator |
| `PUBLIC_BASE_URL`, `HOST_TOKEN_TTL_MS`, `PROXY_CA_TTL_MS` | See `wrangler.jsonc` |
| `CELLS` | Optional comma-separated list of valid cells; when set, requests for other cells are refused |
| `SANDBOX_SUSPEND_IDLE_MS`, `SANDBOX_IDLE_TTL_MS` | A running sandbox with no agent working is suspended after the first (default 11 min); one without its own idle TTL is destroyed after dormant for the second (default 1 day; a cell's `sandbox_idle_ttl_ms` wins) |
| `CLIENT_WEBHOOK_TIMEOUT_MS` | One delivery to a client's webhook (default 10000); tests shorten it |
| `SANDBOX_RETENTION` | Generation retention (`src/lib/retention.ts`; docs/sandbox/state/#retention): `on` (the default: marks generations `deleting` and non-source memory unrooted; GC's first run after it turns on is dry) or `off` (an emergency stop) |
| `ALLOW_LOOPBACK_MCP` | `1` lets an mcp capability name a loopback URL (`http://127.0.0.1:…`): tests and local dev (the e2e harness) only; never set in a deploy |
| `ALLOW_LOOPBACK_BROKERED` | `1` lets an http profile name a loopback URL: tests and local dev only; never set in a deploy |
| `BROKERED_TIMEOUT_MS` | One brokered request's budget (default 30000) |
| `MCP_CALL_TIMEOUT_MS`, `MCP_LIST_TIMEOUT_MS` | The MCP proxy's budget for one forwarded `tools/call` (default 45000) and the connector's for listing one server's tools, `initialize` included (default 4000) |
| `MCP_ADMIT_WAIT_MS`, `MCP_RELIST_MS` | How long an MCP call waits for a slot on its server (default 10000), and how often a connector lists again while brains use its list (default 60000) |
| `NEST_DOMAIN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_TUNNEL_API_TOKEN` | Per-host tunnels (`src/lib/cloudflare.ts`): with all three set, a sandbox host's enrollment creates a Cloudflare Tunnel `<label>-<host>`, its ingress to the gateway on loopback and a proxied CNAME `<host>-gw-<label>.<zone>`, and `resolve` targets `wss://` that hostname (a tunnel host that serves none is not ready, never its loopback `gateway_url`). `NEST_DOMAIN` also names previews (`<port>-<sandbox>-preview-<label>.<zone>`) and share links (`<port>-<sandbox>-share-<label>.<zone>`, signed in the query). The token needs Account › Cloudflare One Connector: cloudflared › Edit and Zone › DNS › Edit. Unset: no tunnels; `resolve` uses the host's own `gateway_url`, and preview names use `nest.localhost` |
| `AWS_CELLS` | Per-cell AWS settings, written by the cell stacks: JSON object of cell → `{region, launch_template_id, subnet_ids, instance_types, on_demand_types?, spot?, max_hosts?, idle_grace_ms?, enroll_timeout_ms?, sandbox_reserve_mib?, max_sandboxes_per_host?, memory_commit_pct?, instance_memory_mib?, host_reserve_mib?, proxy_root_key_arn?, sandbox_idle_ttl_ms?, brain?}` (`src/lib/cells.ts`); `brain` is the brain hosts' `{launch_template_id, instance_types, on_demand_types?, spot?, max_hosts?, idle_grace_ms?, max_brains_per_host?}`. A cell without an entry is never scaled, and one without `brain` launches no brain host |

Secret values exist only in BrokerDO. Command bodies stored in FleetDO (and its resend queue) carry
`$nest-secret:<name>` references, resolved when the command is sent to a host.

## Known gaps

- **The two-system split** (`docs/architecture/`): the control plane's side of the seam is built.
  - BrokerDO holds each cell's binding signing key (`binding_key:<cell>`; `signBinding`, `bindingPublicKeys`); FleetDO sends
    `binding_key` after every hello; SandboxDO configures slots (`agent_attach`/`agent_detach`) and answers `resolve` only once
    the slot's result is in; AgentDO answers `hands_resolve`; `POST /v1/sandboxes/:id/resolve` serves a person or a harness.
  - Per-host tunnels: FleetDO creates one at a sandbox host's enrollment, advertises it only while the host reports it
    `connected`, deletes it on every path that marks a host dead, and sweeps leaks daily, touching only tunnels this cell
    recorded creating ([FleetDO](../docs/control-plane/durable-objects/fleet/)).
  - Host kinds: `HostKind` is `sandbox | brain`; `HostRole` names on the wire and in storage stay `burst | controller` this
    release, with the new names read too (`hostKind`, `roleName`; expand/contract, `dev/deploy.md`).
  - Every brain starts on a brain host with room (`FleetDO.placeBrain` over the pure `pickBrainHost` in `src/lib/placement.ts`),
    never on a sandbox host; with none the start waits and FleetDO launches one from the cell's `brain` section
    (`test/brain-hosts.test.ts`). AgentDO issues an agent epoch per start, and `agent_start.hands` carries the sandbox id only.
  - Not built: key rotation, the three desired versions, and gentle drains.
- **Generation retention** (`docs/sandbox/state/#restore-sources`, `#retention`; `src/lib/retention.ts`, pure): built, behind
  `SANDBOX_RETENTION`. Not built: fork pins.
- **Agent lifetimes** (`docs/agents/#lifetimes`, `src/lib/lifetimes.ts`): `agent_spawn`, `agent_stop` and `exit`; ephemeral
  agents; an end's cascade, sandbox release and record pruning; sandboxes' idle TTL. An operator's plain stop keeps the
  agent's slot and its next input lifts it; `POST /v1/agents/<id>/stop {end: true, destroy_sandbox?}` ends it for good.
  Not built: adoption and parking, budgets (fixed depth and live-children caps stand in), agent events to the operator
  (API clients get theirs).
- **Removed** (microkernel, `docs/README.md` principle 9): the task ledger, channels and workstreams. Their classes are
  deleted (migration `microkernel`). For one release the control plane still writes and sends a `ws_` value (records,
  `sandbox_create`, `agent_start`) for the previous release's hosts and runners, and `ToolDef.roles` as `[]`.
- **Behind the design** (`docs/agents/`): grants beyond `read_transcript` and `list` (and the `grant` tool), capability
  sources (`api`) and parameters. Taint is a conservative stand-in (an agent with hands or a web built-in, or one another
  agent's possibly tainted text reached, is tainted). The sink gate covers remote MCP tools, brokered actions and
  `egress_policy`; budgets and the hands journal aren't built. Session bytes are acked after the R2 put and flushed every
  5 s while working, where the design acks on the SQLite commit and flushes at turn boundaries. The contract changes are
  listed in `docs/interfaces/README.md`.
- **Platform tools without implementations** return `not_implemented`: `fork_sandbox`, `attach`, `checkpoint`, and the
  seeded `management` and `memory` capabilities' tools.
- **Metrics** (`docs/control-plane/metrics/`): not built. `/v1/health` makes one read-only round trip to each DO class
  (`src/lib/health.ts`).
- **Catalogs seeded before a seed step** keep their entries until the operator edits them (`docs/control-plane/durable-objects/catalog/`).
- **Security design** (`docs/control-plane/api/`, `docs/sandbox/networking/egress/tls/`): one `ADMIN_TOKEN` stands in for
  scoped, hashed operator tokens; there's no revocation counter; the CSR shape isn't enforced; BrokerDO doesn't audit
  static secret pushes or binding mints.
- **Lifecycle design** (`docs/control-plane/durable-objects/sandbox/`): typed placement claims, loss records, fork pins, the
  pause tier and restore-ABI sets aren't built. Built: placement packing (`test/placement.test.ts`), idle suspend, lazy
  wake, eviction, the spot drain, dropping leases a restarted nestd doesn't report, and the autoscaler per host kind
  (`AWS_CELLS`).
- **Not built:** Cloudflare Access applications from the control plane (the `edge` inframe stack manages them; the control
  plane only stores the service token), the preview and share Worker routes (their URLs are minted, nothing routes
  them), the api-loop backend (deferred).
- **Host-side behavior is driven, not modeled.** The control plane issues create (including re-place and reassign),
  destroy, fence, suspend (idle and spot drains), resume (lazy wake) and turn-end checkpoints; fork, archive and drain are
  never sent.
- **Commands aren't coalesced:** each `issueCommands` call is one `commands` batch, sent in seq order through the host's
  send chain.
- **Delivery semantics to know:** platform tool calls are at least once across an AgentDO eviction (a call cut off
  mid-dispatch runs again when redelivered); a turn cut off by a brain restart comes back as a `recovery` turn.
