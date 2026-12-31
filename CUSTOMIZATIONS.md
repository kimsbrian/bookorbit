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

---

### CUST-09: Opt-In OIDC Mobile Callback Relay for Native Apps (Absorb)

**Problem solved:**

Google Web OAuth clients reject custom-scheme redirect URIs such as `bookorbit://oauth2-callback` with HTTP 400 `invalid_request`. Native mobile apps such as Absorb obtain `authorizationEndpoint` from `POST /api/v1/auth/oidc/:slug/state`, open `ASWebAuthenticationSession` / Chrome Custom Tabs with `redirect_uri=bookorbit://oauth2-callback`, and exchange the returned code via `POST /api/v1/auth/oidc/callback`.

**Implemented fork behavior:**

1. **Opt-in per-provider setting (`mobileCallbackRelay`, default `false`)**:
   - Stored as numeric provider IDs in `app_settings` under private key `oidc_mobile_callback_relay_providers` (excluded from `listPublic()`) and hydrated transparently on `OidcProviderConfig` via `OidcProviderService`, avoiding fork-only Drizzle schema migrations while preventing recreated providers with the same slug from inheriting stale relay settings.
   - Configurable in `OidcSettings.vue` ("Enable mobile OAuth callback relay"), which displays the HTTPS callback URI (`https://<host>/api/v1/auth/oidc/relay/callback`) alongside the existing web callback when enabled.
2. **Server-mediated OIDC relay (`server/src/modules/auth/oidc/oidc-relay.{controller,service,repository}.ts`)**:
   - `POST /api/v1/auth/oidc/:slug/state` returns `${APP_URL}/api/v1/auth/oidc/relay/authorize` when `mobileCallbackRelay` is enabled. Account linking (`/link-state`) and claim preview (`/preview-state`) always return the upstream authorization endpoint directly and bypass the relay.
   - `GET /api/v1/auth/oidc/relay/authorize` validates `state`, `client_id`, `scope` (subset of configured provider scopes), PKCE `S256` challenge, duplicate/oversized params, and strictly dispatches on `redirect_uri`:
     - Exact web callback (`${APP_URL}/oauth2-callback`): redirects directly to the upstream IdP (preserving any discovery query parameters) with zero extra prompts or cookies.
     - Exact mobile callback (`NATIVE_REDIRECT_URI`, default `bookorbit://oauth2-callback`): atomically marks the login state `relayBound: true`, creates a 5-minute AES-256-GCM encrypted transaction in `oidc_states` under `oidc_relay:v1:auth:*` (with the 500-transaction cap enforced atomically via a transaction-scoped PostgreSQL advisory lock), sets or reuses a valid 256-bit `HttpOnly` `SameSite=Lax` browser-binding cookie (`__Host-bookorbit_oidc_relay` on HTTPS), and redirects to Google with `${APP_URL}/api/v1/auth/oidc/relay/callback` and Absorb's original PKCE `S256` challenge and `nonce`.
   - `GET /api/v1/auth/oidc/relay/callback` validates and consumes the upstream state and verifies the browser-binding cookie, stores the encrypted Google code under `oidc_relay:v1:confirm:*` (2-minute TTL), and renders a minimal JS-free authorization confirmation page explaining the custom-scheme handoff with strict `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and `Content-Security-Policy` (`form-action 'self' <nativeScheme>:`).
   - `POST /api/v1/auth/oidc/relay/confirm` (capped at 16 KiB via `@RouteConfig({ bodyLimit })`, reusing NestJS `FastifyAdapter`'s built-in `application/x-www-form-urlencoded` parser) validates and consumes the confirmation token and browser-binding cookie, and either redirects with `error=access_denied` (on cancel) or issues a 256-bit opaque single-use relay code stored hashed under `oidc_relay:v1:code:*` (60-second TTL) and redirects to `bookorbit://oauth2-callback?code=<relayCode>&state=<originalState>`.
   - `POST /api/v1/auth/oidc/callback` atomically redeems the relay code, verifies `providerId`, `issuer`, `clientId`, `originalState`, `nonce`, `redirectUri`, and RFC 7636 PKCE `S256` verifier, then exchanges Google's original authorization code with Absorb's original verifier and BookOrbit's HTTPS relay callback URI before running existing ID token, UserInfo `sub`, linking, and JWT session issuance.
3. **Reusable ephemeral credential primitives & log redaction**:
   - `server/src/modules/auth/ephemeral-credential.utils.ts` provides purpose-bound secret generation, domain-separated hashing, constant-time comparison, HKDF key derivation, and PKCE S256 verification (reusable for future `/ereader` device pairing while keeping flows isolated).
   - `server/src/common/utils/log-url.utils.ts` and `server/src/common/logger.config.ts` redact `code`, `state`, `nonce`, `code_verifier`, `refreshToken`, `res.headers.location`, and `res.headers["set-cookie"]` from HTTP request/response logs.

**Database schema impact:**

- None. Reuses existing `oidc_states` (with `oidc_relay:v1:*` namespace isolation, `ON DELETE CASCADE` on `provider_id`, and daily cleanup via `OidcCleanupService`) and `app_settings` (with `oidc_mobile_callback_relay_providers` hidden from public settings).

**Regression tests:**

- `server/src/modules/auth/ephemeral-credential.utils.test.ts`
- `server/src/modules/auth/oidc/oidc-relay.service.test.ts`
- `server/src/modules/auth/oidc/oidc-relay.http.test.ts` (HTTP-level Fastify + `SensitiveEndpointThrottlerGuard` + `GlobalExceptionFilter` integration)
- `server/test/oidc-relay.e2e-spec.ts` (PostgreSQL-backed transaction, concurrency, expiry, advisory-lock cap, rollback, cascade, and provider lifecycle integration)
- `server/src/modules/app-settings/oidc-provider.service.test.ts`
- `server/src/common/utils/log-url.utils.test.ts`
- `client/src/features/settings/__tests__/OidcSettings.spec.ts`

**Upstream retirement criteria:**

- Can be retired if upstream BookOrbit adds native mobile OIDC callback relay support compatible with Absorb and Google Web OAuth clients.

---

### CUST-10: Lightweight E-Reader Portals & Device Pairing (`/kindle`, `/kobo`, and `/pair`)

**Status:** Implemented

**Intent:**

Provide fast, server-rendered, JavaScript-free browser portals at `/kindle` (1-tap Send to Kindle email delivery with persistent status from `email_send_log`) and `/kobo` (direct raw EPUB/ebook downloads) designed for older e-ink browsers that cannot run Google OIDC or heavy SPA bundles, paired through a phone or computer at `/pair` with persistent, individually revocable, restricted device sessions and UI-only configuration in **Settings -> Devices -> E-Reader Portal**.

**Invariants:**

1. Opt-in and disabled by default (`ereader_enabled` stored in `app_settings`, managed through the BookOrbit Settings UI toggle with no Docker env flags required).
2. Zero JavaScript on all `/kindle` and `/kobo` pages: no `<script>` tags, no inline event handlers, no external assets, and strict CSP (`default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`).
3. Google OAuth never runs on the e-reader. Pairing follows RFC 8628 security principles: an 8-character unambiguous human-readable code (`XXXX-XXXX`, 10-minute TTL, bounded to 100 pending rows via PostgreSQL advisory lock) PLUS a separate 256-bit `HttpOnly` pairing cookie secret stored hashed at rest (`ereader:v1:pair_secret`). The human-readable code alone never grants access.
4. Strict cryptographic and storage isolation from `CUST-09` (OIDC mobile callback relay): separate database tables (`ereader_pairing_codes`, `ereader_devices`), separate domain-separated SHA-256 hash namespaces (`ereader:v1:pair_secret`, `ereader:v1:session_token`, `ereader:v1:session_csrf`, `ereader:v1:pair_csrf`), and separate lifecycles.
5. E-reader session cookies are restricted strictly to `/kindle/*` and `/kobo/*` (library browse, search, book detail, CSRF-protected Send to Kindle on `/kindle`, direct ebook download on `/kobo`, and CSRF-protected sign-out) and cannot authenticate `/api/v1/*` endpoints.
6. Endpoint-specific delivery:
   - `/kindle` queues Send to Kindle delivery via `EmailSendOrchestrator.send()` (gated by `Permission.EmailSend`, CSRF-validated, `returnTo` strictly restricted to `/kindle*`), displays persistent per-book send status (`Sent to Kindle`, `Sending to Kindle...`, `Last send to Kindle failed`) via a single batched query against `email_send_log`, and rejects `/kindle/books/:bookId/download/:fileId` with 404.
   - `/kobo` serves direct ebook downloads (gated by `Permission.LibraryDownload`, `audioless_epub` for read-along EPUBs via `DeliverySelectionService`), and rejects `/kobo/books/:bookId/send` with 404.
7. Every `/kindle` and `/kobo` request re-validates active device status and re-loads the owning user via `AuthService.findActingUser()`, immediately denying access when a device is revoked or a user is disabled, and enforcing user library scope and content filters via `OpdsBookService`.
8. Audio-only books and audio files are excluded from `/kindle` and `/kobo` browse, send, and download routes.
9. Shared accounts, `DemoRestricted` accounts, and accounts without either `Permission.LibraryDownload` or `Permission.EmailSend` cannot approve device pairings. Non-owners without `Permission.ManageUsers` cannot list other users' devices or revoke another user's device.
10. Convenience routing only (never security decisions): when `ereader_enabled` and `ereader_auto_redirect` are both on, top-level HTML requests to `/` or `/login` from Kindle e-ink UAs redirect `302` to `/kindle`, and Kobo/PocketBook/tolino/other e-ink UAs redirect `302` to `/kobo`, with `Vary: User-Agent`, `Cache-Control: no-store`, and a `/?full=1` opt-out (Fire Silk tablets are excluded); `client/index.html` includes a `<noscript>` and CSP-safe `<script nomodule src="/legacy-ereader.js">` fallback offering links to `/kindle` and `/kobo`.

**Touchpoints:**

- `packages/types/src/ereader.ts`, `packages/types/src/index.ts`
- `server/src/common/constants/app-settings.constants.ts` (`EREADER_ENABLED`, `EREADER_AUTO_REDIRECT`, `EREADER_SESSION_DAYS`, `EREADER_MANAGED_SETTING_KEYS`)
- `server/src/modules/app-settings/app-settings.repository.ts`, `server/src/modules/app-settings/app-settings.service.ts`
- `server/src/modules/email/email-send-log.repository.ts`, `server/src/modules/email/email-send-log.service.ts`, `server/src/modules/email/email.module.ts`
- `server/src/db/schema/ereader.ts`, `server/src/db/schema/index.ts`, `server/src/db/migrations/0198_add_ereader_portal.sql`, `server/src/db/migrations/meta/_journal.json`
- `server/src/modules/ereader/` (`ereader.module.ts`, `ereader.constants.ts`, `ereader.repository.ts`, `ereader-settings.service.ts`, `ereader-auth.service.ts`, `ereader-html.renderer.ts`, `ereader-portal.controller.ts`, `ereader-redirect.hook.ts`, `ereader-api.controller.ts`, `ereader-cleanup.job.ts`, `dto/`)
- `server/src/app.module.ts`, `server/src/main.ts`, `server/src/common/logger.config.ts`
- `client/index.html`, `client/public/legacy-ereader.js`
- `client/src/features/ereader/PairEreaderPage.vue`, `client/src/features/ereader/components/EreaderPairCard.vue`
- `client/src/features/settings/EreaderSettings.vue`
- `client/src/features/settings/lib/settings-nav.ts`, `client/src/router/index.ts`, `client/src/locales/en.json`

**Database schema impact:**

- Adds two isolated tables via Drizzle migration `0198_add_ereader_portal.sql`: `ereader_pairing_codes` and `ereader_devices` (both FK-cascading on `users.id`).
- **Upstream merge note:** If an upstream release adds its own `0198_*` migration, keep upstream's numbering intact and re-generate or re-number the e-reader portal migration after upstream's latest entry in `meta/_journal.json` (the two tables have no columns on upstream tables).

**Regression tests:**

- `server/src/modules/ereader/ereader-auth.service.test.ts`
- `server/src/modules/ereader/ereader-html.renderer.test.ts`
- `server/src/modules/ereader/ereader-redirect.hook.test.ts`
- `server/src/modules/ereader/ereader.http.test.ts` (HTTP-level Fastify + `ThrottlerGuard` + `GlobalExceptionFilter` + `/kindle` Send to Kindle + `/kobo` EPUB download + cookie/CSRF/API isolation integration)
- `server/test/ereader.e2e-spec.ts` (PostgreSQL 18 migration, 10-way concurrent atomic redemption, 100-code advisory-lock cap, cleanup, and user cascade delete)
- `client/src/features/settings/__tests__/EreaderSettings.spec.ts`
- `client/src/features/ereader/__tests__/PairEreaderPage.spec.ts`

**Upstream retirement criteria:**

- Can be retired if upstream BookOrbit adds native JavaScript-free Kindle/Kobo portals with device pairing and UI-managed settings.
