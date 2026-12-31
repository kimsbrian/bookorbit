import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { and, eq, gt, like, lt, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { DB } from '../../../db/db.module';
import * as schema from '../../../db/schema';

type Db = NodePgDatabase<typeof schema>;

export const OIDC_RELAY_KEY_PREFIX = 'oidc_relay:v1:';
export const MAX_OUTSTANDING_RELAY_TRANSACTIONS = 500;
const RELAY_CREATE_ADVISORY_LOCK_KEY = 748291043;

export interface RelayTransactionRow {
  state: string;
  providerId: number;
  expiresAt: Date;
  meta: string | null;
}

@Injectable()
export class OidcRelayRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * Purges expired relay entries, atomically enforces an upper bound on active relay transactions
   * via a transaction-scoped PostgreSQL advisory lock, and inserts a new purpose-prefixed relay record.
   */
  async createRecord(params: { key: string; providerId: number; expiresAt: Date; encryptedPayload: string }): Promise<void> {
    if (!params.key.startsWith(OIDC_RELAY_KEY_PREFIX)) {
      throw new Error('Relay storage key must use the oidc_relay namespace prefix');
    }

    const now = new Date();
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${RELAY_CREATE_ADVISORY_LOCK_KEY})`);

      await tx.delete(schema.oidcStates).where(and(like(schema.oidcStates.state, `${OIDC_RELAY_KEY_PREFIX}%`), lt(schema.oidcStates.expiresAt, now)));

      const [activeCountRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.oidcStates)
        .where(and(like(schema.oidcStates.state, `${OIDC_RELAY_KEY_PREFIX}%`), gt(schema.oidcStates.expiresAt, now)));

      if ((activeCountRow?.count ?? 0) >= MAX_OUTSTANDING_RELAY_TRANSACTIONS) {
        throw new ServiceUnavailableException('Too many authentication requests in progress. Please try again shortly.');
      }

      await tx.insert(schema.oidcStates).values({
        state: params.key,
        providerId: params.providerId,
        expiresAt: params.expiresAt,
        meta: params.encryptedPayload,
      });
    });
  }

  /**
   * Atomically consumes a non-expired relay record so concurrent or repeated attempts cannot replay it.
   */
  async consumeRecord(key: string): Promise<RelayTransactionRow | null> {
    if (!key.startsWith(OIDC_RELAY_KEY_PREFIX)) return null;

    const deleted = await this.db
      .delete(schema.oidcStates)
      .where(and(eq(schema.oidcStates.state, key), gt(schema.oidcStates.expiresAt, new Date())))
      .returning();

    return deleted[0] ?? null;
  }

  /**
   * Deletes expired relay records (used by tests and opportunistic maintenance).
   */
  async purgeExpired(now = new Date()): Promise<number> {
    const deleted = await this.db
      .delete(schema.oidcStates)
      .where(and(like(schema.oidcStates.state, `${OIDC_RELAY_KEY_PREFIX}%`), lt(schema.oidcStates.expiresAt, now)))
      .returning({ state: schema.oidcStates.state });

    return deleted.length;
  }
}
