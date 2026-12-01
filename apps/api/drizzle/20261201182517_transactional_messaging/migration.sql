CREATE TABLE "inbox_messages" (
	"consumer" text,
	"event_id" uuid,
	"delivery_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_messages_pk" PRIMARY KEY("consumer","event_id"),
	CONSTRAINT "inbox_message_consumer_non_empty" CHECK (length(trim("consumer")) > 0)
);
--> statement-breakpoint
CREATE TABLE "outbox_dead_letter_audits" (
	"id" uuid PRIMARY KEY,
	"delivery_id" uuid NOT NULL,
	"actor" text NOT NULL,
	"reason" text NOT NULL,
	"previous_generation" integer NOT NULL,
	"new_generation" integer NOT NULL,
	"replayed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_dlq_audit_strings_non_empty" CHECK (length(trim("actor")) > 0 and length(trim("reason")) > 0),
	CONSTRAINT "outbox_dlq_audit_generation_progressed" CHECK ("previous_generation" >= 1 and "new_generation" > "previous_generation")
);
--> statement-breakpoint
CREATE TABLE "outbox_deliveries" (
	"id" uuid PRIMARY KEY,
	"event_id" uuid NOT NULL,
	"consumer" text NOT NULL,
	"queue_name" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatch_attempts" integer DEFAULT 0 NOT NULL,
	"process_attempts" integer DEFAULT 0 NOT NULL,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"generation" integer DEFAULT 1 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error_code" text,
	"last_dispatched_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"dead_lettered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_delivery_event_consumer_unique" UNIQUE("event_id","consumer"),
	CONSTRAINT "outbox_delivery_consumer_non_empty" CHECK (length(trim("consumer")) > 0),
	CONSTRAINT "outbox_delivery_queue_valid" CHECK ("queue_name" in ('commerce-events', 'checkout-processing')),
	CONSTRAINT "outbox_delivery_state_valid" CHECK ("state" in ('pending', 'dispatching', 'dispatched', 'processing', 'completed', 'dead_lettered')),
	CONSTRAINT "outbox_delivery_counts_valid" CHECK ("dispatch_attempts" >= 0 and "process_attempts" >= 0 and "generation" >= 1),
	CONSTRAINT "outbox_delivery_terminal_timestamps" CHECK (
      (
        "state" = 'completed'
        and "completed_at" is not null
        and "dead_lettered_at" is null
      )
      or (
        "state" = 'dead_lettered'
        and "dead_lettered_at" is not null
        and "completed_at" is null
      )
      or (
        "state" in ('pending', 'dispatching', 'dispatched', 'processing')
        and "completed_at" is null
        and "dead_lettered_at" is null
      ))
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY,
	"event_type" text NOT NULL,
	"aggregate_type" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"payload" jsonb NOT NULL,
	"correlation_id" text,
	"causation_id" uuid,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_event_strings_non_empty" CHECK (length(trim("event_type")) > 0 and length(trim("aggregate_type")) > 0),
	CONSTRAINT "outbox_event_payload_object" CHECK (jsonb_typeof("payload") = 'object')
);
--> statement-breakpoint
CREATE INDEX "outbox_dlq_audit_delivery_idx" ON "outbox_dead_letter_audits" ("delivery_id","replayed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "outbox_delivery_due_idx" ON "outbox_deliveries" ("state","next_attempt_at","available_at","id") WHERE "state" in ('pending', 'dispatching', 'dispatched', 'processing');--> statement-breakpoint
CREATE INDEX "outbox_delivery_dlq_idx" ON "outbox_deliveries" ("dead_lettered_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "state" = 'dead_lettered';--> statement-breakpoint
CREATE INDEX "outbox_event_aggregate_idx" ON "outbox_events" ("aggregate_type","aggregate_id","occurred_at");--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_messages_event_id_outbox_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "outbox_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_messages_delivery_id_outbox_deliveries_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "outbox_deliveries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "outbox_dead_letter_audits" ADD CONSTRAINT "outbox_dead_letter_audits_delivery_id_outbox_deliveries_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "outbox_deliveries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_event_id_outbox_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "outbox_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_outbox_events_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Outbox events are immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER outbox_events_immutability_trg
  BEFORE UPDATE OR DELETE ON "outbox_events"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_outbox_events_immutability();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_outbox_deliveries_transitions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.event_id IS DISTINCT FROM OLD.event_id
    OR NEW.consumer IS DISTINCT FROM OLD.consumer
    OR NEW.queue_name IS DISTINCT FROM OLD.queue_name
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Outbox delivery identity fields are immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.generation < OLD.generation
    OR NEW.dispatch_attempts < OLD.dispatch_attempts
    OR (
      NEW.process_attempts < OLD.process_attempts
      AND NOT (
        OLD.state = 'dead_lettered'
        AND NEW.state = 'pending'
        AND NEW.generation > OLD.generation
      )
    )
  THEN
    RAISE EXCEPTION 'Outbox delivery counters and generation are monotonic' USING ERRCODE = '23514';
  END IF;

  IF OLD.state = 'completed' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'Completed outbox delivery cannot transition' USING ERRCODE = '23514';
  END IF;

  IF OLD.state = 'dead_lettered'
    AND NEW.state IS DISTINCT FROM 'dead_lettered'
    AND NOT (NEW.state = 'pending' AND NEW.generation > OLD.generation)
  THEN
    RAISE EXCEPTION 'Dead-lettered delivery can only replay to pending with incremented generation' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER outbox_deliveries_transitions_trg
  BEFORE UPDATE ON "outbox_deliveries"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_outbox_deliveries_transitions();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_inbox_messages_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Inbox messages are immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER inbox_messages_immutability_trg
  BEFORE UPDATE OR DELETE ON "inbox_messages"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_inbox_messages_immutability();
