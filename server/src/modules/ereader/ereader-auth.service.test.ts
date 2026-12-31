import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AuditAction, Permission } from '@bookorbit/types';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import type { RequestUser } from '../../common/types/request-user';
import { hashPurposeBoundSecret } from '../auth/ephemeral-credential.utils';
import { EreaderAuthService } from './ereader-auth.service';
import {
  EREADER_PAIR_SECRET_PURPOSE,
  EREADER_SESSION_TOKEN_PURPOSE,
  formatPairingUserCode,
  generatePairingUserCode,
  normalizePairingUserCode,
  resolveEreaderCookieConfig,
} from './ereader.constants';
import { EreaderPairingCapacityError } from './ereader.repository';

function makeUser(overrides: Partial<RequestUser> = {}): RequestUser {
  return {
    id: 10,
    username: 'reader',
    name: 'Reader One',
    email: 'reader@example.com',
    active: true,
    isSuperuser: false,
    isDefaultPassword: false,
    tokenVersion: 1,
    settings: {},
    avatarUrl: null,
    provisioningMethod: 'oidc',
    permissions: [Permission.LibraryDownload],
    contentFilters: { maxAgeRating: null, blockedTags: [], blockedGenres: [] },
    ...overrides,
  };
}

describe('EreaderAuthService', () => {
  let repo: {
    createPairingCode: ReturnType<typeof vi.fn<(...args: [Record<string, unknown>]) => Promise<unknown>>>;
    findPairingBySecretHash: ReturnType<typeof vi.fn>;
    findPairingByUserCode: ReturnType<typeof vi.fn>;
    approvePairingCode: ReturnType<typeof vi.fn>;
    denyPairingCode: ReturnType<typeof vi.fn>;
    deletePairingBySecretHash: ReturnType<typeof vi.fn>;
    consumeApprovedPairingBySecretHash: ReturnType<typeof vi.fn>;
    createDevice: ReturnType<typeof vi.fn<(...args: [Record<string, unknown>]) => Promise<unknown>>>;
    findActiveDeviceByTokenHash: ReturnType<typeof vi.fn>;
    findDeviceById: ReturnType<typeof vi.fn>;
    touchDeviceLastUsed: ReturnType<typeof vi.fn>;
    listActiveDevicesByUserId: ReturnType<typeof vi.fn>;
    listAllActiveDevicesWithUser: ReturnType<typeof vi.fn>;
    revokeDeviceById: ReturnType<typeof vi.fn>;
  };
  let settingsService: {
    isEnabled: ReturnType<typeof vi.fn>;
    getSettings: ReturnType<typeof vi.fn>;
  };
  let authService: {
    findActingUser: ReturnType<typeof vi.fn>;
  };
  let auditEvents: {
    emit: ReturnType<typeof vi.fn>;
  };
  let service: EreaderAuthService;

  beforeEach(() => {
    repo = {
      createPairingCode: vi.fn<(...args: [Record<string, unknown>]) => Promise<unknown>>(),
      findPairingBySecretHash: vi.fn(),
      findPairingByUserCode: vi.fn(),
      approvePairingCode: vi.fn(),
      denyPairingCode: vi.fn(),
      deletePairingBySecretHash: vi.fn().mockResolvedValue(0),
      consumeApprovedPairingBySecretHash: vi.fn(),
      createDevice: vi.fn<(...args: [Record<string, unknown>]) => Promise<unknown>>(),
      findActiveDeviceByTokenHash: vi.fn(),
      findDeviceById: vi.fn(),
      touchDeviceLastUsed: vi.fn().mockResolvedValue(undefined),
      listActiveDevicesByUserId: vi.fn().mockResolvedValue([]),
      listAllActiveDevicesWithUser: vi.fn().mockResolvedValue([]),
      revokeDeviceById: vi.fn(),
    };
    settingsService = {
      isEnabled: vi.fn().mockResolvedValue(true),
      getSettings: vi.fn().mockResolvedValue({
        enabled: true,
        autoRedirect: true,
        sessionDays: 90,
        kindleUrl: 'https://books.example.com/kindle',
        koboUrl: 'https://books.example.com/kobo',
        pairUrl: 'https://books.example.com/pair',
      }),
    };
    authService = {
      findActingUser: vi.fn().mockResolvedValue(makeUser()),
    };
    auditEvents = {
      emit: vi.fn(),
    };

    service = new EreaderAuthService(
      repo as never,
      settingsService as never,
      authService as never,
      auditEvents as never,
      { appUrl: 'https://books.example.com', host: '0.0.0.0', swaggerEnabled: false } as never,
      { jwtSecret: 'test-jwt-secret-with-plenty-of-entropy-123456' } as never,
    );
  });

  describe('code helpers and purpose isolation', () => {
    it('generates unambiguous 8-char codes and normalizes user input', () => {
      const raw = generatePairingUserCode();
      expect(raw).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
      expect(formatPairingUserCode(raw)).toBe(`${raw.slice(0, 4)}-${raw.slice(4)}`);
      expect(normalizePairingUserCode(` ${raw.slice(0, 4).toLowerCase()} - ${raw.slice(4).toLowerCase()} `)).toBe(raw);
      expect(normalizePairingUserCode('0000-1111')).toBeNull();
      expect(normalizePairingUserCode('SHORT')).toBeNull();
    });

    it('uses distinct purpose hashes for pairing secrets, e-reader sessions, and OIDC relay credentials', () => {
      const secret = 'same-raw-credential-value-with-enough-length';
      const pairHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, secret);
      const sessionHash = hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, secret);
      const relayHash = hashPurposeBoundSecret('oidc_relay:v1:relay_code', secret);

      expect(pairHash).not.toBe(sessionHash);
      expect(pairHash).not.toBe(relayHash);
      expect(sessionHash).not.toBe(relayHash);
    });

    it('uses __Host- Secure cookies on HTTPS and plain cookies on HTTP', () => {
      expect(resolveEreaderCookieConfig('https://books.example.com')).toEqual({
        pairCookieName: '__Host-bookorbit_ereader_pair',
        sessionCookieName: '__Host-bookorbit_ereader_session',
        secure: true,
      });
      expect(resolveEreaderCookieConfig('http://localhost:3000')).toEqual({
        pairCookieName: 'bookorbit_ereader_pair',
        sessionCookieName: 'bookorbit_ereader_session',
        secure: false,
      });
    });
  });

  describe('startPairing', () => {
    it('rejects when portal is disabled', async () => {
      settingsService.isEnabled.mockResolvedValue(false);
      await expect(service.startPairing('Kindle/3.0')).rejects.toThrow(ForbiddenException);
    });

    it('stores hashed device secret and returns formatted code and CSRF token', async () => {
      repo.createPairingCode.mockImplementation((input) =>
        Promise.resolve({
          id: 1,
          userCode: input.userCode,
          deviceSecretHash: input.deviceSecretHash,
          status: 'pending',
          userId: null,
          deviceName: null,
          userAgentHint: input.userAgentHint,
          createdAt: input.now,
          approvedAt: null,
          expiresAt: input.expiresAt,
        }),
      );

      const started = await service.startPairing('Mozilla/5.0 (X11; Linux) AppleWebKit/537.36 Kindle/3.0');
      expect(started.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(started.deviceSecret.length).toBeGreaterThanOrEqual(43);
      expect(started.pairCsrfToken.length).toBeGreaterThan(20);

      const stored = repo.createPairingCode.mock.calls[0][0];
      expect(stored.deviceSecretHash).toBe(hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, started.deviceSecret));
      expect(stored.userAgentHint).toBe('Kindle E-Reader');
    });

    it('returns 503 when pending pairing capacity is reached', async () => {
      repo.createPairingCode.mockRejectedValue(new EreaderPairingCapacityError());
      await expect(service.startPairing('Kobo')).rejects.toThrow(ServiceUnavailableException);
    });
  });

  describe('approvePairingCode and denyPairingCode', () => {
    it('blocks shared accounts and accounts without LibraryDownload or EmailSend from approving pairings', async () => {
      const shared = makeUser({ provisioningMethod: 'shared' });
      await expect(service.approvePairingCode('ABCD-2345', 'Kindle', shared)).rejects.toThrow(ForbiddenException);
      await expect(service.lookupPairingCode('ABCD-2345', shared)).rejects.toThrow(ForbiddenException);

      const noPerm = makeUser({ permissions: [] });
      await expect(service.approvePairingCode('ABCD-2345', 'Kindle', noPerm)).rejects.toThrow(ForbiddenException);
      await expect(service.lookupPairingCode('ABCD-2345', noPerm)).rejects.toThrow(ForbiddenException);

      const emailOnly = makeUser({ permissions: [Permission.EmailSend] });
      repo.findPairingByUserCode.mockResolvedValueOnce({
        id: 6,
        userCode: 'ABCD2345',
        status: 'pending',
        userAgentHint: 'Kindle E-Reader',
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(service.lookupPairingCode('ABCD-2345', emailOnly)).resolves.toMatchObject({ code: 'ABCD-2345' });
    });

    it('rejects malformed, missing, and already-processed pairing codes', async () => {
      const user = makeUser();
      await expect(service.approvePairingCode('BAD', undefined, user)).rejects.toThrow(BadRequestException);

      repo.findPairingByUserCode.mockResolvedValueOnce(null);
      await expect(service.approvePairingCode('ABCD-2345', undefined, user)).rejects.toThrow(NotFoundException);

      repo.findPairingByUserCode.mockResolvedValueOnce({
        id: 5,
        userCode: 'ABCD2345',
        status: 'approved',
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(service.approvePairingCode('ABCD-2345', undefined, user)).rejects.toThrow(ConflictException);
    });

    it('approves pending pairing and emits an audit event without leaking the pairing code', async () => {
      const user = makeUser();
      repo.findPairingByUserCode.mockResolvedValue({
        id: 7,
        userCode: 'ABCD2345',
        status: 'pending',
        userAgentHint: 'Kobo E-Reader',
        expiresAt: new Date(Date.now() + 60_000),
      });
      repo.approvePairingCode.mockResolvedValue({
        id: 7,
        userCode: 'ABCD2345',
        status: 'approved',
        userId: user.id,
        deviceName: 'Bedroom Kobo',
        expiresAt: new Date(Date.now() + 60_000),
      });

      const res = await service.approvePairingCode('abcd 2345', ' Bedroom Kobo ', user, '127.0.0.1');
      expect(res).toEqual({ approved: true, code: 'ABCD-2345', deviceName: 'Bedroom Kobo' });
      expect(auditEvents.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          userId: user.id,
          action: AuditAction.AuthLogin,
          description: "Approved e-reader device 'Bedroom Kobo'",
        }),
      );
      const emitted = JSON.stringify(auditEvents.emit.mock.calls[0][1]);
      expect(emitted).not.toContain('ABCD2345');
    });
  });

  describe('completePairing', () => {
    it('rejects missing or invalid CSRF tokens before touching the database', async () => {
      const res = await service.completePairing('a-valid-secret-string-for-testing-1234567890', 'wrong-csrf');
      expect(res).toEqual({ outcome: 'invalid_csrf' });
      expect(repo.findPairingBySecretHash).not.toHaveBeenCalled();
    });

    it('returns pending when the code has not been approved yet', async () => {
      const secret = 'secret-device-cookie-value-12345678901234567890';
      const secretHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, secret);
      const csrf = service.derivePairCsrfToken(secretHash);
      repo.findPairingBySecretHash.mockResolvedValue({
        id: 1,
        status: 'pending',
        deviceSecretHash: secretHash,
        expiresAt: new Date(Date.now() + 60_000),
      });

      const res = await service.completePairing(secret, csrf);
      expect(res).toEqual({ outcome: 'pending' });
      expect(repo.consumeApprovedPairingBySecretHash).not.toHaveBeenCalled();
    });

    it('atomically consumes an approved pairing and mints a persistent device session', async () => {
      const secret = 'secret-device-cookie-value-12345678901234567890';
      const secretHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, secret);
      const csrf = service.derivePairCsrfToken(secretHash);
      const approvedRow = {
        id: 2,
        userCode: 'ABCD2345',
        deviceSecretHash: secretHash,
        status: 'approved',
        userId: 10,
        deviceName: 'Kindle Paperwhite',
        userAgentHint: 'Kindle E-Reader',
        expiresAt: new Date(Date.now() + 60_000),
      };
      repo.findPairingBySecretHash.mockResolvedValue(approvedRow);
      repo.consumeApprovedPairingBySecretHash.mockResolvedValue(approvedRow);
      repo.createDevice.mockImplementation((input) =>
        Promise.resolve({
          id: 42,
          ...input,
          createdAt: new Date(),
          lastUsedAt: null,
          revokedAt: null,
        }),
      );

      const res = await service.completePairing(secret, csrf);
      expect(res.outcome).toBe('paired');
      if (res.outcome === 'paired') {
        expect(res.sessionToken.length).toBeGreaterThanOrEqual(43);
        expect(res.sessionMaxAgeSeconds).toBe(90 * 24 * 60 * 60);
        expect(res.device.name).toBe('Kindle Paperwhite');
        const createdArg = repo.createDevice.mock.calls[0][0];
        expect(createdArg.tokenHash).toBe(hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, res.sessionToken));
      }
    });

    it('rejects redemption if the approving user was disabled before completion', async () => {
      const secret = 'secret-device-cookie-value-12345678901234567890';
      const secretHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, secret);
      const csrf = service.derivePairCsrfToken(secretHash);
      const approvedRow = {
        id: 2,
        status: 'approved',
        userId: 10,
        deviceSecretHash: secretHash,
        expiresAt: new Date(Date.now() + 60_000),
      };
      repo.findPairingBySecretHash.mockResolvedValue(approvedRow);
      repo.consumeApprovedPairingBySecretHash.mockResolvedValue(approvedRow);
      authService.findActingUser.mockResolvedValue(null);

      const res = await service.completePairing(secret, csrf);
      expect(res).toEqual({ outcome: 'denied' });
      expect(repo.createDevice).not.toHaveBeenCalled();
    });
  });

  describe('authenticateDevice and device revocation', () => {
    it('immediately rejects a valid device token if the owning user is disabled', async () => {
      const token = 'valid-session-token-with-sufficient-length-1234567890';
      repo.findActiveDeviceByTokenHash.mockResolvedValue({
        id: 42,
        userId: 10,
        name: 'Kindle',
        tokenHash: hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, token),
        lastUsedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
      });
      authService.findActingUser.mockResolvedValue(null);

      await expect(service.authenticateDevice(token)).resolves.toBeNull();
    });

    it('forbids non-owners without ManageUsers from viewing all devices or revoking another users device', async () => {
      const regularUser = makeUser({ id: 10 });
      await expect(service.listDevices(regularUser, 'all')).rejects.toThrow(ForbiddenException);

      repo.findDeviceById.mockResolvedValue({
        id: 99,
        userId: 20,
        name: 'Other Kindle',
        revokedAt: null,
      });
      await expect(service.revokeDevice(99, regularUser)).rejects.toThrow(ForbiddenException);

      const admin = makeUser({ id: 1, permissions: [Permission.ManageUsers] });
      repo.revokeDeviceById.mockResolvedValue({ id: 99, userId: 20, name: 'Other Kindle', revokedAt: new Date() });
      await expect(service.revokeDevice(99, admin)).resolves.toEqual({ revoked: true, id: 99 });
    });
  });
});
