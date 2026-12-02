import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  smallint,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const coreIdentityRevocations = pgTable('core_identity_revocations', {
  userId: uuid('user_id').primaryKey(),
  minValidSessionEpoch: integer('min_valid_session_epoch').notNull(),
  lastRevocationSeq: bigint('last_revocation_seq', { mode: 'number' }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }).notNull(),
  syncedAt: timestamp('synced_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const coreAppliedRevocationSeqs = pgTable('core_applied_revocation_seqs', {
  revocationSeq: bigint('revocation_seq', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id').notNull(),
  minValidSessionEpoch: integer('min_valid_session_epoch'),
  revokedSessionId: uuid('revoked_session_id'),
  appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const coreRevocationSyncState = pgTable(
  'core_revocation_sync_state',
  {
    singletonId: smallint('singleton_id').primaryKey(),
    syncHealth: varchar('sync_health', { length: 32 }).notNull().default('DEGRADED_SYNCING'),
    lastAppliedSourceSeq: bigint('last_applied_source_seq', { mode: 'number' }).notNull().default(0),
    lastAckedToIdentitySeq: bigint('last_acked_to_identity_seq', { mode: 'number' }).notNull().default(0),
    targetSourceWatermark: bigint('target_source_watermark', { mode: 'number' }).notNull().default(0),
    lastStreamHeartbeatAt: timestamp('last_stream_heartbeat_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    degradedSince: timestamp('degraded_since', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('core_revocation_sync_state_singleton_chk', sql`${table.singletonId} = 1`),
    check(
      'core_revocation_sync_state_health_chk',
      sql`${table.syncHealth} IN ('HEALTHY', 'DEGRADED_SYNCING')`
    ),
  ]
);

export const coreIdentitySessionRevocations = pgTable(
  'core_identity_session_revocations',
  {
    sessionId: uuid('session_id').primaryKey(),
    userId: uuid('user_id').notNull(),
    lastRevocationSeq: bigint('last_revocation_seq', { mode: 'number' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }).notNull(),
    retainUntil: timestamp('retain_until', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    index('core_identity_session_revocations_retain_idx').on(table.retainUntil),
    index('core_identity_session_revocations_user_idx').on(table.userId),
  ]
);
