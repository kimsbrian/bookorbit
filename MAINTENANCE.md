# Fork Maintenance Strategy

This document defines how `kimsbrian/bookorbit` tracks upstream `bookorbit/bookorbit` releases, reviews and preserves fork customizations, validates changes, and prepares builds for self-hosted Unraid deployment.

## Branching and Release Tracking Model

- **`main`** is the customized production branch for this fork. Never rewrite `main` history (no force-pushes).
- **Track stable upstream releases only**: sync against official upstream release tags (`vX.Y.Z` published in `bookorbit/bookorbit` GitHub Releases), not every commit on upstream `main`.
- **Use temporary update branches and pull requests**: all upstream updates land on `main` through a reviewable PR from a temporary branch (for example, `update/upstream-vX.Y.Z`).
- **Automatic merge with branch protection**: PRs ready for deployment use GitHub native auto-merge (`gh pr merge <PR_NUMBER> --auto --merge`) and must pass all required checks and branch protection rules. If compatibility cannot be established, leave the PR open and notify the owner.

## Git Remotes

Configure two remotes in local checkouts:

```bash
git remote add upstream https://github.com/bookorbit/bookorbit.git
git fetch upstream --tags
```

- `origin`: `https://github.com/kimsbrian/bookorbit.git`
- `upstream`: `https://github.com/bookorbit/bookorbit.git`

## Upstream Update Workflow

Follow this procedure whenever adopting a new stable upstream release `vX.Y.Z`:

### 1. Inspect the Upstream Release

- Read the upstream GitHub Release notes for all versions between the currently synced tag and `vX.Y.Z`.
- Check for breaking changes, required environment variable changes, and PostgreSQL migration notes.
- Inspect upstream changes touching auth, OIDC, user management, and admin UI:
  ```bash
  git fetch upstream --tags
  git log --oneline <current-upstream-tag>..vX.Y.Z -- \
    server/src/modules/auth/ \
    server/src/modules/user/ \
    server/src/common/services/authentication-policy.service.ts \
    server/src/db/schema/auth.ts \
    server/src/db/schema/oidc.ts \
    client/src/features/admin/ \
    client/src/features/auth/
  ```

### 2. Create a Temporary Update Branch

```bash
git checkout main
git pull origin main
git checkout -b update/upstream-vX.Y.Z
git merge --no-ff vX.Y.Z
```

- Resolve any merge conflicts carefully, preserving upstream improvements while keeping fork customizations intact.

### 3. Semantic Review Against `CUSTOMIZATIONS.md`

Clean git merges are not sufficient. Review the upstream diff semantically against every entry in [CUSTOMIZATIONS.md](CUSTOMIZATIONS.md):

- **`CUST-01` (Admin user creation with `DISABLE_LOCAL_AUTH=true`)**: Check `UserService.createUser()`, `UserController`, `UsersPage.vue`, `UserFormDrawer.vue`, `useUserForm.ts`, and any new attention-band or password-policy checks.
- **`CUST-02` (Google OIDC verified-email linking)**: Check `OidcClaimExtractorService`, `OidcService.findOrProvisionUser()`, `UserRepository` email queries, and `OidcAutoProvision` DTO/types.
- **`CUST-03` (Prevent shared accounts from OIDC loops)**: Check `OidcService`, `AuthService.canActNow()`, `MagicLinkService`, and client auth guards for any new paths that could link or authenticate `shared` accounts via OIDC.
- **`CUST-04` (Invite-only access)**: Verify `autoProvision.enabled = false` still rejects unlinked/unknown users and never creates accounts.
- **`CUST-05` (Preserve existing identities and data)**: Verify `oidc_identities` lookup still runs first and existing user data/links remain untouched.
- **`CUST-06` (GHCR fork publishing & metadata)**: Verify `Dockerfile` keeps `org.opencontainers.image.source="https://github.com/kimsbrian/bookorbit"` and `.github/workflows/container-image.yml` keeps `update_main=true` for both `workflow_run` and `workflow_dispatch` on `main`.
- **`CUST-07` (GitHub Actions workflow hygiene)**:
  - Ensure the intentionally deleted upstream-only workflows remain deleted and are never blindly restored during merges:
    - `.github/workflows/labeler.yml`
    - `.github/workflows/release.yml`
    - `.github/workflows/crowdin-branch-cleanup.yml`
    - `.github/workflows/crowdin-source-sync.yml`
    - `.github/workflows/crowdin-translations.yml`
    - `.github/workflows/repo-charts.yml`
    - `.github/workflows/stale-prs.yml`
    - `.github/workflows/stale.yml`
  - Review any newly introduced upstream workflow files under `.github/workflows/` for relevance to personal Unraid deployment before adopting them; do not blindly enable upstream community, Crowdin, or release automation.
  - Preserve upstream improvements to the retained workflows (`ci.yml`, `container-image.yml`, `e2e.yml`, `e2e-runner.yml`) where compatible with our deployment model, while keeping the scheduled nightly `cron` trigger and upstream `BO-<issue>` branch/issue-reference checks removed from `ci.yml`.
- **Schema check**: Confirm this fork still introduces no custom Drizzle schema diffs or migrations that could collide with upstream migrations.

### 4. Evaluate Upstream Replacement Opportunities

- For each customization in [CUSTOMIZATIONS.md](CUSTOMIZATIONS.md), check whether the new upstream release provides a native implementation that satisfies our requirements.
- If upstream natively solves a customization:
  - Remove the fork-specific code for that customization (either in the update PR or a dedicated follow-up PR).
  - Keep regression tests verifying the upstream native behavior satisfies our Unraid deployment requirements.
  - Mark the customization as retired or remove it from [CUSTOMIZATIONS.md](CUSTOMIZATIONS.md).

### 5. Run Verification and Regression Tests

Run targeted regression tests covering all custom behaviors, plus workspace checks:

- Server unit tests (including custom auth, OIDC, and user creation regression tests):
  ```bash
  cd server && pnpm test
  ```
- Client unit tests (including admin user form/page tests):
  ```bash
  cd client && pnpm test
  ```
- Lint and formatting checks per [AGENTS.md](AGENTS.md):
  ```bash
  cd server && npx eslint .
  cd client && npx eslint .
  ```

### 6. Open Pull Request and Enable Auto-Merge

- Push the temporary branch (`update/upstream-vX.Y.Z`) to `origin` and open a PR against `main`.
- Include in the PR description:
  - Target upstream release tag (`vX.Y.Z`) and link to upstream release notes.
  - Semantic review summary for each item in [CUSTOMIZATIONS.md](CUSTOMIZATIONS.md).
  - Note of any customization retired in favor of upstream native support.
  - Test and verification results.
- If compatibility is established and the PR is ready for deployment, enable GitHub native auto-merge (`gh pr merge <PR_NUMBER> --auto --merge`) per the policy below.
- If compatibility cannot be established, leave the PR open without auto-merge and notify the owner.
- Delete the temporary update branch after merge.

## Automatic Merge Policy

For every PR created by an agent that is ready for deployment:

- Enable GitHub native auto-merge using:
  ```bash
  gh pr merge <PR_NUMBER> --auto --merge
  ```
- Only enable auto-merge on PRs created by the agent from branches within `kimsbrian/bookorbit`.
- Never bypass branch protection.
- Never use `--admin`.
- Never merge unrelated PRs.
- If required checks fail, investigate and fix them.
- If compatibility cannot be established, leave the PR open without auto-merge and notify the owner.

## Container Publishing (Unraid Deployment)

- Container images are published to GHCR via the retained `.github/workflows/container-image.yml` workflow using the built-in `GITHUB_TOKEN` (no additional secrets required).
- Published tags:
  - `ghcr.io/kimsbrian/bookorbit:main` (updated automatically after successful `CI` on `main` and on manual `workflow_dispatch` builds from `main`).
  - `ghcr.io/kimsbrian/bookorbit:sha-<12-char-sha>` (immutable multi-arch `linux/amd64` + `linux/arm64` rollback tags).
- `Dockerfile` sets `org.opencontainers.image.source="https://github.com/kimsbrian/bookorbit"` so GHCR associates packages with this fork.

## Operational Safety and Rollback

- Always back up the PostgreSQL database on Unraid before deploying an upstream release that includes new Drizzle migrations.
- Keep the previous known-good container image `sha-<short>` tag or digest recorded so Unraid can roll back quickly if an issue appears after deployment.
- Keep fork customizations minimal and decoupled from upstream schema changes so rolling back or switching back to upstream remains straightforward.
