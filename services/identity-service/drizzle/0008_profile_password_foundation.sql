-- A-04 (012-customer-profile-password) incremental DDL from 0000-0002.
-- Idempotent reconciliation when merged/applied atop A-02 (0004-0006) without touching 0000-0002.

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "date_of_birth" date,
  ADD COLUMN IF NOT EXISTS "gender" varchar(16),
  ADD COLUMN IF NOT EXISTS "email_verified_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "email_version" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "status_epoch" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "session_epoch" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "credential_version" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "password_changed_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "security_locked_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "version" integer NOT NULL DEFAULT 1;
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'users_gender_check' AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_gender_check"
      CHECK ("gender" IS NULL OR "gender" IN ('MALE', 'FEMALE', 'OTHER'));
  END IF;
END $$;
--> statement-breakpoint

-- H9: Auto-increment users.email_version whenever normalized email changes
CREATE OR REPLACE FUNCTION "public"."fn_users_bump_email_version"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF LOWER(TRIM(NEW.email)) IS DISTINCT FROM LOWER(TRIM(OLD.email)) THEN
    NEW.email_version := COALESCE(OLD.email_version, 1) + 1;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_users_bump_email_version" ON "public"."users";
--> statement-breakpoint
CREATE TRIGGER "trg_users_bump_email_version"
  BEFORE UPDATE OF "email" ON "public"."users"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."fn_users_bump_email_version"();
--> statement-breakpoint

-- H5: Permanently invalidate pre-transition requests when leaving ACTIVE status
CREATE OR REPLACE FUNCTION "public"."fn_users_bump_status_epoch_on_leave_active"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'ACTIVE' AND NEW.status <> 'ACTIVE' THEN
    NEW.status_epoch := COALESCE(OLD.status_epoch, 1) + 1;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_users_bump_status_epoch_on_leave_active" ON "public"."users";
--> statement-breakpoint
CREATE TRIGGER "trg_users_bump_status_epoch_on_leave_active"
  BEFORE UPDATE OF "status" ON "public"."users"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."fn_users_bump_status_epoch_on_leave_active"();
--> statement-breakpoint

-- R4b: Logical session scoped projection revision counter
ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "email_change_projection_revision" bigint NOT NULL DEFAULT 0;
--> statement-breakpoint

-- N1 / R1: MFA cluster (reconciled idempotently atop 0007_password_recovery_foundation)
CREATE TABLE IF NOT EXISTS "two_factors" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL UNIQUE REFERENCES "public"."users"("id") ON DELETE cascade,
  "secret_encrypted" text NOT NULL,
  "verified" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "two_factors"
  ALTER COLUMN "secret_encrypted" TYPE text;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "two_factor_backup_codes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
  "code_hmac" char(64),
  "code_hash" varchar(64),
  "generation" integer DEFAULT 1 NOT NULL,
  "used" boolean DEFAULT false NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "used_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "two_factor_backup_codes"
  ADD COLUMN IF NOT EXISTS "code_hmac" char(64),
  ADD COLUMN IF NOT EXISTS "generation" integer NOT NULL DEFAULT 1,
  ALTER COLUMN "code_hash" DROP NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "two_factor_backup_codes_user_active_idx"
  ON "two_factor_backup_codes" ("user_id")
  WHERE "used" = false AND "is_active" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "two_factor_backup_codes_user_code_uidx"
  ON "two_factor_backup_codes" ("user_id", "code_hmac")
  WHERE "is_active" = true AND "code_hmac" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "two_factor_challenges" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
  "status" varchar(32) DEFAULT 'PENDING' NOT NULL,
  "mfa_recovery_proof_hmac" char(64),
  "recovery_client_binding_hmac" char(64),
  "session_mode" text,
  "snapshot_credential_version" integer,
  "snapshot_session_epoch" integer,
  "snapshot_password_hash" text,
  "failed_attempts" integer DEFAULT 0 NOT NULL,
  "max_attempts" integer DEFAULT 5 NOT NULL,
  "locked_until" timestamp with time zone,
  "session_id" uuid,
  "consumed_code_id" uuid REFERENCES "public"."two_factor_backup_codes"("id"),
  "session_created_at" timestamp with time zone,
  "recovery_expires_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "tfc_status_check" CHECK ("status" IN ('PENDING', 'CONSUMED', 'SESSION_CREATED', 'EXPIRED', 'FAILED')),
  CONSTRAINT "tfc_mode_check" CHECK ("session_mode" IS NULL OR "session_mode" IN ('STANDARD', 'REMEMBERED')),
  CONSTRAINT "tfc_attempts_check" CHECK ("failed_attempts" >= 0 AND "failed_attempts" <= "max_attempts")
);
--> statement-breakpoint
ALTER TABLE "two_factor_challenges"
  ADD COLUMN IF NOT EXISTS "mfa_recovery_proof_hmac" char(64),
  ADD COLUMN IF NOT EXISTS "recovery_client_binding_hmac" char(64),
  ADD COLUMN IF NOT EXISTS "session_mode" text,
  ADD COLUMN IF NOT EXISTS "snapshot_credential_version" integer,
  ADD COLUMN IF NOT EXISTS "snapshot_session_epoch" integer,
  ADD COLUMN IF NOT EXISTS "snapshot_password_hash" text,
  ADD COLUMN IF NOT EXISTS "max_attempts" integer NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS "session_created_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "recovery_expires_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone NOT NULL DEFAULT clock_timestamp();
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'tfc_status_check' AND conrelid = 'public.two_factor_challenges'::regclass
  ) THEN
    ALTER TABLE "two_factor_challenges"
      ADD CONSTRAINT "tfc_status_check"
      CHECK ("status" IN ('PENDING', 'CONSUMED', 'SESSION_CREATED', 'EXPIRED', 'FAILED'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'tfc_mode_check' AND conrelid = 'public.two_factor_challenges'::regclass
  ) THEN
    ALTER TABLE "two_factor_challenges"
      ADD CONSTRAINT "tfc_mode_check"
      CHECK ("session_mode" IS NULL OR "session_mode" IN ('STANDARD', 'REMEMBERED'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'tfc_attempts_check' AND conrelid = 'public.two_factor_challenges'::regclass
  ) THEN
    ALTER TABLE "two_factor_challenges"
      ADD CONSTRAINT "tfc_attempts_check"
      CHECK ("failed_attempts" >= 0 AND "failed_attempts" <= "max_attempts");
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "two_factor_challenges_user_status_idx"
  ON "two_factor_challenges" ("user_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "two_factor_challenges_session_id_idx"
  ON "two_factor_challenges" ("session_id")
  WHERE "session_id" IS NOT NULL;
--> statement-breakpoint

-- N7: Extend verifications cleanly for OTP HMAC + issued_credential_version
ALTER TABLE "verifications"
  ADD COLUMN IF NOT EXISTS "user_id" uuid REFERENCES "public"."users"("id") ON DELETE cascade,
  ADD COLUMN IF NOT EXISTS "purpose" text NOT NULL DEFAULT 'BETTER_AUTH',
  ADD COLUMN IF NOT EXISTS "target_email" text,
  ADD COLUMN IF NOT EXISTS "target_email_version" integer,
  ADD COLUMN IF NOT EXISTS "otp_hmac_key_id" varchar(32),
  ADD COLUMN IF NOT EXISTS "otp_hmac" char(64),
  ADD COLUMN IF NOT EXISTS "attempt_count" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "max_attempts" integer NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS "status" varchar(32),
  ADD COLUMN IF NOT EXISTS "revocation_reason" varchar(64),
  ADD COLUMN IF NOT EXISTS "issued_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "issued_credential_version" integer,
  ADD COLUMN IF NOT EXISTS "consumed_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp with time zone;
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'verifications_status_chk' AND conrelid = 'public.verifications'::regclass
  ) THEN
    ALTER TABLE "verifications" DROP CONSTRAINT "verifications_status_chk";
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'verifications_purpose_check' AND conrelid = 'public.verifications'::regclass
  ) THEN
    ALTER TABLE "verifications"
      ADD CONSTRAINT "verifications_purpose_check"
      CHECK ("purpose" IN ('BETTER_AUTH', 'EMAIL_VERIFICATION', 'PASSWORD_RESET', 'EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'verifications_status_check' AND conrelid = 'public.verifications'::regclass
  ) THEN
    ALTER TABLE "verifications"
      ADD CONSTRAINT "verifications_status_check"
      CHECK ("status" IS NULL OR "status" IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED', 'EXPIRED'));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "verifications_user_purpose_pending_idx"
  ON "verifications" ("user_id", "purpose")
  WHERE "status" = 'PENDING';
--> statement-breakpoint

-- N7 Rollout: Invalidate any pre-migration PENDING OTP lacking issued_credential_version
UPDATE "verifications"
   SET "status" = 'REVOKED',
       "revocation_reason" = 'CREDENTIAL_VERSION_MIGRATION',
       "revoked_at" = clock_timestamp(),
       "updated_at" = clock_timestamp()
 WHERE "status" = 'PENDING'
   AND "issued_credential_version" IS NULL
   AND "purpose" IN ('PASSWORD_RESET', 'EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW');
--> statement-breakpoint

-- SP-04 / N7: A-05 password_recovery_reset_grants compatibility table & migration invalidation
CREATE TABLE IF NOT EXISTS "password_recovery_reset_grants" (
  "id" uuid PRIMARY KEY NOT NULL,
  "otp_verification_id" uuid NOT NULL UNIQUE REFERENCES "public"."verifications"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
  "target_email" varchar(255) NOT NULL,
  "target_email_version" integer NOT NULL,
  "source_credential_version" integer,
  "grant_token_hash" char(64) NOT NULL UNIQUE,
  "status" varchar(32) DEFAULT 'ACTIVE' NOT NULL,
  "revocation_reason" varchar(64),
  "issued_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "prrg_status_check" CHECK ("status" IN ('ACTIVE', 'CONSUMED', 'REVOKED', 'SUPERSEDED'))
);
--> statement-breakpoint
ALTER TABLE "password_recovery_reset_grants"
  ADD COLUMN IF NOT EXISTS "source_credential_version" integer;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "password_recovery_reset_grants_single_active_uidx"
  ON "password_recovery_reset_grants" ("user_id")
  WHERE "status" = 'ACTIVE';
--> statement-breakpoint
UPDATE "password_recovery_reset_grants"
   SET "status" = 'REVOKED',
       "revocation_reason" = 'CREDENTIAL_VERSION_MIGRATION',
       "revoked_at" = clock_timestamp(),
       "updated_at" = clock_timestamp()
 WHERE "status" = 'ACTIVE'
   AND "source_credential_version" IS NULL;
--> statement-breakpoint

-- N3 / H8 / H9: Reconcile claim_check_payloads compatibly with A-02
CREATE TABLE IF NOT EXISTS "claim_check_payloads" (
  "claim_id" uuid PRIMARY KEY NOT NULL,
  "challenge_id" uuid,
  "reference_id" uuid,
  "user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
  "purpose" text DEFAULT 'EMAIL_VERIFICATION' NOT NULL,
  "status" text DEFAULT 'ACTIVE' NOT NULL,
  "revoked_at" timestamp with time zone,
  "encrypted_payload" text,
  "consume_count" integer DEFAULT 0 NOT NULL,
  "last_consumed_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "claim_check_payloads"
  ALTER COLUMN "challenge_id" DROP NOT NULL,
  ALTER COLUMN "encrypted_payload" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "reference_id" uuid,
  ADD COLUMN IF NOT EXISTS "status" text NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp with time zone;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ccp_status_check' AND conrelid = 'public.claim_check_payloads'::regclass
  ) THEN
    ALTER TABLE "claim_check_payloads"
      ADD CONSTRAINT "ccp_status_check"
      CHECK ("status" IN ('ACTIVE', 'REVOKED', 'EXPIRED'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ccp_scoped_payload_check' AND conrelid = 'public.claim_check_payloads'::regclass
  ) THEN
    ALTER TABLE "claim_check_payloads"
      ADD CONSTRAINT "ccp_scoped_payload_check"
      CHECK (
        "purpose" = 'EMAIL_VERIFICATION' OR (
          ("status" = 'ACTIVE' AND "encrypted_payload" IS NOT NULL) OR
          ("status" IN ('REVOKED', 'EXPIRED') AND "encrypted_payload" IS NULL)
        )
      );
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ccp_expires_at" ON "claim_check_payloads" ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ccp_reference_id" ON "claim_check_payloads" ("purpose", "reference_id")
  WHERE "reference_id" IS NOT NULL;
--> statement-breakpoint

-- N2 / R2a / R2b: Authoritative delivery turns & leases (strictly <= 5 attempts)
CREATE TABLE IF NOT EXISTS "claim_check_delivery_turns" (
  "claim_id" uuid NOT NULL REFERENCES "public"."claim_check_payloads"("claim_id") ON DELETE cascade,
  "attempt_number" smallint NOT NULL,
  "status" varchar(32) NOT NULL,
  "worker_id" varchar(128),
  "lease_epoch" integer DEFAULT 1 NOT NULL,
  "lease_token" uuid,
  "lease_expires_at" timestamp with time zone,
  "last_acquisition_id" uuid,
  "released_at" timestamp with time zone,
  "dispatch_id" uuid,
  "dispatch_started_at" timestamp with time zone,
  "dispatch_outcome" varchar(32),
  "provider_message_id" text,
  "idempotency_key" varchar(128) NOT NULL,
  "authorized_count" integer DEFAULT 1 NOT NULL,
  "outcome_recorded_at" timestamp with time zone,
  "retry_eligible_at" timestamp with time zone,
  "outcome_code" varchar(64),
  "provider_call_initiated" boolean,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  PRIMARY KEY ("claim_id", "attempt_number"),
  CONSTRAINT "ccdt_attempt_range_check" CHECK ("attempt_number" BETWEEN 1 AND 5),
  CONSTRAINT "ccdt_status_check" CHECK ("status" IN ('IN_FLIGHT', 'RETRYABLE_FAILED', 'UNKNOWN_OUTCOME', 'SUCCEEDED', 'TERMINAL_FAILED', 'EXPIRED_OR_REVOKED'))
);
--> statement-breakpoint

-- H2 / H5 / H6 / SP-01 / SP-03: Email change requests
CREATE TABLE IF NOT EXISTS "email_change_requests" (
  "id" uuid PRIMARY KEY NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
  "created_by_session_id" uuid NOT NULL,
  "initiated_email_version" integer NOT NULL,
  "initiated_credential_version" integer NOT NULL,
  "initiated_status_epoch" integer NOT NULL,
  "current_email" text NOT NULL,
  "new_email" text NOT NULL,
  "status" varchar(32) DEFAULT 'PENDING_VERIFICATION' NOT NULL,
  "old_otp_verification_id" uuid NOT NULL REFERENCES "public"."verifications"("id"),
  "new_otp_verification_id" uuid NOT NULL REFERENCES "public"."verifications"("id"),
  "old_claim_check_id" uuid NOT NULL REFERENCES "public"."claim_check_payloads"("claim_id"),
  "new_claim_check_id" uuid NOT NULL REFERENCES "public"."claim_check_payloads"("claim_id"),
  "notice_claim_check_id" uuid REFERENCES "public"."claim_check_payloads"("claim_id"),
  "old_verified_at" timestamp with time zone,
  "new_verified_at" timestamp with time zone,
  "state_version" integer DEFAULT 1 NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "completed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "ecr_status_check" CHECK ("status" IN ('PENDING_VERIFICATION', 'COMPLETED', 'CANCELLED', 'SUPERSEDED', 'EXPIRED', 'REVOKED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_open_email_change_user"
  ON "email_change_requests" ("user_id")
  WHERE "status" = 'PENDING_VERIFICATION';
--> statement-breakpoint

-- H4-A / N5: Persistent quota ledgers with ZERO ON DELETE CASCADE foreign keys
CREATE TABLE IF NOT EXISTS "email_change_recipient_locks" (
  "recipient_email_hmac" char(64) PRIMARY KEY NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "email_change_recipient_intent_ledger" (
  "id" uuid PRIMARY KEY NOT NULL,
  "recipient_email_hmac" char(64) NOT NULL,
  "intent_key" uuid NOT NULL UNIQUE,
  "source_request_id" uuid NOT NULL,
  "side" varchar(8) NOT NULL,
  "issued_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "retention_expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "ecril_side_check" CHECK ("side" IN ('OLD', 'NEW'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ecril_hmac_issued_idx"
  ON "email_change_recipient_intent_ledger" ("recipient_email_hmac", "issued_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ecril_retention_idx"
  ON "email_change_recipient_intent_ledger" ("retention_expires_at");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "email_change_user_quota_ledger" (
  "id" uuid PRIMARY KEY NOT NULL,
  "user_id" uuid NOT NULL,
  "request_id" uuid NOT NULL,
  "issued_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "retention_expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ecuql_user_issued_idx"
  ON "email_change_user_quota_ledger" ("user_id", "issued_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ecuql_retention_idx"
  ON "email_change_user_quota_ledger" ("retention_expires_at");
--> statement-breakpoint

-- H7 / N4 / R5: Revocation watermarks, checkpoints, outbox_events, audit_outbox_events
CREATE TABLE IF NOT EXISTS "identity_revocation_watermarks" (
  "scope" varchar(32) PRIMARY KEY NOT NULL,
  "last_seq" bigint DEFAULT 0 NOT NULL,
  "earliest_retained_seq" bigint DEFAULT 1 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
INSERT INTO "identity_revocation_watermarks" ("scope", "last_seq", "earliest_retained_seq")
VALUES ('SESSION_REVOCATION', 0, 1)
ON CONFLICT ("scope") DO NOTHING;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "identity_revocation_consumer_checkpoints" (
  "consumer_id" varchar(64) PRIMARY KEY NOT NULL,
  "service_principal" varchar(64) NOT NULL,
  "status" varchar(16) DEFAULT 'ACTIVE' NOT NULL,
  "last_acked_contiguous_seq" bigint DEFAULT 0 NOT NULL,
  "last_acked_at" timestamp with time zone,
  "retired_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "ircc_status_check" CHECK ("status" IN ('ACTIVE', 'RETIRED'))
);
--> statement-breakpoint
INSERT INTO "identity_revocation_consumer_checkpoints" ("consumer_id", "service_principal", "status", "last_acked_contiguous_seq")
VALUES ('cinema-core-revocation-projection', 'cinema-core', 'ACTIVE', 0)
ON CONFLICT ("consumer_id") DO NOTHING;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "outbox_events" (
  "id" uuid PRIMARY KEY NOT NULL,
  "aggregate_type" text DEFAULT 'USER' NOT NULL,
  "aggregate_id" uuid NOT NULL,
  "event_type" text DEFAULT 'CUSTOMER_REGISTERED' NOT NULL,
  "payload" jsonb NOT NULL,
  "revocation_seq" bigint,
  "status" text DEFAULT 'PENDING' NOT NULL,
  "retry_count" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "published_at" timestamp with time zone,
  CONSTRAINT "outbox_events_status_check" CHECK ("status" IN ('PENDING', 'PUBLISHED', 'FAILED'))
);
--> statement-breakpoint
ALTER TABLE "outbox_events"
  ADD COLUMN IF NOT EXISTS "revocation_seq" bigint;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_events_status_created_idx"
  ON "outbox_events" ("status", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_revocation_seq_idx"
  ON "outbox_events" ("revocation_seq")
  WHERE "revocation_seq" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outbox_revocation_seq_uidx"
  ON "outbox_events" ("revocation_seq")
  WHERE "aggregate_type" = 'revocation' AND "revocation_seq" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "audit_outbox_events" (
  "id" uuid PRIMARY KEY NOT NULL,
  "correlation_id" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id_hmac" text,
  "action" text NOT NULL,
  "target_user_id" uuid,
  "target_type" text,
  "target_id" uuid,
  "outcome" text NOT NULL,
  "reason_code" text NOT NULL,
  "original_occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "retention_expires_at" timestamp with time zone NOT NULL,
  "delivery_status" text DEFAULT 'PENDING' NOT NULL,
  "forward_attempts" integer DEFAULT 0 NOT NULL,
  "last_forward_error" text,
  "forwarded_at" timestamp with time zone,
  CONSTRAINT "aoe_delivery_status_check" CHECK ("delivery_status" IN ('PENDING', 'FORWARDED', 'FAILED'))
);
--> statement-breakpoint
ALTER TABLE "audit_outbox_events"
  ADD COLUMN IF NOT EXISTS "target_type" text,
  ADD COLUMN IF NOT EXISTS "target_id" uuid;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_aoe_delivery_pending"
  ON "audit_outbox_events" ("delivery_status", "original_occurred_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_aoe_retention_expires_at"
  ON "audit_outbox_events" ("retention_expires_at");
