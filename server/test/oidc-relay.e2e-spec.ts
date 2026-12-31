import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, like, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { APP_SETTING_KEYS } from '../src/common/constants/app-settings.constants';
import * as schema from '../src/db/schema';
import { AppSettingsRepository } from '../src/modules/app-settings/app-settings.repository';
import { OidcProviderRepository } from '../src/modules/app-settings/oidc-provider.repository';
import { OidcProviderService } from '../src/modules/app-settings/oidc-provider.service';
import { OidcCleanupService } from '../src/modules/auth/oidc/oidc-cleanup.service';
import { MAX_OUTSTANDING_RELAY_TRANSACTIONS, OIDC_RELAY_KEY_PREFIX, OidcRelayRepository } from '../src/modules/auth/oidc/oidc-relay.repository';
import { OidcStateService } from '../src/modules/auth/oidc/oidc-state.service';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://bookorbit:bookorbit@127.0.0.1:55432/bookorbit_test';

describe('OIDC mobile callback relay PostgreSQL integration', () => {
  let pool: Pool;
  let db: NodePgDatabase<typeof schema>;
  let relayRepo: OidcRelayRepository;
  let stateService: OidcStateService;
  let cleanupService: OidcCleanupService;
  let providerRepo: OidcProviderRepository;
  let appSettingsRepo: AppSettingsRepository;
  let providerService: OidcProviderService;
  let testProviderId: number;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 25 });
    db = drizzle(pool, { schema });
    relayRepo = new OidcRelayRepository(db);
    stateService = new OidcStateService(db, { get: () => 5 * 60 * 1000 } as unknown as ConfigService);
    cleanupService = new OidcCleanupService(db);
    providerRepo = new OidcProviderRepository(db, {
      lockAdministratorAvailability: () => Promise.resolve(),
      assertUsableOidcSuperuser: () => Promise.resolve(),
    } as never);
    appSettingsRepo = new AppSettingsRepository(db);
    providerService = new OidcProviderService(providerRepo, { get: () => 'test' } as unknown as ConfigService, appSettingsRepo);

    // Clean any leftover rows from prior runs
    await db.delete(schema.oidcProviders).where(like(schema.oidcProviders.slug, 'pg-relay-test-%'));
    const created = await providerRepo.create({
      slug: 'pg-relay-test-primary',
      displayName: 'PG Relay Test',
      enabled: true,
      issuerUri: 'https://pg-relay-test-primary.example.com',
      clientId: 'pg-test-client',
      scopes: 'openid profile email',
    });
    testProviderId = created.id;
  });

  afterAll(async () => {
    await db.delete(schema.oidcProviders).where(like(schema.oidcProviders.slug, 'pg-relay-test-%'));
    await db.delete(schema.appSettings).where(eq(schema.appSettings.key, APP_SETTING_KEYS.OIDC_MOBILE_CALLBACK_RELAY_PROVIDERS));
    await pool.end();
  });

  beforeEach(async () => {
    await db.delete(schema.oidcStates).where(eq(schema.oidcStates.providerId, testProviderId));
  });

  it('creates relay records, isolates namespaces from plain OIDC states, and enforces atomic single-use markRelayBound under concurrency', async () => {
    const plainState = await stateService.generate(testProviderId);
    const relayKey = `${OIDC_RELAY_KEY_PREFIX}auth:pg-test-key-1`;
    await relayRepo.createRecord({
      key: relayKey,
      providerId: testProviderId,
      expiresAt: new Date(Date.now() + 60_000),
      encryptedPayload: 'sealed-ciphertext',
    });

    // Plain state service cannot read or consume relay-namespaced rows
    expect(await stateService.findActiveState(relayKey)).toEqual({ valid: false });
    expect(await stateService.validateAndConsume(relayKey)).toEqual({ valid: false });

    // Relay repo cannot consume plain OIDC states
    expect(await relayRepo.consumeRecord(plainState)).toBeNull();

    // Race 10 concurrent markRelayBound calls on the same plain state: exactly 1 succeeds
    const bindResults = await Promise.all(Array.from({ length: 10 }, () => stateService.markRelayBound(plainState)));
    const succeededBinds = bindResults.filter((r) => r.valid);
    expect(succeededBinds).toHaveLength(1);
    expect(succeededBinds[0].providerId).toBe(testProviderId);

    // Subsequent validateAndConsume returns the bound state once, and never again
    const consumed = await stateService.validateAndConsume(plainState);
    expect(consumed).toMatchObject({ valid: true, providerId: testProviderId, meta: { mode: 'login', relayBound: true } });
    expect(await stateService.validateAndConsume(plainState)).toEqual({ valid: false });
  });

  it('enforces strict atomic single-use redemption under 20 concurrent consumeRecord calls in PostgreSQL', async () => {
    const key = `${OIDC_RELAY_KEY_PREFIX}code:concurrent-redeem-test`;
    await relayRepo.createRecord({
      key,
      providerId: testProviderId,
      expiresAt: new Date(Date.now() + 60_000),
      encryptedPayload: 'sealed-code-envelope',
    });

    const results = await Promise.all(Array.from({ length: 20 }, () => relayRepo.consumeRecord(key)));
    const winners = results.filter((row) => row !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.meta).toBe('sealed-code-envelope');

    // Table row is gone
    const remaining = await db.select().from(schema.oidcStates).where(eq(schema.oidcStates.state, key));
    expect(remaining).toHaveLength(0);
  });

  it('rejects expired relay records at consume time and cleans them via purgeExpired and OidcCleanupService', async () => {
    const expiredKeyA = `${OIDC_RELAY_KEY_PREFIX}code:expired-a`;
    const expiredKeyB = `${OIDC_RELAY_KEY_PREFIX}auth:expired-b`;
    const activeKey = `${OIDC_RELAY_KEY_PREFIX}code:active-c`;

    await db.insert(schema.oidcStates).values([
      { state: expiredKeyA, providerId: testProviderId, expiresAt: new Date(Date.now() - 5_000), meta: 'old-a' },
      { state: expiredKeyB, providerId: testProviderId, expiresAt: new Date(Date.now() - 5_000), meta: 'old-b' },
      { state: activeKey, providerId: testProviderId, expiresAt: new Date(Date.now() + 60_000), meta: 'live-c' },
    ]);

    // Expired record cannot be consumed
    expect(await relayRepo.consumeRecord(expiredKeyA)).toBeNull();

    // purgeExpired deletes both expired relay rows and preserves active row
    const purged = await relayRepo.purgeExpired();
    expect(purged).toBe(2);

    // Re-insert an expired row and verify OidcCleanupService cleans it too
    await db.insert(schema.oidcStates).values({
      state: expiredKeyA,
      providerId: testProviderId,
      expiresAt: new Date(Date.now() - 5_000),
      meta: 'old-a',
    });
    const cleanup = await cleanupService.runCleanup();
    expect(cleanup.deletedStates).toBeGreaterThanOrEqual(1);

    // Active record is still consumable
    const active = await relayRepo.consumeRecord(activeKey);
    expect(active?.meta).toBe('live-c');
  });

  it('atomically enforces the 500-transaction limit under concurrent bursts using pg_advisory_xact_lock', async () => {
    // Seed 495 active relay rows + 5 expired relay rows (which must be purged inside the locked transaction)
    const now = Date.now();
    const seedRows = [
      ...Array.from({ length: 495 }, (_, idx) => ({
        state: `${OIDC_RELAY_KEY_PREFIX}auth:seed-active-${idx}`,
        providerId: testProviderId,
        expiresAt: new Date(now + 120_000),
        meta: 'active',
      })),
      ...Array.from({ length: 5 }, (_, idx) => ({
        state: `${OIDC_RELAY_KEY_PREFIX}auth:seed-expired-${idx}`,
        providerId: testProviderId,
        expiresAt: new Date(now - 10_000),
        meta: 'expired',
      })),
    ];
    await db.insert(schema.oidcStates).values(seedRows);

    // Fire 15 concurrent createRecord calls: exactly 5 should succeed, 10 should fail with ServiceUnavailableException
    const outcomes = await Promise.allSettled(
      Array.from({ length: 15 }, (_, idx) =>
        relayRepo.createRecord({
          key: `${OIDC_RELAY_KEY_PREFIX}auth:burst-${idx}`,
          providerId: testProviderId,
          expiresAt: new Date(now + 120_000),
          encryptedPayload: `payload-${idx}`,
        }),
      ),
    );

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');

    expect(fulfilled).toHaveLength(5);
    expect(rejected).toHaveLength(10);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(ServiceUnavailableException);
    }

    // Verify exact row count in PostgreSQL is strictly MAX_OUTSTANDING_RELAY_TRANSACTIONS (500)
    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.oidcStates)
      .where(like(schema.oidcStates.state, `${OIDC_RELAY_KEY_PREFIX}%`));
    expect(countRow?.count).toBe(MAX_OUTSTANDING_RELAY_TRANSACTIONS);
  });

  it('rolls back failed inserts cleanly without leaking advisory locks and cascades relay rows when provider is deleted', async () => {
    const duplicateKey = `${OIDC_RELAY_KEY_PREFIX}auth:rollback-dup`;
    await relayRepo.createRecord({
      key: duplicateKey,
      providerId: testProviderId,
      expiresAt: new Date(Date.now() + 60_000),
      encryptedPayload: 'first',
    });

    // Duplicate PK fails and rolls back
    await expect(
      relayRepo.createRecord({
        key: duplicateKey,
        providerId: testProviderId,
        expiresAt: new Date(Date.now() + 60_000),
        encryptedPayload: 'second',
      }),
    ).rejects.toThrow();

    // Nonexistent providerId FK violation fails and rolls back
    await expect(
      relayRepo.createRecord({
        key: `${OIDC_RELAY_KEY_PREFIX}auth:bad-fk`,
        providerId: 999_999_999,
        expiresAt: new Date(Date.now() + 60_000),
        encryptedPayload: 'bad-fk',
      }),
    ).rejects.toThrow();

    // Advisory lock was released cleanly on rollback: subsequent create succeeds immediately
    await relayRepo.createRecord({
      key: `${OIDC_RELAY_KEY_PREFIX}auth:after-rollback`,
      providerId: testProviderId,
      expiresAt: new Date(Date.now() + 60_000),
      encryptedPayload: 'ok',
    });
    expect((await relayRepo.consumeRecord(`${OIDC_RELAY_KEY_PREFIX}auth:after-rollback`))?.meta).toBe('ok');

    // Create a temporary provider with relay enabled, attach an in-flight relay record, delete provider, then recreate with same slug
    const ephemeralSlug = 'pg-relay-test-ephemeral';
    const created = await providerService.create({
      slug: ephemeralSlug,
      displayName: 'Ephemeral Google',
      enabled: true,
      issuerUri: 'https://pg-relay-test-ephemeral.example.com',
      clientId: 'ephemeral-cid',
      mobileCallbackRelay: true,
    });
    expect(created.mobileCallbackRelay).toBe(true);

    const ephemeralKey = `${OIDC_RELAY_KEY_PREFIX}auth:ephemeral-inflight`;
    await relayRepo.createRecord({
      key: ephemeralKey,
      providerId: created.id,
      expiresAt: new Date(Date.now() + 60_000),
      encryptedPayload: 'inflight',
    });

    await providerService.remove(ephemeralSlug);

    // ON DELETE CASCADE removed the in-flight relay row from oidc_states
    const cascaded = await db.select().from(schema.oidcStates).where(eq(schema.oidcStates.state, ephemeralKey));
    expect(cascaded).toHaveLength(0);

    // Recreating with the same slug produces a new provider ID with mobileCallbackRelay=false
    const recreated = await providerService.create({
      slug: ephemeralSlug,
      displayName: 'Ephemeral Google Recreated',
      enabled: true,
      issuerUri: 'https://pg-relay-test-ephemeral.example.com',
      clientId: 'ephemeral-cid-2',
    });
    expect(recreated.id).not.toBe(created.id);
    expect(recreated.mobileCallbackRelay).toBe(false);
    expect((await providerService.findBySlugOrFail(ephemeralSlug)).mobileCallbackRelay).toBe(false);
  });
});
