CREATE TABLE "payment_gateway_operations" (
	"id" uuid PRIMARY KEY,
	"payment_id" uuid NOT NULL,
	"operation_type" text NOT NULL,
	"refund_id" uuid,
	"idempotency_key" text NOT NULL CONSTRAINT "payment_gateway_op_idempotency_key_unique" UNIQUE,
	"request_fingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"first_attempt_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"claim_owner" text,
	"claim_until" timestamp with time zone,
	"fence_token" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_gateway_op_logical_unique" UNIQUE("payment_id","operation_type"),
	CONSTRAINT "payment_gateway_op_type_valid" CHECK ("operation_type" in ('create_intent', 'cancel_intent', 'create_compensating_refund')),
	CONSTRAINT "payment_gateway_op_status_valid" CHECK ("status" in ('pending', 'in_progress', 'succeeded', 'uncertain', 'failed_terminal', 'review_required')),
	CONSTRAINT "payment_gateway_op_refund_link" CHECK (("operation_type" = 'create_compensating_refund' and "refund_id" is not null) or ("operation_type" <> 'create_compensating_refund' and "refund_id" is null)),
	CONSTRAINT "payment_gateway_op_keys_non_empty" CHECK (length(trim("idempotency_key")) > 0 and length(trim("request_fingerprint")) > 0),
	CONSTRAINT "payment_gateway_op_counts_valid" CHECK ("attempt_count" >= 0 and "fence_token" >= 0),
	CONSTRAINT "payment_gateway_op_first_attempt_consistent" CHECK (("attempt_count" = 0 and "first_attempt_at" is null) or ("attempt_count" > 0 and "first_attempt_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "payment_provider_events" (
	"id" uuid PRIMARY KEY,
	"provider" text NOT NULL,
	"provider_scope" text NOT NULL,
	"provider_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"provider_object_type" text NOT NULL,
	"provider_object_id" text NOT NULL,
	"payment_id" uuid,
	"correlation_payment_id" uuid,
	"correlation_checkout_id" uuid,
	"processing_status" text DEFAULT 'received' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error_code" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "payment_provider_event_identity_unique" UNIQUE("provider","provider_scope","provider_event_id"),
	CONSTRAINT "payment_provider_event_provider_valid" CHECK ("provider" in ('simulated', 'stripe_test')),
	CONSTRAINT "payment_provider_event_object_type_valid" CHECK ("provider_object_type" in ('payment_intent', 'refund', 'other')),
	CONSTRAINT "payment_provider_event_status_valid" CHECK ("processing_status" in ('received', 'processed', 'ignored', 'failed', 'review_required')),
	CONSTRAINT "payment_provider_event_strings_non_empty" CHECK (length(trim("provider_scope")) > 0 and length(trim("provider_event_id")) > 0 and length(trim("event_type")) > 0 and length(trim("provider_object_id")) > 0),
	CONSTRAINT "payment_provider_event_attempt_non_negative" CHECK ("attempt_count" >= 0),
	CONSTRAINT "payment_provider_event_processed_at_consistent" CHECK (("processing_status" in ('processed', 'ignored') and "processed_at" is not null) or ("processing_status" in ('received', 'failed', 'review_required') and "processed_at" is null))
);
--> statement-breakpoint
CREATE TABLE "payment_refunds" (
	"id" uuid PRIMARY KEY,
	"payment_id" uuid NOT NULL CONSTRAINT "payment_refund_payment_unique" UNIQUE,
	"provider" text NOT NULL,
	"provider_scope" text NOT NULL,
	"provider_refund_id" text,
	"amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"compensation_reason" text NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"failure_code" text,
	"succeeded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_refund_payment_pair_key" UNIQUE("id","payment_id"),
	CONSTRAINT "payment_refund_amount_bounds" CHECK ("amount_minor" between 50 and 99999999),
	CONSTRAINT "payment_refund_currency_usd" CHECK ("currency" = 'USD'),
	CONSTRAINT "payment_refund_reason_valid" CHECK ("compensation_reason" in ('checkout_expired', 'checkout_cancelled')),
	CONSTRAINT "payment_refund_status_valid" CHECK ("status" in ('requested', 'processing', 'succeeded', 'failed')),
	CONSTRAINT "payment_refund_provider_id_non_empty" CHECK ("provider_refund_id" is null or length(trim("provider_refund_id")) > 0),
	CONSTRAINT "payment_refund_lifecycle_invariants" CHECK (
      (
        "status" = 'succeeded'
        and "succeeded_at" is not null
        and "provider_refund_id" is not null
        and "failure_code" is null
      )
      or (
        "status" = 'failed'
        and "succeeded_at" is null
      )
      or (
        "status" in ('requested', 'processing')
        and "succeeded_at" is null
        and "failure_code" is null
      ))
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY,
	"checkout_id" uuid NOT NULL CONSTRAINT "payment_checkout_unique" UNIQUE,
	"customer_user_id" text NOT NULL,
	"provider" text NOT NULL,
	"provider_scope" text NOT NULL,
	"provider_payment_id" text,
	"expected_amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"collection_status" text DEFAULT 'provisioning' NOT NULL,
	"application_status" text DEFAULT 'pending' NOT NULL,
	"captured_amount_minor" bigint,
	"captured_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"rejection_reason_code" text,
	"review_required" boolean DEFAULT false NOT NULL,
	"review_reason_code" text,
	"reconciliation_requested_at" timestamp with time zone,
	"next_reconcile_at" timestamp with time zone,
	"reconcile_claim_owner" text,
	"reconcile_claim_until" timestamp with time zone,
	"reconcile_fence_token" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_refund_key" UNIQUE("id","provider","provider_scope","expected_amount_minor","currency"),
	CONSTRAINT "payment_provider_valid" CHECK ("provider" in ('simulated', 'stripe_test')),
	CONSTRAINT "payment_provider_scope_non_empty" CHECK (length(trim("provider_scope")) > 0),
	CONSTRAINT "payment_provider_payment_id_non_empty" CHECK ("provider_payment_id" is null or length(trim("provider_payment_id")) > 0),
	CONSTRAINT "payment_expected_amount_bounds" CHECK ("expected_amount_minor" between 50 and 99999999),
	CONSTRAINT "payment_currency_usd" CHECK ("currency" = 'USD'),
	CONSTRAINT "payment_collection_status_valid" CHECK ("collection_status" in ('provisioning', 'awaiting_payment', 'requires_action', 'processing', 'captured', 'cancelled')),
	CONSTRAINT "payment_application_status_valid" CHECK ("application_status" in ('pending', 'applied', 'rejected')),
	CONSTRAINT "payment_capture_invariants" CHECK (
      (
        "collection_status" = 'captured'
        and "captured_amount_minor" = "expected_amount_minor"
        and "captured_at" is not null
        and "cancelled_at" is null
        and "provider_payment_id" is not null
      )
      or (
        "collection_status" = 'cancelled'
        and "cancelled_at" is not null
        and "captured_at" is null
        and "captured_amount_minor" is null
      )
      or (
        "collection_status" in ('provisioning', 'awaiting_payment', 'requires_action', 'processing')
        and "captured_at" is null
        and "captured_amount_minor" is null
        and "cancelled_at" is null
        and ("collection_status" = 'provisioning' or "provider_payment_id" is not null)
      )),
	CONSTRAINT "payment_application_invariants" CHECK (
      (
        "application_status" = 'pending'
        and "applied_at" is null
        and "rejection_reason_code" is null
      )
      or (
        "application_status" = 'applied'
        and "collection_status" = 'captured'
        and "applied_at" is not null
        and "rejection_reason_code" is null
      )
      or (
        "application_status" = 'rejected'
        and "collection_status" = 'captured'
        and "applied_at" is null
        and "rejection_reason_code" is not null
        and length(trim("rejection_reason_code")) > 0
      )),
	CONSTRAINT "payment_review_invariants" CHECK (
      (
        "review_required" = false
        and "review_reason_code" is null
      )
      or (
        "review_required" = true
        and "review_reason_code" is not null
        and length(trim("review_reason_code")) > 0
      )),
	CONSTRAINT "payment_reconcile_fence_non_negative" CHECK ("reconcile_fence_token" >= 0)
);
--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkout_payment_key" UNIQUE("id","customer_user_id","total_amount_minor","currency");--> statement-breakpoint
CREATE INDEX "payment_gateway_op_due_idx" ON "payment_gateway_operations" ("status","next_attempt_at","id") WHERE "status" in ('pending', 'in_progress', 'uncertain');--> statement-breakpoint
CREATE INDEX "payment_provider_event_pending_idx" ON "payment_provider_events" ("processing_status","next_attempt_at","received_at","id") WHERE "processing_status" in ('received', 'failed');--> statement-breakpoint
CREATE INDEX "payment_provider_event_payment_idx" ON "payment_provider_events" ("payment_id","received_at" DESC NULLS LAST) WHERE "payment_id" is not null;--> statement-breakpoint
CREATE INDEX "payment_provider_event_object_idx" ON "payment_provider_events" ("provider","provider_scope","provider_object_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_refund_provider_id_unique" ON "payment_refunds" ("provider","provider_scope","provider_refund_id") WHERE "provider_refund_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_provider_payment_id_unique" ON "payments" ("provider","provider_scope","provider_payment_id") WHERE "provider_payment_id" is not null;--> statement-breakpoint
CREATE INDEX "payment_created_page" ON "payments" ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "payment_collection_status_page" ON "payments" ("collection_status","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "payment_application_status_page" ON "payments" ("application_status","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "payment_review_required_page" ON "payments" ("review_required","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "payment_reconcile_due_idx" ON "payments" ("next_reconcile_at","id") WHERE "next_reconcile_at" is not null;--> statement-breakpoint
ALTER TABLE "payment_gateway_operations" ADD CONSTRAINT "payment_gateway_operations_payment_id_payments_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "payment_gateway_operations" ADD CONSTRAINT "payment_gateway_op_refund_fk" FOREIGN KEY ("refund_id","payment_id") REFERENCES "payment_refunds"("id","payment_id") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "payment_provider_events" ADD CONSTRAINT "payment_provider_events_payment_id_payments_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refund_payment_fk" FOREIGN KEY ("payment_id","provider","provider_scope","amount_minor","currency") REFERENCES "payments"("id","provider","provider_scope","expected_amount_minor","currency") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_customer_user_id_user_id_fkey" FOREIGN KEY ("customer_user_id") REFERENCES "auth"."user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payment_checkout_fk" FOREIGN KEY ("checkout_id","customer_user_id","expected_amount_minor","currency") REFERENCES "checkouts"("id","customer_user_id","total_amount_minor","currency") ON DELETE RESTRICT ON UPDATE RESTRICT;
--> statement-breakpoint
CREATE FUNCTION prevent_payment_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Payments cannot be deleted' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_payment_delete BEFORE DELETE ON payments FOR EACH ROW EXECUTE FUNCTION prevent_payment_delete();
--> statement-breakpoint
CREATE FUNCTION enforce_payment_immutability_and_transitions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.checkout_id IS DISTINCT FROM OLD.checkout_id
    OR NEW.customer_user_id IS DISTINCT FROM OLD.customer_user_id
    OR NEW.provider IS DISTINCT FROM OLD.provider
    OR NEW.provider_scope IS DISTINCT FROM OLD.provider_scope
    OR NEW.expected_amount_minor IS DISTINCT FROM OLD.expected_amount_minor
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Payment identity and monetary snapshots are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.provider_payment_id IS NOT NULL AND NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id THEN
    RAISE EXCEPTION 'Payment provider_payment_id is immutable once assigned' USING ERRCODE = '23514';
  END IF;

  IF OLD.collection_status <> 'provisioning' AND NEW.collection_status = 'provisioning' THEN
    RAISE EXCEPTION 'Payment collection_status cannot regress to provisioning' USING ERRCODE = '23514';
  END IF;

  IF OLD.collection_status IN ('captured', 'cancelled') AND NEW.collection_status IS DISTINCT FROM OLD.collection_status THEN
    RAISE EXCEPTION 'Terminal payment collection_status % cannot transition to %', OLD.collection_status, NEW.collection_status USING ERRCODE = '23514';
  END IF;

  IF OLD.collection_status = 'captured' AND (NEW.captured_amount_minor IS DISTINCT FROM OLD.captured_amount_minor OR NEW.captured_at IS DISTINCT FROM OLD.captured_at) THEN
    RAISE EXCEPTION 'Captured payment facts are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.collection_status = 'cancelled' AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
    RAISE EXCEPTION 'Cancelled payment facts are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.application_status IN ('applied', 'rejected') AND (
    NEW.application_status IS DISTINCT FROM OLD.application_status
    OR NEW.applied_at IS DISTINCT FROM OLD.applied_at
    OR NEW.rejection_reason_code IS DISTINCT FROM OLD.rejection_reason_code
  ) THEN
    RAISE EXCEPTION 'Terminal payment application_status % cannot change', OLD.application_status USING ERRCODE = '23514';
  END IF;

  IF NEW.reconcile_fence_token < OLD.reconcile_fence_token THEN
    RAISE EXCEPTION 'Payment reconcile_fence_token cannot decrease' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER enforce_payment_immutability_and_transitions BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION enforce_payment_immutability_and_transitions();
--> statement-breakpoint
CREATE FUNCTION prevent_payment_refund_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Payment refunds cannot be deleted' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_payment_refund_delete BEFORE DELETE ON payment_refunds FOR EACH ROW EXECUTE FUNCTION prevent_payment_refund_delete();
--> statement-breakpoint
CREATE FUNCTION enforce_payment_refund_immutability_and_transitions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
    OR NEW.provider IS DISTINCT FROM OLD.provider
    OR NEW.provider_scope IS DISTINCT FROM OLD.provider_scope
    OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.compensation_reason IS DISTINCT FROM OLD.compensation_reason
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Payment refund identity and monetary snapshots are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.provider_refund_id IS NOT NULL AND NEW.provider_refund_id IS DISTINCT FROM OLD.provider_refund_id THEN
    RAISE EXCEPTION 'Payment refund provider_refund_id is immutable once assigned' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'succeeded' AND (NEW.status IS DISTINCT FROM 'succeeded' OR NEW.succeeded_at IS DISTINCT FROM OLD.succeeded_at) THEN
    RAISE EXCEPTION 'Succeeded payment refund is terminal' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER enforce_payment_refund_immutability_and_transitions BEFORE UPDATE ON payment_refunds FOR EACH ROW EXECUTE FUNCTION enforce_payment_refund_immutability_and_transitions();
--> statement-breakpoint
CREATE FUNCTION prevent_payment_gateway_op_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Payment gateway operations cannot be deleted' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_payment_gateway_op_delete BEFORE DELETE ON payment_gateway_operations FOR EACH ROW EXECUTE FUNCTION prevent_payment_gateway_op_delete();
--> statement-breakpoint
CREATE FUNCTION enforce_payment_gateway_op_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
    OR NEW.operation_type IS DISTINCT FROM OLD.operation_type
    OR NEW.refund_id IS DISTINCT FROM OLD.refund_id
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Payment gateway operation identity fields are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.first_attempt_at IS NOT NULL AND NEW.first_attempt_at IS DISTINCT FROM OLD.first_attempt_at THEN
    RAISE EXCEPTION 'Payment gateway operation first_attempt_at is immutable once set' USING ERRCODE = '23514';
  END IF;

  IF NEW.attempt_count < OLD.attempt_count OR NEW.fence_token < OLD.fence_token THEN
    RAISE EXCEPTION 'Payment gateway operation counters cannot decrease' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'succeeded' AND NEW.status IS DISTINCT FROM 'succeeded' THEN
    RAISE EXCEPTION 'Succeeded payment gateway operation cannot regress' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER enforce_payment_gateway_op_immutability BEFORE UPDATE ON payment_gateway_operations FOR EACH ROW EXECUTE FUNCTION enforce_payment_gateway_op_immutability();
--> statement-breakpoint
CREATE FUNCTION prevent_payment_provider_event_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Payment provider events cannot be deleted' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_payment_provider_event_delete BEFORE DELETE ON payment_provider_events FOR EACH ROW EXECUTE FUNCTION prevent_payment_provider_event_delete();
--> statement-breakpoint
CREATE FUNCTION enforce_payment_provider_event_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.provider IS DISTINCT FROM OLD.provider
    OR NEW.provider_scope IS DISTINCT FROM OLD.provider_scope
    OR NEW.provider_event_id IS DISTINCT FROM OLD.provider_event_id
    OR NEW.event_type IS DISTINCT FROM OLD.event_type
    OR NEW.provider_object_type IS DISTINCT FROM OLD.provider_object_type
    OR NEW.provider_object_id IS DISTINCT FROM OLD.provider_object_id
    OR NEW.correlation_payment_id IS DISTINCT FROM OLD.correlation_payment_id
    OR NEW.correlation_checkout_id IS DISTINCT FROM OLD.correlation_checkout_id
    OR NEW.received_at IS DISTINCT FROM OLD.received_at
  THEN
    RAISE EXCEPTION 'Payment provider event identity fields are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.payment_id IS NOT NULL AND NEW.payment_id IS DISTINCT FROM OLD.payment_id THEN
    RAISE EXCEPTION 'Payment provider event payment_id is immutable once linked' USING ERRCODE = '23514';
  END IF;

  IF OLD.processing_status IN ('processed', 'ignored') AND (
    NEW.processing_status IS DISTINCT FROM OLD.processing_status
    OR NEW.processed_at IS DISTINCT FROM OLD.processed_at
  ) THEN
    RAISE EXCEPTION 'Terminal payment provider event status % cannot change', OLD.processing_status USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER enforce_payment_provider_event_immutability BEFORE UPDATE ON payment_provider_events FOR EACH ROW EXECUTE FUNCTION enforce_payment_provider_event_immutability();
