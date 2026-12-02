CREATE TABLE IF NOT EXISTS "booking_seat_layouts" (
  "layout_id" varchar(128) PRIMARY KEY,
  "layout_version" integer NOT NULL DEFAULT 1,
  "cinema_id" varchar(128) NOT NULL,
  "cinema_name" varchar(160) NOT NULL,
  "auditorium_id" varchar(128) NOT NULL,
  "auditorium_name" varchar(160) NOT NULL,
  "total_rows" integer NOT NULL,
  "total_cols" integer NOT NULL,
  "total_seats" integer NOT NULL,
  "metadata_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_seat_layouts_pos_chk" CHECK ("layout_version" >= 1 AND "total_seats" >= 1)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_layout_seats" (
  "layout_id" varchar(128) NOT NULL REFERENCES "booking_seat_layouts"("layout_id") ON DELETE RESTRICT,
  "seat_id" varchar(32) NOT NULL,
  "row_label" varchar(16) NOT NULL,
  "col_number" integer NOT NULL,
  "seat_type" varchar(24) NOT NULL,
  "pair_id" varchar(64),
  "is_maintenance" boolean NOT NULL DEFAULT false,
  CONSTRAINT "booking_layout_seats_pk" PRIMARY KEY ("layout_id", "seat_id"),
  CONSTRAINT "booking_layout_seats_type_chk" CHECK ("seat_type" IN ('standard', 'vip', 'sweetbox')),
  CONSTRAINT "booking_layout_seats_col_chk" CHECK ("col_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_sweetbox_pairs" (
  "layout_id" varchar(128) NOT NULL,
  "pair_id" varchar(64) NOT NULL,
  "first_seat_id" varchar(32) NOT NULL,
  "second_seat_id" varchar(32) NOT NULL,
  CONSTRAINT "booking_sweetbox_pairs_pk" PRIMARY KEY ("layout_id", "pair_id"),
  CONSTRAINT "booking_sweetbox_pairs_distinct_chk" CHECK ("first_seat_id" <> "second_seat_id"),
  CONSTRAINT "booking_sweetbox_first_seat_fk" FOREIGN KEY ("layout_id", "first_seat_id")
    REFERENCES "booking_layout_seats"("layout_id", "seat_id") ON DELETE RESTRICT,
  CONSTRAINT "booking_sweetbox_second_seat_fk" FOREIGN KEY ("layout_id", "second_seat_id")
    REFERENCES "booking_layout_seats"("layout_id", "seat_id") ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_sweetbox_first_seat_uidx"
  ON "booking_sweetbox_pairs" ("layout_id", "first_seat_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_sweetbox_second_seat_uidx"
  ON "booking_sweetbox_pairs" ("layout_id", "second_seat_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_showtimes" (
  "showtime_id" varchar(128) PRIMARY KEY,
  "layout_id" varchar(128) NOT NULL REFERENCES "booking_seat_layouts"("layout_id") ON DELETE RESTRICT,
  "layout_version" integer NOT NULL,
  "cinema_id" varchar(128) NOT NULL,
  "auditorium_id" varchar(128) NOT NULL,
  "starts_at_utc" timestamptz NOT NULL,
  "sale_cutoff_at_utc" timestamptz NOT NULL,
  "sale_status" varchar(24) NOT NULL DEFAULT 'ACTIVE',
  "pricing_version" varchar(64) NOT NULL,
  "combo_menu_version" varchar(64) NOT NULL,
  "admission_policy_version" integer NOT NULL DEFAULT 1,
  "admission_age_rating" varchar(32) NOT NULL,
  "admission_child_curfew_notice" text NOT NULL,
  "admission_id_requirement_notice" text NOT NULL,
  "source_updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_showtimes_status_chk" CHECK ("sale_status" IN ('ACTIVE', 'SUSPENDED', 'CANCELLED')),
  CONSTRAINT "booking_showtimes_cutoff_chk" CHECK ("sale_cutoff_at_utc" <= "starts_at_utc"),
  CONSTRAINT "booking_showtimes_versions_chk" CHECK ("layout_version" >= 1 AND "admission_policy_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_ticket_pricing_rules" (
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "pricing_version" varchar(64) NOT NULL,
  "seat_type" varchar(24) NOT NULL,
  "price_vnd" bigint NOT NULL,
  CONSTRAINT "booking_ticket_pricing_rules_pk" PRIMARY KEY ("showtime_id", "pricing_version", "seat_type"),
  CONSTRAINT "booking_ticket_pricing_seat_type_chk" CHECK ("seat_type" IN ('standard', 'vip', 'sweetbox')),
  CONSTRAINT "booking_ticket_pricing_nonneg_chk" CHECK ("price_vnd" >= 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_discount_campaigns" (
  "campaign_id" varchar(128) PRIMARY KEY,
  "pricing_version" varchar(64) NOT NULL,
  "target_kind" varchar(24) NOT NULL,
  "seat_type_filter" varchar(24),
  "discount_kind" varchar(24) NOT NULL,
  "discount_value" bigint NOT NULL,
  "max_discount_vnd" bigint,
  "stackable_with_voucher" boolean NOT NULL DEFAULT true,
  "is_active" boolean NOT NULL DEFAULT true,
  CONSTRAINT "booking_discount_target_chk" CHECK ("target_kind" IN ('TICKET', 'COMBO', 'ALL')),
  CONSTRAINT "booking_discount_kind_chk" CHECK ("discount_kind" IN ('FIXED', 'PERCENT')),
  CONSTRAINT "booking_discount_nonneg_chk" CHECK ("discount_value" >= 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_combos" (
  "combo_id" varchar(128) PRIMARY KEY,
  "name" varchar(160) NOT NULL,
  "description" text NOT NULL,
  "components_json" jsonb NOT NULL,
  "unit_price_vnd" bigint NOT NULL,
  "fulfillment_method" varchar(120) NOT NULL,
  "is_chain_active" boolean NOT NULL DEFAULT true,
  "menu_version" varchar(64) NOT NULL,
  CONSTRAINT "booking_combos_price_nonneg_chk" CHECK ("unit_price_vnd" >= 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_cinema_combos" (
  "cinema_id" varchar(128) NOT NULL,
  "combo_id" varchar(128) NOT NULL REFERENCES "booking_combos"("combo_id") ON DELETE RESTRICT,
  "is_available" boolean NOT NULL DEFAULT true,
  "menu_version" varchar(64) NOT NULL,
  CONSTRAINT "booking_cinema_combos_pk" PRIMARY KEY ("cinema_id", "combo_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_cinema_shifts" (
  "shift_id" varchar(128) PRIMARY KEY,
  "cinema_id" varchar(128) NOT NULL,
  "business_date" date NOT NULL,
  "timezone" varchar(64) NOT NULL,
  "opens_at_utc" timestamptz NOT NULL,
  "closes_at_utc" timestamptz NOT NULL,
  CONSTRAINT "booking_cinema_shifts_window_chk" CHECK ("closes_at_utc" > "opens_at_utc")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_seat_holds" (
  "hold_id" varchar(128) PRIMARY KEY,
  "subject_user_id" uuid NOT NULL,
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "seat_count" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expires_at" timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '300 seconds'),
  "status" varchar(24) NOT NULL DEFAULT 'ACTIVE',
  "released_at" timestamptz,
  CONSTRAINT "booking_seat_holds_count_chk" CHECK ("seat_count" BETWEEN 1 AND 6),
  CONSTRAINT "booking_seat_holds_status_chk" CHECK ("status" IN ('ACTIVE', 'RELEASED', 'CONVERTED', 'EXPIRED')),
  CONSTRAINT "booking_seat_holds_ttl_chk" CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '301 seconds')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_seat_holds_one_active_per_subject_uidx"
  ON "booking_seat_holds" ("subject_user_id")
  WHERE "status" = 'ACTIVE';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_seat_holds_showtime_status_idx"
  ON "booking_seat_holds" ("showtime_id", "status", "expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_seat_hold_items" (
  "hold_id" varchar(128) NOT NULL REFERENCES "booking_seat_holds"("hold_id") ON DELETE RESTRICT,
  "seat_id" varchar(32) NOT NULL,
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  CONSTRAINT "booking_seat_hold_items_pk" PRIMARY KEY ("hold_id", "seat_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_showtime_seat_allocations" (
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "seat_id" varchar(32) NOT NULL,
  "allocation_type" varchar(16) NOT NULL,
  "hold_id" varchar(128) REFERENCES "booking_seat_holds"("hold_id") ON DELETE RESTRICT,
  "ticket_id" varchar(128),
  "expires_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_showtime_seat_allocations_pk" PRIMARY KEY ("showtime_id", "seat_id"),
  CONSTRAINT "booking_seat_alloc_type_chk" CHECK ("allocation_type" IN ('HOLD', 'TICKET')),
  CONSTRAINT "booking_seat_alloc_variant_chk" CHECK (
    ("allocation_type" = 'HOLD' AND "hold_id" IS NOT NULL AND "expires_at" IS NOT NULL AND "ticket_id" IS NULL)
    OR ("allocation_type" = 'TICKET' AND "ticket_id" IS NOT NULL AND "hold_id" IS NULL)
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_seat_alloc_hold_idx"
  ON "booking_showtime_seat_allocations" ("hold_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_quotes" (
  "quote_id" varchar(128) PRIMARY KEY,
  "quote_version" integer NOT NULL DEFAULT 1,
  "kind" varchar(16) NOT NULL,
  "subject_user_id" uuid NOT NULL,
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "order_id" varchar(128),
  "hold_id" varchar(128),
  "base_revision" integer,
  "seat_ids_json" jsonb NOT NULL,
  "combo_selections_json" jsonb NOT NULL,
  "voucher_code_hash" varchar(128),
  "voucher_id" varchar(128),
  "canonical_digest" varchar(128) NOT NULL,
  "pricing_version" varchar(64) NOT NULL,
  "combo_menu_version" varchar(64) NOT NULL,
  "admission_policy_version" integer NOT NULL,
  "admission_policy_snapshot_json" jsonb NOT NULL,
  "lines_json" jsonb NOT NULL,
  "better_without_voucher_json" jsonb,
  "total_base_vnd" bigint NOT NULL,
  "total_auto_discount_vnd" bigint NOT NULL,
  "total_voucher_discount_vnd" bigint NOT NULL,
  "total_payable_vnd" bigint NOT NULL,
  "status" varchar(16) NOT NULL DEFAULT 'ACTIVE',
  "consumed_by_operation_id" uuid,
  "consumed_order_id" varchar(128),
  "consumed_revision" integer,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_quotes_kind_chk" CHECK ("kind" IN ('CREATE', 'REVISE')),
  CONSTRAINT "booking_quotes_status_chk" CHECK ("status" IN ('ACTIVE', 'CONSUMED', 'EXPIRED')),
  CONSTRAINT "booking_quotes_math_chk" CHECK (
    "total_base_vnd" >= 0 AND "total_auto_discount_vnd" >= 0 AND "total_voucher_discount_vnd" >= 0
    AND "total_payable_vnd" >= 0
    AND "total_base_vnd" - "total_auto_discount_vnd" - "total_voucher_discount_vnd" = "total_payable_vnd"
  ),
  CONSTRAINT "booking_quotes_ttl_chk" CHECK ("expires_at" <= "created_at" + interval '601 seconds')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_quotes_subject_status_idx"
  ON "booking_quotes" ("subject_user_id", "status", "expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_orders" (
  "order_id" varchar(128) PRIMARY KEY,
  "subject_user_id" uuid NOT NULL,
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "hold_id" varchar(128) NOT NULL UNIQUE REFERENCES "booking_seat_holds"("hold_id") ON DELETE RESTRICT,
  "current_revision" integer NOT NULL DEFAULT 1,
  "purchase_generation" integer NOT NULL DEFAULT 1,
  "order_status" varchar(32) NOT NULL DEFAULT 'OPEN',
  "confirmed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_orders_status_chk" CHECK ("order_status" IN ('OPEN', 'PURCHASE_IN_PROGRESS', 'CONFIRMED', 'RELEASED', 'EXPIRED')),
  CONSTRAINT "booking_orders_counters_chk" CHECK ("current_revision" >= 1 AND "purchase_generation" >= 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_orders_subject_idx"
  ON "booking_orders" ("subject_user_id", "order_status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_revisions" (
  "revision_id" varchar(128) PRIMARY KEY,
  "order_id" varchar(128) NOT NULL REFERENCES "booking_orders"("order_id") ON DELETE RESTRICT,
  "revision" integer NOT NULL,
  "quote_id" varchar(128) NOT NULL REFERENCES "booking_quotes"("quote_id") ON DELETE RESTRICT,
  "canonical_digest" varchar(128) NOT NULL,
  "total_base_vnd" bigint NOT NULL,
  "total_discount_vnd" bigint NOT NULL,
  "total_payable_vnd" bigint NOT NULL,
  "branch" varchar(16) NOT NULL,
  "admission_policy_version" integer NOT NULL,
  "admission_policy_snapshot_json" jsonb NOT NULL,
  "confirmed_admission_group_ack" boolean NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_order_rev_branch_chk" CHECK ("branch" IN ('POSITIVE', 'ZERO')),
  CONSTRAINT "booking_order_rev_ack_chk" CHECK ("confirmed_admission_group_ack" = true),
  CONSTRAINT "booking_order_rev_math_chk" CHECK (
    "total_base_vnd" >= 0 AND "total_discount_vnd" >= 0 AND "total_payable_vnd" >= 0
    AND "total_base_vnd" - "total_discount_vnd" = "total_payable_vnd"
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_order_revisions_order_rev_uidx"
  ON "booking_order_revisions" ("order_id", "revision");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_priced_lines" (
  "line_pk" varchar(160) PRIMARY KEY,
  "order_id" varchar(128) NOT NULL,
  "revision" integer NOT NULL,
  "line_id" varchar(128) NOT NULL,
  "line_kind" varchar(16) NOT NULL,
  "ref_id" varchar(128) NOT NULL,
  "label" varchar(160) NOT NULL,
  "unit_kind" varchar(24),
  "quantity" integer NOT NULL,
  "sort_order" integer NOT NULL,
  "base_amount_vnd" bigint NOT NULL,
  "auto_discount_vnd" bigint NOT NULL,
  "auto_discount_campaign_id" varchar(128),
  "voucher_discount_vnd" bigint NOT NULL,
  "final_amount_vnd" bigint NOT NULL,
  CONSTRAINT "booking_priced_lines_rev_fk" FOREIGN KEY ("order_id", "revision")
    REFERENCES "booking_order_revisions"("order_id", "revision") ON DELETE RESTRICT,
  CONSTRAINT "booking_priced_lines_kind_chk" CHECK ("line_kind" IN ('TICKET', 'COMBO')),
  CONSTRAINT "booking_priced_lines_math_chk" CHECK (
    "quantity" >= 1 AND "base_amount_vnd" >= 0 AND "auto_discount_vnd" >= 0
    AND "voucher_discount_vnd" >= 0 AND "final_amount_vnd" >= 0
    AND "base_amount_vnd" - "auto_discount_vnd" - "voucher_discount_vnd" = "final_amount_vnd"
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_priced_lines_order_rev_line_uidx"
  ON "booking_order_priced_lines" ("order_id", "revision", "line_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_line_seats" (
  "line_pk" varchar(160) NOT NULL REFERENCES "booking_order_priced_lines"("line_pk") ON DELETE RESTRICT,
  "seat_id" varchar(32) NOT NULL,
  "seat_position" integer NOT NULL,
  CONSTRAINT "booking_order_line_seats_pk" PRIMARY KEY ("line_pk", "seat_id"),
  CONSTRAINT "booking_order_line_seats_pos_chk" CHECK ("seat_position" >= 1)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_discounts" (
  "discount_pk" varchar(160) PRIMARY KEY,
  "order_id" varchar(128) NOT NULL,
  "revision" integer NOT NULL,
  "line_id" varchar(128) NOT NULL,
  "source_kind" varchar(24) NOT NULL,
  "source_id" varchar(128) NOT NULL,
  "amount_vnd" bigint NOT NULL,
  CONSTRAINT "booking_order_discounts_rev_fk" FOREIGN KEY ("order_id", "revision")
    REFERENCES "booking_order_revisions"("order_id", "revision") ON DELETE RESTRICT,
  CONSTRAINT "booking_order_discounts_source_chk" CHECK ("source_kind" IN ('AUTO_CAMPAIGN', 'VOUCHER')),
  CONSTRAINT "booking_order_discounts_nonneg_chk" CHECK ("amount_vnd" >= 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_vouchers" (
  "voucher_id" varchar(128) PRIMARY KEY,
  "code" varchar(64) NOT NULL UNIQUE,
  "owner_user_id" uuid,
  "is_personal" boolean NOT NULL DEFAULT false,
  "is_points_exchange" boolean NOT NULL DEFAULT false,
  "discount_kind" varchar(16) NOT NULL,
  "discount_value" bigint NOT NULL,
  "max_discount_vnd" bigint,
  "min_spend_after_auto_vnd" bigint NOT NULL DEFAULT 0,
  "total_quota" integer NOT NULL,
  "used_count" integer NOT NULL DEFAULT 0,
  "reserved_count" integer NOT NULL DEFAULT 0,
  "status" varchar(24) NOT NULL DEFAULT 'ACTIVE',
  "condition_version" integer NOT NULL DEFAULT 1,
  "valid_from_utc" timestamptz NOT NULL,
  "valid_until_utc" timestamptz NOT NULL,
  CONSTRAINT "booking_vouchers_personal_owner_chk" CHECK (("is_personal" = false) OR ("owner_user_id" IS NOT NULL)),
  CONSTRAINT "booking_vouchers_kind_chk" CHECK ("discount_kind" IN ('FIXED', 'PERCENT')),
  CONSTRAINT "booking_vouchers_status_chk" CHECK ("status" IN ('ACTIVE', 'REVOKED', 'EXHAUSTED', 'EXPIRED')),
  CONSTRAINT "booking_vouchers_quota_chk" CHECK ("total_quota" >= 1 AND "used_count" >= 0 AND "reserved_count" >= 0 AND ("used_count" + "reserved_count") <= "total_quota")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_voucher_reservations" (
  "reservation_id" varchar(128) PRIMARY KEY,
  "voucher_id" varchar(128) NOT NULL REFERENCES "booking_vouchers"("voucher_id") ON DELETE RESTRICT,
  "order_id" varchar(128) NOT NULL REFERENCES "booking_orders"("order_id") ON DELETE RESTRICT,
  "revision" integer NOT NULL,
  "subject_user_id" uuid NOT NULL,
  "status" varchar(24) NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "handed_off_purchase_op_id" varchar(128),
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_voucher_res_status_chk" CHECK ("status" IN ('RESERVED', 'HANDED_OFF', 'CONSUMED', 'RELEASED', 'EXPIRED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_voucher_res_one_current_per_order_uidx"
  ON "booking_order_voucher_reservations" ("order_id")
  WHERE "status" IN ('RESERVED', 'HANDED_OFF', 'CONSUMED');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_voucher_res_voucher_idx"
  ON "booking_order_voucher_reservations" ("voucher_id", "status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_purchase_operations" (
  "purchase_op_id" varchar(128) PRIMARY KEY,
  "order_id" varchar(128) NOT NULL REFERENCES "booking_orders"("order_id") ON DELETE RESTRICT,
  "revision" integer NOT NULL,
  "generation" integer NOT NULL,
  "payable_vnd" bigint NOT NULL,
  "branch" varchar(16) NOT NULL,
  "payment_method" varchar(32),
  "partner_txn_id" varchar(128),
  "status" varchar(24) NOT NULL,
  "result_payload_json" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_purchase_ops_branch_chk" CHECK ("branch" IN ('POSITIVE', 'ZERO')),
  CONSTRAINT "booking_purchase_ops_status_chk" CHECK ("status" IN ('PROCESSING', 'AMBIGUOUS', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  CONSTRAINT "booking_purchase_ops_gen_chk" CHECK ("generation" >= 1 AND "payable_vnd" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_purchase_ops_order_gen_uidx"
  ON "booking_order_purchase_operations" ("order_id", "generation");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_purchase_ops_one_inflight_uidx"
  ON "booking_order_purchase_operations" ("order_id")
  WHERE "status" IN ('PROCESSING', 'AMBIGUOUS');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_idempotency_records" (
  "subject_user_id" uuid NOT NULL,
  "operation_type" varchar(32) NOT NULL,
  "operation_id" uuid NOT NULL,
  "request_hash" varchar(128) NOT NULL,
  "confirmation_id" uuid,
  "status" varchar(16) NOT NULL DEFAULT 'PROCESSING',
  "owner_instance_id" varchar(128) NOT NULL,
  "fence_token" bigint NOT NULL DEFAULT 1,
  "attempt_count" integer NOT NULL DEFAULT 1,
  "locked_until" timestamptz NOT NULL,
  "issued_at" timestamptz NOT NULL,
  "admission_until" timestamptz NOT NULL,
  "terminal_at" timestamptz,
  "cleanup_after" timestamptz,
  "http_status" integer,
  "order_id" varchar(128),
  "hold_id" varchar(128),
  "order_revision" integer,
  "error_code" varchar(64),
  "outcome_json" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_idempotency_records_pk" PRIMARY KEY ("subject_user_id", "operation_type", "operation_id"),
  CONSTRAINT "booking_idemp_op_type_chk" CHECK ("operation_type" IN ('CREATE_ORDER', 'REVISE_ORDER', 'RELEASE_ORDER')),
  CONSTRAINT "booking_idemp_status_chk" CHECK ("status" IN ('PROCESSING', 'COMMITTED', 'FAILED')),
  CONSTRAINT "booking_idemp_cleanup_chk" CHECK (
    ("status" = 'PROCESSING' AND "terminal_at" IS NULL AND "cleanup_after" IS NULL)
    OR ("status" IN ('COMMITTED', 'FAILED') AND "terminal_at" IS NOT NULL AND "cleanup_after" IS NOT NULL AND "cleanup_after" >= "admission_until" AND "cleanup_after" >= "terminal_at" + interval '24 hours')
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_idemp_cleanup_idx"
  ON "booking_idempotency_records" ("status", "cleanup_after");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_confirmation_bindings" (
  "subject_user_id" uuid NOT NULL,
  "confirmation_id" uuid NOT NULL,
  "operation_type" varchar(32) NOT NULL,
  "operation_id" uuid NOT NULL,
  "quote_id" varchar(128) NOT NULL,
  "quote_version" integer NOT NULL,
  "canonical_digest" varchar(128) NOT NULL,
  "issued_at" timestamptz NOT NULL,
  "retain_until" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_confirmation_bindings_pk" PRIMARY KEY ("subject_user_id", "confirmation_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_confirm_retain_idx"
  ON "booking_confirmation_bindings" ("retain_until");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_audit_events" (
  "event_id" uuid PRIMARY KEY,
  "occurred_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "recorded_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "retain_until" timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 days'),
  "service_name" varchar(64) NOT NULL,
  "environment" varchar(32) NOT NULL,
  "subject_user_id" uuid,
  "is_authenticated" boolean NOT NULL,
  "entitlement_scope" varchar(64),
  "action_code" varchar(64) NOT NULL,
  "target_ref" varchar(256),
  "decision_outcome" varchar(32) NOT NULL,
  "reason_code" varchar(64) NOT NULL,
  "request_ref" varchar(128),
  "operation_id" uuid,
  "attempt_number" integer NOT NULL DEFAULT 1,
  "delivery_status" varchar(32) NOT NULL DEFAULT 'PENDING',
  "delivery_attempts" integer NOT NULL DEFAULT 0,
  "last_delivery_error_code" varchar(64),
  "delivered_at" timestamptz,
  CONSTRAINT "booking_audit_outcome_chk" CHECK ("decision_outcome" IN ('ALLOWED', 'DENIED', 'FAILED')),
  CONSTRAINT "booking_audit_delivery_chk" CHECK ("delivery_status" IN ('PENDING', 'DELIVERED', 'RETRYING')),
  CONSTRAINT "booking_audit_retain_chk" CHECK ("retain_until" <= "occurred_at" + interval '30 days')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_audit_delivery_idx"
  ON "booking_audit_events" ("delivery_status", "occurred_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_audit_retain_idx"
  ON "booking_audit_events" ("retain_until");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_outbox_events" (
  "event_id" uuid PRIMARY KEY,
  "aggregate_type" varchar(64) NOT NULL,
  "aggregate_id" varchar(128) NOT NULL,
  "event_type" varchar(128) NOT NULL,
  "payload_json" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "published_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_outbox_unpublished_idx"
  ON "booking_outbox_events" ("published_at", "created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_diagnostics_events" (
  "diag_id" uuid PRIMARY KEY,
  "occurred_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "retain_until" timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '7 days'),
  "service_name" varchar(64) NOT NULL,
  "environment" varchar(32) NOT NULL,
  "component" varchar(64) NOT NULL,
  "event_name" varchar(128) NOT NULL,
  "severity" varchar(16) NOT NULL,
  "correlation_ref" varchar(128),
  "metadata_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT "booking_diag_severity_chk" CHECK ("severity" IN ('INFO', 'WARN', 'ERROR')),
  CONSTRAINT "booking_diag_retain_chk" CHECK ("retain_until" <= "occurred_at" + interval '7 days')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_diag_retain_idx"
  ON "booking_diagnostics_events" ("retain_until");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION booking_guard_immutable_hold_window() RETURNS trigger AS $$
BEGIN
  IF NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'booking_seat_holds created_at/expires_at are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS booking_seat_holds_immutable_window_trg ON "booking_seat_holds";
--> statement-breakpoint
CREATE TRIGGER booking_seat_holds_immutable_window_trg
  BEFORE UPDATE ON "booking_seat_holds"
  FOR EACH ROW EXECUTE FUNCTION booking_guard_immutable_hold_window();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION booking_guard_showtime_layout_immutable() RETURNS trigger AS $$
BEGIN
  IF (NEW.layout_id IS DISTINCT FROM OLD.layout_id OR NEW.layout_version IS DISTINCT FROM OLD.layout_version) THEN
    IF EXISTS (
      SELECT 1 FROM booking_seat_holds h
      WHERE h.showtime_id = OLD.showtime_id
        AND h.status = 'ACTIVE'
        AND h.expires_at > clock_timestamp()
    ) OR EXISTS (
      SELECT 1 FROM booking_showtime_seat_allocations a
      WHERE a.showtime_id = OLD.showtime_id
        AND a.allocation_type = 'TICKET'
    ) THEN
      RAISE EXCEPTION 'Showtime layout version is immutable while active holds or tickets exist';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS booking_showtimes_layout_immutable_trg ON "booking_showtimes";
--> statement-breakpoint
CREATE TRIGGER booking_showtimes_layout_immutable_trg
  BEFORE UPDATE ON "booking_showtimes"
  FOR EACH ROW EXECUTE FUNCTION booking_guard_showtime_layout_immutable();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION booking_guard_ticket_allocation_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD.allocation_type = 'TICKET' THEN
    IF TG_OP = 'DELETE' OR NEW.allocation_type IS DISTINCT FROM 'TICKET' OR NEW.ticket_id IS DISTINCT FROM OLD.ticket_id THEN
      RAISE EXCEPTION 'Ticket seat allocation is immutable against hold overwrite';
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS booking_allocations_protect_ticket_trg ON "booking_showtime_seat_allocations";
--> statement-breakpoint
CREATE TRIGGER booking_allocations_protect_ticket_trg
  BEFORE UPDATE OR DELETE ON "booking_showtime_seat_allocations"
  FOR EACH ROW EXECUTE FUNCTION booking_guard_ticket_allocation_immutable();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION booking_guard_idempotency_lifecycle() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('COMMITTED', 'FAILED') THEN
      IF NEW.status IS DISTINCT FROM OLD.status
         OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
         OR NEW.order_id IS DISTINCT FROM OLD.order_id
         OR NEW.hold_id IS DISTINCT FROM OLD.hold_id
         OR NEW.order_revision IS DISTINCT FROM OLD.order_revision
         OR NEW.error_code IS DISTINCT FROM OLD.error_code
         OR NEW.outcome_json IS DISTINCT FROM OLD.outcome_json
         OR NEW.terminal_at IS DISTINCT FROM OLD.terminal_at
         OR NEW.cleanup_after IS DISTINCT FROM OLD.cleanup_after THEN
        RAISE EXCEPTION 'Terminal idempotency outcome is immutable';
      END IF;
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.status = 'PROCESSING' OR OLD.cleanup_after IS NULL OR OLD.cleanup_after > clock_timestamp() THEN
      RAISE EXCEPTION 'Cannot cleanup PROCESSING or unexpired idempotency record';
    END IF;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS booking_idempotency_lifecycle_trg ON "booking_idempotency_records";
--> statement-breakpoint
CREATE TRIGGER booking_idempotency_lifecycle_trg
  BEFORE UPDATE OR DELETE ON "booking_idempotency_records"
  FOR EACH ROW EXECUTE FUNCTION booking_guard_idempotency_lifecycle();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION booking_guard_sweetbox_pair_seats() RETURNS trigger AS $$
DECLARE
  first_type varchar(24);
  second_type varchar(24);
BEGIN
  SELECT seat_type INTO first_type FROM booking_layout_seats WHERE layout_id = NEW.layout_id AND seat_id = NEW.first_seat_id;
  SELECT seat_type INTO second_type FROM booking_layout_seats WHERE layout_id = NEW.layout_id AND seat_id = NEW.second_seat_id;
  IF first_type IS DISTINCT FROM 'sweetbox' OR second_type IS DISTINCT FROM 'sweetbox' THEN
    RAISE EXCEPTION 'Sweetbox pair must reference two sweetbox seats in the same layout';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS booking_sweetbox_pairs_type_trg ON "booking_sweetbox_pairs";
--> statement-breakpoint
CREATE TRIGGER booking_sweetbox_pairs_type_trg
  BEFORE INSERT OR UPDATE ON "booking_sweetbox_pairs"
  FOR EACH ROW EXECUTE FUNCTION booking_guard_sweetbox_pair_seats();
