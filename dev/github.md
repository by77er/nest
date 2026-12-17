# GitHub

How nest's agents reach this repo, and the repo settings that bound what they can merge. **Decided:** a GitHub App from the start, whose tokens the [projects](../projects/README.md) app mints (nest's kernel mints none: [no repo tokens](../docs/sandbox/networking/egress/policy/#no-repo-tokens)); low-risk changes auto-merge, and `CODEOWNERS` paths need me. Built: `CODEOWNERS`, the repo settings and branch protection below, the `production` environment, the App, installed on `by77er/nest`, and the reviewer: the [projects](../projects/README.md) app's `nest-projects/review` check. Not built: the bindings below.

## The App

One App, owned by me and installed only on `by77er/nest`.

| Repository permission | Why |
|---|---|
| Contents: read and write | Push branches |
| Administration: read and write | The projects app pins its review check in `main`'s branch protection when it attaches the repo, and writes its merge settings |
| Pull requests: read and write | Open PRs, comment, enable auto-merge |
| Issues: read and write | Pick up and file work |
| Checks: read and write | Read CI; post the `nest-projects/review` check |
| Actions: read and write | Read logs; dispatch `rollback.yml` |
| Workflows: read and write | Push changes to `.github/workflows/` (merging them still needs me) |
| Deployments: read | See deploy outcomes and the pause |
| Metadata: read | Required |

- **Webhook:** the App's one webhook points at the coordination integration that delivers GitHub events to agents ([principle 9](../docs/README.md#principles); the projects app's `/hooks/github` consumes it, unverified from GitHub's side), with the secret shown to me once. Events: `pull_request`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, `issues`, `issue_comment`, `check_run`. `/hooks/github` acknowledges `pull_request_review_thread` and ignores it, as it does any event it doesn't handle: nothing in the projects app reads review threads, so unsubscribing it changes nothing. Designed, not yet subscribed: `check_suite`, `workflow_run`, `push`, `deployment_status`. It covers every repo the App is installed on, so no per-repo webhook permission is needed.
- **Administration is for the projects app's own calls** (`attach` and `repoSettings` in `projects/src/github.ts`), never minted for a sandbox: a worker's token has `contents` and `pull_requests` (and `workflows` when the project turns it on), the others' only read ([the sandboxes' GitHub access](../projects/README.md#the-sandboxes-github-access)). So the App can change branch protection (and, per GitHub, repository settings such as environments; unverified here); no sandbox's token can. The App has no Secrets permission: it can't read or change Actions secrets.
- **Commits** are authored as the App's bot user, so history shows which changes agents made.

**Bindings** (designed; today the projects app gives each sandbox one token, `gh_push` for workers and `gh_read` for the rest, [the sandboxes' GitHub access](../projects/README.md#the-sandboxes-github-access)). The app narrows each token to these:

| Binding | Used by | Permissions |
|---|---|---|
| `github:dev` | Workers, injected in their sandboxes | contents, pull requests, workflows: write; checks, actions, issues: read |
| `github:review` | Reviewers, through the app's own GitHub writes (`gh_write`, [repo maintenance](repo-maintenance.md)) | checks, pull requests: write; contents: read |
| `github:ops` | The maintainer and the monitor, through the app's own GitHub writes and `github_ro` | issues, pull requests, actions: write; contents, checks, deployments: read |

## Repo settings

| Setting | Value |
|---|---|
| Visibility and plan | Public. Branch protection on a private repo would need **GitHub Pro** (or a Team organization), and users report rulesets not enforcing on personal private repos even on Pro (unverified), so `main` uses classic branch protection, which GitHub reports as enforced |
| Branch protection on `main` | Require a pull request, 0 approvals, review from Code Owners. Required checks: `ci-ok` (from GitHub Actions; it aggregates every CI job) and `nest-projects/review` (pinned to the App as its source, so a same-named check from anything else doesn't count; the projects app requires it when it attaches the repo). Not "up to date before merging": PR CI already runs on the merge with `main`, and deploys wait for CI on `main`. No force pushes or deletions. Administrators (me) may bypass |
| Merging | Allow auto-merge; squash only; delete head branches |
| Actions | Workflow permissions read-only; Actions may not create or approve pull requests |
| Environment `production` | Deployment branches: `main` only. Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ANALYTICS_TOKEN`, `CLOUDFLARE_TUNNEL_API_TOKEN` (the Worker secret the deploy writes; [setup](../docs/setup/)), `CLOUDFLARE_ACCESS_API_TOKEN` (the `edge` stack's apply, and the projects app's stack in `deploy-projects-infra.yml`), `NEST_ADMIN_TOKEN` (the dashboard Worker's secret, written by `deploy-dashboard.yml`), `PROJECTS_NEST_CLIENT_TOKEN`, `PROJECTS_NEST_WEBHOOK_SECRET`, `PROJECTS_GITHUB_WEBHOOK_SECRET` (the projects Worker's secrets, written by `deploy-projects.yml`) |

- **A branch's workflow can't reach deploy secrets.** Same-repo PRs run their own workflow files, but the environment refuses any ref but `main`, and CI itself holds no secrets.
- **Workflow tokens can't fake the review:** a `GITHUB_TOKEN` check comes from GitHub Actions, not the App, so it fails the source pin.

## Merge policy

- **Low-risk** means no `CODEOWNERS` path changed. Such a PR merges when CI and `nest-projects/review` pass.
- **`CODEOWNERS` paths** need my approval as well:
  - the gates: `.github/`, `scripts/`, `AGENTS.md`, `.claude/`, and the toolchain, lint, dependency and secret-scanning configs;
  - dependency manifests and lockfiles;
  - deploy config and DO migrations;
  - API auth, BrokerDO, host identity, the root CA and EC2 access;
  - the authority checks (`control-plane/src/authz/`);
  - nest-proxy, the runner, and Claude Code's launch config and managed settings;
  - sandbox networking and drivers;
  - cloud infrastructure (`deploy/`), `docs/security/` and `dev/`.
- **"Low-risk" isn't "can't leak":** any control-plane module runs with every binding, and host code runs as root. Agent review is enough there only because nothing from outside reaches this repo's workers (see [why auto-merge is safe enough](repo-maintenance.md#why-auto-merge-is-safe-enough)). CI, the health window and rollback cover honest mistakes.
- **Widening:** I move paths out of `CODEOWNERS` as trust grows, and that change itself needs me.
