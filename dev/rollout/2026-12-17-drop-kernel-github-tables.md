# The kernel's GitHub minting tables go (2026-12-17)

Phase C5 of taking service integrations out of nest's kernel ([decisions](../../docs/README.md#settled-decisions)), as [the C3 rollout](2026-11-15-kernel-github-minting.md) left it: the tables BrokerDO kept for the release before minting went, and the purges at start that kept those tables from being used.

- **Not a one-way deploy, and no ordering constraint.** No new Durable Object class, table, column, route or wire field.
- **What changes at deploy:**
  - BrokerDO drops `github_tokens`, `github_installations`, `github_repo_owners`, `github_installation_accounts`, `github_account_logins`, `github_lookup_budget`, `github_account_repos`, `github_app_installations`, `github_app_identity` and `injections` at each start (`control-plane/src/do/broker-legacy-github.ts`, the only file the expand-only fence allows the drop in). Nothing has read or written them since 2026-11-15. Before `injections` goes, the `inject:<binding>:<sandbox>` secrets it names are deleted, as every start since then did, for a BrokerDO that hasn't started since.
  - `BrokerDO.forgetInjections` answers at once and does nothing. SandboxDO's destroy no longer calls it.
  - SandboxDO no longer deletes the kv keys the minting read (`agent_repos`, `agent_read_repos`, `github_push`, `agent_github_push`, `read_token`) at each start. Every SandboxDO that started since 2026-11-15 already deleted them, and nothing reads one that hasn't.
- **The gap after the deploy:**
  - A SandboxDO of the previous release calls this BrokerDO's `forgetInjections` at a destroy: it answers.
  - This SandboxDO with a BrokerDO of the previous release: it no longer calls `forgetInjections`, and that BrokerDO's start already emptied `injections`.
- **What a `wrangler rollback` does:** the previous BrokerDO creates the tables again, empty, and nothing writes them. Its purges find nothing. No minted token comes back: nothing mints. A rollback as far as a release from before 2026-11-15, which minted, would find the tables as that release creates them at its first start: empty, so it starts its caches cold.
- **Shim to drop, a release later:** `BrokerDO.forgetInjections`, once no SandboxDO of the release before this one can call it.
- **The drop itself, later:** `dropLegacyGithubTables` (`control-plane/src/do/broker-legacy-github.ts`) and its allow entry in `scripts/fences.toml` go once no version that creates the tables can be rolled back to. Until then a rollback and a roll forward would leave them, empty, without it.
- **Left of the plan:** a fence refusing `github` in kernel source, and the comments and test naming `nest-ph-github` once no sandbox with an older image's disk remains.
