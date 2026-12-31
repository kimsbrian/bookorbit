import fastifyCookie from '@fastify/cookie';
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { Permission } from '@bookorbit/types';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { GlobalExceptionFilter } from '../../common/filters/http-exception.filter';
import type { RequestUser } from '../../common/types/request-user';
import { appConfig, authConfig } from '../../config/config';
import type { EreaderDeviceRow, EreaderPairingCodeRow } from '../../db/schema';
import { AuditEventsService } from '../audit/audit-events.service';
import { AuthService } from '../auth/auth.service';
import { BookService } from '../book/book.service';
import { OpdsBookService } from '../opds/opds-book.service';
import { ScannerService } from '../scanner/scanner.service';
import { EreaderApiController } from './ereader-api.controller';
import { EreaderAuthService } from './ereader-auth.service';
import { EreaderPortalController } from './ereader-portal.controller';
import { EreaderRepository } from './ereader.repository';
import { EreaderSettingsService } from './ereader-settings.service';
import { EreaderShortcutController } from './ereader-shortcut.controller';

function makeActor(overrides: Partial<RequestUser> = {}): RequestUser {
  return {
    id: 7,
    username: 'brian',
    name: 'Brian',
    email: 'brian@example.com',
    active: true,
    isSuperuser: true,
    isDefaultPassword: false,
    tokenVersion: 1,
    settings: {},
    avatarUrl: null,
    provisioningMethod: 'oidc',
    permissions: [Permission.ManageAppSettings, Permission.ManageUsers],
    contentFilters: { maxAgeRating: null, blockedTags: [], blockedGenres: [] },
    ...overrides,
  };
}

@Injectable()
class TestBearerAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined>; user?: RequestUser }>();
    if (req.headers.authorization === 'Bearer valid-web-jwt') {
      req.user = makeActor();
      return true;
    }
    throw new UnauthorizedException('Bearer token required');
  }
}

function extractSetCookieValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const entry of list) {
    if (entry.startsWith(`${name}=`)) {
      return entry.slice(name.length + 1).split(';')[0];
    }
  }
  return undefined;
}

function extractHiddenInput(html: string, fieldName: string): string | undefined {
  const match = html.match(new RegExp(`name="${fieldName}"\\s+value="([^"]+)"`));
  return match?.[1];
}

describe('E-Reader Portal HTTP integration', () => {
  let app: NestFastifyApplication;
  let tempDir: string;
  let sampleEpubPath: string;
  let enabled = false;
  let sessionDays = 90;

  let nextPairingId = 1;
  let nextDeviceId = 1;
  const pairings: EreaderPairingCodeRow[] = [];
  const devices: EreaderDeviceRow[] = [];

  const repoMock = {
    createPairingCode: vi.fn((input) => {
      const row: EreaderPairingCodeRow = {
        id: nextPairingId++,
        userCode: input.userCode,
        deviceSecretHash: input.deviceSecretHash,
        status: 'pending',
        userId: null,
        deviceName: null,
        userAgentHint: input.userAgentHint,
        createdAt: input.now,
        approvedAt: null,
        expiresAt: input.expiresAt,
      };
      pairings.push(row);
      return Promise.resolve(row);
    }),
    findPairingBySecretHash: vi.fn((hash: string, now: Date) =>
      Promise.resolve(pairings.find((p) => p.deviceSecretHash === hash && p.expiresAt > now) ?? null),
    ),
    findPairingByUserCode: vi.fn((code: string, now: Date) =>
      Promise.resolve(pairings.find((p) => p.userCode === code && p.expiresAt > now) ?? null),
    ),
    approvePairingCode: vi.fn(({ userCode, userId, deviceName, now }) => {
      const row = pairings.find((p) => p.userCode === userCode && p.status === 'pending' && p.expiresAt > now);
      if (!row) return Promise.resolve(null);
      row.status = 'approved';
      row.userId = userId;
      row.deviceName = deviceName;
      row.approvedAt = now;
      return Promise.resolve(row);
    }),
    denyPairingCode: vi.fn((userCode: string, now: Date) => {
      const row = pairings.find((p) => p.userCode === userCode && p.status === 'pending' && p.expiresAt > now);
      if (!row) return Promise.resolve(null);
      row.status = 'denied';
      return Promise.resolve(row);
    }),
    deletePairingBySecretHash: vi.fn((hash: string) => {
      const idx = pairings.findIndex((p) => p.deviceSecretHash === hash);
      if (idx >= 0) {
        pairings.splice(idx, 1);
        return Promise.resolve(1);
      }
      return Promise.resolve(0);
    }),
    consumeApprovedPairingBySecretHash: vi.fn((hash: string, now: Date) => {
      const idx = pairings.findIndex((p) => p.deviceSecretHash === hash && p.status === 'approved' && p.expiresAt > now);
      if (idx < 0) return Promise.resolve(null);
      return Promise.resolve(pairings.splice(idx, 1)[0]);
    }),
    createDevice: vi.fn((input) => {
      const row: EreaderDeviceRow = {
        id: nextDeviceId++,
        userId: input.userId,
        name: input.name,
        tokenHash: input.tokenHash,
        userAgentHint: input.userAgentHint,
        createdAt: new Date(),
        lastUsedAt: null,
        expiresAt: input.expiresAt,
        revokedAt: null,
      };
      devices.push(row);
      return Promise.resolve(row);
    }),
    findActiveDeviceByTokenHash: vi.fn((hash: string, now: Date) =>
      Promise.resolve(devices.find((d) => d.tokenHash === hash && d.revokedAt === null && d.expiresAt > now) ?? null),
    ),
    findDeviceById: vi.fn((id: number) => Promise.resolve(devices.find((d) => d.id === id) ?? null)),
    touchDeviceLastUsed: vi.fn((id: number, now: Date) => {
      const found = devices.find((d) => d.id === id);
      if (found) found.lastUsedAt = now;
      return Promise.resolve();
    }),
    listActiveDevicesByUserId: vi.fn((userId: number, now: Date) =>
      Promise.resolve(devices.filter((d) => d.userId === userId && d.revokedAt === null && d.expiresAt > now)),
    ),
    listAllActiveDevicesWithUser: vi.fn((now: Date) =>
      Promise.resolve(devices.filter((d) => d.revokedAt === null && d.expiresAt > now).map((device) => ({ device, username: 'brian' }))),
    ),
    revokeDeviceById: vi.fn((id: number, now: Date) => {
      const found = devices.find((d) => d.id === id && d.revokedAt === null);
      if (!found) return Promise.resolve(null);
      found.revokedAt = now;
      return Promise.resolve(found);
    }),
  };

  const settingsServiceMock = {
    isEnabled: vi.fn(() => Promise.resolve(enabled)),
    getSettings: vi.fn(() =>
      Promise.resolve({
        enabled,
        sessionDays,
        portalUrl: 'http://localhost:3000/ereader',
        pairUrl: 'http://localhost:3000/pair',
      }),
    ),
    updateSettings: vi.fn((patch: { enabled?: boolean; sessionDays?: number }) => {
      if (patch.enabled !== undefined) enabled = patch.enabled;
      if (patch.sessionDays !== undefined) sessionDays = patch.sessionDays;
      return Promise.resolve({
        enabled,
        sessionDays,
        portalUrl: 'http://localhost:3000/ereader',
        pairUrl: 'http://localhost:3000/pair',
      });
    }),
  };

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bookorbit-ereader-http-'));
    sampleEpubPath = join(tempDir, 'dune.epub');
    writeFileSync(sampleEpubPath, Buffer.from('PK\x03\x04fake-epub-content'));

    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
        }),
      ],
      controllers: [EreaderPortalController, EreaderShortcutController, EreaderApiController],
      providers: [
        EreaderAuthService,
        { provide: EreaderRepository, useValue: repoMock },
        { provide: EreaderSettingsService, useValue: settingsServiceMock },
        { provide: AuthService, useValue: { findActingUser: vi.fn().mockResolvedValue(makeActor()) } },
        { provide: AuditEventsService, useValue: { emit: vi.fn() } },
        {
          provide: OpdsBookService,
          useValue: {
            getAccessibleLibraries: vi.fn().mockResolvedValue([{ id: 1, name: 'Main Library', bookCount: 1 }]),
            getBooksPage: vi.fn().mockResolvedValue({
              total: 1,
              entries: [
                {
                  id: 101,
                  title: 'Dune',
                  folderPath: tempDir,
                  addedAt: new Date(),
                  updatedAt: new Date(),
                  coverVersion: new Date(),
                  description: '<p>Arrakis story</p>',
                  seriesId: 1,
                  seriesName: 'Dune',
                  seriesIndex: '1',
                  language: 'en',
                  publisher: 'Chilton',
                  isbn13: '9780441172719',
                  hasCover: false,
                  authors: ['Frank Herbert'],
                  files: [{ id: 55, format: 'epub' }],
                },
              ],
            }),
            validateBookAccess: vi.fn().mockResolvedValue(undefined),
            getBookFiles: vi.fn().mockResolvedValue({
              id: 55,
              libraryId: 1,
              contentVersion: new Date().toISOString(),
              mtime: new Date(),
              sizeBytes: 21,
              ino: 1n,
              absolutePath: sampleEpubPath,
              format: 'epub',
              readAlong: false,
              title: 'Dune',
              authorName: 'Frank Herbert',
            }),
          },
        },
        { provide: BookService, useValue: { resolveDownloadFilename: vi.fn().mockResolvedValue('Dune - Frank Herbert.epub') } },
        { provide: ScannerService, useValue: { rescanRegisteredFile: vi.fn() } },
        { provide: appConfig.KEY, useValue: { appUrl: 'http://localhost:3000', host: '127.0.0.1', swaggerEnabled: false } },
        { provide: authConfig.KEY, useValue: { jwtSecret: 'http-test-jwt-secret-with-plenty-of-entropy' } },
        { provide: APP_GUARD, useClass: TestBearerAuthGuard },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api/v1', { exclude: ['ereader', 'ereader/{*path}', 'kindle'] });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.register(fastifyCookie as never);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    enabled = false;
    sessionDays = 90;
    pairings.length = 0;
    devices.length = 0;
  });

  it('redirects /kindle shortcut to /ereader', async () => {
    const res = await app.inject({ method: 'GET', url: '/kindle' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/ereader');
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('returns 403 monochrome HTML with strict CSP when portal is disabled', async () => {
    const res = await app.inject({ method: 'GET', url: '/ereader' });
    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.body.toLowerCase()).not.toContain('<script');
  });

  it('runs the full pairing, browse, download, security isolation, and CSRF-protected logout flow', async () => {
    const enableRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/ereader-portal/settings',
      headers: { authorization: 'Bearer valid-web-jwt', 'content-type': 'application/json' },
      payload: { enabled: true, sessionDays: 30 },
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json()).toMatchObject({ enabled: true, sessionDays: 30 });

    const welcomeRes = await app.inject({ method: 'GET', url: '/ereader' });
    expect(welcomeRes.statusCode).toBe(200);
    expect(welcomeRes.body).toContain('/ereader/pair/start');

    const startRes = await app.inject({
      method: 'POST',
      url: '/ereader/pair/start',
      headers: { 'user-agent': 'Mozilla/5.0 Kindle/3.0', 'content-type': 'application/x-www-form-urlencoded' },
      payload: '',
    });
    expect(startRes.statusCode).toBe(303);
    const pairCookie = extractSetCookieValue(startRes.headers, 'bookorbit_ereader_pair');
    expect(pairCookie).toBeTruthy();

    const codePage = await app.inject({
      method: 'GET',
      url: '/ereader',
      headers: { cookie: `bookorbit_ereader_pair=${pairCookie}` },
    });
    expect(codePage.statusCode).toBe(200);
    const codeMatch = codePage.body.match(/aria-label="Pairing code">([A-Z2-9]{4}-[A-Z2-9]{4})</);
    expect(codeMatch).toBeTruthy();
    const userCode = codeMatch![1];
    const pairCsrf = extractHiddenInput(codePage.body, '_csrf');
    expect(pairCsrf).toBeTruthy();

    const earlyComplete = await app.inject({
      method: 'POST',
      url: '/ereader/pair/complete',
      headers: {
        cookie: `bookorbit_ereader_pair=${pairCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(pairCsrf!)}`,
    });
    expect(earlyComplete.statusCode).toBe(303);
    expect(earlyComplete.headers.location).toBe('/ereader?pairStatus=waiting');

    const lookupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/ereader-portal/pair/lookup',
      headers: { authorization: 'Bearer valid-web-jwt', 'content-type': 'application/json' },
      payload: { code: userCode },
    });
    expect(lookupRes.statusCode).toBe(200);
    expect(lookupRes.json()).toMatchObject({ code: userCode, status: 'pending', userAgentHint: 'Kindle E-Reader' });

    const approveRes = await app.inject({
      method: 'POST',
      url: '/api/v1/ereader-portal/pair/approve',
      headers: { authorization: 'Bearer valid-web-jwt', 'content-type': 'application/json' },
      payload: { code: userCode, deviceName: 'Living Room Kindle' },
    });
    expect(approveRes.statusCode).toBe(200);

    const completeRes = await app.inject({
      method: 'POST',
      url: '/ereader/pair/complete',
      headers: {
        cookie: `bookorbit_ereader_pair=${pairCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(pairCsrf!)}`,
    });
    expect(completeRes.statusCode).toBe(303);
    expect(completeRes.headers.location).toBe('/ereader');
    const sessionCookie = extractSetCookieValue(completeRes.headers, 'bookorbit_ereader_session');
    expect(sessionCookie).toBeTruthy();

    // E-reader session cookie MUST NEVER authenticate general /api/v1 endpoints.
    const apiAttempt = await app.inject({
      method: 'GET',
      url: '/api/v1/ereader-portal/devices',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(apiAttempt.statusCode).toBe(401);

    const libraryPage = await app.inject({
      method: 'GET',
      url: '/ereader',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(libraryPage.statusCode).toBe(200);
    expect(libraryPage.body).toContain('Living Room Kindle');
    expect(libraryPage.body).toContain('Dune');
    expect(libraryPage.body).toContain('/ereader/books/101/download/55');
    expect(libraryPage.body.toLowerCase()).not.toContain('<script');

    const detailPage = await app.inject({
      method: 'GET',
      url: '/ereader/books/101',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(detailPage.statusCode).toBe(200);
    expect(detailPage.body).toContain('Arrakis story');

    const downloadRes = await app.inject({
      method: 'GET',
      url: '/ereader/books/101/download/55',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(downloadRes.statusCode).toBe(200);
    expect(downloadRes.headers['content-type']).toContain('application/epub+zip');
    expect(downloadRes.headers['content-disposition']).toContain('Dune - Frank Herbert.epub');
    expect(downloadRes.rawPayload.toString('utf8')).toContain('fake-epub-content');

    // Logout without valid CSRF is rejected.
    const badLogout = await app.inject({
      method: 'POST',
      url: '/ereader/logout',
      headers: {
        cookie: `bookorbit_ereader_session=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: '_csrf=forged',
    });
    expect(badLogout.statusCode).toBe(403);

    const sessionCsrf = extractHiddenInput(libraryPage.body, '_csrf');
    const goodLogout = await app.inject({
      method: 'POST',
      url: '/ereader/logout',
      headers: {
        cookie: `bookorbit_ereader_session=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(sessionCsrf!)}`,
    });
    expect(goodLogout.statusCode).toBe(303);
    expect(goodLogout.headers.location).toBe('/ereader?pairStatus=signed_out');

    // Reusing the revoked session cookie returns to the pairing screen.
    const afterLogout = await app.inject({
      method: 'GET',
      url: '/ereader',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(afterLogout.statusCode).toBe(200);
    expect(afterLogout.body).toContain('Get Pairing Code');
  });

  it('enforces @Throttle rate limits on /ereader/pair/start with HTTP 429', async () => {
    enabled = true;
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/ereader/pair/start',
        remoteAddress: '203.0.113.77',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: '',
      });
      statuses.push(res.statusCode);
    }
    expect(statuses.slice(0, 10).every((s) => s === 303)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});
