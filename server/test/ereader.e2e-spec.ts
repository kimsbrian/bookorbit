import { eq, like } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../src/db/schema';
import { generateOpaqueSecret, hashPurposeBoundSecret } from '../src/modules/auth/ephemeral-credential.utils';
import {
  EREADER_MAX_PENDING_PAIRINGS,
  EREADER_PAIR_SECRET_PURPOSE,
  EREADER_SESSION_TOKEN_PURPOSE,
  generatePairingUserCode,
} from '../src/modules/ereader/ereader.constants';
import { EreaderPairingCapacityError, EreaderRepository } from '../src/modules/ereader/ereader.repository';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://bookorbit:bookorbit@127.0.0.1:55432/bookorbit_test';

describe('E-Reader Portal PostgreSQL integration', () => {
  let pool: Pool;
  let db: NodePgDatabase<typeof schema>;
  let repo: EreaderRepository;
  let testUserId: number;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 25 });
    db = drizzle(pool, { schema });
    repo = new EreaderRepository(db);

    await db.delete(schema.users).where(like(schema.users.username, 'pg_ereader_test_%'));
    const [createdUser] = await db
      .insert(schema.users)
      .values({
        username: 'pg_ereader_test_owner',
        name: 'E-Reader Test Owner',
        email: 'pg-ereader-owner@example.com',
        passwordHash: 'not-a-real-hash',
        active: true,
        isSuperuser: false,
      })
      .returning();
    testUserId = createdUser.id;
  });

  afterAll(async () => {
    await db.delete(schema.ereaderPairingCodes);
    await db.delete(schema.users).where(like(schema.users.username, 'pg_ereader_test_%'));
    await pool.end();
  });

  beforeEach(async () => {
    await db.delete(schema.ereaderPairingCodes);
    await db.delete(schema.ereaderDevices).where(eq(schema.ereaderDevices.userId, testUserId));
  });

  it('atomically consumes an approved pairing code exactly once under 10-way concurrent redemption', async () => {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60_000);
    const secret = generateOpaqueSecret();
    const secretHash = hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, secret);
    const userCode = generatePairingUserCode();

    await repo.createPairingCode({
      userCode,
      deviceSecretHash: secretHash,
      userAgentHint: 'Kindle E-Reader',
      expiresAt,
      now,
    });

    const approved = await repo.approvePairingCode({
      userCode,
      userId: testUserId,
      deviceName: 'Concurrent Kindle',
      now,
    });
    expect(approved?.status).toBe('approved');

    const attempts = await Promise.all(Array.from({ length: 10 }, () => repo.consumeApprovedPairingBySecretHash(secretHash, new Date())));
    const winners = attempts.filter((row) => row !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.userId).toBe(testUserId);
    expect(winners[0]?.deviceName).toBe('Concurrent Kindle');

    // Code is gone from the table after atomic DELETE ... RETURNING
    await expect(repo.findPairingBySecretHash(secretHash, new Date())).resolves.toBeNull();
  });

  it('enforces the 100 pending pairing limit atomically and opportunistically purges expired rows', async () => {
    const now = new Date();
    const future = new Date(now.getTime() + 10 * 60_000);

    // Seed an already-expired pairing code first
    await db.insert(schema.ereaderPairingCodes).values({
      userCode: 'EXPIRED2',
      deviceSecretHash: hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, generateOpaqueSecret()),
      status: 'pending',
      userAgentHint: 'Old Kindle',
      createdAt: new Date(now.getTime() - 20 * 60_000),
      expiresAt: new Date(now.getTime() - 10 * 60_000),
    });

    const createdPromises = Array.from({ length: EREADER_MAX_PENDING_PAIRINGS }, (_, index) =>
      repo.createPairingCode({
        userCode: `CAP${String(index).padStart(5, 'X')}`,
        deviceSecretHash: hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, generateOpaqueSecret()),
        userAgentHint: 'Kobo E-Reader',
        expiresAt: future,
        now,
      }),
    );
    await Promise.all(createdPromises);

    await expect(
      repo.createPairingCode({
        userCode: 'OVERCAP2',
        deviceSecretHash: hashPurposeBoundSecret(EREADER_PAIR_SECRET_PURPOSE, generateOpaqueSecret()),
        userAgentHint: 'Kobo E-Reader',
        expiresAt: future,
        now,
      }),
    ).rejects.toThrow(EreaderPairingCapacityError);
  });

  it('supports individual device revocation, cleanup of expired/old-revoked rows, and user cascade delete', async () => {
    const now = new Date();
    const activeTokenHash = hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, generateOpaqueSecret());
    const revokedTokenHash = hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, generateOpaqueSecret());

    const activeDevice = await repo.createDevice({
      userId: testUserId,
      name: 'Active Kobo',
      tokenHash: activeTokenHash,
      userAgentHint: 'Kobo E-Reader',
      expiresAt: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000),
    });
    const toRevoke = await repo.createDevice({
      userId: testUserId,
      name: 'Lost Kindle',
      tokenHash: revokedTokenHash,
      userAgentHint: 'Kindle E-Reader',
      expiresAt: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000),
    });

    await repo.revokeDeviceById(toRevoke.id, now);
    await expect(repo.findActiveDeviceByTokenHash(revokedTokenHash, now)).resolves.toBeNull();
    await expect(repo.findActiveDeviceByTokenHash(activeTokenHash, now)).resolves.toMatchObject({ id: activeDevice.id });

    // Insert an expired device and verify cleanup deletes it without touching activeDevice
    await db.insert(schema.ereaderDevices).values({
      userId: testUserId,
      name: 'Expired Kindle',
      tokenHash: hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, generateOpaqueSecret()),
      createdAt: new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000),
      expiresAt: new Date(now.getTime() - 1000),
    });

    const purged = await repo.purgeExpiredAndRevoked(now);
    expect(purged.deletedDevices).toBeGreaterThanOrEqual(1);
    await expect(repo.findActiveDeviceByTokenHash(activeTokenHash, now)).resolves.toMatchObject({ id: activeDevice.id });

    // Deleting a user cascades to both ereader_devices and ereader_pairing_codes
    const [tempUser] = await db
      .insert(schema.users)
      .values({
        username: 'pg_ereader_test_cascade',
        name: 'Cascade User',
        email: 'pg-ereader-cascade@example.com',
        passwordHash: 'not-a-real-hash',
        active: true,
        isSuperuser: false,
      })
      .returning();

    const cascadeTokenHash = hashPurposeBoundSecret(EREADER_SESSION_TOKEN_PURPOSE, generateOpaqueSecret());
    await repo.createDevice({
      userId: tempUser.id,
      name: 'Cascade Device',
      tokenHash: cascadeTokenHash,
      userAgentHint: 'Kindle E-Reader',
      expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    });
    await db.delete(schema.users).where(eq(schema.users.id, tempUser.id));
    await expect(repo.findActiveDeviceByTokenHash(cascadeTokenHash, now)).resolves.toBeNull();
  });
});
