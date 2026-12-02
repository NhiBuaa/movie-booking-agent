CREATE TABLE "audit_outbox_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"correlation_id" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id_hmac" text,
	"action" text NOT NULL,
	"target_user_id" uuid,
	"outcome" text NOT NULL,
	"reason_code" text NOT NULL,
	"original_occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retention_expires_at" timestamp with time zone NOT NULL,
	"delivery_status" text DEFAULT 'PENDING' NOT NULL,
	"forward_attempts" integer DEFAULT 0 NOT NULL,
	"last_forward_error" text,
	"forwarded_at" timestamp with time zone,
	CONSTRAINT "aoe_delivery_status_check" CHECK ("audit_outbox_events"."delivery_status" IN ('PENDING', 'FORWARDED', 'FAILED'))
);
--> statement-breakpoint
CREATE TABLE "claim_check_payloads" (
	"claim_id" uuid PRIMARY KEY NOT NULL,
	"challenge_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"purpose" text DEFAULT 'EMAIL_VERIFICATION' NOT NULL,
	"encrypted_payload" text NOT NULL,
	"consume_count" integer DEFAULT 0 NOT NULL,
	"last_consumed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_verification_challenges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"purpose" text DEFAULT 'EMAIL_VERIFICATION' NOT NULL,
	"email_snapshot" text NOT NULL,
	"email_version" integer NOT NULL,
	"otp_hmac" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "evc_status_check" CHECK ("email_verification_challenges"."status" IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED')),
	CONSTRAINT "evc_attempts_check" CHECK ("email_verification_challenges"."failed_attempts" >= 0 AND "email_verification_challenges"."failed_attempts" <= "email_verification_challenges"."max_attempts")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "claim_check_payloads" ADD CONSTRAINT "claim_check_payloads_challenge_id_email_verification_challenges_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."email_verification_challenges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_check_payloads" ADD CONSTRAINT "claim_check_payloads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_verification_challenges" ADD CONSTRAINT "email_verification_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_aoe_delivery_pending" ON "audit_outbox_events" USING btree ("delivery_status","original_occurred_at");--> statement-breakpoint
CREATE INDEX "idx_ccp_challenge_id" ON "claim_check_payloads" USING btree ("challenge_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_evc_one_pending_per_user" ON "email_verification_challenges" USING btree ("user_id","purpose") WHERE "email_verification_challenges"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "idx_evc_user_issued_at" ON "email_verification_challenges" USING btree ("user_id","purpose","issued_at");

--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'identity_outbox_pub') THEN
    CREATE PUBLICATION "identity_outbox_pub"
      FOR TABLE "public"."outbox_events" WHERE ("aggregate_type" = 'notification')
      WITH (publish = 'insert');
  END IF;
END $$;
