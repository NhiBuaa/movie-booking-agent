CREATE TABLE IF NOT EXISTS "core_identity_revocations" (
  "user_id" uuid PRIMARY KEY,
  "min_valid_session_epoch" integer NOT NULL,
  "last_revocation_seq" bigint NOT NULL,
  "revoked_at" timestamptz NOT NULL,
  "synced_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "core_applied_revocation_seqs" (
  "revocation_seq" bigint PRIMARY KEY,
  "user_id" uuid NOT NULL,
  "min_valid_session_epoch" integer,
  "revoked_session_id" uuid,
  "applied_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "core_revocation_sync_state" (
  "singleton_id" smallint PRIMARY KEY,
  "sync_health" varchar(32) NOT NULL DEFAULT 'DEGRADED_SYNCING',
  "last_applied_source_seq" bigint NOT NULL DEFAULT 0,
  "last_acked_to_identity_seq" bigint NOT NULL DEFAULT 0,
  "target_source_watermark" bigint NOT NULL DEFAULT 0,
  "last_stream_heartbeat_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "degraded_since" timestamptz,
  CONSTRAINT "core_revocation_sync_state_singleton_chk" CHECK ("singleton_id" = 1),
  CONSTRAINT "core_revocation_sync_state_health_chk" CHECK (
    "sync_health" IN ('HEALTHY', 'DEGRADED_SYNCING')
  )
);
--> statement-breakpoint
INSERT INTO "core_revocation_sync_state" (
  "singleton_id",
  "sync_health",
  "last_applied_source_seq",
  "last_acked_to_identity_seq",
  "target_source_watermark",
  "last_stream_heartbeat_at",
  "degraded_since"
)
VALUES (1, 'DEGRADED_SYNCING', 0, 0, 0, '1970-01-01T00:00:00Z'::timestamptz, clock_timestamp())
ON CONFLICT ("singleton_id") DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "core_identity_session_revocations" (
  "session_id" uuid PRIMARY KEY,
  "user_id" uuid NOT NULL,
  "last_revocation_seq" bigint NOT NULL,
  "revoked_at" timestamptz NOT NULL,
  "retain_until" timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "core_identity_session_revocations_retain_idx"
  ON "core_identity_session_revocations" ("retain_until");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "core_identity_session_revocations_user_idx"
  ON "core_identity_session_revocations" ("user_id");
