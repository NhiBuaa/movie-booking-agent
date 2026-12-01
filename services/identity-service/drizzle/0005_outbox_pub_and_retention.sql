CREATE INDEX "idx_aoe_retention_expires_at" ON "audit_outbox_events" USING btree ("retention_expires_at");--> statement-breakpoint
CREATE INDEX "idx_ccp_expires_at" ON "claim_check_payloads" USING btree ("expires_at");--> statement-breakpoint
DO $$
DECLARE
  v_pub_exists boolean;
  v_pubinsert boolean;
  v_pubupdate boolean;
  v_pubdelete boolean;
  v_pubtruncate boolean;
  v_rowfilter text;
BEGIN
  SELECT EXISTS(SELECT 1 FROM pg_publication WHERE pubname = 'identity_outbox_pub') INTO v_pub_exists;
  IF NOT v_pub_exists THEN
    CREATE PUBLICATION "identity_outbox_pub"
      FOR TABLE "public"."outbox_events" WHERE ("aggregate_type" = 'notification')
      WITH (publish = 'insert');
  ELSE
    ALTER PUBLICATION "identity_outbox_pub" SET (publish = 'insert');
    ALTER PUBLICATION "identity_outbox_pub" SET TABLE "public"."outbox_events" WHERE ("aggregate_type" = 'notification');
  END IF;

  SELECT p.pubinsert, p.pubupdate, p.pubdelete, p.pubtruncate, pt.rowfilter
    INTO v_pubinsert, v_pubupdate, v_pubdelete, v_pubtruncate, v_rowfilter
    FROM pg_publication p
    LEFT JOIN pg_publication_tables pt
      ON pt.pubname = p.pubname
     AND pt.schemaname = 'public'
     AND pt.tablename = 'outbox_events'
   WHERE p.pubname = 'identity_outbox_pub';

  IF NOT COALESCE(v_pubinsert, false)
     OR COALESCE(v_pubupdate, true)
     OR COALESCE(v_pubdelete, true)
     OR COALESCE(v_pubtruncate, true)
     OR COALESCE(v_rowfilter, '') NOT LIKE '%notification%' THEN
    RAISE EXCEPTION 'Publication identity_outbox_pub failed verification: insert=%, update=%, delete=%, truncate=%, filter=%',
      v_pubinsert, v_pubupdate, v_pubdelete, v_pubtruncate, v_rowfilter;
  END IF;
END $$;
