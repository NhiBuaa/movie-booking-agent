import { sql } from 'drizzle-orm';
import {
  char,
  check,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

const passwordRecovery = pgSchema('password_recovery');

export const emailDispatchIntents = passwordRecovery.table(
  'email_dispatch_intents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sourceEventId: uuid('source_event_id').notNull().unique(),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
    payloadMacVersion: varchar('payload_mac_version', { length: 32 }),
    payloadMacKeyId: varchar('payload_mac_key_id', { length: 64 }),
    payloadMac: char('payload_mac', { length: 64 }),
    intentRefTag: varchar('intent_ref_tag', { length: 64 }).notNull().unique(),
    emailType: varchar('email_type', { length: 32 }).notNull().default('SECURITY_CLAIM_CHECK'),
    claimCheckId: uuid('claim_check_id').notNull(),
    claimSourceService: varchar('claim_source_service', { length: 32 }).notNull().default('IDENTITY'),
    claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    status: varchar('status', { length: 32 }).notNull().default('PENDING'),
    deliveryOutcome: varchar('delivery_outcome', { length: 32 }).notNull().default('PENDING'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    leaseOwner: varchar('lease_owner', { length: 128 }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'date' }),
    workerEpoch: integer('worker_epoch').notNull().default(0),
    providerMessageId: varchar('provider_message_id', { length: 128 }),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    check(
      'email_dispatch_intents_mac_ver_chk',
      sql`${table.payloadMacVersion} IS NULL OR ${table.payloadMacVersion} = 'hmac-sha256-v1'`
    ),
    check(
      'email_dispatch_intents_mac_hex_chk',
      sql`${table.payloadMac} IS NULL OR ${table.payloadMac} ~ '^[0-9a-f]{64}$'`
    ),
    check(
      'email_dispatch_intents_status_chk',
      sql`${table.status} IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'EXPIRED', 'EXHAUSTED', 'CANCELLED_BY_SOURCE', 'FAILED_INVARIANT_MISMATCH', 'DELIVERY_UNCERTAIN')`
    ),
    check(
      'email_dispatch_intents_outcome_chk',
      sql`${table.deliveryOutcome} IN ('PENDING', 'ACCEPTED_BY_PROVIDER', 'DELAYED', 'DELIVERED', 'BOUNCED', 'PROVIDER_FAILED')`
    ),
    index('email_dispatch_intents_due_idx').on(table.status, table.nextRetryAt),
    index('email_dispatch_intents_provider_msg_idx').on(table.providerMessageId),
  ]
);

export const emailDeliveryAttempts = passwordRecovery.table(
  'email_delivery_attempts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    intentId: uuid('intent_id')
      .notNull()
      .references(() => emailDispatchIntents.id, { onDelete: 'cascade' }),
    attemptNumber: integer('attempt_number').notNull(),
    attemptRefTag: varchar('attempt_ref_tag', { length: 80 }).notNull().unique(),
    providerMessageId: varchar('provider_message_id', { length: 128 }),
    workerEpoch: integer('worker_epoch').notNull(),
    status: varchar('status', { length: 32 }).notNull(),
    errorCode: varchar('error_code', { length: 64 }),
    attemptedAt: timestamp('attempted_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    uniqueIndex('email_delivery_attempts_intent_num_uidx').on(table.intentId, table.attemptNumber),
    index('email_delivery_attempts_provider_msg_idx').on(table.intentId, table.providerMessageId),
    check(
      'email_delivery_attempts_status_chk',
      sql`${table.status} IN ('ATTEMPTING', 'SUCCEEDED', 'PROVIDER_REJECTED', 'TRANSIENT_ERROR', 'AMBIGUOUS_TIMEOUT', 'SOURCE_INVALIDATED', 'INTERNAL_AUTH_OR_ROUTING_ERROR', 'INTERNAL_ERROR')`
    ),
  ]
);

export const emailWebhookEvents = passwordRecovery.table('email_webhook_events', {
  svixId: varchar('svix_id', { length: 128 }).primaryKey(),
  intentId: uuid('intent_id').references(() => emailDispatchIntents.id, { onDelete: 'set null' }),
  attemptId: uuid('attempt_id').references(() => emailDeliveryAttempts.id, { onDelete: 'set null' }),
  providerMessageId: varchar('provider_message_id', { length: 128 }).notNull(),
  eventType: varchar('event_type', { length: 48 }).notNull(),
  eventCreatedAt: timestamp('event_created_at', { withTimezone: true, mode: 'date' }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .default(sql`clock_timestamp()`),
});

export const unmatchedWebhookAudit = passwordRecovery.table('unmatched_webhook_audit', {
  id: uuid('id').defaultRandom().primaryKey(),
  svixId: varchar('svix_id', { length: 128 }).notNull().unique(),
  providerMessageId: varchar('provider_message_id', { length: 128 }).notNull(),
  eventType: varchar('event_type', { length: 48 }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .default(sql`clock_timestamp()`),
});
