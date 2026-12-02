ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "email_version" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "security_locked_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "security_lock_reason" varchar(64),
  ADD COLUMN IF NOT EXISTS "session_epoch" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "last_processed_recovery_intake_seq" bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "version" integer NOT NULL DEFAULT 1;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "bump_user_email_version_on_change"()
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
DROP TRIGGER IF EXISTS "trg_users_bump_email_version" ON "users";
--> statement-breakpoint
CREATE TRIGGER "trg_users_bump_email_version"
BEFORE UPDATE OF "email" ON "users"
FOR EACH ROW
EXECUTE FUNCTION "bump_user_email_version_on_change"();
--> statement-breakpoint
ALTER TABLE "verifications"
  ADD COLUMN IF NOT EXISTS "purpose" varchar(32) NOT NULL DEFAULT 'BETTER_AUTH',
  ADD COLUMN IF NOT EXISTS "user_id" uuid REFERENCES "users"("id") ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS "target_email" varchar(255),
  ADD COLUMN IF NOT EXISTS "target_email_version" integer,
  ADD COLUMN IF NOT EXISTS "otp_hmac_key_id" varchar(64),
  ADD COLUMN IF NOT EXISTS "otp_hmac" char(64),
  ADD COLUMN IF NOT EXISTS "attempt_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "max_attempts" integer DEFAULT 5,
  ADD COLUMN IF NOT EXISTS "status" varchar(32),
  ADD COLUMN IF NOT EXISTS "revocation_reason" varchar(64),
  ADD COLUMN IF NOT EXISTS "issued_at" timestamptz DEFAULT clock_timestamp(),
  ADD COLUMN IF NOT EXISTS "consumed_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "verifications"
  ADD CONSTRAINT "verifications_purpose_chk" CHECK (
    "purpose" IN ('BETTER_AUTH', 'EMAIL_VERIFICATION', 'PASSWORD_RESET', 'EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW')
  ),
  ADD CONSTRAINT "verifications_attempt_count_chk" CHECK (
    "attempt_count" IS NULL OR ("attempt_count" BETWEEN 0 AND 5)
  ),
  ADD CONSTRAINT "verifications_max_attempts_chk" CHECK (
    "max_attempts" IS NULL OR "max_attempts" = 5
  ),
  ADD CONSTRAINT "verifications_status_chk" CHECK (
    "status" IS NULL OR "status" IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED')
  ),
  ADD CONSTRAINT "verifications_pwd_reset_required_chk" CHECK (
    "purpose" <> 'PASSWORD_RESET' OR (
      "user_id" IS NOT NULL
      AND "target_email" IS NOT NULL
      AND "target_email_version" IS NOT NULL
      AND "otp_hmac_key_id" IS NOT NULL
      AND "otp_hmac" IS NOT NULL
      AND "otp_hmac" ~ '^[0-9a-f]{64}$'
      AND "attempt_count" IS NOT NULL
      AND "max_attempts" IS NOT NULL
      AND "status" IS NOT NULL
      AND "status" IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED')
      AND "issued_at" IS NOT NULL
    )
  );
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "verifications_pwd_reset_single_pending_uidx"
  ON "verifications" USING btree ("user_id")
  WHERE "purpose" = 'PASSWORD_RESET' AND "status" = 'PENDING';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "verifications_pwd_reset_dedup_window_idx"
  ON "verifications" USING btree ("user_id", "issued_at" DESC)
  WHERE "purpose" = 'PASSWORD_RESET';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "verifications_user_pending_idx"
  ON "verifications" USING btree ("user_id", "purpose")
  WHERE "status" = 'PENDING';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "two_factors" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL UNIQUE REFERENCES "users"("id") ON DELETE CASCADE,
  "secret_encrypted" varchar(255) NOT NULL,
  "pending_secret_encrypted" varchar(255),
  "pending_secret_hash" varchar(64),
  "pending_version" integer NOT NULL DEFAULT 1,
  "backup_code_generation" integer NOT NULL DEFAULT 1,
  "verified" boolean NOT NULL DEFAULT false,
  "failed_attempts" integer NOT NULL DEFAULT 0,
  "locked_until" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "two_factors_failed_attempts_chk" CHECK ("failed_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "two_factor_backup_codes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "code_hash" varchar(64) NOT NULL,
  "generation" integer NOT NULL DEFAULT 1,
  "is_active" boolean NOT NULL DEFAULT true,
  "used" boolean NOT NULL DEFAULT false,
  "used_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "two_factor_backup_codes_user_hash_uidx"
  ON "two_factor_backup_codes" USING btree ("user_id", "code_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_backup_codes_lookup"
  ON "two_factor_backup_codes" USING btree ("user_id", "code_hash")
  WHERE "used" = FALSE AND "is_active" = TRUE;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "two_factor_challenges" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "status" varchar(32) NOT NULL,
  "session_id" uuid,
  "consumed_code_id" uuid,
  "failed_attempts" integer NOT NULL DEFAULT 0,
  "locked_until" timestamptz,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "two_factor_challenges_status_chk" CHECK (
    "status" IN ('PENDING', 'CONSUMED', 'SESSION_CREATED', 'EXPIRED', 'FAILED')
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "two_factor_challenges_user_pending_idx"
  ON "two_factor_challenges" USING btree ("user_id")
  WHERE "status" = 'PENDING';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "password_recovery_claim_check_payloads" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "reference_id" uuid NOT NULL,
  "purpose" varchar(64) NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'ACTIVE',
  "encrypted_payload" text,
  "key_version" varchar(32) NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "revoked_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "claim_check_payloads_purpose_chk" CHECK (
    "purpose" IN ('EMAIL_VERIFY', 'EMAIL_VERIFICATION', 'PASSWORD_RESET', 'MFA_RECOVERY', 'EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW')
  ),
  CONSTRAINT "claim_check_payloads_status_chk" CHECK (
    "status" IN ('ACTIVE', 'REVOKED', 'EXPIRED')
  ),
  CONSTRAINT "claim_check_payloads_pwd_reset_cipher_chk" CHECK (
    "purpose" <> 'PASSWORD_RESET' OR (
      ("status" = 'ACTIVE' AND "encrypted_payload" IS NOT NULL)
      OR ("status" IN ('REVOKED', 'EXPIRED') AND "encrypted_payload" IS NULL)
    )
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "claim_check_payloads_cleanup_idx"
  ON "password_recovery_claim_check_payloads" USING btree ("expires_at")
  WHERE "purpose" = 'PASSWORD_RESET';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "password_recovery_reset_grants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "otp_verification_id" uuid NOT NULL REFERENCES "verifications"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "target_email" varchar(255) NOT NULL,
  "target_email_version" integer NOT NULL,
  "grant_token_hash" char(64) NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'ACTIVE',
  "revocation_reason" varchar(64),
  "issued_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expires_at" timestamptz NOT NULL,
  "consumed_at" timestamptz,
  "revoked_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "password_recovery_reset_grants_status_chk" CHECK (
    "status" IN ('ACTIVE', 'CONSUMED', 'REVOKED', 'SUPERSEDED')
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "password_recovery_reset_grants_otp_uidx"
  ON "password_recovery_reset_grants" USING btree ("otp_verification_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "password_recovery_reset_grants_token_hash_uidx"
  ON "password_recovery_reset_grants" USING btree ("grant_token_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "password_recovery_reset_grants_user_active_idx"
  ON "password_recovery_reset_grants" USING btree ("user_id")
  WHERE "status" = 'ACTIVE';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "password_recovery_reset_grants_single_active_uidx"
  ON "password_recovery_reset_grants" USING btree ("user_id")
  WHERE "status" = 'ACTIVE';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "password_recovery_intake_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "intake_seq" bigint GENERATED ALWAYS AS IDENTITY NOT NULL UNIQUE,
  "request_kind" varchar(16) NOT NULL,
  "email_hmac" char(64) NOT NULL,
  "encrypted_email" text,
  "key_version" varchar(32) NOT NULL,
  "request_id" varchar(64) NOT NULL,
  "actor_scope" varchar(64) NOT NULL,
  "status" varchar(24) NOT NULL DEFAULT 'ACCEPTED',
  "attempt_count" integer NOT NULL DEFAULT 0,
  "lease_owner" varchar(128),
  "lease_expires_at" timestamptz,
  "last_error_code" varchar(64),
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expires_at" timestamptz NOT NULL,
  "processed_at" timestamptz,
  CONSTRAINT "password_recovery_intake_requests_kind_chk" CHECK (
    "request_kind" IN ('REQUEST', 'RESEND')
  ),
  CONSTRAINT "password_recovery_intake_requests_status_chk" CHECK (
    "status" IN (
      'ACCEPTED',
      'PROCESSING',
      'PROCESSED_ISSUED',
      'PROCESSED_NOOP',
      'STALE_SUPERSEDED',
      'EXPIRED',
      'FAILED_TERMINAL'
    )
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "password_recovery_intake_requests_pending_idx"
  ON "password_recovery_intake_requests" USING btree ("status", "expires_at")
  WHERE "status" IN ('ACCEPTED', 'PROCESSING');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "password_recovery_verify_intakes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "request_id" varchar(64) NOT NULL UNIQUE,
  "email_hmac" char(64) NOT NULL,
  "canonical_ip_hmac" char(64) NOT NULL,
  "verification_id" uuid REFERENCES "verifications"("id") ON DELETE CASCADE,
  "user_id" uuid REFERENCES "users"("id") ON DELETE CASCADE,
  "marker_status" varchar(24) NOT NULL DEFAULT 'RECEIVED',
  "resolution_outcome" varchar(48),
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expires_at" timestamptz NOT NULL,
  "resolved_at" timestamptz,
  CONSTRAINT "password_recovery_verify_intakes_marker_chk" CHECK (
    "marker_status" IN ('RECEIVED', 'PROCESSING_OTP', 'RESOLVED', 'QUARANTINED')
  ),
  CONSTRAINT "password_recovery_verify_intakes_outcome_chk" CHECK (
    "resolution_outcome" IS NULL OR "resolution_outcome" IN (
      'INVALID_SYNTAX',
      'NO_ACTIVE_CYCLE',
      'WRONG_OTP_RECORDED',
      'ATTEMPTS_EXCEEDED_REVOKED',
      'OTP_VERIFIED_GRANT_ISSUED',
      'REJECTED_NON_ATTEMPT_CAUSE',
      'RECONCILED_REVOKED_UNCERTAIN',
      'RECONCILED_EXPIRED'
    )
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "password_recovery_verify_intakes_one_unresolved_per_cycle_uidx"
  ON "password_recovery_verify_intakes" USING btree ("verification_id")
  WHERE "verification_id" IS NOT NULL AND "marker_status" IN ('PROCESSING_OTP', 'QUARANTINED');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "password_recovery_verify_intakes_cleanup_idx"
  ON "password_recovery_verify_intakes" USING btree ("expires_at")
  WHERE "marker_status" NOT IN ('PROCESSING_OTP', 'QUARANTINED');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "identity_revocation_watermarks" (
  "scope" varchar(32) PRIMARY KEY,
  "last_seq" bigint NOT NULL DEFAULT 0,
  "earliest_retained_seq" bigint NOT NULL DEFAULT 1,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO "identity_revocation_watermarks" ("scope", "last_seq", "earliest_retained_seq")
VALUES ('SESSION_REVOCATION', 0, 1)
ON CONFLICT ("scope") DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "identity_revocation_consumer_checkpoints" (
  "consumer_id" varchar(64) PRIMARY KEY,
  "service_principal" varchar(64) NOT NULL,
  "status" varchar(16) NOT NULL DEFAULT 'ACTIVE',
  "last_acked_contiguous_seq" bigint NOT NULL DEFAULT 0,
  "last_acked_at" timestamptz,
  "retired_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "identity_revocation_consumer_checkpoints_status_chk" CHECK (
    "status" IN ('ACTIVE', 'RETIRED')
  )
);
--> statement-breakpoint
INSERT INTO "identity_revocation_consumer_checkpoints" (
  "consumer_id",
  "service_principal",
  "status",
  "last_acked_contiguous_seq"
)
VALUES ('cinema-core-revocation-projection', 'cinema-core', 'ACTIVE', 0)
ON CONFLICT ("consumer_id") DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "outbox_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "aggregate_type" text NOT NULL DEFAULT 'USER',
  "aggregate_id" uuid NOT NULL,
  "aggregate_sequence_number" bigint NOT NULL DEFAULT 1,
  "event_type" text NOT NULL DEFAULT 'CUSTOMER_REGISTERED',
  "payload" jsonb NOT NULL,
  "revocation_seq" bigint,
  "topic" varchar(64),
  "status" text NOT NULL DEFAULT 'PENDING',
  "retry_count" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "published_at" timestamp with time zone,
  CONSTRAINT "outbox_events_status_check" CHECK ("outbox_events"."status" IN ('PENDING', 'PUBLISHED', 'FAILED'))
);
--> statement-breakpoint
ALTER TABLE "outbox_events"
  ADD COLUMN IF NOT EXISTS "aggregate_sequence_number" bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "revocation_seq" bigint,
  ADD COLUMN IF NOT EXISTS "topic" varchar(64),
  ADD COLUMN IF NOT EXISTS "status" text NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "retry_count" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_error" text,
  ADD COLUMN IF NOT EXISTS "published_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_events_status_created_idx"
  ON "outbox_events" USING btree ("status", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_revocation_seq_idx"
  ON "outbox_events" USING btree ("revocation_seq")
  WHERE "revocation_seq" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_topic_created_idx"
  ON "outbox_events" USING btree ("topic", "created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "password_recovery_audit_outbox_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "event_type" varchar(64) NOT NULL,
  "request_id" varchar(64) NOT NULL,
  "occurred_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "recorded_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "actor_user_id" uuid,
  "actor_scope" varchar(64) NOT NULL,
  "target_type" varchar(32) NOT NULL,
  "target_id" uuid,
  "outcome" varchar(16) NOT NULL,
  "reason_code" varchar(64) NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "delivery_status" varchar(24) NOT NULL DEFAULT 'PENDING',
  CONSTRAINT "audit_outbox_events_type_chk" CHECK (
    "event_type" IN (
      'PASSWORD_RESET_REQUESTED',
      'PASSWORD_RESET_OTP_ISSUED',
      'PASSWORD_RESET_OTP_VERIFIED',
      'PASSWORD_RESET_COMPLETED',
      'PASSWORD_RESET_REJECTED',
      'SESSION_LOGOUT_COMPLETED'
    )
  ),
  CONSTRAINT "audit_outbox_events_target_chk" CHECK (
    "target_type" IN ('USER', 'SESSION', 'VERIFICATION_OTP', 'RESET_GRANT', 'UNIDENTIFIED')
  ),
  CONSTRAINT "audit_outbox_events_outcome_chk" CHECK (
    "outcome" IN ('SUCCESS', 'DENIED', 'ERROR', 'UNKNOWN')
  ),
  CONSTRAINT "audit_outbox_events_delivery_chk" CHECK (
    "delivery_status" IN ('PENDING', 'FORWARDED', 'EXPIRED_UNFORWARDED')
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_outbox_events_delivery_expires_idx"
  ON "password_recovery_audit_outbox_events" USING btree ("delivery_status", "expires_at");
