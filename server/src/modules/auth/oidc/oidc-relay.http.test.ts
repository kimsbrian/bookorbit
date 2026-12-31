import fastifyCookie from '@fastify/cookie';
import { ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createHash } from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GlobalExceptionFilter } from '../../../common/filters/http-exception.filter';
import { SensitiveEndpointThrottlerGuard } from '../../../common/guards/sensitive-endpoint-throttler.guard';
import { AuthenticationPolicyService } from '../../../common/services/authentication-policy.service';
import { registerDeclaredBodyLimits, registerEmptyBodyContentTypeParser } from '../../../common/utils/bootstrap.utils';
import { appConfig, authConfig } from '../../../config/config';
import { OidcProviderService, type OidcProviderWithRelay } from '../../app-settings/oidc-provider.service';
import { AuditEventsService } from '../../audit/audit-events.service';
import { OidcIdentityRepository } from '../../user/oidc-identity.repository';
import { UserService } from '../../user/user.service';
import { AuthController } from '../auth.controller';
import { AuthService } from '../auth.service';
import { MagicLinkService } from '../magic-link.service';
import { BackchannelLogoutService } from './backchannel-logout.service';
import { OidcClaimExtractorService } from './oidc-claim-extractor.service';
import { OidcDiscoveryService } from './oidc-discovery.service';
import { OidcGroupMappingService } from './oidc-group-mapping.service';
import { OidcRelayController } from './oidc-relay.controller';
import { MAX_OUTSTANDING_RELAY_TRANSACTIONS, OidcRelayRepository } from './oidc-relay.repository';
import { OidcRelayService } from './oidc-relay.service';
import { OidcStateService } from './oidc-state.service';
import { OidcTokenClientService } from './oidc-token-client.service';
import { OidcTokenValidatorService } from './oidc-token-validator.service';
import { OidcService } from './oidc.service';

const APP_URL = 'https://books.example.com';
const NATIVE_REDIRECT_URI = 'bookorbit://oauth2-callback';
const RELAY_AUTHORIZE_URI = `${APP_URL}/api/v1/auth/oidc/relay/authorize`;
const RELAY_CALLBACK_URI = `${APP_URL}/api/v1/auth/oidc/relay/callback`;

function makePkce(seed = 'http-integration-verifier-'.padEnd(50, 'x')) {
  const codeVerifier = seed;
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function makeProvider(): OidcProviderWithRelay {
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
    autoProvision: { enabled: false, allowLocalLinking: false, defaultPermissionNames: [] },
    displayOrder: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    mobileCallbackRelay: true,
  };
}

describe('OIDC mobile relay HTTP integration (Fastify + Throttler + GlobalExceptionFilter)', () => {
  let app: NestFastifyApplication;
  let stateStore: Map<string, { state: string; providerId: number; expiresAt: Date; meta: string | null }>;
  let tokenClientMock: { exchangeCode: ReturnType<typeof vi.fn>; fetchUserInfo: ReturnType<typeof vi.fn> };

  beforeAll(async () => {
    stateStore = new Map();
    const provider = makeProvider();

    const stateServiceMock = {
      generate: vi.fn((providerId: number, meta?: Record<string, unknown>) => {
        const state = `state_${Math.random().toString(36).slice(2)}_${Date.now()}`;
        stateStore.set(state, {
          state,
          providerId,
          expiresAt: new Date(Date.now() + 5 * 60 * 1000),
          meta: meta ? JSON.stringify(meta) : null,
        });
        return Promise.resolve(state);
      }),
      findActiveState: vi.fn((state: string) => {
        const row = stateStore.get(state);
        if (!row || row.expiresAt <= new Date()) return Promise.resolve({ valid: false });
        return Promise.resolve({
          valid: true,
          providerId: row.providerId,
          expiresAt: row.expiresAt,
          meta: row.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : undefined,
        });
      }),
      markRelayBound: vi.fn((state: string) => {
        const row = stateStore.get(state);
        if (!row || row.expiresAt <= new Date() || row.meta !== null) return Promise.resolve({ valid: false });
        row.meta = JSON.stringify({ mode: 'login', relayBound: true });
        return Promise.resolve({ valid: true, providerId: row.providerId, expiresAt: row.expiresAt });
      }),
      validateAndConsume: vi.fn((state: string) => {
        const row = stateStore.get(state);
        if (!row || row.expiresAt <= new Date()) return Promise.resolve({ valid: false });
        stateStore.delete(state);
        return Promise.resolve({
          valid: true,
          providerId: row.providerId,
          meta: row.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : undefined,
        });
      }),
    };

    const relayRepoMock = {
      createRecord: vi.fn((params: { key: string; providerId: number; expiresAt: Date; encryptedPayload: string }) => {
        if (stateStore.size >= MAX_OUTSTANDING_RELAY_TRANSACTIONS) {
          return Promise.reject(new Error('cap reached'));
        }
        stateStore.set(params.key, {
          state: params.key,
          providerId: params.providerId,
          expiresAt: params.expiresAt,
          meta: params.encryptedPayload,
        });
        return Promise.resolve();
      }),
      consumeRecord: vi.fn((key: string) => {
        const row = stateStore.get(key);
        if (!row || row.expiresAt <= new Date()) return Promise.resolve(null);
        stateStore.delete(key);
        return Promise.resolve(row);
      }),
    };

    tokenClientMock = {
      exchangeCode: vi.fn().mockResolvedValue({
        accessToken: 'google-access-token',
        idToken: 'google-id-token',
      }),
      fetchUserInfo: vi.fn().mockResolvedValue({ sub: 'google-sub-1', email: 'alice@gmail.com', email_verified: true }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        // Intentionally omit `skipIf: () => NODE_ENV === 'test'` to verify real throttler enforcement.
        ThrottlerModule.forRoot({
          throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
        }),
      ],
      controllers: [OidcRelayController, AuthController],
      providers: [
        OidcRelayService,
        OidcService,
        { provide: APP_GUARD, useClass: SensitiveEndpointThrottlerGuard },
        { provide: OidcStateService, useValue: stateServiceMock },
        { provide: OidcRelayRepository, useValue: relayRepoMock },
        {
          provide: OidcProviderService,
          useValue: {
            findBySlugOrFail: vi.fn().mockResolvedValue(provider),
            findByIdOrFail: vi.fn().mockResolvedValue(provider),
          },
        },
        {
          provide: OidcDiscoveryService,
          useValue: {
            getDiscoveryDoc: vi.fn().mockResolvedValue({
              issuer: 'https://accounts.google.com',
              authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
              tokenEndpoint: 'https://oauth2.googleapis.com/token',
              jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
              userinfoEndpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
            }),
          },
        },
        { provide: OidcTokenClientService, useValue: tokenClientMock },
        {
          provide: OidcTokenValidatorService,
          useValue: {
            validateIdToken: vi.fn().mockResolvedValue({
              sub: 'google-sub-1',
              email: 'alice@gmail.com',
              email_verified: true,
              name: 'Alice',
            }),
          },
        },
        {
          provide: OidcClaimExtractorService,
          useValue: {
            extract: vi.fn().mockReturnValue({
              subject: 'google-sub-1',
              username: 'alice',
              name: 'Alice',
              email: 'alice@gmail.com',
              groups: [],
            }),
          },
        },
        { provide: OidcGroupMappingService, useValue: { syncUserGroups: vi.fn().mockResolvedValue(undefined) } },
        { provide: BackchannelLogoutService, useValue: { handleLogout: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: OidcIdentityRepository,
          useValue: {
            findByProviderAndSubject: vi.fn().mockResolvedValue({ userId: 42, providerId: 1, oidcSubject: 'google-sub-1' }),
            findByUserAndProvider: vi.fn().mockResolvedValue(null),
          },
        },
        {
          provide: UserService,
          useValue: {
            findById: vi.fn().mockResolvedValue({ id: 42, username: 'alice', active: true, provisioningMethod: 'oidc' }),
          },
        },
        {
          provide: AuthService,
          useValue: {
            setupStatus: vi.fn().mockResolvedValue({ initialized: true }),
            loginOptions: vi.fn().mockResolvedValue({ passwordLoginEnabled: false, oidcProviders: [] }),
            issueTokensForUser: vi.fn().mockResolvedValue({
              accessToken: 'bookorbit-access-jwt',
              accessTokenExpiresAt: '2026-12-31T06:00:00Z',
              refreshToken: 'bookorbit-refresh-token',
              refreshTokenExpiresAt: '2027-01-07T06:00:00Z',
              sessionId: 99,
              user: { id: 42, username: 'alice' },
            }),
          },
        },
        { provide: MagicLinkService, useValue: {} },
        { provide: AuditEventsService, useValue: { emit: vi.fn() } },
        { provide: AuthenticationPolicyService, useValue: { isPasswordLoginEnabled: vi.fn().mockReturnValue(false) } },
        {
          provide: appConfig.KEY,
          useValue: { appUrl: APP_URL, nativeRedirectUri: NATIVE_REDIRECT_URI },
        },
        {
          provide: authConfig.KEY,
          useValue: { jwtSecret: 'http-integration-test-jwt-secret-0123456789' },
        },
      ],
    }).compile();

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    const fastify = adapter.getInstance();
    registerDeclaredBodyLimits(fastify);
    registerEmptyBodyContentTypeParser(fastify as never);
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.register(fastifyCookie as never);
    await app.init();
    await fastify.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    stateStore.clear();
    tokenClientMock.exchangeCode.mockClear();
  });

  it('completes full Absorb mobile relay flow over HTTP including form-urlencoded confirmation and headers', async () => {
    const { codeVerifier, codeChallenge } = makePkce();
    const nonce = 'http-nonce-1';

    // 1. Absorb requests state
    const stateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/oidc/google/state',
      remoteAddress: '10.0.1.1',
    });
    expect(stateRes.statusCode).toBe(200);
    const { state, authorizationEndpoint } = stateRes.json() as { state: string; authorizationEndpoint: string };
    expect(authorizationEndpoint).toBe(RELAY_AUTHORIZE_URI);

    // 2. System browser opens BookOrbit relay authorize endpoint
    const authQuery = new URLSearchParams({
      response_type: 'code',
      client_id: 'google-web-client-id.apps.googleusercontent.com',
      scope: 'openid profile email',
      redirect_uri: NATIVE_REDIRECT_URI,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    const authorizeRes = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/relay/authorize?${authQuery.toString()}`,
      remoteAddress: '10.0.1.1',
    });
    expect(authorizeRes.statusCode).toBe(302);
    expect(authorizeRes.headers['cache-control']).toBe('no-store');
    expect(authorizeRes.headers['referrer-policy']).toBe('no-referrer');
    expect(authorizeRes.headers['x-frame-options']).toBe('DENY');

    const upstreamUrl = new URL(String(authorizeRes.headers.location));
    expect(upstreamUrl.origin).toBe('https://accounts.google.com');
    expect(upstreamUrl.searchParams.get('redirect_uri')).toBe(RELAY_CALLBACK_URI);
    expect(upstreamUrl.searchParams.get('code_challenge')).toBe(codeChallenge);
    const upstreamState = upstreamUrl.searchParams.get('state')!;
    expect(upstreamState).not.toBe(state);

    const setCookieHeader = authorizeRes.headers['set-cookie'];
    const rawCookie = Array.isArray(setCookieHeader) ? setCookieHeader[0] : String(setCookieHeader);
    expect(rawCookie).toContain('__Host-bookorbit_oidc_relay=');
    expect(rawCookie).toContain('HttpOnly');
    expect(rawCookie).toContain('Secure');
    expect(rawCookie).toContain('SameSite=Lax');
    const cookiePair = rawCookie.split(';')[0];

    // 3. Google redirects browser back to BookOrbit HTTPS callback
    const callbackRes = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/relay/callback?code=google-http-code-1&state=${encodeURIComponent(upstreamState)}`,
      headers: { cookie: cookiePair },
      remoteAddress: '10.0.1.1',
    });
    expect(callbackRes.statusCode).toBe(200);
    expect(callbackRes.headers['content-type']).toContain('text/html');
    expect(callbackRes.headers['cache-control']).toBe('no-store');
    expect(callbackRes.headers['referrer-policy']).toBe('no-referrer');
    expect(String(callbackRes.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(callbackRes.body).not.toContain('google-http-code-1');
    const tokenMatch = callbackRes.body.match(/name="token" value="([^"]+)"/);
    expect(tokenMatch).not.toBeNull();
    const confirmToken = tokenMatch![1];

    // 4. User submits HTML confirmation form as application/x-www-form-urlencoded
    const confirmRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/oidc/relay/confirm',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookiePair,
      },
      payload: new URLSearchParams({ token: confirmToken, decision: 'approve' }).toString(),
      remoteAddress: '10.0.1.1',
    });
    expect(confirmRes.statusCode).toBe(303);
    expect(confirmRes.headers['cache-control']).toBe('no-store');
    expect(confirmRes.headers['referrer-policy']).toBe('no-referrer');
    const mobileRedirect = new URL(String(confirmRes.headers.location));
    expect(`${mobileRedirect.protocol}//${mobileRedirect.host}`).toBe(NATIVE_REDIRECT_URI);
    expect(mobileRedirect.searchParams.get('state')).toBe(state);
    const relayCode = mobileRedirect.searchParams.get('code')!;
    expect(relayCode).not.toBe('google-http-code-1');

    // 5. Absorb exchanges relay code + original state + nonce + PKCE verifier
    const exchangeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/oidc/callback',
      headers: { 'content-type': 'application/json' },
      payload: {
        code: relayCode,
        codeVerifier,
        redirectUri: NATIVE_REDIRECT_URI,
        nonce,
        state,
        clientKind: 'native',
      },
      remoteAddress: '10.0.1.1',
    });
    expect(exchangeRes.statusCode).toBe(200);
    expect(exchangeRes.json()).toMatchObject({
      mode: 'login',
      accessToken: 'bookorbit-access-jwt',
      refreshToken: 'bookorbit-refresh-token',
    });
    expect(tokenClientMock.exchangeCode).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'google-http-code-1',
        codeVerifier,
        redirectUri: RELAY_CALLBACK_URI,
      }),
    );
  });

  it('rejects duplicate form keys with 400 and oversized form payloads with 413 on /relay/confirm', async () => {
    const duplicateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/oidc/relay/confirm',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'token=abc&decision=approve&decision=deny',
      remoteAddress: '10.0.2.1',
    });
    expect(duplicateRes.statusCode).toBe(400);

    const oversizedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/oidc/relay/confirm',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `token=${'a'.repeat(17 * 1024)}&decision=approve`,
      remoteAddress: '10.0.2.2',
    });
    expect(oversizedRes.statusCode).toBe(413);
  });

  it('redacts sensitive query params in GlobalExceptionFilter error body and preserves Cache-Control/Referrer-Policy on errors', async () => {
    const { codeChallenge } = makePkce();
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/relay/authorize?response_type=code&client_id=cid&scope=openid&redirect_uri=evil://bad&state=SECRET_STATE_VALUE&nonce=SECRET_NONCE_VALUE&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      remoteAddress: '10.0.3.1',
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    const body = res.json() as { path: string; message: string };
    expect(body.path).not.toContain('SECRET_STATE_VALUE');
    expect(body.path).not.toContain('SECRET_NONCE_VALUE');
    expect(body.path).toContain('state=[REDACTED]');
    expect(body.path).toContain('nonce=[REDACTED]');
  });

  it('enforces @Throttle limits via SensitiveEndpointThrottlerGuard on relay endpoints and /oidc/callback while leaving unthrottled routes open', async () => {
    // 1. /api/v1/auth/oidc/relay/authorize limit=20/min
    for (let i = 0; i < 20; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/oidc/relay/authorize',
        remoteAddress: '10.0.10.1',
      });
      expect(res.statusCode).toBe(400);
    }
    const throttledAuthorize = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/oidc/relay/authorize',
      remoteAddress: '10.0.10.1',
    });
    expect(throttledAuthorize.statusCode).toBe(429);

    // 2. /api/v1/auth/oidc/relay/callback limit=20/min
    for (let i = 0; i < 20; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/oidc/relay/callback',
        remoteAddress: '10.0.10.2',
      });
      expect(res.statusCode).toBe(400);
    }
    const throttledCallback = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/oidc/relay/callback',
      remoteAddress: '10.0.10.2',
    });
    expect(throttledCallback.statusCode).toBe(429);

    // 3. /api/v1/auth/oidc/relay/confirm limit=20/min
    for (let i = 0; i < 20; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/oidc/relay/confirm',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'token=invalid&decision=approve',
        remoteAddress: '10.0.10.3',
      });
      expect(res.statusCode).toBe(400);
    }
    const throttledConfirm = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/oidc/relay/confirm',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'token=invalid&decision=approve',
      remoteAddress: '10.0.10.3',
    });
    expect(throttledConfirm.statusCode).toBe(429);

    // 4. /api/v1/auth/oidc/callback limit=5/min
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/oidc/callback',
        headers: { 'content-type': 'application/json' },
        payload: {
          code: 'c',
          codeVerifier: 'v',
          redirectUri: NATIVE_REDIRECT_URI,
          nonce: 'n',
          state: 'missing-state',
        },
        remoteAddress: '10.0.10.4',
      });
      expect(res.statusCode).toBe(401);
    }
    const throttledExchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/oidc/callback',
      headers: { 'content-type': 'application/json' },
      payload: {
        code: 'c',
        codeVerifier: 'v',
        redirectUri: NATIVE_REDIRECT_URI,
        nonce: 'n',
        state: 'missing-state',
      },
      remoteAddress: '10.0.10.4',
    });
    expect(throttledExchange.statusCode).toBe(429);

    // 5. Unthrottled route (/api/v1/auth/setup-status) is not throttled by SensitiveEndpointThrottlerGuard
    for (let i = 0; i < 25; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/setup-status',
        remoteAddress: '10.0.10.5',
      });
      expect(res.statusCode).toBe(200);
    }
  });
});
