import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { DB } from '../../db';
import * as schema from '../../db/schema';
import { ereaderDevices, ereaderPairingCodes, users, type EreaderDeviceRow, type EreaderPairingCodeRow } from '../../db/schema';
import { EREADER_MAX_PENDING_PAIRINGS, EREADER_PAIR_ADVISORY_LOCK_KEY, EREADER_REVOKED_RETENTION_DAYS } from './ereader.constants';

type Db = NodePgDatabase<typeof schema>;

export interface EreaderDeviceWithUserRow {
  device: EreaderDeviceRow;
  username: string;
}

export class EreaderPairingCapacityError extends Error {
  constructor() {
    super('Too many pending e-reader pairing requests');
  }
}

@Injectable()
export class EreaderRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  async createPairingCode(input: {
    userCode: string;
    deviceSecretHash: string;
    userAgentHint: string;
    expiresAt: Date;
    now: Date;
  }): Promise<EreaderPairingCodeRow> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${EREADER_PAIR_ADVISORY_LOCK_KEY})`);
      await tx.delete(ereaderPairingCodes).where(lt(ereaderPairingCodes.expiresAt, input.now));

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(ereaderPairingCodes)
        .where(gt(ereaderPairingCodes.expiresAt, input.now));

      if ((countRow?.count ?? 0) >= EREADER_MAX_PENDING_PAIRINGS) {
        throw new EreaderPairingCapacityError();
      }

      const [created] = await tx
        .insert(ereaderPairingCodes)
        .values({
          userCode: input.userCode,
          deviceSecretHash: input.deviceSecretHash,
          status: 'pending',
          userAgentHint: input.userAgentHint,
          expiresAt: input.expiresAt,
        })
        .returning();

      return created;
    });
  }

  async findPairingBySecretHash(deviceSecretHash: string, now: Date): Promise<EreaderPairingCodeRow | null> {
    const [row] = await this.db
      .select()
      .from(ereaderPairingCodes)
      .where(and(eq(ereaderPairingCodes.deviceSecretHash, deviceSecretHash), gt(ereaderPairingCodes.expiresAt, now)))
      .limit(1);
    return row ?? null;
  }

  async findPairingByUserCode(userCode: string, now: Date): Promise<EreaderPairingCodeRow | null> {
    const [row] = await this.db
      .select()
      .from(ereaderPairingCodes)
      .where(and(eq(ereaderPairingCodes.userCode, userCode), gt(ereaderPairingCodes.expiresAt, now)))
      .limit(1);
    return row ?? null;
  }

  async approvePairingCode(input: { userCode: string; userId: number; deviceName: string; now: Date }): Promise<EreaderPairingCodeRow | null> {
    const [updated] = await this.db
      .update(ereaderPairingCodes)
      .set({
        status: 'approved',
        userId: input.userId,
        deviceName: input.deviceName,
        approvedAt: input.now,
      })
      .where(
        and(
          eq(ereaderPairingCodes.userCode, input.userCode),
          eq(ereaderPairingCodes.status, 'pending'),
          gt(ereaderPairingCodes.expiresAt, input.now),
        ),
      )
      .returning();
    return updated ?? null;
  }

  async denyPairingCode(userCode: string, now: Date): Promise<EreaderPairingCodeRow | null> {
    const [updated] = await this.db
      .update(ereaderPairingCodes)
      .set({ status: 'denied' })
      .where(and(eq(ereaderPairingCodes.userCode, userCode), eq(ereaderPairingCodes.status, 'pending'), gt(ereaderPairingCodes.expiresAt, now)))
      .returning();
    return updated ?? null;
  }

  async deletePairingBySecretHash(deviceSecretHash: string): Promise<number> {
    const deleted = await this.db
      .delete(ereaderPairingCodes)
      .where(eq(ereaderPairingCodes.deviceSecretHash, deviceSecretHash))
      .returning({ id: ereaderPairingCodes.id });
    return deleted.length;
  }

  /**
   * Atomically consumes an approved, unexpired pairing code matching the e-reader's
   * high-entropy device secret so concurrent completion requests can never mint two sessions.
   */
  async consumeApprovedPairingBySecretHash(deviceSecretHash: string, now: Date): Promise<EreaderPairingCodeRow | null> {
    const [consumed] = await this.db
      .delete(ereaderPairingCodes)
      .where(
        and(
          eq(ereaderPairingCodes.deviceSecretHash, deviceSecretHash),
          eq(ereaderPairingCodes.status, 'approved'),
          gt(ereaderPairingCodes.expiresAt, now),
        ),
      )
      .returning();
    return consumed ?? null;
  }

  async createDevice(input: {
    userId: number;
    name: string;
    tokenHash: string;
    userAgentHint: string | null;
    expiresAt: Date;
  }): Promise<EreaderDeviceRow> {
    const [created] = await this.db
      .insert(ereaderDevices)
      .values({
        userId: input.userId,
        name: input.name,
        tokenHash: input.tokenHash,
        userAgentHint: input.userAgentHint,
        expiresAt: input.expiresAt,
      })
      .returning();
    return created;
  }

  async findActiveDeviceByTokenHash(tokenHash: string, now: Date): Promise<EreaderDeviceRow | null> {
    const [row] = await this.db
      .select()
      .from(ereaderDevices)
      .where(and(eq(ereaderDevices.tokenHash, tokenHash), isNull(ereaderDevices.revokedAt), gt(ereaderDevices.expiresAt, now)))
      .limit(1);
    return row ?? null;
  }

  async findDeviceById(deviceId: number): Promise<EreaderDeviceRow | null> {
    const [row] = await this.db.select().from(ereaderDevices).where(eq(ereaderDevices.id, deviceId)).limit(1);
    return row ?? null;
  }

  async touchDeviceLastUsed(deviceId: number, now: Date): Promise<void> {
    await this.db.update(ereaderDevices).set({ lastUsedAt: now }).where(eq(ereaderDevices.id, deviceId));
  }

  async listActiveDevicesByUserId(userId: number, now: Date): Promise<EreaderDeviceRow[]> {
    return this.db
      .select()
      .from(ereaderDevices)
      .where(and(eq(ereaderDevices.userId, userId), isNull(ereaderDevices.revokedAt), gt(ereaderDevices.expiresAt, now)))
      .orderBy(desc(ereaderDevices.createdAt));
  }

  async listAllActiveDevicesWithUser(now: Date): Promise<EreaderDeviceWithUserRow[]> {
    const rows = await this.db
      .select({
        device: ereaderDevices,
        username: users.username,
      })
      .from(ereaderDevices)
      .innerJoin(users, eq(users.id, ereaderDevices.userId))
      .where(and(isNull(ereaderDevices.revokedAt), gt(ereaderDevices.expiresAt, now)))
      .orderBy(desc(ereaderDevices.createdAt));
    return rows;
  }

  async revokeDeviceById(deviceId: number, now: Date): Promise<EreaderDeviceRow | null> {
    const [revoked] = await this.db
      .update(ereaderDevices)
      .set({ revokedAt: now })
      .where(and(eq(ereaderDevices.id, deviceId), isNull(ereaderDevices.revokedAt)))
      .returning();
    return revoked ?? null;
  }

  async purgeExpiredAndRevoked(now: Date): Promise<{ deletedPairings: number; deletedDevices: number }> {
    const revokedCutoff = new Date(now.getTime() - EREADER_REVOKED_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const deletedPairings = await this.db
      .delete(ereaderPairingCodes)
      .where(lt(ereaderPairingCodes.expiresAt, now))
      .returning({ id: ereaderPairingCodes.id });

    const deletedDevices = await this.db
      .delete(ereaderDevices)
      .where(or(lt(ereaderDevices.expiresAt, now), lt(ereaderDevices.revokedAt, revokedCutoff)))
      .returning({ id: ereaderDevices.id });

    return { deletedPairings: deletedPairings.length, deletedDevices: deletedDevices.length };
  }
}
