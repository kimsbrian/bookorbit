import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, serial, timestamp, varchar } from 'drizzle-orm/pg-core';

import { users } from './auth';

export const ereaderPairingCodes = pgTable(
  'ereader_pairing_codes',
  {
    id: serial('id').primaryKey(),
    /** Normalized uppercase 8-character code without separator (displayed to users as XXXX-XXXX). */
    userCode: varchar('user_code', { length: 16 }).notNull().unique(),
    /** Domain-separated SHA-256 hex digest of the e-reader's high-entropy pairing cookie secret. */
    deviceSecretHash: varchar('device_secret_hash', { length: 64 }).notNull().unique(),
    status: varchar('status', { length: 16 }).notNull().default('pending'),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    deviceName: varchar('device_name', { length: 100 }),
    userAgentHint: varchar('user_agent_hint', { length: 120 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('ereader_pairing_codes_expires_at_idx').on(t.expiresAt),
    index('ereader_pairing_codes_user_id_idx').on(t.userId),
    check('ereader_pairing_codes_status_chk', sql`${t.status} in ('pending', 'approved', 'denied')`),
    check('ereader_pairing_codes_expires_after_created_chk', sql`${t.expiresAt} > ${t.createdAt}`),
  ],
);

export const ereaderDevices = pgTable(
  'ereader_devices',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 100 }).notNull(),
    /** Domain-separated SHA-256 hex digest of the persistent restricted e-reader session cookie. */
    tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
    userAgentHint: varchar('user_agent_hint', { length: 120 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    index('ereader_devices_user_active_idx')
      .on(t.userId)
      .where(sql`${t.revokedAt} is null`),
    index('ereader_devices_expires_at_idx').on(t.expiresAt),
    check('ereader_devices_expires_after_created_chk', sql`${t.expiresAt} > ${t.createdAt}`),
  ],
);

export type EreaderPairingCodeRow = typeof ereaderPairingCodes.$inferSelect;
export type NewEreaderPairingCodeRow = typeof ereaderPairingCodes.$inferInsert;
export type EreaderDeviceRow = typeof ereaderDevices.$inferSelect;
export type NewEreaderDeviceRow = typeof ereaderDevices.$inferInsert;
