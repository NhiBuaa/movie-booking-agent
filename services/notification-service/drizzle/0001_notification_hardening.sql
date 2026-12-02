CREATE TABLE "kafka_poison_records" (
	"id" uuid PRIMARY KEY NOT NULL,
	"topic" text NOT NULL,
	"partition" integer NOT NULL,
	"offset" text NOT NULL,
	"error_code" text NOT NULL,
	"quarantined_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_operational_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL,
	"alert_type" text NOT NULL,
	"error_code" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
DROP INDEX "idx_eda_intent_attempt";--> statement-breakpoint
ALTER TABLE "notification_operational_alerts" ADD CONSTRAINT "notification_operational_alerts_intent_id_email_dispatch_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."email_dispatch_intents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_kpr_topic_partition_offset" ON "kafka_poison_records" USING btree ("topic","partition","offset");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_noa_intent_type" ON "notification_operational_alerts" USING btree ("intent_id","alert_type");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_eda_intent_attempt_uidx" ON "email_delivery_attempts" USING btree ("intent_id","attempt_number");