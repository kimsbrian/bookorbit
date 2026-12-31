# Fork Customizations

This repository (`kimsbrian/bookorbit`) is a personal fork of `bookorbit/bookorbit` maintained for a self-hosted Unraid deployment.

This document is the source of truth for every intentional deviation from upstream. Keep customizations small, well-tested, and localized so upstream release merges stay predictable.

## Design Principles

- **Invite-only by default**: OIDC auto-provisioning remains disabled (`autoProvision.enabled = false`) and self-registration remains off when local auth is disabled.
- **Zero data loss**: Existing users, linked `oidc_identities`, legacy `users.oidc_subject` / `users.oidc_issuer` fields, permissions, library access, and reading data must be preserved across logins and upgrades.
- **No unnecessary schema changes**: Reuse existing PostgreSQL tables, columns, and indexes (`users.email`, `users_email_lower_uidx`, `users.provisioning_method`, `oidc_providers.auto_provision`, `oidc_identities`) rather than adding fork-specific Drizzle migrations.
- **Prefer upstream**: If upstream ships a native equivalent for any item below, retire the fork customization during an upstream update review.

## Customization Inventory

| ID        | Summary                                                                        | Status      | Schema Changes | Primary Touchpoints                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------ | ----------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CUST-01` | Allow admins to create normal users when `DISABLE_LOCAL_AUTH=true`             | Implemented | None           | `server/src/modules/user/user.service.ts`, `client/src/features/admin/UsersPage.vue`, `client/src/features/admin/UserFormDrawer.vue`, `client/src/features/admin/composables/useUserForm.ts` |
| `CUST-02` | Automatic Google OIDC linking by verified email only (skipping username match) | Implemented | None           | `server/src/modules/auth/oidc/oidc.service.ts`, `server/src/modules/user/user.repository.ts`, `server/src/modules/user/user.service.ts`, `client/src/locales/en.json`                        |
| `CUST-03` | Prevent shared accounts from entering OIDC login loops                         | Implemented | None           | `server/src/modules/auth/oidc/oidc.service.ts`                                                                                                                                               |
| `CUST-04` | Preserve invite-only access with auto-provisioning disabled                    | Enforced    | None           | `server/src/modules/auth/oidc/oidc.service.ts`, `server/src/modules/auth/auth.service.ts`                                                                                                    |
| `CUST-05` | Preserve existing linked identities and user data                              | Enforced    | None           | `server/src/modules/auth/oidc/oidc.service.ts`, `server/src/modules/user/oidc-identity.repository.ts`                                                                                        |
| `CUST-06` | Publish fork Docker images to GHCR (`main` + `sha-*`) with fork OCI source     | Implemented | None           | `.github/workflows/container-image.yml`, `Dockerfile`                                                                                                                                        |
| `CUST-07` | Remove upstream-only GitHub Actions workflows and nightly scheduled CI         | Implemented | None           | `.github/workflows/ci.yml`, deleted upstream-only workflow files                                                                                                                             |

---

## Detailed Specifications

### CUST-01: Create Normal User Accounts When `DISABLE_LOCAL_AUTH=true`

**Upstream behavior:**

- `UserService.createUser()` calls `authenticationPolicy.assertPasswordLoginEnabled()`, which rejects `POST /api/v1/users` with `403 Forbidden` (`PASSWORD_AUTH_DISABLED`) whenever `DISABLE_LOCAL_AUTH=true`.
- It also always generates a password reset/invitation token and sets `isDefaultPassword: true`.
- In the admin UI, `UsersPage.vue` changes the create button to "Create shared account", and `UserFormDrawer.vue` forces `isSharedAccount = true` while hiding the shared-account toggle when `!passwordLoginEnabled`.

**Implemented fork behavior:**

- Administrators with `Permission.ManageUsers` can create normal (`provisioningMethod: 'local'`) user accounts via `POST /api/v1/users` when `DISABLE_LOCAL_AUTH=true`.
- When `DISABLE_LOCAL_AUTH=true`:
  - A 32-byte random high-entropy password hash is stored to satisfy the `NOT NULL` column constraint without changing the schema.
  - `isDefaultPassword` is set to `false` so the account is not stuck in the admin attention band for an unusable default password.
  - No password reset/invitation token is generated or returned (`resetUrl` and `resetLinkExpiresAt` are omitted).
  - Password login, `/forgot-password`, `/reset-password`, and self-registration remain disabled.
- When `DISABLE_LOCAL_AUTH=false`, existing password invitation behavior is preserved unchanged.
- In the admin UI:
  - `UsersPage.vue` keeps the "Create user" action in both local-auth and SSO-only modes.
  - `UserFormDrawer.vue` defaults to normal user creation while keeping the optional shared-account checkbox available to superusers only (matching `POST /api/v1/users/shared`), and displays "Single sign-on" for all non-shared accounts ("Magic link" for shared accounts) when `passwordLoginEnabled` is `false`.
  - `useUserForm.ts` handles create responses without `resetUrl` / `resetLinkExpiresAt` cleanly without opening the password-reset modal.

**Regression tests:**

- `server/src/modules/user/user.service.test.ts`: verifies `createUser` in both local-auth-enabled and SSO-only modes.
- `client/src/features/admin/__tests__/UserFormDrawer.spec.ts`: verifies default normal user creation without reset link, optional shared account creation for superusers only, and sign-in method display labels across provisioning methods in both local-auth and SSO-only modes.
- `client/src/features/admin/__tests__/UsersPage.spec.ts`: verifies "Create user" action is shown for both `passwordLoginEnabled: true` and `false`.

**Upstream retirement criteria:**

- Upstream allows pre-provisioning normal/OIDC-ready accounts in SSO-only (`DISABLE_LOCAL_AUTH=true`) mode without requiring local password login.

---

### CUST-02: Automatic Google OIDC Linking by Verified Email Only

**Upstream behavior:**

- `OidcService.findOrProvisionUser()` only links local accounts by exact `username` match (`userService.findByUsernameExact(claims.username)`) when `autoProvision.allowLocalLinking` is `true`.
- Google OIDC does not provide `preferred_username`, so `claims.username` falls back to `email` or `sub`, which fails to match pre-created local accounts whose usernames differ from their Google email address.
- `UserRepository.findByEmail()` performs a case-sensitive match (`eq(users.email, email)`), even though the database enforces case-insensitive uniqueness via `users_email_lower_uidx`.

**Implemented fork behavior:**

- Before consuming any UserInfo response claims, `OidcService.handleCallback()` verifies that `userinfo.sub` is a non-empty string matching the validated ID token `sub` (OIDC Core Section 5.3.2), rejecting mismatched or missing subjects with `UnauthorizedException`.
- Existing `(providerId, oidcSubject)` identity links in `oidc_identities` always run first (`CUST-05`).
- For Google OIDC (`https://accounts.google.com` or `accounts.google.com`), when no identity exists and `autoProvision.allowLocalLinking` is `true`:
  - Username matching (`findByUsernameExact`) is skipped completely.
  - Linking uses verified email ONLY, read directly from the validated Google ID token (`idTokenClaims`), never from `userInfo`.
  - Requires `idTokenClaims.email_verified === true` (strict boolean) and a non-empty `idTokenClaims.email`.
  - Requires either a Gmail address (`@gmail.com` or `@googlemail.com`) or a non-empty Google Workspace hosted domain (`hd`) claim in the validated ID token.
  - Matches `users.email` case-insensitively via `UserRepository.findByEmailIgnoreCase()` (backed by `users_email_lower_uidx`).
  - Never automatically links inactive (`active === false`), shared (`provisioningMethod === 'shared'`), superuser (`isSuperuser === true`), or already-linked-on-this-provider accounts.
  - Persists the link in `oidc_identities` and legacy `users.oidc_subject` / `users.oidc_issuer` columns, emitting `AuditAction.OidcIdentityLinked`.
- For non-Google OIDC providers, existing username-based linking behavior is preserved (with the `shared` account guard from `CUST-03`).
- `client/src/locales/en.json` updates `settings.oidc.form.allowLocalLinkingHint` to describe Google verified-email linking vs. username matching for other providers.

**Regression tests:**

- `server/src/modules/auth/oidc/oidc.service.test.ts`:
  - Google email matching one account's username and another account's email links only the email-matching account and never calls `findByUsernameExact`.
  - Case-insensitive Gmail matching and Google Workspace `hd` claim matching.
  - Rejection of missing email, `email_verified: false`, missing `email_verified`, string `'true'`, and non-Gmail email without `hd`.
  - Refusal to auto-link inactive, shared, or superuser accounts.
  - Preservation of username-based linking for non-Google providers.

**Upstream retirement criteria:**

- Upstream adds native Google verified-email local account linking with equivalent safety guards while keeping `autoProvision.enabled = false` independent.

---

### CUST-03: Prevent Shared Accounts From Entering OIDC Login Loops

**Upstream behavior:**

- `OidcService.generateLinkState()` blocks `shared` accounts from manually linking OIDC, but `OidcService.findOrProvisionUser()` did not reject `provisioningMethod === 'shared'` during auto-linking or OIDC login.
- `AuthService.canActNow()` rejects authenticated requests from `shared` accounts without an active magic link, causing an OIDC callback -> 401 -> `/login` redirect loop if a shared account resolved via OIDC.

**Implemented fork behavior:**

- `OidcService.findLocalLinkingCandidate()` never returns a `shared` account (for Google or non-Google providers).
- `OidcService.findOrProvisionUser()` rejects any resolved `shared` account with `UnauthorizedException` before calling `authService.issueTokensForUser()`.

**Regression tests:**

- `server/src/modules/auth/oidc/oidc.service.test.ts`: verifies shared accounts are rejected both when auto-linking (Google and non-Google) and when an existing `oidc_identities` row points to a shared account, without issuing tokens.

**Upstream retirement criteria:**

- Upstream blocks `shared` accounts in both OIDC auto-linking and OIDC login resolution.

---

### CUST-04: Preserve Invite-Only Access With Auto-Provisioning Disabled

**Invariant:**

- `autoProvision.enabled` and `autoProvision.allowLocalLinking` remain independent.
- When `autoProvision.enabled` is `false` and `autoProvision.allowLocalLinking` is `true`, unmatched or ineligible OIDC logins are rejected with `OidcErrorCode.USER_NOT_PROVISIONED` and `userService.createOidcUser` is never called.
- Self-registration remains disabled when `DISABLE_LOCAL_AUTH=true`.

**Regression tests:**

- `server/src/modules/auth/oidc/oidc.service.test.ts`: verifies `createOidcUser` is never called when `autoProvision.enabled` is `false`.

---

### CUST-05: Preserve Existing Linked Identities and User Data

**Invariant:**

- `oidc_identities` lookup by `(provider.id, claims.subject)` always takes precedence over local linking.
- Existing linked users continue logging in with their existing account, permissions, library access, and reading history even if their email changes or `allowLocalLinking` is `false`.

**Regression tests:**

- `server/src/modules/auth/oidc/oidc.service.test.ts`: verifies existing `(providerId, subject)` links for Google sign in directly without invoking `findByUsernameExact` or `findByEmailIgnoreCase`.

---

### CUST-06: GHCR Fork Publishing and Image Source Metadata

**Implemented fork behavior:**

- `.github/workflows/container-image.yml` sets `update_main=true` for both `workflow_run` (after successful `CI` on `main`) and manual `workflow_dispatch` runs from `main`, publishing both `ghcr.io/kimsbrian/bookorbit:main` and `ghcr.io/kimsbrian/bookorbit:sha-<12-char-sha>` using the built-in `GITHUB_TOKEN`.
- `Dockerfile` sets `org.opencontainers.image.source="https://github.com/kimsbrian/bookorbit"` so GHCR associates published packages with this fork.

---

### CUST-07: GitHub Actions Workflow Cleanup

**Implemented fork behavior:**

- Removed 8 upstream-only community, Crowdin, chart, and release workflows that are not applicable to this personal fork:
  - `.github/workflows/labeler.yml`
  - `.github/workflows/release.yml`
  - `.github/workflows/crowdin-branch-cleanup.yml`
  - `.github/workflows/crowdin-source-sync.yml`
  - `.github/workflows/crowdin-translations.yml`
  - `.github/workflows/repo-charts.yml`
  - `.github/workflows/stale-prs.yml`
  - `.github/workflows/stale.yml`
- Retained the 4 core workflows:
  - `.github/workflows/ci.yml`
  - `.github/workflows/container-image.yml`
  - `.github/workflows/e2e.yml`
  - `.github/workflows/e2e-runner.yml`
- Removed the scheduled nightly `cron` trigger from `.github/workflows/ci.yml`, keeping `push` (`main`), `pull_request` (`main`), and `workflow_dispatch` triggers.
- Removed upstream `BO-<issue-number>-<description>` branch naming, GitHub issue existence, and mandatory closing-keyword issue reference checks from `pr-conventions` in `.github/workflows/ci.yml` (fork issues are disabled), while preserving localization policy checks, commitlint, linting, type checking, tests, builds, and quality gates.
- Updated `client/scripts/locale-configuration.mjs` so `assertCrowdinTargetConfiguration()` skips only workflow `add-paths` validation when the default `.github/workflows/crowdin-translations.yml` file is absent (`ENOENT`), while preserving all other locale validation (`crowdin.yml` and `scripts/classify-crowdin-pr.sh`), continuing to validate the workflow if present, and never suppressing unrelated filesystem errors.
- Application localization, translations, and locale catalogs are completely untouched.

**Regression tests:**

- `client/scripts/sync-crowdin-translations.spec.mjs`: verifies `assertCrowdinTargetConfiguration()` passes when the default Crowdin workflow is absent, validates workflow `add-paths` and rejects drift when a workflow file exists, and propagates filesystem errors (`ENOENT` for explicit custom paths, `EISDIR` for unreadable targets).

**Upstream merge policy:**

- Preserve these workflow deletions across upstream merges; do not blindly restore deleted upstream automation.
- Review any newly introduced upstream workflow files for relevance to personal Unraid deployment before adopting them.
- Adopt upstream improvements to the 4 retained workflows where compatible with our deployment model.

---

### CUST-08: StaleDeliverySourceException Prevention and Single-File Recovery in Send to Kindle

**Problem solved:**

In `ScannerService.resolveExistingFilePath()` (and equivalent `processFile()` / `refreshRegisteredFile()` paths), filesystem `fileStat` was captured before `waitForStability()` and reused afterward, while the boolean return value of `waitForStability()` was ignored. If metadata write-back or another operation modified a file during the stability wait, the scanner could hash the newer file contents on disk while persisting the stale `sizeBytes`, `mtime`, and `ino` without compare-and-swap (CAS), leaving the database with a current `fileHash` paired with outdated stat metadata. Subsequent Send to Kindle deliveries then failed with `StaleDeliverySourceException`.

**Implemented fork behavior:**

1. **Scanner prevention (`server/src/modules/scanner/scanner.service.ts`, `server/src/modules/scanner/scanner.repository.ts`)**:
   - Refresh `sizeBytes`, `mtime`, and `ino` via `stat(..., { bigint: true })` after `waitForStability()` completes.
   - Respect `waitForStability()` returning `false` by skipping the update/create when a file remains unstable.
   - Re-verify filesystem stat and `SelfWriteRegistry.isSuppressed()` after hashing so persisted `sizeBytes`, `mtime`, `ino`, and `fileHash` always describe the same file revision.
   - Include `libraryFolderId` and `updatedAt` in `ScannerRepository.findBookFilesByLibraryFolder()` and pass CAS expectations to `ScannerRepository.updateBookFile()` in `resolveExistingFilePath()` so stale scanner writes cannot overwrite newer database records (such as concurrent metadata write-back).
   - Expose `ScannerService.rescanRegisteredFileAndWait()` reusing `refreshRegisteredFile()` with per-`fileId` in-flight deduplication.
2. **Single-file automatic recovery in email delivery (`server/src/modules/email/email-send-orchestrator.service.ts`, `server/src/modules/email/email.module.ts`)**:
   - When `DeliveryArtifactService.prepare()` throws `StaleDeliverySourceException`, trigger `ScannerService.rescanRegisteredFileAndWait()` for only the affected registered file (never a full-library rescan).
   - Await repair, reload the `book_files` row via `EmailBookReadRepository.findFileForBook()`, reject recovery if `fileHash` or `absolutePath` changed, and retry preparation at most once while preserving pinned `sourceRevision` checks.
   - Never retry SMTP transmission as part of stale-source repair, and never attempt repair for unsafe paths or non-stale errors.
3. **Diagnostics (`server/src/modules/book/delivery-artifact.service.ts`, `server/src/modules/email/email-send-orchestrator.service.ts`)**:
   - `StaleDeliverySourceException` records `mismatchedFields` (`mtime`, `sizeBytes`, `ino`).
   - Structured `[delivery.prepare]` and `[email.delivery_repair]` logs emit `bookId`, `fileId`, differing fields, and repair outcomes without exposing user emails or credentials.

**Database schema impact:**

- None. Reuses existing `book_files` columns and `ScannerRepository.updateBookFile()` CAS support.

**Regression tests:**

- `server/src/modules/scanner/scanner.service.test.ts`: file modification during `waitForStability()`, `waitForStability()` returning `false`, mid-hash mutation abort, concurrent metadata write-back (CAS miss and self-write suppression), and `rescanRegisteredFileAndWait()` deduplication and instability handling.
- `server/src/modules/book/delivery-artifact.service.test.ts`: `mismatchedFields` reporting and structured diagnostic logging on `StaleDeliverySourceException`.
- `server/src/modules/email/email-send-orchestrator.service.test.ts`: normal delivery unaffected, single-file recovery for unchanged content, rejection of changed `fileHash` and pinned `sourceRevision` mismatch, immediate rejection of unsafe paths, and bounded single-retry termination without looping or SMTP retry.

**Upstream retirement criteria:**

- Can be retired if upstream BookOrbit refreshes stat metadata after `waitForStability()`, guards scanner updates with CAS/post-hash stat validation, and adds single-file stale-source recovery in email delivery.
