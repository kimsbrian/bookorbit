import { createHmac } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { AuditAction, AuditResource, Permission, type EreaderDeviceSummary, type EreaderPairingLookupResponse } from '@bookorbit/types';

import type { RequestUser } from '../../common/types/request-user';
import { sanitizeLogValue } from '../../common/utils/log-sanitize.utils';
import { appConfig, authConfig } from '../../config/config';
import type { EreaderDeviceRow } from '../../db/schema';
import { AUDIT_EVENT, AuditEventsService } from '../audit/audit-events.service';
import { AuthService } from '../auth/auth.service';
import { constantTimeEqual, derivePurposeKey, generateOpaqueSecret, hashPurposeBoundSecret } from '../auth/ephemeral-credential.utils';
import {
  EREADER_LAST_USED_THROTTLE_MS,
  EREADER_PAIR_CSRF_PURPOSE,
  EREADER_PAIR_SECRET_PURPOSE,
  EREADER_PAIR_TTL_MS,
  EREADER_SESSION_CSRF_PURPOSE,
  EREADER_SESSION_TOKEN_PURPOSE,
  buildUserAgentHint,
  formatPairingUserCode,
  generatePairingUserCode,
  normalizePairingUserCode,
  resolveDefaultDeviceName,
  resolveEreaderCookieConfig,
  type EreaderCookieConfig,
} from './ereader.constants';
import { EreaderPairingCapacityError, EreaderRepository } from './ereader.repository';
import { EreaderSettingsService } from './ereader-settings.service';

const MAX_CODE_GENERATION_ATTEMPTS = 3;

export interface StartedPairing {
  deviceSecret: string;
  userCode: string;
  expiresAt: Date;
  pairCsrfToken: string;
}

export interface PairingStatusView {
  status: 'pending' | 'approved' | 'denied';
  userCode: string;
  expiresAt: Date;
  pairCsrfToken: string;
}

export type PairingCompletionResult =
  | { outcome: 'paired'; sessionToken: string; sessionMaxAgeSeconds: number; device: EreaderDeviceRow }
  | { outcome: 'pending' }
  | { outcome: 'denied' }
  | { outcome: 'expired' }
  | { outcome: 'invalid_csrf' };

export interface AuthenticatedEreaderSession {
  device: EreaderDeviceRow;
  user: RequestUser;
  csrfToken: string;
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown; cause?: { code?: unknown } }).code ?? (error as { cause?: { code?: unknown } }).cause?.code;
  return code === '23505';
}

@Injectable()
export class EreaderAuthService {
  private readonly logger = new Logger(EreaderAuthService.name);
  private readonly sessionCsrfKey: Buffer;
  private readonly pairCsrfKey: Buffer;

  constructor(
    private readonly repo: EreaderRepository,
    private readonly settingsService: EreaderSettingsService,
    private readonly authService: AuthService,
    private readonly auditEvents: AuditEventsService,
    @Inject(appConfig.KEY) private readonly app: ConfigType<typeof appConfig>,
    @Inject(authConfig.KEY) auth: ConfigType<typeof authConfig>,
  ) {
    this.sessionCsrfKey = derivePurposeKey(auth.jwtSecret, EREADER_SESSION_CSRF_PURPOSE);
    this.pairCsrfKey = derivePurposeKey(auth.jwtSecret, EREADER_PAIR_CSRF_PURPOSE);
  }

  getCookieConfig(): EreaderCookieConfig {
    return resolveEreaderCookieConfig(this.app.appUrl);
  }

  deriveSessionCsrfToken(tokenHash: string): string {
    return createHmac('sha256', this.sessionCsrfKey).update(tokenHash, 'utf8').digest('base64url');
  }

  verifySessionCsrfToken(tokenHash: string, candidate: string | undefined): boolean {
    if (!candidate) return false;
    return constantTimeEqual(this.deriveSessionCsrfToken(tokenHash), candidate);
  }

  derivePairCsrfToken(deviceSecretHash: string): string {
    return createHmac('sha256', this.pairCsrfKey).update(deviceSecretHash, 'utf8').digest('base64url');
  }

  verifyPairCsrfToken(deviceSecretHash: string, candidate: string | undefined): boolean {
    if (!candidate) return false;
    return constantTimeEqual(this.derivePairCsrfToken(deviceSecretHash), candidate);
  }

  async startPairing(userAgent: string | undefined, previousDeviceSecret?: string): Promise<StartedPairing> {
    const start = Date.now();
    await this.assertPortalEnabled();

    if (previousDeviceSecret) {
      const prevHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, previousDeviceSecret);
      await this.repo.deletePairingBySecretHash(prevHash).catch(() => undefined);
    }

    const userAgentHint = buildUserAgentHint(userAgent);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + EREADER_PAIR_TTL_MS);

    for (let attempt = 1; attempt <= MAX_CODE_GENERATION_ATTEMPTS; attempt++) {
      const userCode = generatePairingUserCode();
      const deviceSecret = generateOpaqueSecret();
      const deviceSecretHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, deviceSecret);

      try {
        const created = await this.repo.createPairingCode({
          userCode,
          deviceSecretHash,
          userAgentHint,
          expiresAt,
          now,
        });
        this.logger.log(
          `[ereader.pair_start] [end] pairingId=${created.id} durationMs=${Date.now() - start} hint="${sanitizeLogValue(userAgentHint)}" - pairing code issued`,
        );
        return {
          deviceSecret,
          userCode: formatPairingUserCode(created.userCode),
          expiresAt: created.expiresAt,
          pairCsrfToken: this.derivePairCsrfToken(deviceSecretHash),
        };
      } catch (error) {
        if (error instanceof EreaderPairingCapacityError) {
          this.logger.warn(
            `[ereader.pair_start] [fail] durationMs=${Date.now() - start} errorClass=EreaderPairingCapacityError error="pending pairing limit reached" - rejected pairing start`,
          );
          throw new ServiceUnavailableException('Too many pending device pairings. Please try again in a few minutes.');
        }
        if (isUniqueViolation(error) && attempt < MAX_CODE_GENERATION_ATTEMPTS) {
          continue;
        }
        const err = error instanceof Error ? error : new Error(String(error));
        this.logger.error(
          `[ereader.pair_start] [fail] durationMs=${Date.now() - start} errorClass=${err.constructor.name} error="${sanitizeLogValue(err.message)}" - failed to create pairing code`,
        );
        throw error;
      }
    }

    throw new ServiceUnavailableException('Unable to generate a pairing code right now. Please try again.');
  }

  async getPairingStatus(deviceSecret: string): Promise<PairingStatusView | null> {
    const deviceSecretHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, deviceSecret);
    const row = await this.repo.findPairingBySecretHash(deviceSecretHash, new Date());
    if (!row) return null;
    return {
      status: row.status as 'pending' | 'approved' | 'denied',
      userCode: formatPairingUserCode(row.userCode),
      expiresAt: row.expiresAt,
      pairCsrfToken: this.derivePairCsrfToken(deviceSecretHash),
    };
  }

  async cancelPairing(deviceSecret: string, csrfToken: string | undefined): Promise<boolean> {
    const deviceSecretHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, deviceSecret);
    if (!this.verifyPairCsrfToken(deviceSecretHash, csrfToken)) {
      return false;
    }
    await this.repo.deletePairingBySecretHash(deviceSecretHash);
    return true;
  }

  async completePairing(deviceSecret: string, csrfToken: string | undefined): Promise<PairingCompletionResult> {
    const start = Date.now();
    await this.assertPortalEnabled();

    const deviceSecretHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, deviceSecret);
    if (!this.verifyPairCsrfToken(deviceSecretHash, csrfToken)) {
      return { outcome: 'invalid_csrf' };
    }

    const now = new Date();
    const existing = await this.repo.findPairingBySecretHash(deviceSecretHash, now);
    if (!existing) {
      return { outcome: 'expired' };
    }
    if (existing.status === 'pending') {
      return { outcome: 'pending' };
    }
    if (existing.status === 'denied') {
      await this.repo.deletePairingBySecretHash(deviceSecretHash);
      return { outcome: 'denied' };
    }

    const consumed = await this.repo.consumeApprovedPairingBySecretHash(deviceSecretHash, now);
    if (!consumed || !consumed.userId) {
      return { outcome: 'expired' };
    }

    const actingUser = await this.authService.findActingUser(consumed.userId);
    if (!actingUser || actingUser.provisioningMethod === 'shared') {
      this.logger.warn(
        `[ereader.pair_complete] [fail] userId=${consumed.userId} durationMs=${Date.now() - start} errorClass=ForbiddenException error="approving account unavailable" - rejected device redemption`,
      );
      return { outcome: 'denied' };
    }

    const settings = await this.settingsService.getSettings();
    const sessionMaxAgeSeconds = settings.sessionDays * 24 * 60 * 60;
    const expiresAt = new Date(now.getTime() + sessionMaxAgeSeconds * 1000);
    const sessionToken = generateOpaqueSecret();
    const tokenHash = hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, sessionToken);
    const name = consumed.deviceName?.trim() || resolveDefaultDeviceName(consumed.userAgentHint);

    const device = await this.repo.createDevice({
      userId: actingUser.id,
      name,
      tokenHash,
      userAgentHint: consumed.userAgentHint,
      expiresAt,
    });

    this.logger.log(
      `[ereader.pair_complete] [end] deviceId=${device.id} userId=${actingUser.id} durationMs=${Date.now() - start} sessionDays=${settings.sessionDays} - e-reader device paired`,
    );

    return {
      outcome: 'paired',
      sessionToken,
      sessionMaxAgeSeconds,
      device,
    };
  }

  async authenticateDevice(sessionToken: string | undefined): Promise<AuthenticatedEreaderSession | null> {
    if (!sessionToken || sessionToken.length < 32) return null;
    const tokenHash = hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, sessionToken);
    const now = new Date();
    const device = await this.repo.findActiveDeviceByTokenHash(tokenHash, now);
    if (!device) return null;

    const user = await this.authService.findActingUser(device.userId);
    if (!user || user.provisioningMethod === 'shared') return null;

    if (!device.lastUsedAt || now.getTime() - device.lastUsedAt.getTime() >= EREADER_LAST_USED_THROTTLE_MS) {
      void this.repo.touchDeviceLastUsed(device.id, now).catch(() => undefined);
    }

    return {
      device,
      user,
      csrfToken: this.deriveSessionCsrfToken(device.tokenHash),
    };
  }

  async logoutDevice(session: AuthenticatedEreaderSession, csrfToken: string | undefined, ip?: string): Promise<boolean> {
    if (!this.verifySessionCsrfToken(session.device.tokenHash, csrfToken)) {
      return false;
    }
    const now = new Date();
    const revoked = await this.repo.revokeDeviceById(session.device.id, now);
    if (revoked) {
      this.auditEvents.emit(AUDIT_EVENT, {
        userId: session.user.id,
        actorUsername: session.user.username,
        action: AuditAction.AuthSessionRevoke,
        resource: AuditResource.User,
        resourceId: session.user.id,
        description: `Signed out e-reader device '${revoked.name}'`,
        ip,
        meta: { ereaderDeviceId: revoked.id },
      });
    }
    return true;
  }

  async lookupPairingCode(rawCode: string, actor: RequestUser): Promise<EreaderPairingLookupResponse> {
    await this.assertPortalEnabled();
    this.assertCanPair(actor);

    const normalized = this.requireNormalizedCode(rawCode);
    const row = await this.repo.findPairingByUserCode(normalized, new Date());
    if (!row) {
      throw new NotFoundException('Pairing code not found or expired');
    }

    return {
      code: formatPairingUserCode(row.userCode),
      status: row.status as 'pending' | 'approved' | 'denied',
      expiresAt: row.expiresAt.toISOString(),
      suggestedName: resolveDefaultDeviceName(row.userAgentHint),
      userAgentHint: row.userAgentHint,
    };
  }

  async approvePairingCode(
    rawCode: string,
    rawDeviceName: string | undefined,
    actor: RequestUser,
    ip?: string,
  ): Promise<{ approved: true; code: string; deviceName: string }> {
    const start = Date.now();
    await this.assertPortalEnabled();
    this.assertCanPair(actor);

    const normalized = this.requireNormalizedCode(rawCode);
    const now = new Date();
    const existing = await this.repo.findPairingByUserCode(normalized, now);
    if (!existing) {
      throw new NotFoundException('Pairing code not found or expired');
    }
    if (existing.status !== 'pending') {
      throw new ConflictException('This pairing code has already been processed');
    }

    const trimmedName = rawDeviceName?.trim();
    const deviceName = trimmedName && trimmedName.length > 0 ? trimmedName.slice(0, 100) : resolveDefaultDeviceName(existing.userAgentHint);

    const approved = await this.repo.approvePairingCode({
      userCode: normalized,
      userId: actor.id,
      deviceName,
      now,
    });
    if (!approved) {
      throw new ConflictException('This pairing code is no longer available');
    }

    this.auditEvents.emit(AUDIT_EVENT, {
      userId: actor.id,
      actorUsername: actor.username,
      action: AuditAction.AuthLogin,
      resource: AuditResource.User,
      resourceId: actor.id,
      description: `Approved e-reader device '${deviceName}'`,
      ip,
      meta: { ereaderPairingId: approved.id },
    });

    this.logger.log(
      `[ereader.pair_approve] [end] pairingId=${approved.id} userId=${actor.id} durationMs=${Date.now() - start} - e-reader pairing approved`,
    );

    return {
      approved: true,
      code: formatPairingUserCode(approved.userCode),
      deviceName,
    };
  }

  async denyPairingCode(rawCode: string, actor: RequestUser): Promise<{ denied: true; code: string }> {
    await this.assertPortalEnabled();
    this.assertCanPair(actor);

    const normalized = this.requireNormalizedCode(rawCode);
    const now = new Date();
    const existing = await this.repo.findPairingByUserCode(normalized, now);
    if (!existing) {
      throw new NotFoundException('Pairing code not found or expired');
    }
    if (existing.status !== 'pending') {
      throw new ConflictException('This pairing code has already been processed');
    }

    const denied = await this.repo.denyPairingCode(normalized, now);
    if (!denied) {
      throw new ConflictException('This pairing code is no longer available');
    }

    this.logger.log(`[ereader.pair_deny] [end] pairingId=${denied.id} userId=${actor.id} - e-reader pairing denied`);

    return {
      denied: true,
      code: formatPairingUserCode(denied.userCode),
    };
  }

  async listDevices(actor: RequestUser, scope: 'mine' | 'all'): Promise<EreaderDeviceSummary[]> {
    const now = new Date();
    if (scope === 'all') {
      const canManageUsers = actor.isSuperuser || actor.permissions.includes(Permission.ManageUsers);
      if (!canManageUsers) {
        throw new ForbiddenException('You do not have permission to view other users e-reader devices');
      }
      const rows = await this.repo.listAllActiveDevicesWithUser(now);
      return rows.map(({ device, username }) => this.toDeviceSummary(device, username));
    }

    const rows = await this.repo.listActiveDevicesByUserId(actor.id, now);
    return rows.map((device) => this.toDeviceSummary(device));
  }

  async revokeDevice(deviceId: number, actor: RequestUser, ip?: string): Promise<{ revoked: true; id: number }> {
    const start = Date.now();
    const device = await this.repo.findDeviceById(deviceId);
    if (!device || device.revokedAt) {
      throw new NotFoundException('E-reader device not found');
    }

    const canManageUsers = actor.isSuperuser || actor.permissions.includes(Permission.ManageUsers);
    if (device.userId !== actor.id && !canManageUsers) {
      throw new ForbiddenException('You do not have permission to revoke this e-reader device');
    }

    const revoked = await this.repo.revokeDeviceById(deviceId, new Date());
    if (!revoked) {
      throw new NotFoundException('E-reader device not found');
    }

    this.auditEvents.emit(AUDIT_EVENT, {
      userId: actor.id,
      actorUsername: actor.username,
      action: AuditAction.AuthSessionRevoke,
      resource: AuditResource.User,
      resourceId: device.userId,
      description: `Revoked e-reader device '${device.name}'`,
      ip,
      meta: { ereaderDeviceId: device.id, targetUserId: device.userId },
    });

    this.logger.log(
      `[ereader.device_revoke] [end] deviceId=${device.id} actorUserId=${actor.id} ownerUserId=${device.userId} durationMs=${Date.now() - start} - e-reader device revoked`,
    );

    return { revoked: true, id: device.id };
  }

  private async assertPortalEnabled(): Promise<void> {
    if (!(await this.settingsService.isEnabled())) {
      throw new ForbiddenException('Lightweight e-reader portal is not enabled');
    }
  }

  private assertCanPair(actor: RequestUser): void {
    if (actor.provisioningMethod === 'shared') {
      throw new ForbiddenException('Shared accounts cannot pair e-reader devices');
    }
    if (!actor.isSuperuser && !actor.permissions.includes(Permission.LibraryDownload) && !actor.permissions.includes(Permission.EmailSend)) {
      throw new ForbiddenException('Download or email send permission is required to pair an e-reader device');
    }
  }

  private requireNormalizedCode(rawCode: string): string {
    const normalized = normalizePairingUserCode(rawCode);
    if (!normalized) {
      throw new BadRequestException('Enter a valid 8-character pairing code');
    }
    return normalized;
  }

  private toDeviceSummary(device: EreaderDeviceRow, username?: string): EreaderDeviceSummary {
    return {
      id: device.id,
      userId: device.userId,
      ...(username !== undefined ? { username } : {}),
      name: device.name,
      userAgentHint: device.userAgentHint,
      createdAt: device.createdAt.toISOString(),
      lastUsedAt: device.lastUsedAt ? device.lastUsedAt.toISOString() : null,
      expiresAt: device.expiresAt.toISOString(),
    };
  }
}
