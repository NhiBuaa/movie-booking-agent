CREATE TABLE IF NOT EXISTS "email_dispatch_intents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "source_event_id" uuid NOT NULL UNIQUE,
  "idempotency_key" varchar(128) NOT NULL UNIQUE,
  "payload_mac_version" varchar(32),
  "payload_mac_key_id" varchar(64),
  "payload_mac" char(64),
  "intent_ref_tag" varchar(64) NOT NULL UNIQUE,
  "email_type" varchar(32) NOT NULL DEFAULT 'SECURITY_CLAIM_CHECK',
  "claim_check_id" uuid NOT NULL,
  "claim_source_service" varchar(32) NOT NULL DEFAULT 'IDENTITY',
  "claim_expires_at" timestamptz NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'PENDING',
  "delivery_outcome" varchar(32) NOT NULL DEFAULT 'PENDING',
  "attempt_count" integer NOT NULL DEFAULT 0,
  "max_attempts" integer NOT NULL DEFAULT 5,
  "next_retry_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "lease_owner" varchar(128),
  "lease_expires_at" timestamptz,
  "worker_epoch" integer NOT NULL DEFAULT 0,
  "provider_message_id" varchar(128),
  "last_error_code" varchar(64),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "email_dispatch_intents_mac_ver_chk" CHECK (
    "payload_mac_version" IS NULL OR "payload_mac_version" = 'hmac-sha256-v1'
  ),
  CONSTRAINT "email_dispatch_intents_mac_hex_chk" CHECK (
    "payload_mac" IS NULL OR "payload_mac" ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT "email_dispatch_intents_status_chk" CHECK (
    "status" IN (
      'PENDING',
      'SENDING',
      'SENT',
      'FAILED',
      'EXPIRED',
      'EXHAUSTED',
      'CANCELLED_BY_SOURCE',
      'FAILED_INVARIANT_MISMATCH',
      'DELIVERY_UNCERTAIN'
    )
  ),
  CONSTRAINT "email_dispatch_intents_outcome_chk" CHECK (
    "delivery_outcome" IN (
      'PENDING',
      'ACCEPTED_BY_PROVIDER',
      'DELAYED',
      'DELIVERED',
      'BOUNCED',
      'PROVIDER_FAILED'
    )
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "email_dispatch_intents_due_idx"
  ON "email_dispatch_intents" ("status", "next_retry_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "email_dispatch_intents_provider_msg_idx"
  ON "email_dispatch_intents" ("provider_message_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "email_delivery_attempts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "intent_id" uuid NOT NULL REFERENCES "email_dispatch_intents"("id") ON DELETE CASCADE,
  "attempt_number" integer NOT NULL,
  "attempt_ref_tag" varchar(80) NOT NULL UNIQUE,
  "provider_message_id" varchar(128),
  "worker_epoch" integer NOT NULL,
  "status" varchar(32) NOT NULL,
  "error_code" varchar(64),
  "attempted_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "email_delivery_attempts_status_chk" CHECK (
    "status" IN (
      'ATTEMPTING',
      'SUCCEEDED',
      'PROVIDER_REJECTED',
      'TRANSIENT_ERROR',
      'AMBIGUOUS_TIMEOUT',
      'SOURCE_INVALIDATED',
      'INTERNAL_AUTH_OR_ROUTING_ERROR',
      'INTERNAL_ERROR'
    )
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "email_delivery_attempts_intent_num_uidx"
  ON "email_delivery_attempts" ("intent_id", "attempt_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "email_delivery_attempts_provider_msg_idx"
  ON "email_delivery_attempts" ("intent_id", "provider_message_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "email_webhook_events" (
  "svix_id" varchar(128) PRIMARY KEY,
  "intent_id" uuid REFERENCES "email_dispatch_intents"("id") ON DELETE SET NULL,
  "attempt_id" uuid REFERENCES "email_delivery_attempts"("id") ON DELETE SET NULL,
  "provider_message_id" varchar(128) NOT NULL,
  "event_type" varchar(48) NOT NULL,
  "event_created_at" timestamptz NOT NULL,
  "received_at" timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "unmatched_webhook_audit" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "svix_id" varchar(128) NOT NULL UNIQUE,
  "provider_message_id" varchar(128) NOT NULL,
  "event_type" varchar(48) NOT NULL,
  "received_at" timestamptz NOT NULL DEFAULT clock_timestamp()
);
