ALTER TABLE "notification_operational_alerts" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_operational_alerts" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "notification_operational_alerts" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_webhook_events" ADD COLUMN "receipt_order" bigint;--> statement-breakpoint
WITH ordered AS (
  SELECT "provider_event_id", row_number() OVER (ORDER BY "received_at", "provider_event_id") AS "ordinal"
  FROM "notification_webhook_events"
)
UPDATE "notification_webhook_events" event
SET "receipt_order" = ordered."ordinal"
FROM ordered
WHERE event."provider_event_id" = ordered."provider_event_id";--> statement-breakpoint
ALTER TABLE "notification_webhook_events" ALTER COLUMN "receipt_order" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_webhook_events" ALTER COLUMN "receipt_order" ADD GENERATED ALWAYS AS IDENTITY (sequence name "notification_webhook_events_receipt_order_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
SELECT setval('notification_webhook_events_receipt_order_seq', COALESCE(max("receipt_order"), 0) + 1, false)
FROM "notification_webhook_events";
