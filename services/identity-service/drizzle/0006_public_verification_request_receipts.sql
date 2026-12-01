CREATE TABLE "email_verification_request_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"encrypted_input" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"available_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "evrr_attempts_check" CHECK ("email_verification_request_receipts"."attempts" BETWEEN 0 AND 4)
);
--> statement-breakpoint
CREATE INDEX "idx_evrr_available_at" ON "email_verification_request_receipts" USING btree ("available_at","id");--> statement-breakpoint
CREATE INDEX "idx_evrr_expires_at" ON "email_verification_request_receipts" USING btree ("expires_at");