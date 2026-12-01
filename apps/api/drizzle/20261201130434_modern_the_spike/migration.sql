CREATE TABLE "inventory_reservation_events" (
	"id" uuid PRIMARY KEY,
	"reservation_id" uuid NOT NULL,
	"checkout_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"store_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"quantity" integer NOT NULL,
	"before_on_hand" integer NOT NULL,
	"after_on_hand" integer NOT NULL,
	"before_reserved" integer NOT NULL,
	"after_reserved" integer NOT NULL,
	"inventory_version" integer NOT NULL,
	"actor_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reservation_event_product_version" UNIQUE("product_id","inventory_version"),
	CONSTRAINT "reservation_event_reservation_type" UNIQUE("reservation_id","event_type"),
	CONSTRAINT "reservation_event_invariants" CHECK (
      "inventory_version" > 0
      and "quantity" between 1 and 99
      and "before_on_hand" >= 0 and "after_on_hand" >= 0
      and "before_reserved" >= 0 and "after_reserved" >= 0
      and "before_reserved" <= "before_on_hand"
      and "after_reserved" <= "after_on_hand"
      and (
        ("event_type" = 'reserved' and "after_on_hand" = "before_on_hand" and "after_reserved"::bigint - "before_reserved"::bigint = "quantity")
        or ("event_type" = 'released' and "after_on_hand" = "before_on_hand" and "before_reserved"::bigint - "after_reserved"::bigint = "quantity")
        or ("event_type" = 'consumed' and "before_on_hand"::bigint - "after_on_hand"::bigint = "quantity" and "before_reserved"::bigint - "after_reserved"::bigint = "quantity")
      ))
);
--> statement-breakpoint
CREATE TABLE "inventory_reservations" (
	"id" uuid PRIMARY KEY,
	"order_item_id" uuid NOT NULL UNIQUE,
	"checkout_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"store_id" uuid NOT NULL,
	"reserved_quantity" integer NOT NULL,
	"status" text DEFAULT 'held' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "inventory_reservation_tenant_key" UNIQUE("id","product_id","organization_id","store_id"),
	CONSTRAINT "reservation_quantity_bounds" CHECK ("reserved_quantity" between 1 and 99),
	CONSTRAINT "reservation_status" CHECK ("status" in ('held', 'released', 'consumed')),
	CONSTRAINT "reservation_lifecycle_timestamps" CHECK (
      ("status" = 'held' and "released_at" is null and "consumed_at" is null)
      or ("status" = 'released' and "released_at" is not null and "consumed_at" is null)
      or ("status" = 'consumed' and "consumed_at" is not null and "released_at" is null))
);
--> statement-breakpoint
CREATE INDEX "reservation_event_checkout_idx" ON "inventory_reservation_events" ("checkout_id","created_at");--> statement-breakpoint
CREATE INDEX "reservation_checkout_product_idx" ON "inventory_reservations" ("checkout_id","product_id");--> statement-breakpoint
CREATE INDEX "reservation_product_held_idx" ON "inventory_reservations" ("product_id") WHERE "status" = 'held';--> statement-breakpoint
ALTER TABLE "inventory_reservation_events" ADD CONSTRAINT "inventory_reservation_events_checkout_id_checkouts_id_fkey" FOREIGN KEY ("checkout_id") REFERENCES "checkouts"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "inventory_reservation_events" ADD CONSTRAINT "inventory_reservation_events_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "auth"."user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "inventory_reservation_events" ADD CONSTRAINT "reservation_event_reservation_fk" FOREIGN KEY ("reservation_id","product_id","organization_id","store_id") REFERENCES "inventory_reservations"("id","product_id","organization_id","store_id") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "inventory_reservation_events" ADD CONSTRAINT "reservation_event_inventory_fk" FOREIGN KEY ("product_id","organization_id","store_id") REFERENCES "inventory_items"("product_id","organization_id","store_id") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_checkout_id_checkouts_id_fkey" FOREIGN KEY ("checkout_id") REFERENCES "checkouts"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "reservation_order_item_fk" FOREIGN KEY ("order_item_id","checkout_id","product_id","organization_id","store_id","reserved_quantity") REFERENCES "order_items"("id","checkout_id","product_id","organization_id","store_id","quantity") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "reservation_inventory_tenant_fk" FOREIGN KEY ("product_id","organization_id","store_id") REFERENCES "inventory_items"("product_id","organization_id","store_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
--> statement-breakpoint
CREATE FUNCTION prevent_reservation_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Inventory reservation events are immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_reservation_event_change BEFORE UPDATE OR DELETE ON inventory_reservation_events FOR EACH ROW EXECUTE FUNCTION prevent_reservation_event_change();
--> statement-breakpoint
CREATE FUNCTION prevent_reservation_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Inventory reservations cannot be deleted' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_reservation_delete BEFORE DELETE ON inventory_reservations FOR EACH ROW EXECUTE FUNCTION prevent_reservation_delete();
--> statement-breakpoint
CREATE FUNCTION enforce_reservation_transitions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.order_item_id IS DISTINCT FROM OLD.order_item_id
    OR NEW.checkout_id IS DISTINCT FROM OLD.checkout_id
    OR NEW.product_id IS DISTINCT FROM OLD.product_id
    OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR NEW.store_id IS DISTINCT FROM OLD.store_id
    OR NEW.reserved_quantity IS DISTINCT FROM OLD.reserved_quantity
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Inventory reservation identity and quantity are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'held' OR NEW.status NOT IN ('released', 'consumed') THEN
    RAISE EXCEPTION 'Invalid inventory reservation transition from % to %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER enforce_reservation_transitions BEFORE UPDATE ON inventory_reservations FOR EACH ROW EXECUTE FUNCTION enforce_reservation_transitions();
