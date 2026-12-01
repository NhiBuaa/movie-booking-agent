import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Notification Service schema (`009-email-verification`, FR-009 / TECH-PROP-03).
 * Invariant: ZERO plaintext email addresses and ZERO plaintext OTP secrets are stored here.
 */

export const inboxConsumerDedupes = pgTable('inbox_consumer_dedupes', {
  eventId: text('event_id').primaryKey(),
  topic: text('topic').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
});

export const emailDispatchIntents = pgTable(
  'email_dispatch_intents',
  {
    id: uuid('id').primaryKey(),
    claimId: uuid('claim_id').notNull(),
    sourceEventId: text('source_event_id').notNull(),
    purpose: text('purpose').notNull(),
    status: text('status').notNull().default('PENDING'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }).defaultNow().notNull(),
    providerMessageId: text('provider_message_id'),
    lastErrorCode: text('last_error_code'),
    operationalAlertEmittedAt: timestamp('operational_alert_emitted_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('idx_edi_claim_id').on(table.claimId),
    index('idx_edi_due_dispatch').on(table.status, table.nextRetryAt),
    index('idx_edi_provider_msg_id').on(table.providerMessageId),
  ]
);

export const emailDeliveryAttempts = pgTable(
  'email_delivery_attempts',
  {
    id: uuid('id').primaryKey(),
    intentId: uuid('intent_id')
      .notNull()
      .references(() => emailDispatchIntents.id, { onDelete: 'cascade' }),
    attemptNumber: integer('attempt_number').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    resendCorrelationEnabled: boolean('resend_correlation_enabled').notNull().default(false),
    status: text('status').notNull(),
    providerMessageId: text('provider_message_id'),
    providerStatusCode: integer('provider_status_code'),
    errorCode: text('error_code'),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('idx_eda_intent_attempt_uidx').on(table.intentId, table.attemptNumber)]
);

export const notificationWebhookEvents = pgTable(
  'notification_webhook_events',
  {
    providerEventId: text('provider_event_id').primaryKey(),
    eventType: text('event_type').notNull(),
    providerMessageId: text('provider_message_id'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
    receiptOrder: bigint('receipt_order', { mode: 'bigint' }).generatedAlwaysAsIdentity(),
    applied: boolean('applied').notNull().default(false),
  },
  (table) => [index('idx_nwe_provider_msg_id').on(table.providerMessageId)]
);

export const kafkaPoisonRecords = pgTable(
  'kafka_poison_records',
  {
    id: uuid('id').primaryKey(),
    topic: text('topic').notNull(),
    partition: integer('partition').notNull(),
    offset: text('offset').notNull(),
    errorCode: text('error_code').notNull(),
    quarantinedAt: timestamp('quarantined_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('idx_kpr_topic_partition_offset').on(table.topic, table.partition, table.offset),
  ]
);

export const notificationOperationalAlerts = pgTable(
  'notification_operational_alerts',
  {
    id: uuid('id').primaryKey(),
    intentId: uuid('intent_id')
      .notNull()
      .references(() => emailDispatchIntents.id, { onDelete: 'cascade' }),
    alertType: text('alert_type').notNull(),
    errorCode: text('error_code').notNull(),
    status: text('status').notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (table) => [uniqueIndex('idx_noa_intent_type').on(table.intentId, table.alertType)]
);
