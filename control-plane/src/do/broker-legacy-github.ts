// The one drop in BrokerDO (phase C5, dev/rollout/2026-12-17-drop-kernel-github-tables.md): the tables the
// kernel's GitHub minting kept, read and written by nothing since it went (2026-11-15). BrokerDO calls it at
// each start; on a BrokerDO that has already dropped them it does nothing. The drop is fenced to this file
// (scripts/fences.toml), so the rest of BrokerDO, which holds secret values, stays expand-only.

/**
 * The tables the kernel's GitHub minting kept (installation tokens, installations, the App's identity, repo owners,
 * accounts and logins, lookup budgets) and the tokens it minted for sandboxes (`injections`).
 */
export const LEGACY_GITHUB_TABLES = [
  "github_tokens", "github_installations", "github_repo_owners", "github_installation_accounts", "github_account_logins",
  "github_lookup_budget", "github_account_repos", "github_app_installations", "github_app_identity", "injections",
];

/**
 * Drop {@link LEGACY_GITHUB_TABLES}. The `inject:<binding>:<sandbox>` secrets that `injections` still names go
 * first, as every start since 2026-11-15 did, so an operator's static binding of that name never resolves to a
 * token minted before, for a BrokerDO that hasn't started since. `secrets` must exist.
 */
export function dropLegacyGithubTables(sql: SqlStorage): void {
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'injections'").toArray().length) {
    sql.exec("DELETE FROM secrets WHERE name IN (SELECT 'inject:' || binding || ':' || sandbox FROM injections)");
  }
  for (const table of LEGACY_GITHUB_TABLES) sql.exec(`DROP TABLE IF EXISTS ${table}`);
}
