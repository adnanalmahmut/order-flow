DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "inventory_reservation_events" e
    LEFT JOIN "inventory_reservations" r ON r."id" = e."reservation_id"
    WHERE r."id" IS NULL
       OR e."checkout_id" <> r."checkout_id"
       OR e."product_id" <> r."product_id"
       OR e."organization_id" <> r."organization_id"
       OR e."store_id" <> r."store_id"
       OR e."quantity" <> r."reserved_quantity"
  ) THEN
    RAISE EXCEPTION 'Cannot enforce 6-column reservation ledger FK: inconsistent inventory_reservation_events rows detected';
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "inventory_reservation_events" DROP CONSTRAINT "reservation_event_reservation_fk";--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservation_ledger_key" UNIQUE("id","checkout_id","product_id","organization_id","store_id","reserved_quantity");--> statement-breakpoint
ALTER TABLE "inventory_reservation_events" ADD CONSTRAINT "reservation_event_reservation_ledger_fk" FOREIGN KEY ("reservation_id","checkout_id","product_id","organization_id","store_id","quantity") REFERENCES "inventory_reservations"("id","checkout_id","product_id","organization_id","store_id","reserved_quantity") ON DELETE RESTRICT ON UPDATE RESTRICT;
