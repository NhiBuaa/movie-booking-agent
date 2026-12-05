import { relations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  char,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    emailVerified: boolean('email_verified').notNull().default(false),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true, mode: 'date' }),
    image: text('image_url'),
    phoneNumber: text('phone_number'),
    dateOfBirth: date('date_of_birth', { mode: 'string' }),
    gender: varchar('gender', { length: 16 }),
    status: text('status').notNull().default('ACTIVE'),
    emailVersion: integer('email_version').notNull().default(1),
    statusEpoch: integer('status_epoch').notNull().default(1),
    sessionEpoch: integer('session_epoch').notNull().default(1),
    credentialVersion: integer('credential_version').notNull().default(1),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true, mode: 'date' }),
    securityLockedAt: timestamp('security_locked_at', { withTimezone: true, mode: 'date' }),
    securityLockReason: varchar('security_lock_reason', { length: 64 }),
    lastProcessedRecoveryIntakeSeq: bigint('last_processed_recovery_intake_seq', { mode: 'number' })
      .notNull()
      .default(0),
    version: integer('version').notNull().default(1),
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
    check(
      'users_gender_check',
      sql`${table.gender} IS NULL OR ${table.gender} IN ('MALE', 'FEMALE', 'OTHER')`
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
    emailChangeProjectionRevision: bigint('email_change_projection_revision', { mode: 'number' })
      .notNull()
      .default(0),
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
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    purpose: varchar('purpose', { length: 32 }).notNull().default('BETTER_AUTH'),
    targetEmail: varchar('target_email', { length: 255 }),
    targetEmailVersion: integer('target_email_version'),
    otpHmacKeyId: varchar('otp_hmac_key_id', { length: 64 }),
    otpHmac: char('otp_hmac', { length: 64 }),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    status: varchar('status', { length: 32 }),
    revocationReason: varchar('revocation_reason', { length: 64 }),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).default(
      sql`clock_timestamp()`
    ),
    issuedCredentialVersion: integer('issued_credential_version'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('verifications_identifier_idx').on(table.identifier),
    check(
      'verifications_purpose_check',
      sql`${table.purpose} IN ('BETTER_AUTH', 'EMAIL_VERIFICATION', 'PASSWORD_RESET', 'EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW')`
    ),
    check(
      'verifications_attempt_count_chk',
      sql`${table.attemptCount} IS NULL OR (${table.attemptCount} BETWEEN 0 AND 5)`
    ),
    check(
      'verifications_max_attempts_chk',
      sql`${table.maxAttempts} IS NULL OR ${table.maxAttempts} = 5`
    ),
    check(
      'verifications_status_check',
      sql`${table.status} IS NULL OR ${table.status} IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED', 'EXPIRED')`
    ),
    check(
      'verifications_pwd_reset_required_chk',
      sql`${table.purpose} <> 'PASSWORD_RESET' OR (${table.userId} IS NOT NULL AND ${table.targetEmail} IS NOT NULL AND ${table.targetEmailVersion} IS NOT NULL AND ${table.otpHmacKeyId} IS NOT NULL AND ${table.otpHmac} IS NOT NULL AND ${table.otpHmac} ~ '^[0-9a-f]{64}$' AND ${table.attemptCount} IS NOT NULL AND ${table.maxAttempts} IS NOT NULL AND ${table.status} IS NOT NULL AND ${table.status} IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED') AND ${table.issuedAt} IS NOT NULL)`
    ),
    uniqueIndex('verifications_pwd_reset_single_pending_uidx')
      .on(table.userId)
      .where(sql`${table.purpose} = 'PASSWORD_RESET' AND ${table.status} = 'PENDING'`),
    index('verifications_pwd_reset_dedup_window_idx')
      .on(table.userId, table.issuedAt)
      .where(sql`${table.purpose} = 'PASSWORD_RESET'`),
    index('verifications_user_pending_idx')
      .on(table.userId, table.purpose)
      .where(sql`${table.status} = 'PENDING'`),
  ]
);

export const twoFactors = pgTable(
  'two_factors',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'cascade' }),
    secretEncrypted: text('secret_encrypted').notNull(),
    pendingSecretEncrypted: varchar('pending_secret_encrypted', { length: 255 }),
    pendingSecretHash: varchar('pending_secret_hash', { length: 64 }),
    pendingVersion: integer('pending_version').notNull().default(1),
    backupCodeGeneration: integer('backup_code_generation').notNull().default(1),
    verified: boolean('verified').notNull().default(false),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [check('two_factors_failed_attempts_chk', sql`${table.failedAttempts} >= 0`)]
);

export const twoFactorBackupCodes = pgTable(
  'two_factor_backup_codes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHmac: char('code_hmac', { length: 64 }),
    codeHash: varchar('code_hash', { length: 64 }),
    generation: integer('generation').notNull().default(1),
    isActive: boolean('is_active').notNull().default(true),
    used: boolean('used').notNull().default(false),
    usedAt: timestamp('used_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('two_factor_backup_codes_user_active_idx')
      .on(table.userId)
      .where(sql`${table.used} = false AND ${table.isActive} = true`),
    uniqueIndex('two_factor_backup_codes_user_code_uidx')
      .on(table.userId, table.codeHmac)
      .where(sql`${table.isActive} = true AND ${table.codeHmac} IS NOT NULL`),
    uniqueIndex('two_factor_backup_codes_user_hash_uidx').on(table.userId, table.codeHash),
    index('idx_backup_codes_lookup')
      .on(table.userId, table.codeHash)
      .where(sql`${table.used} = FALSE AND ${table.isActive} = TRUE`),
  ]
);

export const twoFactorChallenges = pgTable(
  'two_factor_challenges',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: varchar('status', { length: 32 }).notNull().default('PENDING'),
    mfaRecoveryProofHmac: char('mfa_recovery_proof_hmac', { length: 64 }),
    recoveryClientBindingHmac: char('recovery_client_binding_hmac', { length: 64 }),
    sessionMode: text('session_mode'),
    snapshotCredentialVersion: integer('snapshot_credential_version'),
    snapshotSessionEpoch: integer('snapshot_session_epoch'),
    snapshotPasswordHash: text('snapshot_password_hash'),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    lockedUntil: timestamp('locked_until', { withTimezone: true, mode: 'date' }),
    sessionId: uuid('session_id'),
    consumedCodeId: uuid('consumed_code_id').references(() => twoFactorBackupCodes.id),
    sessionCreatedAt: timestamp('session_created_at', { withTimezone: true, mode: 'date' }),
    recoveryExpiresAt: timestamp('recovery_expires_at', { withTimezone: true, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('two_factor_challenges_user_status_idx').on(table.userId, table.status),
    index('two_factor_challenges_user_pending_idx')
      .on(table.userId)
      .where(sql`${table.status} = 'PENDING'`),
    check(
      'tfc_status_check',
      sql`${table.status} IN ('PENDING', 'CONSUMED', 'SESSION_CREATED', 'EXPIRED', 'FAILED')`
    ),
    check(
      'tfc_mode_check',
      sql`${table.sessionMode} IS NULL OR ${table.sessionMode} IN ('STANDARD', 'REMEMBERED')`
    ),
    check(
      'tfc_attempts_check',
      sql`${table.failedAttempts} >= 0 AND ${table.failedAttempts} <= ${table.maxAttempts}`
    ),
  ]
);

export const claimCheckPayloads = pgTable(
  'claim_check_payloads',
  {
    claimId: uuid('claim_id').primaryKey(),
    challengeId: uuid('challenge_id'),
    referenceId: uuid('reference_id'),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull().default('EMAIL_VERIFICATION'),
    status: text('status').notNull().default('ACTIVE'),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    encryptedPayload: text('encrypted_payload'),
    consumeCount: integer('consume_count').notNull().default(0),
    lastConsumedAt: timestamp('last_consumed_at', { withTimezone: true, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_ccp_expires_at').on(table.expiresAt),
    check('ccp_status_check', sql`${table.status} IN ('ACTIVE', 'REVOKED', 'EXPIRED')`),
    check(
      'ccp_scoped_payload_check',
      sql`${table.purpose} = 'EMAIL_VERIFICATION' OR ((${table.status} = 'ACTIVE' AND ${table.encryptedPayload} IS NOT NULL) OR (${table.status} IN ('REVOKED', 'EXPIRED') AND ${table.encryptedPayload} IS NULL))`
    ),
  ]
);

export const claimCheckDeliveryTurns = pgTable(
  'claim_check_delivery_turns',
  {
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claimCheckPayloads.claimId, { onDelete: 'cascade' }),
    attemptNumber: smallint('attempt_number').notNull(),
    status: varchar('status', { length: 32 }).notNull(),
    workerId: varchar('worker_id', { length: 128 }),
    leaseEpoch: integer('lease_epoch').notNull().default(1),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'date' }),
    lastAcquisitionId: uuid('last_acquisition_id'),
    releasedAt: timestamp('released_at', { withTimezone: true, mode: 'date' }),
    dispatchId: uuid('dispatch_id'),
    dispatchStartedAt: timestamp('dispatch_started_at', { withTimezone: true, mode: 'date' }),
    dispatchOutcome: varchar('dispatch_outcome', { length: 32 }),
    providerMessageId: text('provider_message_id'),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
    authorizedCount: integer('authorized_count').notNull().default(1),
    outcomeRecordedAt: timestamp('outcome_recorded_at', { withTimezone: true, mode: 'date' }),
    retryEligibleAt: timestamp('retry_eligible_at', { withTimezone: true, mode: 'date' }),
    outcomeCode: varchar('outcome_code', { length: 64 }),
    providerCallInitiated: boolean('provider_call_initiated'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.claimId, table.attemptNumber] }),
    check('ccdt_attempt_range_check', sql`${table.attemptNumber} BETWEEN 1 AND 5`),
    check(
      'ccdt_status_check',
      sql`${table.status} IN ('IN_FLIGHT', 'RETRYABLE_FAILED', 'UNKNOWN_OUTCOME', 'SUCCEEDED', 'TERMINAL_FAILED', 'EXPIRED_OR_REVOKED')`
    ),
  ]
);

export const emailChangeRequests = pgTable(
  'email_change_requests',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdBySessionId: uuid('created_by_session_id').notNull(),
    initiatedEmailVersion: integer('initiated_email_version').notNull(),
    initiatedCredentialVersion: integer('initiated_credential_version').notNull(),
    initiatedStatusEpoch: integer('initiated_status_epoch').notNull(),
    currentEmail: text('current_email').notNull(),
    newEmail: text('new_email').notNull(),
    status: varchar('status', { length: 32 }).notNull().default('PENDING_VERIFICATION'),
    oldOtpVerificationId: uuid('old_otp_verification_id')
      .notNull()
      .references(() => verifications.id),
    newOtpVerificationId: uuid('new_otp_verification_id')
      .notNull()
      .references(() => verifications.id),
    oldClaimCheckId: uuid('old_claim_check_id')
      .notNull()
      .references(() => claimCheckPayloads.claimId),
    newClaimCheckId: uuid('new_claim_check_id')
      .notNull()
      .references(() => claimCheckPayloads.claimId),
    noticeClaimCheckId: uuid('notice_claim_check_id').references(() => claimCheckPayloads.claimId),
    oldVerifiedAt: timestamp('old_verified_at', { withTimezone: true, mode: 'date' }),
    newVerifiedAt: timestamp('new_verified_at', { withTimezone: true, mode: 'date' }),
    stateVersion: integer('state_version').notNull().default(1),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_open_email_change_user')
      .on(table.userId)
      .where(sql`${table.status} = 'PENDING_VERIFICATION'`),
    check(
      'ecr_status_check',
      sql`${table.status} IN ('PENDING_VERIFICATION', 'COMPLETED', 'CANCELLED', 'SUPERSEDED', 'EXPIRED', 'REVOKED')`
    ),
  ]
);

export const emailChangeRecipientLocks = pgTable('email_change_recipient_locks', {
  recipientEmailHmac: char('recipient_email_hmac', { length: 64 }).primaryKey(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const emailChangeRecipientIntentLedger = pgTable(
  'email_change_recipient_intent_ledger',
  {
    id: uuid('id').primaryKey(),
    recipientEmailHmac: char('recipient_email_hmac', { length: 64 }).notNull(),
    intentKey: uuid('intent_key').notNull().unique(),
    sourceRequestId: uuid('source_request_id').notNull(),
    side: varchar('side', { length: 8 }).notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    retentionExpiresAt: timestamp('retention_expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    index('ecril_hmac_issued_idx').on(table.recipientEmailHmac, table.issuedAt),
    index('ecril_retention_idx').on(table.retentionExpiresAt),
    check('ecril_side_check', sql`${table.side} IN ('OLD', 'NEW')`),
  ]
);

export const emailChangeUserQuotaLedger = pgTable(
  'email_change_user_quota_ledger',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull(),
    requestId: uuid('request_id').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    retentionExpiresAt: timestamp('retention_expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    index('ecuql_user_issued_idx').on(table.userId, table.issuedAt),
    index('ecuql_retention_idx').on(table.retentionExpiresAt),
  ]
);

export const passwordRecoveryClaimCheckPayloads = pgTable(
  'password_recovery_claim_check_payloads',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    referenceId: uuid('reference_id').notNull(),
    purpose: varchar('purpose', { length: 64 }).notNull(),
    status: varchar('status', { length: 32 }).notNull().default('ACTIVE'),
    encryptedPayload: text('encrypted_payload'),
    keyVersion: varchar('key_version', { length: 32 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'claim_check_payloads_purpose_chk',
      sql`${table.purpose} IN ('EMAIL_VERIFY', 'EMAIL_VERIFICATION', 'PASSWORD_RESET', 'MFA_RECOVERY', 'EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW')`
    ),
    check(
      'claim_check_payloads_status_chk',
      sql`${table.status} IN ('ACTIVE', 'REVOKED', 'EXPIRED')`
    ),
    check(
      'claim_check_payloads_pwd_reset_cipher_chk',
      sql`${table.purpose} <> 'PASSWORD_RESET' OR ((${table.status} = 'ACTIVE' AND ${table.encryptedPayload} IS NOT NULL) OR (${table.status} IN ('REVOKED', 'EXPIRED') AND ${table.encryptedPayload} IS NULL))`
    ),
    index('claim_check_payloads_cleanup_idx')
      .on(table.expiresAt)
      .where(sql`${table.purpose} = 'PASSWORD_RESET'`),
  ]
);

export const passwordRecoveryResetGrants = pgTable(
  'password_recovery_reset_grants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    otpVerificationId: uuid('otp_verification_id')
      .notNull()
      .unique()
      .references(() => verifications.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetEmail: varchar('target_email', { length: 255 }).notNull(),
    targetEmailVersion: integer('target_email_version').notNull(),
    sourceCredentialVersion: integer('source_credential_version'),
    grantTokenHash: char('grant_token_hash', { length: 64 }).notNull().unique(),
    status: varchar('status', { length: 32 }).notNull().default('ACTIVE'),
    revocationReason: varchar('revocation_reason', { length: 64 }),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('password_recovery_reset_grants_otp_uidx').on(table.otpVerificationId),
    uniqueIndex('password_recovery_reset_grants_token_hash_uidx').on(table.grantTokenHash),
    index('password_recovery_reset_grants_user_active_idx')
      .on(table.userId)
      .where(sql`${table.status} = 'ACTIVE'`),
    uniqueIndex('password_recovery_reset_grants_single_active_uidx')
      .on(table.userId)
      .where(sql`${table.status} = 'ACTIVE'`),
    check(
      'prrg_status_check',
      sql`${table.status} IN ('ACTIVE', 'CONSUMED', 'REVOKED', 'SUPERSEDED')`
    ),
  ]
);

export const passwordRecoveryIntakeRequests = pgTable(
  'password_recovery_intake_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    intakeSeq: bigint('intake_seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
    requestKind: varchar('request_kind', { length: 16 }).notNull(),
    emailHmac: char('email_hmac', { length: 64 }).notNull(),
    encryptedEmail: text('encrypted_email'),
    keyVersion: varchar('key_version', { length: 32 }).notNull(),
    requestId: varchar('request_id', { length: 64 }).notNull(),
    actorScope: varchar('actor_scope', { length: 64 }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('ACCEPTED'),
    attemptCount: integer('attempt_count').notNull().default(0),
    leaseOwner: varchar('lease_owner', { length: 128 }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'date' }),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check(
      'password_recovery_intake_requests_kind_chk',
      sql`${table.requestKind} IN ('REQUEST', 'RESEND')`
    ),
    check(
      'password_recovery_intake_requests_status_chk',
      sql`${table.status} IN ('ACCEPTED', 'PROCESSING', 'PROCESSED_ISSUED', 'PROCESSED_NOOP', 'STALE_SUPERSEDED', 'EXPIRED', 'FAILED_TERMINAL')`
    ),
    index('password_recovery_intake_requests_pending_idx')
      .on(table.status, table.expiresAt)
      .where(sql`${table.status} IN ('ACCEPTED', 'PROCESSING')`),
  ]
);

export const passwordRecoveryVerifyIntakes = pgTable(
  'password_recovery_verify_intakes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    requestId: varchar('request_id', { length: 64 }).notNull().unique(),
    emailHmac: char('email_hmac', { length: 64 }).notNull(),
    canonicalIpHmac: char('canonical_ip_hmac', { length: 64 }).notNull(),
    verificationId: uuid('verification_id').references(() => verifications.id, {
      onDelete: 'cascade',
    }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    markerStatus: varchar('marker_status', { length: 24 }).notNull().default('RECEIVED'),
    resolutionOutcome: varchar('resolution_outcome', { length: 48 }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check(
      'password_recovery_verify_intakes_marker_chk',
      sql`${table.markerStatus} IN ('RECEIVED', 'PROCESSING_OTP', 'RESOLVED', 'QUARANTINED')`
    ),
    check(
      'password_recovery_verify_intakes_outcome_chk',
      sql`${table.resolutionOutcome} IS NULL OR ${table.resolutionOutcome} IN ('INVALID_SYNTAX', 'NO_ACTIVE_CYCLE', 'WRONG_OTP_RECORDED', 'ATTEMPTS_EXCEEDED_REVOKED', 'OTP_VERIFIED_GRANT_ISSUED', 'REJECTED_NON_ATTEMPT_CAUSE', 'RECONCILED_REVOKED_UNCERTAIN', 'RECONCILED_EXPIRED')`
    ),
    uniqueIndex('password_recovery_verify_intakes_one_unresolved_per_cycle_uidx')
      .on(table.verificationId)
      .where(
        sql`${table.verificationId} IS NOT NULL AND ${table.markerStatus} IN ('PROCESSING_OTP', 'QUARANTINED')`
      ),
    index('password_recovery_verify_intakes_cleanup_idx')
      .on(table.expiresAt)
      .where(sql`${table.markerStatus} NOT IN ('PROCESSING_OTP', 'QUARANTINED')`),
  ]
);

export const identityRevocationWatermarks = pgTable('identity_revocation_watermarks', {
  scope: varchar('scope', { length: 32 }).primaryKey(),
  lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
  earliestRetainedSeq: bigint('earliest_retained_seq', { mode: 'number' }).notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const identityRevocationConsumerCheckpoints = pgTable(
  'identity_revocation_consumer_checkpoints',
  {
    consumerId: varchar('consumer_id', { length: 64 }).primaryKey(),
    servicePrincipal: varchar('service_principal', { length: 64 }).notNull(),
    status: varchar('status', { length: 16 }).notNull().default('ACTIVE'),
    lastAckedContiguousSeq: bigint('last_acked_contiguous_seq', { mode: 'number' })
      .notNull()
      .default(0),
    lastAckedAt: timestamp('last_acked_at', { withTimezone: true, mode: 'date' }),
    retiredAt: timestamp('retired_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check('ircc_status_check', sql`${table.status} IN ('ACTIVE', 'RETIRED')`),
  ]
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey(),
    aggregateType: text('aggregate_type').notNull().default('USER'),
    aggregateId: uuid('aggregate_id').notNull(),
    aggregateSequenceNumber: bigint('aggregate_sequence_number', { mode: 'number' })
      .notNull()
      .default(1),
    eventType: text('event_type').notNull().default('CUSTOMER_REGISTERED'),
    payload: jsonb('payload').notNull(),
    revocationSeq: bigint('revocation_seq', { mode: 'number' }),
    topic: varchar('topic', { length: 64 }),
    status: text('status').notNull().default('PENDING'),
    retryCount: integer('retry_count').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    index('outbox_events_status_created_idx').on(table.status, table.createdAt),
    index('outbox_revocation_seq_idx')
      .on(table.revocationSeq)
      .where(sql`${table.revocationSeq} IS NOT NULL`),
    index('outbox_topic_created_idx').on(table.topic, table.createdAt),
    check(
      'outbox_events_status_check',
      sql`${table.status} IN ('PENDING', 'PUBLISHED', 'FAILED')`
    ),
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
    targetType: text('target_type'),
    targetId: uuid('target_id'),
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
    index('idx_aoe_delivery_pending').on(table.deliveryStatus, table.originalOccurredAt),
    index('idx_aoe_retention_expires_at').on(table.retentionExpiresAt),
    check(
      'aoe_delivery_status_check',
      sql`${table.deliveryStatus} IN ('PENDING', 'FORWARDED', 'FAILED')`
    ),
  ]
);

export const passwordRecoveryAuditOutboxEvents = pgTable(
  'password_recovery_audit_outbox_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    requestId: varchar('request_id', { length: 64 }).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    actorUserId: uuid('actor_user_id'),
    actorScope: varchar('actor_scope', { length: 64 }).notNull(),
    targetType: varchar('target_type', { length: 32 }).notNull(),
    targetId: uuid('target_id'),
    outcome: varchar('outcome', { length: 16 }).notNull(),
    reasonCode: varchar('reason_code', { length: 64 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    deliveryStatus: varchar('delivery_status', { length: 24 }).notNull().default('PENDING'),
  },
  (table) => [
    check(
      'audit_outbox_events_type_chk',
      sql`${table.eventType} IN ('PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_OTP_ISSUED', 'PASSWORD_RESET_OTP_VERIFIED', 'PASSWORD_RESET_COMPLETED', 'PASSWORD_RESET_REJECTED', 'SESSION_LOGOUT_COMPLETED')`
    ),
    check(
      'audit_outbox_events_target_chk',
      sql`${table.targetType} IN ('USER', 'SESSION', 'VERIFICATION_OTP', 'RESET_GRANT', 'UNIDENTIFIED')`
    ),
    check(
      'audit_outbox_events_outcome_chk',
      sql`${table.outcome} IN ('SUCCESS', 'DENIED', 'ERROR', 'UNKNOWN')`
    ),
    check(
      'audit_outbox_events_delivery_chk',
      sql`${table.deliveryStatus} IN ('PENDING', 'FORWARDED', 'EXPIRED_UNFORWARDED')`
    ),
    index('audit_outbox_events_delivery_expires_idx').on(table.deliveryStatus, table.expiresAt),
  ]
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


