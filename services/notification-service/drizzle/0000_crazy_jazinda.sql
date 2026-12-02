CREATE TABLE "email_delivery_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text NOT NULL,
	"provider_message_id" text,
	"provider_status_code" integer,
	"error_code" text,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_dispatch_intents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"claim_id" uuid NOT NULL,
	"source_event_id" text NOT NULL,
	"purpose" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"next_retry_at" timestamp with time zone DEFAULT now() NOT NULL,
	"provider_message_id" text,
	"last_error_code" text,
	"operational_alert_emitted_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox_consumer_dedupes" (
	"event_id" text PRIMARY KEY NOT NULL,
	"topic" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_webhook_events" (
	"provider_event_id" text PRIMARY KEY NOT NULL,
	"event_type" text NOT NULL,
	"provider_message_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_delivery_attempts" ADD CONSTRAINT "email_delivery_attempts_intent_id_email_dispatch_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."email_dispatch_intents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_eda_intent_attempt" ON "email_delivery_attempts" USING btree ("intent_id","attempt_number");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_edi_claim_id" ON "email_dispatch_intents" USING btree ("claim_id");--> statement-breakpoint
CREATE INDEX "idx_edi_due_dispatch" ON "email_dispatch_intents" USING btree ("status","next_retry_at");--> statement-breakpoint
CREATE INDEX "idx_edi_provider_msg_id" ON "email_dispatch_intents" USING btree ("provider_message_id");--> statement-breakpoint
CREATE INDEX "idx_nwe_provider_msg_id" ON "notification_webhook_events" USING btree ("provider_message_id");