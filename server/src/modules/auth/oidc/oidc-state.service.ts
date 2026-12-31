import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { and, eq, gt, isNull, lt } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { DB } from '../../../db/db.module';
import * as schema from '../../../db/schema';

type Db = NodePgDatabase<typeof schema>;

function isPlainOidcState(state: string): boolean {
  return state.length > 0 && state.length <= 512 && !state.includes(':');
}

@Injectable()
export class OidcStateService {
  private readonly ttlMs: number;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly configService: ConfigService,
  ) {
    this.ttlMs = this.configService.get<number>('oidcRuntime.stateTtlMs') ?? 5 * 60 * 1000;
  }

  async generate(providerId: number, meta?: Record<string, unknown>): Promise<string> {
    const state = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.ttlMs);

    await Promise.all([
      this.db.delete(schema.oidcStates).where(lt(schema.oidcStates.expiresAt, new Date())),
      this.db.insert(schema.oidcStates).values({ state, providerId, expiresAt, meta: meta ? JSON.stringify(meta) : null }),
    ]);

    return state;
  }

  async findActiveState(state: string): Promise<{ valid: boolean; providerId?: number; expiresAt?: Date; meta?: Record<string, unknown> }> {
    if (!isPlainOidcState(state)) return { valid: false };
    const rows = await this.db
      .select()
      .from(schema.oidcStates)
      .where(and(eq(schema.oidcStates.state, state), gt(schema.oidcStates.expiresAt, new Date())))
      .limit(1);

    if (rows.length === 0) return { valid: false };
    const row = rows[0];
    const meta = row.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : undefined;
    return { valid: true, providerId: row.providerId, expiresAt: row.expiresAt, meta };
  }

  /**
   * Atomically marks an unbound login state as bound to a single mobile callback relay transaction.
   * Rejects link/preview states, expired states, and already-bound states so one login state can
   * initiate at most one relay flow and cannot be downgraded at `/oidc/callback`.
   */
  async markRelayBound(state: string): Promise<{ valid: boolean; providerId?: number; expiresAt?: Date }> {
    if (!isPlainOidcState(state)) return { valid: false };
    const updated = await this.db
      .update(schema.oidcStates)
      .set({ meta: JSON.stringify({ mode: 'login', relayBound: true }) })
      .where(and(eq(schema.oidcStates.state, state), isNull(schema.oidcStates.meta), gt(schema.oidcStates.expiresAt, new Date())))
      .returning();

    if (updated.length === 0) return { valid: false };
    return { valid: true, providerId: updated[0].providerId, expiresAt: updated[0].expiresAt };
  }

  async validateAndConsume(state: string): Promise<{ valid: boolean; providerId?: number; meta?: Record<string, unknown> }> {
    // Reject purpose-prefixed relay records so normal OIDC state consumption can never touch them.
    if (!isPlainOidcState(state)) return { valid: false };
    const deleted = await this.db
      .delete(schema.oidcStates)
      .where(and(eq(schema.oidcStates.state, state), gt(schema.oidcStates.expiresAt, new Date())))
      .returning();

    if (deleted.length === 0) return { valid: false };
    const row = deleted[0];
    const meta = row.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : undefined;
    return { valid: true, providerId: row.providerId, meta };
  }
}
