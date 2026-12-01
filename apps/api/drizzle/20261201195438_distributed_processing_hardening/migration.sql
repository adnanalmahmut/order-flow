ALTER TABLE "payment_refunds" ADD COLUMN "next_reconcile_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "reconcile_claim_owner" text;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "reconcile_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "reconcile_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_delivery_identity_key" UNIQUE("id","event_id","consumer");--> statement-breakpoint
CREATE INDEX "payment_refund_reconcile_due_idx" ON "payment_refunds" ("next_reconcile_at","id") WHERE "next_reconcile_at" is not null;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "inbox_messages" i
    LEFT JOIN "outbox_deliveries" d
      ON d."id" = i."delivery_id"
      AND d."event_id" = i."event_id"
      AND d."consumer" = i."consumer"
    WHERE d."id" IS NULL
  ) THEN
    RAISE EXCEPTION 'Existing inbox_messages rows violate delivery/event/consumer identity match';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "outbox_deliveries"
    WHERE NOT (
      (
        "state" in ('pending', 'completed', 'dead_lettered')
        and "lease_owner" is null
        and "lease_until" is null
      )
      or (
        "state" in ('dispatching', 'processing')
        and "lease_owner" is not null
        and "lease_until" is not null
      )
      or (
        "state" = 'dispatched'
        and "lease_until" is not null
        and "last_dispatched_at" is not null
      )
    )
  ) THEN
    RAISE EXCEPTION 'Existing outbox_deliveries rows violate lease invariants';
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_message_delivery_identity_fk" FOREIGN KEY ("delivery_id","event_id","consumer") REFERENCES "outbox_deliveries"("id","event_id","consumer") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_delivery_lease_invariants" CHECK (
      (
        "state" in ('pending', 'completed', 'dead_lettered')
        and "lease_owner" is null
        and "lease_until" is null
      )
      or (
        "state" in ('dispatching', 'processing')
        and "lease_owner" is not null
        and "lease_until" is not null
      )
      or (
        "state" = 'dispatched'
        and "lease_until" is not null
        and "last_dispatched_at" is not null
      ));--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refund_reconcile_attempts_non_negative" CHECK ("reconcile_attempts" >= 0);--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_outbox_dlq_audits_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Outbox dead-letter audits are immutable' USING ERRCODE = '23514';
END;
$$;--> statement-breakpoint
CREATE TRIGGER outbox_dlq_audits_immutability_trg
  BEFORE UPDATE OR DELETE ON "outbox_dead_letter_audits"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_outbox_dlq_audits_immutability();