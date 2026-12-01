CREATE TABLE "checkouts" (
	"id" uuid PRIMARY KEY,
	"customer_user_id" text NOT NULL,
	"source_cart_id" uuid NOT NULL,
	"source_cart_revision" integer NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"request_fingerprint" text NOT NULL,
	"status" text DEFAULT 'pending_payment' NOT NULL,
	"total_amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"reservation_expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkout_customer_idempotency_key" UNIQUE("customer_user_id","idempotency_key"),
	CONSTRAINT "checkout_source_cart_revision_unique" UNIQUE("source_cart_id","source_cart_revision"),
	CONSTRAINT "checkout_source_cart_revision_positive" CHECK ("source_cart_revision" >= 1),
	CONSTRAINT "checkout_fingerprint_non_empty" CHECK (length(trim("request_fingerprint")) > 0),
	CONSTRAINT "checkout_status" CHECK ("status" in ('pending_payment', 'confirmed', 'cancelled', 'expired')),
	CONSTRAINT "checkout_total_bounds" CHECK ("total_amount_minor" between 1 and 21260088105300),
	CONSTRAINT "checkout_currency_usd" CHECK ("currency" = 'USD'),
	CONSTRAINT "checkout_reservation_deadline_valid" CHECK ("reservation_expires_at" > "created_at"),
	CONSTRAINT "checkout_lifecycle_timestamps" CHECK (
      ("status" = 'pending_payment' and "confirmed_at" is null and "cancelled_at" is null and "expired_at" is null)
      or ("status" = 'confirmed' and "confirmed_at" is not null and "cancelled_at" is null and "expired_at" is null)
      or ("status" = 'cancelled' and "confirmed_at" is null and "cancelled_at" is not null and "expired_at" is null)
      or ("status" = 'expired' and "confirmed_at" is null and "cancelled_at" is null and "expired_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" uuid PRIMARY KEY,
	"store_order_id" uuid NOT NULL,
	"checkout_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"store_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"product_name_snapshot" text NOT NULL,
	"sku_snapshot" text NOT NULL,
	"unit_price_minor" integer NOT NULL,
	"quantity" integer NOT NULL,
	"line_total_minor" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_item_store_order_product_unique" UNIQUE("store_order_id","product_id"),
	CONSTRAINT "order_item_reservation_key" UNIQUE("id","checkout_id","product_id","organization_id","store_id","quantity"),
	CONSTRAINT "order_item_unit_price_positive" CHECK ("unit_price_minor" > 0),
	CONSTRAINT "order_item_quantity_bounds" CHECK ("quantity" between 1 and 99),
	CONSTRAINT "order_item_line_total_exact" CHECK ("line_total_minor" = "unit_price_minor"::bigint * "quantity"::bigint),
	CONSTRAINT "order_item_snapshots_non_empty" CHECK (length(trim("product_name_snapshot")) > 0 and length(trim("sku_snapshot")) > 0)
);
--> statement-breakpoint
CREATE TABLE "store_orders" (
	"id" uuid PRIMARY KEY,
	"checkout_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"store_id" uuid NOT NULL,
	"store_name_snapshot" text NOT NULL,
	"store_slug_snapshot" text NOT NULL,
	"subtotal_minor" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "store_order_checkout_store_unique" UNIQUE("checkout_id","store_id"),
	CONSTRAINT "store_order_tenant_key" UNIQUE("id","checkout_id","organization_id","store_id"),
	CONSTRAINT "store_order_subtotal_bounds" CHECK ("subtotal_minor" between 1 and 21260088105300),
	CONSTRAINT "store_order_currency_usd" CHECK ("currency" = 'USD'),
	CONSTRAINT "store_order_snapshots_non_empty" CHECK (length(trim("store_name_snapshot")) > 0 and length(trim("store_slug_snapshot")) > 0)
);
--> statement-breakpoint
CREATE INDEX "checkout_created_page" ON "checkouts" ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "checkout_status_page" ON "checkouts" ("status","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "checkout_customer_page" ON "checkouts" ("customer_user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "checkout_customer_status_page" ON "checkouts" ("customer_user_id","status","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "checkout_pending_expiration_idx" ON "checkouts" ("reservation_expires_at","id") WHERE "status" = 'pending_payment';--> statement-breakpoint
CREATE INDEX "order_item_checkout_idx" ON "order_items" ("checkout_id","product_id");--> statement-breakpoint
CREATE INDEX "store_order_organization_page" ON "store_orders" ("organization_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "store_order_checkout_idx" ON "store_orders" ("checkout_id","id");--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_customer_user_id_user_id_fkey" FOREIGN KEY ("customer_user_id") REFERENCES "auth"."user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_item_store_order_fk" FOREIGN KEY ("store_order_id","checkout_id","organization_id","store_id") REFERENCES "store_orders"("id","checkout_id","organization_id","store_id") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_item_product_tenant_fk" FOREIGN KEY ("product_id","organization_id","store_id") REFERENCES "products"("id","organization_id","store_id") ON DELETE RESTRICT ON UPDATE RESTRICT;--> statement-breakpoint
ALTER TABLE "store_orders" ADD CONSTRAINT "store_orders_checkout_id_checkouts_id_fkey" FOREIGN KEY ("checkout_id") REFERENCES "checkouts"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "store_orders" ADD CONSTRAINT "store_order_store_organization_fk" FOREIGN KEY ("store_id","organization_id") REFERENCES "stores"("id","organization_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
--> statement-breakpoint
CREATE FUNCTION prevent_order_item_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Order items are immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_order_item_change BEFORE UPDATE OR DELETE ON order_items FOR EACH ROW EXECUTE FUNCTION prevent_order_item_change();
--> statement-breakpoint
CREATE FUNCTION prevent_store_order_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Store orders are immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_store_order_change BEFORE UPDATE OR DELETE ON store_orders FOR EACH ROW EXECUTE FUNCTION prevent_store_order_change();
--> statement-breakpoint
CREATE FUNCTION prevent_checkout_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Checkouts cannot be deleted' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_checkout_delete BEFORE DELETE ON checkouts FOR EACH ROW EXECUTE FUNCTION prevent_checkout_delete();
--> statement-breakpoint
CREATE FUNCTION enforce_checkout_immutability_and_transitions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.customer_user_id IS DISTINCT FROM OLD.customer_user_id
    OR NEW.source_cart_id IS DISTINCT FROM OLD.source_cart_id
    OR NEW.source_cart_revision IS DISTINCT FROM OLD.source_cart_revision
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
    OR NEW.total_amount_minor IS DISTINCT FROM OLD.total_amount_minor
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.reservation_expires_at IS DISTINCT FROM OLD.reservation_expires_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Checkout snapshot fields are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'pending_payment' OR NEW.status = 'pending_payment' THEN
    RAISE EXCEPTION 'Invalid checkout lifecycle transition from % to %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER enforce_checkout_immutability_and_transitions BEFORE UPDATE ON checkouts FOR EACH ROW EXECUTE FUNCTION enforce_checkout_immutability_and_transitions();
