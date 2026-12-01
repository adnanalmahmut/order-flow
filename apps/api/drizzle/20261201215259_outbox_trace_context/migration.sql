ALTER TABLE "outbox_events" ADD COLUMN "traceparent" text;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "tracestate" text;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_event_traceparent_format" CHECK ("traceparent" is null or "traceparent" ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_event_tracestate_bounded" CHECK ("tracestate" is null or ("traceparent" is not null and length("tracestate") <= 512));