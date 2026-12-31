import { createHash } from 'crypto';
import { BadRequestException, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { OidcErrorCode } from '@bookorbit/types';

import { appConfig, authConfig } from '../../../config/config';
import { AuthenticationPolicyService } from '../../../common/services/authentication-policy.service';
import { AUDIT_EVENT, AuditEventsService } from '../../audit/audit-events.service';
import { OidcProviderService, type OidcProviderWithRelay } from '../../app-settings/oidc-provider.service';
import { OidcIdentityRepository } from '../../user/oidc-identity.repository';
import { UserService } from '../../user/user.service';
import { AuthService } from '../auth.service';
import { BackchannelLogoutService } from './backchannel-logout.service';
import { OidcClaimExtractorService } from './oidc-claim-extractor.service';
import { OidcDiscoveryService } from './oidc-discovery.service';
import { OidcGroupMappingService } from './oidc-group-mapping.service';
import { OidcRelayController } from './oidc-relay.controller';
import { MAX_OUTSTANDING_RELAY_TRANSACTIONS, OIDC_RELAY_KEY_PREFIX, OidcRelayRepository } from './oidc-relay.repository';
import { OidcRelayService } from './oidc-relay.service';
import { OidcService } from './oidc.service';
import { OidcStateService } from './oidc-state.service';
import { OidcTokenClientService } from './oidc-token-client.service';
import { OidcTokenValidatorService } from './oidc-token-validator.service';

const APP_URL = 'https://books.example.com';
const NATIVE_REDIRECT_URI = 'bookorbit://oauth2-callback';
const WEB_REDIRECT_URI = `${APP_URL}/oauth2-callback`;
const RELAY_CALLBACK_URI = `${APP_URL}/api/v1/auth/oidc/relay/callback`;
const RELAY_AUTHORIZE_URI = `${APP_URL}/api/v1/auth/oidc/relay/authorize`;

function makePkce(seed = 'absorb-pkce-verifier-value-with-enough-entropy-0001') {
  const codeVerifier = seed;
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return { codeVerifier, codeChallenge };
}

function makeProvider(overrides: Partial<OidcProviderWithRelay> = {}): OidcProviderWithRelay {
  return {
    id: 1,
    slug: 'google',
    displayName: 'Google',
    enabled: true,
    issuerUri: 'https://accounts.google.com',
    clientId: 'google-web-client-id.apps.googleusercontent.com',
    clientSecret: 'google-web-client-secret',
    scopes: 'openid profile email',
    iconUrl: null,
    claimMapping: { username: 'preferred_username', name: 'name', email: 'email', groups: 'groups' },
    autoProvision: { enabled: false, allowLocalLinking: true, defaultPermissionNames: [] },
    mobileCallbackRelay: true,
    displayOrder: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

interface StoredRow {
  state: string;
  providerId: number;
  expiresAt: Date;
  meta: string | null;
}

class InMemoryOidcStateStore {
  readonly rows = new Map<string, StoredRow>();

  generate(providerId: number, meta?: Record<string, unknown>): Promise<string> {
    const state = `state_${Math.random().toString(36).slice(2)}_${'a'.repeat(32)}`;
    this.rows.set(state, {
      state,
      providerId,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      meta: meta ? JSON.stringify(meta) : null,
    });
    return Promise.resolve(state);
  }

  findActiveState(state: string) {
    if (!state || state.includes(':')) return Promise.resolve({ valid: false });
    const row = this.rows.get(state);
    if (!row || row.expiresAt.getTime() <= Date.now()) return Promise.resolve({ valid: false });
    return Promise.resolve({
      valid: true,
      providerId: row.providerId,
      expiresAt: row.expiresAt,
      meta: row.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : undefined,
    });
  }

  markRelayBound(state: string) {
    if (!state || state.includes(':')) return Promise.resolve({ valid: false });
    const row = this.rows.get(state);
    if (!row || row.meta !== null || row.expiresAt.getTime() <= Date.now()) return Promise.resolve({ valid: false });
    row.meta = JSON.stringify({ mode: 'login', relayBound: true });
    return Promise.resolve({ valid: true, providerId: row.providerId, expiresAt: row.expiresAt });
  }

  validateAndConsume(state: string) {
    if (!state || state.includes(':')) return Promise.resolve({ valid: false });
    const row = this.rows.get(state);
    if (!row || row.expiresAt.getTime() <= Date.now()) return Promise.resolve({ valid: false });
    this.rows.delete(state);
    return Promise.resolve({
      valid: true,
      providerId: row.providerId,
      meta: row.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : undefined,
    });
  }

  createRecord(params: { key: string; providerId: number; expiresAt: Date; encryptedPayload: string }): Promise<void> {
    this.purgeExpired();
    const activeRelayCount = [...this.rows.values()].filter(
      (r) => r.state.startsWith(OIDC_RELAY_KEY_PREFIX) && r.expiresAt.getTime() > Date.now(),
    ).length;
    if (activeRelayCount >= MAX_OUTSTANDING_RELAY_TRANSACTIONS) {
      return Promise.reject(new ServiceUnavailableException('Too many authentication requests in progress. Please try again shortly.'));
    }
    this.rows.set(params.key, {
      state: params.key,
      providerId: params.providerId,
      expiresAt: params.expiresAt,
      meta: params.encryptedPayload,
    });
    return Promise.resolve();
  }

  consumeRecord(key: string) {
    if (!key.startsWith(OIDC_RELAY_KEY_PREFIX)) return Promise.resolve(null);
    const row = this.rows.get(key);
    if (!row || row.expiresAt.getTime() <= Date.now()) return Promise.resolve(null);
    this.rows.delete(key);
    return Promise.resolve(row);
  }

  purgeExpired(now = new Date()): number {
    let removed = 0;
    for (const [k, row] of this.rows.entries()) {
      if (k.startsWith(OIDC_RELAY_KEY_PREFIX) && row.expiresAt.getTime() < now.getTime()) {
        this.rows.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}

interface MockReplyRecorder {
  statusCode: number;
  redirectUrl: string | null;
  headers: Record<string, string>;
  cookies: Record<string, { value: string; options: Record<string, unknown> }>;
  body: string | null;
  reply: FastifyReply;
}

function makeReply(): MockReplyRecorder {
  const rec: MockReplyRecorder = {
    statusCode: 200,
    redirectUrl: null,
    headers: {},
    cookies: {},
    body: null,
    reply: {} as FastifyReply,
  };
  const replyObj = {
    header(name: string, value: string) {
      rec.headers[name.toLowerCase()] = value;
      return replyObj;
    },
    status(code: number) {
      rec.statusCode = code;
      return replyObj;
    },
    send(payload: string) {
      rec.body = payload;
      return replyObj;
    },
    redirect(url: string, code = 302) {
      rec.statusCode = code;
      rec.redirectUrl = url;
      return replyObj;
    },
    setCookie(name: string, value: string, options: Record<string, unknown>) {
      rec.cookies[name] = { value, options };
      return replyObj;
    },
  };
  rec.reply = replyObj as unknown as FastifyReply;
  return rec;
}

function makeRequest(options: {
  url?: string;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
}): FastifyRequest {
  return {
    url: options.url ?? '',
    raw: { url: options.url ?? '' },
    query: options.query ?? {},
    body: options.body,
    cookies: options.cookies ?? {},
    headers: options.headers ?? {},
  } as unknown as FastifyRequest;
}

function extractHiddenToken(html: string): string {
  const match = html.match(/name="token"\s+value="([^"]+)"/);
  if (!match) throw new Error('Confirm token not found in confirmation HTML');
  return match[1];
}

async function buildHarness(options?: {
  providers?: OidcProviderWithRelay[];
  passwordLoginEnabled?: boolean;
  userActive?: boolean;
  idTokenValid?: boolean;
}) {
  const store = new InMemoryOidcStateStore();
  const providers = new Map<number, OidcProviderWithRelay>();
  const providersBySlug = new Map<string, OidcProviderWithRelay>();
  for (const p of options?.providers ?? [makeProvider()]) {
    providers.set(p.id, p);
    providersBySlug.set(p.slug, p);
  }

  const providerService = {
    findBySlugOrFail: vi.fn((slug: string) => {
      const p = providersBySlug.get(slug);
      if (!p) return Promise.reject(new Error(`Not found: ${slug}`));
      return Promise.resolve(p);
    }),
    findByIdOrFail: vi.fn((id: number) => {
      const p = providers.get(id);
      if (!p) return Promise.reject(new Error(`Not found: ${id}`));
      return Promise.resolve(p);
    }),
  };

  const discovery = {
    getDiscoveryDoc: vi.fn((issuerUri: string) =>
      Promise.resolve({
        issuer: issuerUri,
        authorizationEndpoint: `${issuerUri}/o/oauth2/v2/auth`,
        tokenEndpoint: `${issuerUri}/token`,
        jwksUri: `${issuerUri}/jwks`,
        userinfoEndpoint: `${issuerUri}/userinfo`,
        backchannelLogoutSupported: false,
      }),
    ),
  };

  const tokenClient = {
    exchangeCode: vi.fn().mockResolvedValue({
      accessToken: 'google-access-token',
      idToken: 'google-id-token',
    }),
    fetchUserInfo: vi.fn().mockResolvedValue({
      sub: 'google-sub-123',
      email: 'alice@gmail.com',
      email_verified: true,
      name: 'Alice',
    }),
  };

  const tokenValidator = {
    validateIdToken: vi.fn((_token: string, opts: { nonce?: string }) => {
      if (options?.idTokenValid === false) {
        return Promise.reject(new UnauthorizedException('Invalid ID token'));
      }
      return Promise.resolve({
        sub: 'google-sub-123',
        email: 'alice@gmail.com',
        email_verified: true,
        name: 'Alice',
        nonce: opts.nonce,
      });
    }),
  };

  const user = {
    id: 42,
    username: 'alice',
    name: 'Alice',
    email: 'alice@gmail.com',
    active: options?.userActive ?? true,
    provisioningMethod: 'manual',
    isSuperuser: false,
  };

  const identityRepo = {
    findByProviderAndSubject: vi.fn().mockResolvedValue({ id: 7, userId: user.id, providerId: 1, oidcSubject: 'google-sub-123' }),
    findByUserAndProvider: vi.fn().mockResolvedValue(null),
    create: vi.fn(),
  };

  const userService = {
    findById: vi.fn().mockResolvedValue(user),
    findByEmailIgnoreCase: vi.fn().mockResolvedValue(user),
    findByUsernameExact: vi.fn().mockResolvedValue(user),
    linkOidcIdentity: vi.fn(),
  };

  const authService = {
    issueTokensForUser: vi.fn().mockResolvedValue({
      accessToken: 'bookorbit-jwt',
      accessTokenExpiresAt: '2026-12-31T06:00:00Z',
      refreshToken: 'bookorbit-refresh',
      refreshTokenExpiresAt: '2027-01-07T06:00:00Z',
      sessionId: 99,
      user: { id: user.id, username: user.username, name: user.name },
    }),
  };

  const auditEvents = { emit: vi.fn() };
  const authenticationPolicy = { isPasswordLoginEnabled: vi.fn().mockReturnValue(options?.passwordLoginEnabled ?? true) };

  const module = await Test.createTestingModule({
    controllers: [OidcRelayController],
    providers: [
      OidcRelayService,
      OidcService,
      OidcClaimExtractorService,
      { provide: OidcProviderService, useValue: providerService },
      { provide: OidcDiscoveryService, useValue: discovery },
      { provide: OidcStateService, useValue: store },
      { provide: OidcRelayRepository, useValue: store },
      { provide: OidcTokenClientService, useValue: tokenClient },
      { provide: OidcTokenValidatorService, useValue: tokenValidator },
      { provide: OidcGroupMappingService, useValue: { syncUserGroups: vi.fn(), removeProviderGrants: vi.fn() } },
      { provide: BackchannelLogoutService, useValue: { handleLogout: vi.fn() } },
      { provide: OidcIdentityRepository, useValue: identityRepo },
      { provide: UserService, useValue: userService },
      { provide: AuthService, useValue: authService },
      { provide: AuditEventsService, useValue: auditEvents },
      { provide: AuthenticationPolicyService, useValue: authenticationPolicy },
      { provide: appConfig.KEY, useValue: { appUrl: APP_URL, nativeRedirectUri: NATIVE_REDIRECT_URI } },
      { provide: authConfig.KEY, useValue: { jwtSecret: 'unit-test-jwt-secret-with-plenty-of-bytes' } },
    ],
  }).compile();

  return {
    store,
    relayService: module.get(OidcRelayService),
    relayController: module.get(OidcRelayController),
    oidcService: module.get(OidcService),
    discovery,
    tokenClient,
    tokenValidator,
    authService,
    auditEvents,
    providers,
    providersBySlug,
  };
}

describe('OIDC mobile callback relay', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  async function runMobileThroughConfirmation(
    harness: Awaited<ReturnType<typeof buildHarness>>,
    opts?: {
      slug?: string;
      pkceSeed?: string;
      nonce?: string;
      upstreamCode?: string;
      decision?: 'approve' | 'deny';
      forgedHeaders?: Record<string, string>;
    },
  ) {
    const slug = opts?.slug ?? 'google';
    const provider = harness.providersBySlug.get(slug)!;
    const { codeVerifier, codeChallenge } = makePkce(opts?.pkceSeed);
    const nonce = opts?.nonce ?? 'absorb-nonce-123456';
    const upstreamCode = opts?.upstreamCode ?? 'google-upstream-secret-code';

    // Step 1: Absorb calls POST /api/v1/auth/oidc/:slug/state
    const start = await harness.oidcService.generateState(slug);
    expect(start.authorizationEndpoint).toBe(RELAY_AUTHORIZE_URI);

    // Step 2: Absorb opens ASWebAuthenticationSession with bookOrbitAuthorizeUrl(...)
    const authQuery = new URLSearchParams({
      response_type: 'code',
      client_id: provider.clientId,
      scope: provider.scopes,
      redirect_uri: NATIVE_REDIRECT_URI,
      state: start.state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    const authReply = makeReply();
    await harness.relayService.handleAuthorize(
      makeRequest({
        url: `/api/v1/auth/oidc/relay/authorize?${authQuery.toString()}`,
        headers: opts?.forgedHeaders,
      }),
      authReply.reply,
    );

    expect(authReply.statusCode).toBe(302);
    expect(authReply.redirectUrl).toBeTruthy();
    const googleUrl = new URL(authReply.redirectUrl!);
    const upstreamState = googleUrl.searchParams.get('state')!;
    const browserCookie = authReply.cookies['__Host-bookorbit_oidc_relay'];
    expect(browserCookie?.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });

    // Step 3: Google redirects back to /api/v1/auth/oidc/relay/callback
    const cbReply = makeReply();
    await harness.relayService.handleUpstreamCallback(
      makeRequest({
        url: `/api/v1/auth/oidc/relay/callback?code=${encodeURIComponent(upstreamCode)}&state=${encodeURIComponent(upstreamState)}`,
        cookies: { '__Host-bookorbit_oidc_relay': browserCookie.value },
      }),
      cbReply.reply,
    );
    expect(cbReply.statusCode).toBe(200);
    expect(cbReply.body).toContain('Authorize Mobile Sign-In');
    expect(cbReply.body).toContain('books.example.com');
    expect(cbReply.body).not.toContain('verified as genuine Absorb');
    expect(cbReply.headers['content-security-policy']).toContain("form-action 'self' bookorbit:");
    expect(cbReply.headers['cache-control']).toBe('no-store');
    expect(cbReply.headers['referrer-policy']).toBe('no-referrer');
    const confirmToken = extractHiddenToken(cbReply.body!);

    // Step 4: User approves or denies on the confirmation page
    const confirmReply = makeReply();
    await harness.relayService.handleConfirmation(
      makeRequest({
        body: { token: confirmToken, decision: opts?.decision ?? 'approve' },
        cookies: { '__Host-bookorbit_oidc_relay': browserCookie.value },
      }),
      confirmReply.reply,
    );

    return {
      start,
      codeVerifier,
      codeChallenge,
      nonce,
      upstreamCode,
      upstreamState,
      googleUrl,
      browserCookie,
      confirmToken,
      confirmReply,
    };
  }

  describe('successful authentication and compatibility', () => {
    it('completes full Absorb mobile relay authentication with PKCE S256, confirmation, encrypted storage, and DISABLE_LOCAL_AUTH=true', async () => {
      const harness = await buildHarness({ passwordLoginEnabled: false });
      const logSpy = vi.spyOn(Logger.prototype, 'log');
      const warnSpy = vi.spyOn(Logger.prototype, 'warn');

      const flow = await runMobileThroughConfirmation(harness, {
        forgedHeaders: { host: 'evil.attacker.test', 'x-forwarded-host': 'evil.attacker.test', 'x-forwarded-proto': 'http' },
      });

      // Upstream redirect uses trusted APP_URL, never forged Host/X-Forwarded headers
      expect(flow.googleUrl.origin).toBe('https://accounts.google.com');
      expect(flow.googleUrl.searchParams.get('redirect_uri')).toBe(RELAY_CALLBACK_URI);
      expect(flow.googleUrl.searchParams.get('code_challenge')).toBe(flow.codeChallenge);
      expect(flow.googleUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(flow.googleUrl.searchParams.get('nonce')).toBe(flow.nonce);
      expect(flow.googleUrl.searchParams.get('state')).not.toBe(flow.start.state);

      // Mobile redirect carries opaque relay code (NOT Google's authorization code) and original state
      expect(flow.confirmReply.statusCode).toBe(303);
      expect(flow.confirmReply.redirectUrl?.startsWith(`${NATIVE_REDIRECT_URI}?`)).toBe(true);
      const mobileUri = new URL(flow.confirmReply.redirectUrl!);
      const relayCode = mobileUri.searchParams.get('code')!;
      expect(relayCode).toBeTruthy();
      expect(relayCode).not.toBe(flow.upstreamCode);
      expect(mobileUri.searchParams.get('state')).toBe(flow.start.state);
      // Pending Google code is encrypted at rest in DB, never plaintext
      for (const row of harness.store.rows.values()) {
        expect(row.meta ?? '').not.toContain(flow.upstreamCode);
        expect(row.state).not.toContain(relayCode);
      }

      // Step 5: Absorb submits relay code, original state, nonce, and PKCE verifier to POST /api/v1/auth/oidc/callback
      const callbackRes = await harness.oidcService.handleCallback(
        {
          code: relayCode,
          codeVerifier: flow.codeVerifier,
          redirectUri: NATIVE_REDIRECT_URI,
          nonce: flow.nonce,
          state: flow.start.state,
          clientKind: 'native',
          deviceLabel: 'iPhone',
        },
        makeReply().reply,
      );

      expect(callbackRes).toMatchObject({ mode: 'login', accessToken: 'bookorbit-jwt', refreshToken: 'bookorbit-refresh' });
      expect(harness.tokenClient.exchangeCode).toHaveBeenCalledWith({
        code: flow.upstreamCode,
        codeVerifier: flow.codeVerifier,
        redirectUri: RELAY_CALLBACK_URI,
        tokenEndpoint: 'https://accounts.google.com/token',
        clientId: 'google-web-client-id.apps.googleusercontent.com',
        clientSecret: 'google-web-client-secret',
      });
      expect(harness.auditEvents.emit).toHaveBeenCalledWith(AUDIT_EVENT, expect.objectContaining({ userId: 42 }));

      // No sensitive secrets appeared in application logs
      const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls].map((c) => String(c[0])).join('\n');
      expect(allLogs).not.toContain(flow.upstreamCode);
      expect(allLogs).not.toContain(relayCode);
      expect(allLogs).not.toContain(flow.codeVerifier);
      expect(allLogs).not.toContain(flow.confirmToken);
      expect(allLogs).not.toContain(flow.browserCookie.value);
    });

    it('preserves standard web OAuth login without confirmation prompt or relay cookies when relay is enabled', async () => {
      const harness = await buildHarness();
      const { codeChallenge, codeVerifier } = makePkce();
      const nonce = 'web-nonce-1';
      const start = await harness.oidcService.generateState('google');
      expect(start.authorizationEndpoint).toBe(RELAY_AUTHORIZE_URI);

      const query = new URLSearchParams({
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: WEB_REDIRECT_URI,
        state: start.state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      const reply = makeReply();
      await harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${query.toString()}` }), reply.reply);

      expect(reply.statusCode).toBe(302);
      const upstream = new URL(reply.redirectUrl!);
      expect(upstream.origin).toBe('https://accounts.google.com');
      expect(upstream.searchParams.get('redirect_uri')).toBe(WEB_REDIRECT_URI);
      expect(upstream.searchParams.get('state')).toBe(start.state);
      expect(Object.keys(reply.cookies)).toHaveLength(0);

      // Web callback exchanges directly with WEB_REDIRECT_URI
      await harness.oidcService.handleCallback(
        { code: 'google-web-code', codeVerifier, redirectUri: WEB_REDIRECT_URI, nonce, state: start.state },
        makeReply().reply,
      );
      expect(harness.tokenClient.exchangeCode).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'google-web-code', redirectUri: WEB_REDIRECT_URI }),
      );
    });

    it('preserves direct mobile OAuth when mobileCallbackRelay is disabled (default)', async () => {
      const harness = await buildHarness({
        providers: [makeProvider({ id: 2, slug: 'keycloak', issuerUri: 'https://kc.example.com', mobileCallbackRelay: false })],
      });
      const start = await harness.oidcService.generateState('keycloak');
      expect(start.authorizationEndpoint).toBe('https://kc.example.com/o/oauth2/v2/auth');

      const { codeVerifier } = makePkce();
      await harness.oidcService.handleCallback(
        { code: 'direct-kc-code', codeVerifier, redirectUri: NATIVE_REDIRECT_URI, nonce: 'n1', state: start.state, clientKind: 'native' },
        makeReply().reply,
      );
      expect(harness.tokenClient.exchangeCode).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'direct-kc-code', redirectUri: NATIVE_REDIRECT_URI }),
      );
    });

    it('supports concurrent independent mobile login attempts without cross-talk', async () => {
      const harness = await buildHarness();
      const [flowA, flowB] = await Promise.all([
        runMobileThroughConfirmation(harness, { pkceSeed: 'verifier-A-'.padEnd(50, 'a'), nonce: 'nonce-A', upstreamCode: 'google-code-A' }),
        runMobileThroughConfirmation(harness, { pkceSeed: 'verifier-B-'.padEnd(50, 'b'), nonce: 'nonce-B', upstreamCode: 'google-code-B' }),
      ]);

      const codeA = new URL(flowA.confirmReply.redirectUrl!).searchParams.get('code')!;
      const codeB = new URL(flowB.confirmReply.redirectUrl!).searchParams.get('code')!;

      await harness.oidcService.handleCallback(
        { code: codeB, codeVerifier: flowB.codeVerifier, redirectUri: NATIVE_REDIRECT_URI, nonce: flowB.nonce, state: flowB.start.state },
        makeReply().reply,
      );
      await harness.oidcService.handleCallback(
        { code: codeA, codeVerifier: flowA.codeVerifier, redirectUri: NATIVE_REDIRECT_URI, nonce: flowA.nonce, state: flowA.start.state },
        makeReply().reply,
      );

      expect(harness.tokenClient.exchangeCode).toHaveBeenNthCalledWith(1, expect.objectContaining({ code: 'google-code-B' }));
      expect(harness.tokenClient.exchangeCode).toHaveBeenNthCalledWith(2, expect.objectContaining({ code: 'google-code-A' }));
    });

    it('supports concurrent logins sharing the same browser-binding cookie without cross-transaction authorization or forged-callback disruption', async () => {
      const harness = await buildHarness();
      const pkceA = makePkce('same-browser-A-'.padEnd(50, 'a'));
      const pkceB = makePkce('same-browser-B-'.padEnd(50, 'b'));
      const startA = await harness.oidcService.generateState('google');
      const startB = await harness.oidcService.generateState('google');

      // Login A starts in browser and receives a fresh 256-bit browser-binding cookie
      const authReplyA = makeReply();
      const queryA = new URLSearchParams({
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: NATIVE_REDIRECT_URI,
        state: startA.state,
        nonce: 'nonce-same-A',
        code_challenge: pkceA.codeChallenge,
        code_challenge_method: 'S256',
      });
      await harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${queryA.toString()}` }), authReplyA.reply);
      const cookieA = authReplyA.cookies['__Host-bookorbit_oidc_relay'];
      expect(cookieA).toBeDefined();
      const upstreamStateA = new URL(authReplyA.redirectUrl!).searchParams.get('state')!;

      // Login B starts in the SAME browser presenting cookieA and reuses it without breaking Login A
      const authReplyB = makeReply();
      const queryB = new URLSearchParams({
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: NATIVE_REDIRECT_URI,
        state: startB.state,
        nonce: 'nonce-same-B',
        code_challenge: pkceB.codeChallenge,
        code_challenge_method: 'S256',
      });
      await harness.relayService.handleAuthorize(
        makeRequest({
          url: `/api/v1/auth/oidc/relay/authorize?${queryB.toString()}`,
          cookies: { '__Host-bookorbit_oidc_relay': cookieA.value },
        }),
        authReplyB.reply,
      );
      const cookieB = authReplyB.cookies['__Host-bookorbit_oidc_relay'];
      expect(cookieB.value).toBe(cookieA.value);
      const upstreamStateB = new URL(authReplyB.redirectUrl!).searchParams.get('state')!;

      // A forged/invalid callback hitting the same browser must NOT clear the browser-binding cookie
      const forgedReply = makeReply();
      await harness.relayService.handleUpstreamCallback(
        makeRequest({
          url: '/api/v1/auth/oidc/relay/callback?code=evil&state=nonexistent-state',
          cookies: { '__Host-bookorbit_oidc_relay': cookieA.value },
        }),
        forgedReply.reply,
      );
      expect(forgedReply.statusCode).toBe(400);
      expect(forgedReply.cookies['__Host-bookorbit_oidc_relay']).toBeUndefined();

      // Both upstream callbacks succeed independently with the shared browser cookie
      const cbReplyA = makeReply();
      await harness.relayService.handleUpstreamCallback(
        makeRequest({
          url: `/api/v1/auth/oidc/relay/callback?code=google-same-A&state=${encodeURIComponent(upstreamStateA)}`,
          cookies: { '__Host-bookorbit_oidc_relay': cookieA.value },
        }),
        cbReplyA.reply,
      );
      expect(cbReplyA.statusCode).toBe(200);
      const confirmTokenA = cbReplyA.body.match(/name="token" value="([^"]+)"/)![1];

      const cbReplyB = makeReply();
      await harness.relayService.handleUpstreamCallback(
        makeRequest({
          url: `/api/v1/auth/oidc/relay/callback?code=google-same-B&state=${encodeURIComponent(upstreamStateB)}`,
          cookies: { '__Host-bookorbit_oidc_relay': cookieA.value },
        }),
        cbReplyB.reply,
      );
      expect(cbReplyB.statusCode).toBe(200);
      const confirmTokenB = cbReplyB.body.match(/name="token" value="([^"]+)"/)![1];
      expect(confirmTokenA).not.toBe(confirmTokenB);

      // Approving A does NOT clear the cookie for in-flight B
      const confirmReplyA = makeReply();
      await harness.relayService.handleConfirmation(
        makeRequest({
          body: { token: confirmTokenA, decision: 'approve' },
          cookies: { '__Host-bookorbit_oidc_relay': cookieA.value },
        }),
        confirmReplyA.reply,
      );
      expect(confirmReplyA.statusCode).toBe(303);
      expect(confirmReplyA.cookies['__Host-bookorbit_oidc_relay']).toBeUndefined();
      const relayCodeA = new URL(confirmReplyA.redirectUrl!).searchParams.get('code')!;

      const confirmReplyB = makeReply();
      await harness.relayService.handleConfirmation(
        makeRequest({
          body: { token: confirmTokenB, decision: 'approve' },
          cookies: { '__Host-bookorbit_oidc_relay': cookieA.value },
        }),
        confirmReplyB.reply,
      );
      expect(confirmReplyB.statusCode).toBe(303);
      const relayCodeB = new URL(confirmReplyB.redirectUrl!).searchParams.get('code')!;

      // Even though both shared the same browser cookie, A's relay code cannot redeem B's transaction
      await expect(
        harness.relayService.redeemRelayCode({
          relayCode: relayCodeA,
          state: startB.state,
          codeVerifier: pkceB.codeVerifier,
          nonce: 'nonce-same-B',
          redirectUri: NATIVE_REDIRECT_URI,
          providerId: 1,
          issuer: 'https://accounts.google.com',
          clientId: 'google-web-client-id.apps.googleusercontent.com',
        }),
      ).rejects.toThrow(UnauthorizedException);

      // And B still redeems cleanly with its own code, state, nonce, and PKCE verifier
      await harness.oidcService.handleCallback(
        { code: relayCodeB, codeVerifier: pkceB.codeVerifier, redirectUri: NATIVE_REDIRECT_URI, nonce: 'nonce-same-B', state: startB.state },
        makeReply().reply,
      );
      expect(harness.tokenClient.exchangeCode).toHaveBeenCalledWith(expect.objectContaining({ code: 'google-same-B' }));
    });

    it('preserves provider discovery query parameters on web passthrough and bypasses relay for account linking and claim preview', async () => {
      const harness = await buildHarness();
      harness.discovery.getDiscoveryDoc.mockResolvedValue({
        issuer: 'https://accounts.google.com',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth?p=custom_policy&tenant=home',
        tokenEndpoint: 'https://accounts.google.com/token',
        jwksUri: 'https://accounts.google.com/jwks',
        userinfoEndpoint: 'https://accounts.google.com/userinfo',
      });

      // Web login passes through with existing discovery query params intact
      const start = await harness.oidcService.generateState('google');
      const { codeChallenge } = makePkce();
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: WEB_REDIRECT_URI,
        state: start.state,
        nonce: 'web-nonce-custom',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      const reply = makeReply();
      await harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${query.toString()}` }), reply.reply);
      const upstream = new URL(reply.redirectUrl!);
      expect(upstream.searchParams.get('p')).toBe('custom_policy');
      expect(upstream.searchParams.get('tenant')).toBe('home');
      expect(upstream.searchParams.get('redirect_uri')).toBe(WEB_REDIRECT_URI);

      // Account linking and claim preview return upstream authorizationEndpoint directly (bypass relay)
      const linkStart = await harness.oidcService.generateLinkState(42, 'google');
      expect(linkStart.authorizationEndpoint).toBe('https://accounts.google.com/o/oauth2/v2/auth?p=custom_policy&tenant=home');

      const previewStart = await harness.oidcService.generatePreviewState('google');
      expect(previewStart.authorizationEndpoint).toBe('https://accounts.google.com/o/oauth2/v2/auth?p=custom_policy&tenant=home');
    });
  });

  describe('security and failure cases', () => {
    it.each([
      'evil://oauth2-callback',
      'bookorbit://oauth2-callback/extra',
      'bookorbit://oauth2-callback?injected=1',
      'bookorbit://oauth2-callback#frag',
      'https://evil.example.com/oauth2-callback',
      'javascript:alert(1)',
    ])('rejects invalid redirect destination %s', async (badRedirect) => {
      const harness = await buildHarness();
      const start = await harness.oidcService.generateState('google');
      const { codeChallenge } = makePkce();
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: badRedirect,
        state: start.state,
        nonce: 'n1',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });

      await expect(
        harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${query.toString()}` }), makeReply().reply),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects duplicate, oversized, malformed, PKCE-downgrade, and unapproved-scope parameters', async () => {
      const harness = await buildHarness();
      const start = await harness.oidcService.generateState('google');
      const { codeChallenge } = makePkce();
      const base = {
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: NATIVE_REDIRECT_URI,
        state: start.state,
        nonce: 'n1',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      };

      // Duplicate redirect_uri parameter
      await expect(
        harness.relayService.handleAuthorize(
          makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${new URLSearchParams(base).toString()}&redirect_uri=https://evil.com` }),
          makeReply().reply,
        ),
      ).rejects.toThrow(BadRequestException);

      // Oversized nonce
      await expect(
        harness.relayService.handleAuthorize(
          makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${new URLSearchParams({ ...base, nonce: 'x'.repeat(2049) }).toString()}` }),
          makeReply().reply,
        ),
      ).rejects.toThrow(BadRequestException);

      // PKCE downgrade (plain) and missing challenge
      await expect(
        harness.relayService.handleAuthorize(
          makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${new URLSearchParams({ ...base, code_challenge_method: 'plain' }).toString()}` }),
          makeReply().reply,
        ),
      ).rejects.toThrow(BadRequestException);
      await expect(
        harness.relayService.handleAuthorize(
          makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${new URLSearchParams({ ...base, code_challenge: '' }).toString()}` }),
          makeReply().reply,
        ),
      ).rejects.toThrow(BadRequestException);

      // Unapproved scope expansion
      await expect(
        harness.relayService.handleAuthorize(
          makeRequest({
            url: `/api/v1/auth/oidc/relay/authorize?${new URLSearchParams({ ...base, scope: 'openid profile email https://www.googleapis.com/auth/drive' }).toString()}`,
          }),
          makeReply().reply,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects duplicate form parameters on /confirm and missing/mismatched browser binding cookies', async () => {
      const harness = await buildHarness();
      const start = await harness.oidcService.generateState('google');
      const { codeChallenge } = makePkce();
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: NATIVE_REDIRECT_URI,
        state: start.state,
        nonce: 'n1',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      const authReply = makeReply();
      await harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${query.toString()}` }), authReply.reply);
      const upstreamState = new URL(authReply.redirectUrl!).searchParams.get('state')!;

      // Missing browser binding cookie on callback fails closed with 403 and no mobile redirect
      const badCbReply = makeReply();
      await harness.relayService.handleUpstreamCallback(
        makeRequest({ url: `/api/v1/auth/oidc/relay/callback?code=g-code&state=${encodeURIComponent(upstreamState)}` }),
        badCbReply.reply,
      );
      expect(badCbReply.statusCode).toBe(403);
      expect(badCbReply.redirectUrl).toBeNull();

      // Duplicate decision body param on confirm fails closed with 400
      const badConfirmReply = makeReply();
      await harness.relayService.handleConfirmation(
        makeRequest({ body: { token: 'abc', decision: ['approve', 'deny'] as unknown as string } }),
        badConfirmReply.reply,
      );
      expect(badConfirmReply.statusCode).toBe(400);
    });

    it('rejects incorrect PKCE verifier, nonce mismatch, cross-transaction substitution, and cross-provider substitution', async () => {
      const google = makeProvider({ id: 1, slug: 'google' });
      const other = makeProvider({ id: 2, slug: 'other', issuerUri: 'https://other.example.com', clientId: 'other-client' });
      const harness = await buildHarness({ providers: [google, other] });

      // Incorrect PKCE verifier
      const flow1 = await runMobileThroughConfirmation(harness);
      const code1 = new URL(flow1.confirmReply.redirectUrl!).searchParams.get('code')!;
      await expect(
        harness.oidcService.handleCallback(
          {
            code: code1,
            codeVerifier: 'wrong-verifier-value-'.padEnd(50, 'z'),
            redirectUri: NATIVE_REDIRECT_URI,
            nonce: flow1.nonce,
            state: flow1.start.state,
          },
          makeReply().reply,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(harness.tokenClient.exchangeCode).not.toHaveBeenCalled();

      // Nonce mismatch
      const flow2 = await runMobileThroughConfirmation(harness, { nonce: 'real-nonce' });
      const code2 = new URL(flow2.confirmReply.redirectUrl!).searchParams.get('code')!;
      await expect(
        harness.oidcService.handleCallback(
          { code: code2, codeVerifier: flow2.codeVerifier, redirectUri: NATIVE_REDIRECT_URI, nonce: 'wrong-nonce', state: flow2.start.state },
          makeReply().reply,
        ),
      ).rejects.toThrow(UnauthorizedException);

      // Cross-transaction substitution (code from A paired with state from B)
      const flowA = await runMobileThroughConfirmation(harness, { nonce: 'same-nonce' });
      const flowB = await runMobileThroughConfirmation(harness, { nonce: 'same-nonce' });
      const codeA = new URL(flowA.confirmReply.redirectUrl!).searchParams.get('code')!;
      await expect(
        harness.oidcService.handleCallback(
          { code: codeA, codeVerifier: flowA.codeVerifier, redirectUri: NATIVE_REDIRECT_URI, nonce: flowA.nonce, state: flowB.start.state },
          makeReply().reply,
        ),
      ).rejects.toThrow(UnauthorizedException);

      // Cross-provider substitution (code from google paired with state from other provider)
      const flowGoogle = await runMobileThroughConfirmation(harness, { slug: 'google' });
      const flowOther = await runMobileThroughConfirmation(harness, { slug: 'other' });
      const googleRelayCode = new URL(flowGoogle.confirmReply.redirectUrl!).searchParams.get('code')!;
      await expect(
        harness.oidcService.handleCallback(
          {
            code: googleRelayCode,
            codeVerifier: flowGoogle.codeVerifier,
            redirectUri: NATIVE_REDIRECT_URI,
            nonce: flowGoogle.nonce,
            state: flowOther.start.state,
          },
          makeReply().reply,
        ),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('enforces single-use atomic redemption, expiration (60s), and prevents concurrent double redemption', async () => {
      const harness = await buildHarness();

      // Single-use & concurrent redemption
      const flow = await runMobileThroughConfirmation(harness);
      const relayCode = new URL(flow.confirmReply.redirectUrl!).searchParams.get('code')!;
      const [r1, r2] = await Promise.allSettled([
        harness.relayService.redeemRelayCode({
          relayCode,
          state: flow.start.state,
          codeVerifier: flow.codeVerifier,
          nonce: flow.nonce,
          redirectUri: NATIVE_REDIRECT_URI,
          providerId: 1,
          issuer: 'https://accounts.google.com',
          clientId: 'google-web-client-id.apps.googleusercontent.com',
        }),
        harness.relayService.redeemRelayCode({
          relayCode,
          state: flow.start.state,
          codeVerifier: flow.codeVerifier,
          nonce: flow.nonce,
          redirectUri: NATIVE_REDIRECT_URI,
          providerId: 1,
          issuer: 'https://accounts.google.com',
          clientId: 'google-web-client-id.apps.googleusercontent.com',
        }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual(['fulfilled', 'rejected']);

      // Expired relay code (> 60s)
      const flowExpired = await runMobileThroughConfirmation(harness);
      const expiredCode = new URL(flowExpired.confirmReply.redirectUrl!).searchParams.get('code')!;
      for (const row of harness.store.rows.values()) {
        if (row.state.startsWith(`${OIDC_RELAY_KEY_PREFIX}code:`)) {
          row.expiresAt = new Date(Date.now() - 1000);
        }
      }
      await expect(
        harness.oidcService.handleCallback(
          {
            code: expiredCode,
            codeVerifier: flowExpired.codeVerifier,
            redirectUri: NATIVE_REDIRECT_URI,
            nonce: flowExpired.nonce,
            state: flowExpired.start.state,
          },
          makeReply().reply,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(harness.store.purgeExpired()).toBeGreaterThanOrEqual(1);
    });

    it('handles user cancellation on both confirmation page and upstream IdP without exchanging code', async () => {
      const harness = await buildHarness();

      // Case 1: User clicks Cancel on BookOrbit confirmation page
      const denied = await runMobileThroughConfirmation(harness, { decision: 'deny' });
      expect(denied.confirmReply.statusCode).toBe(303);
      const deniedUri = new URL(denied.confirmReply.redirectUrl!);
      expect(deniedUri.searchParams.get('error')).toBe('access_denied');
      expect(deniedUri.searchParams.get('state')).toBe(denied.start.state);
      expect(deniedUri.searchParams.get('code')).toBeNull();
      expect(harness.tokenClient.exchangeCode).not.toHaveBeenCalled();

      // Case 2: User cancels at Google (upstream returns error=access_denied)
      const start = await harness.oidcService.generateState('google');
      const { codeChallenge } = makePkce();
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: NATIVE_REDIRECT_URI,
        state: start.state,
        nonce: 'n-cancel',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      const authReply = makeReply();
      await harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${query.toString()}` }), authReply.reply);
      const upstreamState = new URL(authReply.redirectUrl!).searchParams.get('state')!;
      const cookieVal = authReply.cookies['__Host-bookorbit_oidc_relay'].value;

      const cbReply = makeReply();
      await harness.relayService.handleUpstreamCallback(
        makeRequest({
          url: `/api/v1/auth/oidc/relay/callback?error=access_denied&state=${encodeURIComponent(upstreamState)}`,
          cookies: { '__Host-bookorbit_oidc_relay': cookieVal },
        }),
        cbReply.reply,
      );
      expect(cbReply.statusCode).toBe(302);
      const errorUri = new URL(cbReply.redirectUrl!);
      expect(errorUri.searchParams.get('error')).toBe('access_denied');
      expect(errorUri.searchParams.get('state')).toBe(start.state);
    });

    it('rejects disabled user accounts and invalid upstream ID tokens after relay redemption', async () => {
      const disabledHarness = await buildHarness({ userActive: false });
      const flowDisabled = await runMobileThroughConfirmation(disabledHarness);
      const codeDisabled = new URL(flowDisabled.confirmReply.redirectUrl!).searchParams.get('code')!;
      await expect(
        disabledHarness.oidcService.handleCallback(
          {
            code: codeDisabled,
            codeVerifier: flowDisabled.codeVerifier,
            redirectUri: NATIVE_REDIRECT_URI,
            nonce: flowDisabled.nonce,
            state: flowDisabled.start.state,
          },
          makeReply().reply,
        ),
      ).rejects.toMatchObject({ response: expect.objectContaining({ errorCode: OidcErrorCode.USER_INACTIVE }) });

      const badTokenHarness = await buildHarness({ idTokenValid: false });
      const flowBadToken = await runMobileThroughConfirmation(badTokenHarness);
      const codeBadToken = new URL(flowBadToken.confirmReply.redirectUrl!).searchParams.get('code')!;
      await expect(
        badTokenHarness.oidcService.handleCallback(
          {
            code: codeBadToken,
            codeVerifier: flowBadToken.codeVerifier,
            redirectUri: NATIVE_REDIRECT_URI,
            nonce: flowBadToken.nonce,
            state: flowBadToken.start.state,
          },
          makeReply().reply,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(badTokenHarness.authService.issueTokensForUser).not.toHaveBeenCalled();
    });

    it('prevents relay bypass, state replay, and enforces outstanding transaction cap + controller rate-limit metadata', async () => {
      const harness = await buildHarness();
      const start = await harness.oidcService.generateState('google');
      const { codeChallenge, codeVerifier } = makePkce();

      // Unbound state cannot bypass relay on /oidc/callback when mobileCallbackRelay is enabled
      await expect(
        harness.oidcService.handleCallback(
          { code: 'stolen-or-raw-code', codeVerifier, redirectUri: NATIVE_REDIRECT_URI, nonce: 'n1', state: start.state },
          makeReply().reply,
        ),
      ).rejects.toThrow(UnauthorizedException);

      // Replaying /relay/authorize with the same state fails on the second call
      const start2 = await harness.oidcService.generateState('google');
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: 'google-web-client-id.apps.googleusercontent.com',
        scope: 'openid profile email',
        redirect_uri: NATIVE_REDIRECT_URI,
        state: start2.state,
        nonce: 'n2',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      await harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${query.toString()}` }), makeReply().reply);
      await expect(
        harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${query.toString()}` }), makeReply().reply),
      ).rejects.toThrow(UnauthorizedException);

      // Outstanding transaction cap rejects new relay transactions when full
      for (let i = 0; i < MAX_OUTSTANDING_RELAY_TRANSACTIONS; i += 1) {
        harness.store.rows.set(`${OIDC_RELAY_KEY_PREFIX}auth:fill_${i}`, {
          state: `${OIDC_RELAY_KEY_PREFIX}auth:fill_${i}`,
          providerId: 1,
          expiresAt: new Date(Date.now() + 60_000),
          meta: 'x',
        });
      }
      const startCapped = await harness.oidcService.generateState('google');
      const cappedQuery = new URLSearchParams({ ...Object.fromEntries(query.entries()), state: startCapped.state });
      await expect(
        harness.relayService.handleAuthorize(makeRequest({ url: `/api/v1/auth/oidc/relay/authorize?${cappedQuery.toString()}` }), makeReply().reply),
      ).rejects.toThrow(ServiceUnavailableException);

      // Verify @Throttle decorators exist on all three relay controller endpoints
      for (const method of ['authorize', 'callback', 'confirm'] as const) {
        const metadataKeys = Reflect.getMetadataKeys(OidcRelayController.prototype[method]);
        expect(metadataKeys.some((k) => String(k).includes('THROTTLER'))).toBe(true);
      }
    });
  });
});
