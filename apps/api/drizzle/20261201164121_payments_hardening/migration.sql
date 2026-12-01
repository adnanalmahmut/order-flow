ALTER TABLE "payment_provider_events" ADD COLUMN "charge_refund_id" text;--> statement-breakpoint
ALTER TABLE "payment_provider_events" ADD COLUMN "charge_refund_amount_minor" bigint;--> statement-breakpoint
ALTER TABLE "payment_provider_events" ADD COLUMN "charge_refund_currency" text;--> statement-breakpoint
ALTER TABLE "payment_provider_events" ADD COLUMN "event_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_provider_events" ADD COLUMN "event_fence_token" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "verification_status" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "verification_reason" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "verification_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "verification_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "verification_completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "observed_collection_status" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "observed_refund_status" text;--> statement-breakpoint
CREATE INDEX "payment_verification_due_idx" ON "payments" ("verification_due_at","id") WHERE "verification_due_at" is not null;
--> statement-breakpoint
-- Requeue historical administrative requests for read-only verification.
UPDATE payments
SET verification_status = 'queued', verification_due_at = reconciliation_requested_at
WHERE reconciliation_requested_at IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_payment_immutability_and_transitions() RETURNS trigger LANGUAGE plpgsql AS $$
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

  IF OLD.collection_status IN ('captured', 'cancelled') AND NEW.collection_status IS DISTINCT FROM OLD.collection_status
    AND NOT (OLD.collection_status = 'cancelled' AND NEW.provider_payment_id IS NOT NULL
      AND (OLD.provider_payment_id IS NULL OR
        (NEW.collection_status = 'captured' AND NEW.review_required AND NEW.application_status = 'pending'))) THEN
    RAISE EXCEPTION 'Terminal payment collection_status % cannot transition to %', OLD.collection_status, NEW.collection_status USING ERRCODE = '23514';
  END IF;

  IF OLD.collection_status = 'captured' AND (NEW.captured_amount_minor IS DISTINCT FROM OLD.captured_amount_minor OR NEW.captured_at IS DISTINCT FROM OLD.captured_at) THEN
    RAISE EXCEPTION 'Captured payment facts are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.collection_status = 'cancelled' AND NEW.collection_status = 'cancelled' AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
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
CREATE OR REPLACE FUNCTION enforce_payment_provider_event_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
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
    OR NEW.charge_refund_id IS DISTINCT FROM OLD.charge_refund_id
    OR NEW.charge_refund_amount_minor IS DISTINCT FROM OLD.charge_refund_amount_minor
    OR NEW.charge_refund_currency IS DISTINCT FROM OLD.charge_refund_currency
    OR NEW.received_at IS DISTINCT FROM OLD.received_at
  THEN
    RAISE EXCEPTION 'Payment provider event identity fields are immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.event_fence_token < OLD.event_fence_token THEN
    RAISE EXCEPTION 'Event fence cannot decrease' USING ERRCODE = '23514';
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
