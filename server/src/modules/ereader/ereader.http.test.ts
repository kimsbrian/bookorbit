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
import { EmailPreferencesService } from '../email/email-preferences.service';
import { EmailRecipientService } from '../email/email-recipient.service';
import { EmailSendLogService } from '../email/email-send-log.service';
import { EmailSendOrchestrator } from '../email/email-send-orchestrator.service';
import { OpdsBookService } from '../opds/opds-book.service';
import { ScannerService } from '../scanner/scanner.service';
import { EreaderApiController } from './ereader-api.controller';
import { EreaderAuthService } from './ereader-auth.service';
import { EreaderPortalController } from './ereader-portal.controller';
import { EreaderRepository } from './ereader.repository';
import { EreaderSettingsService } from './ereader-settings.service';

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
    permissions: [Permission.ManageAppSettings, Permission.ManageUsers, Permission.LibraryDownload, Permission.EmailSend],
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

describe('E-Reader Portal HTTP integration (/kindle and /kobo)', () => {
  let app: NestFastifyApplication;
  let tempDir: string;
  let sampleEpubPath: string;
  let enabled = false;
  let sessionDays = 90;

  let nextPairingId = 1;
  let nextDeviceId = 1;
  const pairings: EreaderPairingCodeRow[] = [];
  const devices: EreaderDeviceRow[] = [];
  const latestSendsByBook = new Map<number, { bookId: number; status: string; createdAt: Date; sentAt: Date | null }>();

  const emailSendMock = vi.fn().mockImplementation((dto: { bookIds?: number[] }) => {
    const bookId = dto.bookIds?.[0];
    if (bookId) {
      latestSendsByBook.set(bookId, {
        bookId,
        status: 'pending',
        createdAt: new Date('2026-12-31T22:00:00Z'),
        sentAt: null,
      });
    }
    return Promise.resolve({ queued: 1 });
  });

  const emailRecipientFindAllMock = vi.fn().mockResolvedValue([
    {
      id: 42,
      userId: 7,
      name: "Brian's Kindle",
      email: 'brian@kindle.com',
      deviceType: 'kindle',
      preferredFormat: 'epub',
      readAloudDelivery: null,
      defaultTemplateId: null,
    },
  ]);

  const emailPrefsGetForUserMock = vi.fn().mockResolvedValue({
    userId: 7,
    defaultProviderId: 1,
    defaultRecipientId: 42,
    defaultTemplateId: null,
  });

  const emailSendLogFindLatestMock = vi
    .fn()
    .mockImplementation((_userId: number, _recipientId: number, _email: string, bookIds: number[]) =>
      Promise.resolve(bookIds.map((id) => latestSendsByBook.get(id)).filter(Boolean)),
    );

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
        autoRedirect: true,
        sessionDays,
        kindleUrl: 'http://localhost:3000/kindle',
        koboUrl: 'http://localhost:3000/kobo',
        pairUrl: 'http://localhost:3000/pair',
      }),
    ),
    updateSettings: vi.fn((patch: { enabled?: boolean; sessionDays?: number }) => {
      if (patch.enabled !== undefined) enabled = patch.enabled;
      if (patch.sessionDays !== undefined) sessionDays = patch.sessionDays;
      return Promise.resolve({
        enabled,
        autoRedirect: true,
        sessionDays,
        kindleUrl: 'http://localhost:3000/kindle',
        koboUrl: 'http://localhost:3000/kobo',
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
      controllers: [EreaderPortalController, EreaderApiController],
      providers: [
        EreaderAuthService,
        { provide: EreaderRepository, useValue: repoMock },
        { provide: EreaderSettingsService, useValue: settingsServiceMock },
        { provide: AuthService, useValue: { findActingUser: vi.fn().mockResolvedValue(makeActor()) } },
        { provide: AuditEventsService, useValue: { emit: vi.fn() } },
        { provide: EmailSendOrchestrator, useValue: { send: emailSendMock } },
        { provide: EmailRecipientService, useValue: { findAll: emailRecipientFindAllMock } },
        { provide: EmailPreferencesService, useValue: { getForUser: emailPrefsGetForUserMock } },
        { provide: EmailSendLogService, useValue: { findLatestByBookIds: emailSendLogFindLatestMock } },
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
    app.setGlobalPrefix('api/v1', { exclude: ['kindle', 'kindle/{*path}', 'kobo', 'kobo/{*path}'] });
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
    latestSendsByBook.clear();
    emailSendMock.mockClear();
  });

  it('does not expose legacy /ereader endpoint', async () => {
    enabled = true;
    const res = await app.inject({ method: 'GET', url: '/ereader' });
    expect(res.statusCode).toBe(404);
  });

  it('returns 403 monochrome HTML with strict CSP when portal is disabled on /kindle and /kobo', async () => {
    for (const url of ['/kindle', '/kobo']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(403);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.body.toLowerCase()).not.toContain('<script');
    }
  });

  it('runs pairing, /kindle Send to Kindle (with CSRF, open-redirect protection, persistent status), /kobo EPUB download, and logout', async () => {
    const enableRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/ereader-portal/settings',
      headers: { authorization: 'Bearer valid-web-jwt', 'content-type': 'application/json' },
      payload: { enabled: true, sessionDays: 30 },
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json()).toMatchObject({ enabled: true, sessionDays: 30 });

    const welcomeRes = await app.inject({ method: 'GET', url: '/kindle' });
    expect(welcomeRes.statusCode).toBe(200);
    expect(welcomeRes.body).toContain('/kindle/pair/start');

    const startRes = await app.inject({
      method: 'POST',
      url: '/kindle/pair/start',
      headers: { 'user-agent': 'Mozilla/5.0 Kindle/3.0', 'content-type': 'application/x-www-form-urlencoded' },
      payload: '',
    });
    expect(startRes.statusCode).toBe(303);
    expect(startRes.headers.location).toBe('/kindle');
    const pairCookie = extractSetCookieValue(startRes.headers, 'bookorbit_ereader_pair');
    expect(pairCookie).toBeTruthy();

    const codePage = await app.inject({
      method: 'GET',
      url: '/kindle',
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
      url: '/kindle/pair/complete',
      headers: {
        cookie: `bookorbit_ereader_pair=${pairCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(pairCsrf!)}`,
    });
    expect(earlyComplete.statusCode).toBe(303);
    expect(earlyComplete.headers.location).toBe('/kindle?pairStatus=waiting');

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
      url: '/kindle/pair/complete',
      headers: {
        cookie: `bookorbit_ereader_pair=${pairCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(pairCsrf!)}`,
    });
    expect(completeRes.statusCode).toBe(303);
    expect(completeRes.headers.location).toBe('/kindle');
    const sessionCookie = extractSetCookieValue(completeRes.headers, 'bookorbit_ereader_session');
    expect(sessionCookie).toBeTruthy();

    // E-reader session cookie MUST NEVER authenticate general /api/v1 endpoints.
    const apiAttempt = await app.inject({
      method: 'GET',
      url: '/api/v1/ereader-portal/devices',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(apiAttempt.statusCode).toBe(401);

    // /kindle shows Send to Kindle and hides raw EPUB downloads.
    const kindlePage = await app.inject({
      method: 'GET',
      url: '/kindle',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(kindlePage.statusCode).toBe(200);
    expect(kindlePage.body).toContain('BookOrbit Kindle');
    expect(kindlePage.body).toContain('Sending to: Brian&#39;s Kindle');
    expect(kindlePage.body).toContain('/kindle/books/101/send');
    expect(kindlePage.body).not.toContain('Download EPUB');
    expect(kindlePage.body.toLowerCase()).not.toContain('<script');

    // Direct download is not allowed on /kindle.
    const kindleDownloadAttempt = await app.inject({
      method: 'GET',
      url: '/kindle/books/101/download/55',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(kindleDownloadAttempt.statusCode).toBe(404);

    // Forged CSRF on Send to Kindle is rejected.
    const forgedSend = await app.inject({
      method: 'POST',
      url: '/kindle/books/101/send',
      headers: {
        cookie: `bookorbit_ereader_session=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: '_csrf=forged',
    });
    expect(forgedSend.statusCode).toBe(403);
    expect(emailSendMock).not.toHaveBeenCalled();

    // Valid CSRF triggers EmailSendOrchestrator.send() and sanitizes untrusted returnTo.
    const sessionCsrf = extractHiddenInput(kindlePage.body, '_csrf');
    const sendRes = await app.inject({
      method: 'POST',
      url: '/kindle/books/101/send',
      headers: {
        cookie: `bookorbit_ereader_session=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(sessionCsrf!)}&returnTo=${encodeURIComponent('https://evil.example/phish')}`,
    });
    expect(sendRes.statusCode).toBe(303);
    expect(sendRes.headers.location).toBe('/kindle?sendStatus=queued');
    expect(emailSendMock).toHaveBeenCalledWith({ bookIds: [101], recipientIds: [42] }, expect.objectContaining({ id: 7 }));

    // Reloading /kindle shows the queued banner and persistent send status from email_send_log.
    const afterSendPage = await app.inject({
      method: 'GET',
      url: '/kindle?sendStatus=queued',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(afterSendPage.statusCode).toBe(200);
    expect(afterSendPage.body).toContain('Book queued for Brian&#39;s Kindle');
    expect(afterSendPage.body).toContain('Sending to Kindle...');
    expect(afterSendPage.body).toContain('Send Again');

    // Same session works seamlessly on /kobo with direct raw EPUB download and no Send to Kindle endpoint.
    const koboPage = await app.inject({
      method: 'GET',
      url: '/kobo',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(koboPage.statusCode).toBe(200);
    expect(koboPage.body).toContain('BookOrbit Kobo');
    expect(koboPage.body).toContain('/kobo/books/101/download/55');
    expect(koboPage.body).not.toContain('Send to Kindle');

    const koboSendAttempt = await app.inject({
      method: 'POST',
      url: '/kobo/books/101/send',
      headers: {
        cookie: `bookorbit_ereader_session=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(sessionCsrf!)}`,
    });
    expect(koboSendAttempt.statusCode).toBe(404);

    const koboDetailPage = await app.inject({
      method: 'GET',
      url: '/kobo/books/101',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(koboDetailPage.statusCode).toBe(200);
    expect(koboDetailPage.body).toContain('Arrakis story');

    const downloadRes = await app.inject({
      method: 'GET',
      url: '/kobo/books/101/download/55',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(downloadRes.statusCode).toBe(200);
    expect(downloadRes.headers['content-type']).toContain('application/epub+zip');
    expect(downloadRes.headers['content-disposition']).toContain('Dune - Frank Herbert.epub');
    expect(downloadRes.rawPayload.toString('utf8')).toContain('fake-epub-content');

    // Logout without valid CSRF is rejected.
    const badLogout = await app.inject({
      method: 'POST',
      url: '/kindle/logout',
      headers: {
        cookie: `bookorbit_ereader_session=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: '_csrf=forged',
    });
    expect(badLogout.statusCode).toBe(403);

    const goodLogout = await app.inject({
      method: 'POST',
      url: '/kindle/logout',
      headers: {
        cookie: `bookorbit_ereader_session=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(sessionCsrf!)}`,
    });
    expect(goodLogout.statusCode).toBe(303);
    expect(goodLogout.headers.location).toBe('/kindle?pairStatus=signed_out');

    const afterLogout = await app.inject({
      method: 'GET',
      url: '/kindle',
      headers: { cookie: `bookorbit_ereader_session=${sessionCookie}` },
    });
    expect(afterLogout.statusCode).toBe(200);
    expect(afterLogout.body).toContain('Get Pairing Code');
  });

  it('enforces @Throttle rate limits on /kindle/pair/start with HTTP 429', async () => {
    enabled = true;
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/kindle/pair/start',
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
