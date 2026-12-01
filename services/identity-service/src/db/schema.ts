import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    emailVerified: boolean('email_verified').notNull().default(false),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true, mode: 'date' }),
    emailVersion: integer('email_version').notNull().default(1),
    image: text('image_url'),
    phoneNumber: text('phone_number'),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    check(
      'users_status_check',
      sql`${table.status} IN ('ACTIVE', 'PENDING_CLOSURE', 'LOCKED', 'DELETED')`
    ),
    uniqueIndex('users_phone_number_uidx')
      .on(table.phoneNumber)
      .where(sql`${table.phoneNumber} IS NOT NULL`),
    uniqueIndex('users_phone_number_canonical_uidx')
      .on(
        sql`(CASE WHEN ${table.phoneNumber} LIKE '0%' THEN '+84' || substring(${table.phoneNumber} from 2) ELSE ${table.phoneNumber} END)`
      )
      .where(sql`${table.phoneNumber} IS NOT NULL`),
  ]
);

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', {
      withTimezone: true,
      mode: 'date',
    }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', {
      withTimezone: true,
      mode: 'date',
    }),
    scope: text('scope'),
    password: text('password_hash'),
    passwordCompromisedAt: timestamp('password_compromised_at', {
      withTimezone: true,
      mode: 'date',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('accounts_user_id_idx').on(table.userId),
    uniqueIndex('accounts_provider_account_uidx').on(table.providerId, table.accountId),
    uniqueIndex('accounts_user_provider_uidx').on(table.userId, table.providerId),
  ]
);

export const userRoleAssignments = pgTable(
  'user_role_assignments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleCode: text('role_code').notNull(),
    cinemaId: uuid('cinema_id'),
    assignedAt: timestamp('assigned_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('user_role_assignments_user_id_idx').on(table.userId),
    uniqueIndex('user_role_assignments_scope_uidx').on(
      table.userId,
      table.roleCode,
      sql`COALESCE(${table.cinemaId}, '00000000-0000-0000-0000-000000000000'::uuid)`
    ),
  ]
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    mode: text('mode').notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', {
      withTimezone: true,
      mode: 'date',
    }).notNull(),
    lastActivityAt: timestamp('last_activity_at', {
      withTimezone: true,
      mode: 'date',
    }).notNull(),
    idleExpiresAt: timestamp('idle_expires_at', {
      withTimezone: true,
      mode: 'date',
    }).notNull(),
  },
  (table) => [
    index('sessions_user_id_idx').on(table.userId),
    index('sessions_expires_at_idx').on(table.expiresAt),
    check('sessions_mode_check', sql`${table.mode} IN ('STANDARD', 'REMEMBERED')`),
    check(
      'sessions_deadlines_check',
      sql`${table.idleExpiresAt} <= ${table.absoluteExpiresAt} AND ${table.expiresAt} <= ${table.absoluteExpiresAt}`
    ),
  ]
);

export const verifications = pgTable(
  'verifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index('verifications_identifier_idx').on(table.identifier)]
);

export const usersRelations = relations(users, ({ many }) => ({
  accounts: many(accounts),
  sessions: many(sessions),
  roleAssignments: many(userRoleAssignments),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, {
    fields: [sessions.userId],
    references: [users.id],
  }),
}));

export const accountsRelations = relations(accounts, ({ one }) => ({
  user: one(users, {
    fields: [accounts.userId],
    references: [users.id],
  }),
}));

export const userRoleAssignmentsRelations = relations(userRoleAssignments, ({ one }) => ({
  user: one(users, {
    fields: [userRoleAssignments.userId],
    references: [users.id],
  }),
}));

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey(),
    aggregateType: text('aggregate_type').notNull().default('USER'),
    aggregateId: uuid('aggregate_id').notNull(),
    eventType: text('event_type').notNull().default('CUSTOMER_REGISTERED'),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull().default('PENDING'),
    retryCount: integer('retry_count').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('outbox_events_status_check', sql`${table.status} IN ('PENDING', 'PUBLISHED', 'FAILED')`),
    index('outbox_events_status_created_idx').on(table.status, table.createdAt),
  ]
);

export const emailVerificationRequestReceipts = pgTable(
  'email_verification_request_receipts',
  {
    id: uuid('id').primaryKey(),
    encryptedInput: text('encrypted_input').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).notNull(),
    availableAt: timestamp('available_at', { withTimezone: true, mode: 'date' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    attempts: integer('attempts').notNull().default(0),
  },
  (table) => [
    check('evrr_attempts_check', sql`${table.attempts} BETWEEN 0 AND 4`),
    index('idx_evrr_available_at').on(table.availableAt, table.id),
    index('idx_evrr_expires_at').on(table.expiresAt),
  ]
);

export const emailVerificationChallenges = pgTable(
  'email_verification_challenges',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull().default('EMAIL_VERIFICATION'),
    emailSnapshot: text('email_snapshot').notNull(),
    emailVersion: integer('email_version').notNull(),
    otpHmac: text('otp_hmac').notNull(),
    status: text('status').notNull().default('PENDING'),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    supersededAt: timestamp('superseded_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check(
      'evc_status_check',
      sql`${table.status} IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED')`
    ),
    check('evc_attempts_check', sql`${table.failedAttempts} >= 0 AND ${table.failedAttempts} <= ${table.maxAttempts}`),
    uniqueIndex('idx_evc_one_pending_per_user')
      .on(table.userId, table.purpose)
      .where(sql`${table.status} = 'PENDING'`),
    index('idx_evc_user_issued_at').on(table.userId, table.purpose, table.issuedAt),
  ]
);

export const claimCheckPayloads = pgTable(
  'claim_check_payloads',
  {
    claimId: uuid('claim_id').primaryKey(),
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => emailVerificationChallenges.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull().default('EMAIL_VERIFICATION'),
    encryptedPayload: text('encrypted_payload').notNull(),
    consumeCount: integer('consume_count').notNull().default(0),
    lastConsumedAt: timestamp('last_consumed_at', { withTimezone: true, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_ccp_challenge_id').on(table.challengeId),
    index('idx_ccp_expires_at').on(table.expiresAt),
  ]
);

export const auditOutboxEvents = pgTable(
  'audit_outbox_events',
  {
    id: uuid('id').primaryKey(),
    correlationId: text('correlation_id').notNull(),
    actorType: text('actor_type').notNull(),
    actorIdHmac: text('actor_id_hmac'),
    action: text('action').notNull(),
    targetUserId: uuid('target_user_id'),
    outcome: text('outcome').notNull(),
    reasonCode: text('reason_code').notNull(),
    originalOccurredAt: timestamp('original_occurred_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    retentionExpiresAt: timestamp('retention_expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    deliveryStatus: text('delivery_status').notNull().default('PENDING'),
    forwardAttempts: integer('forward_attempts').notNull().default(0),
    lastForwardError: text('last_forward_error'),
    forwardedAt: timestamp('forwarded_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check(
      'aoe_delivery_status_check',
      sql`${table.deliveryStatus} IN ('PENDING', 'FORWARDED', 'FAILED')`
    ),
    index('idx_aoe_delivery_pending').on(table.deliveryStatus, table.originalOccurredAt),
    index('idx_aoe_retention_expires_at').on(table.retentionExpiresAt),
  ]
);
