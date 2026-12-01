CREATE TABLE "inventory_items" (
	"product_id" uuid PRIMARY KEY,
	"organization_id" text NOT NULL,
	"store_id" uuid NOT NULL,
	"on_hand" integer DEFAULT 0 NOT NULL,
	"reserved" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_tenant_key" UNIQUE("product_id","organization_id","store_id"),
	CONSTRAINT "inventory_quantity_bounds" CHECK ("on_hand">=0 and "reserved">=0 and "reserved"<="on_hand" and "version">=0)
);
--> statement-breakpoint
CREATE TABLE "inventory_movements" (
	"id" uuid PRIMARY KEY,
	"product_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"store_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"type" text NOT NULL,
	"quantity_change" integer NOT NULL,
	"before_quantity" integer NOT NULL,
	"after_quantity" integer NOT NULL,
	"version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_operation" UNIQUE("organization_id","operation_id"),
	CONSTRAINT "inventory_product_version" UNIQUE("product_id","version"),
	CONSTRAINT "movement_quantities" CHECK ("version">0 and "before_quantity">=0 and "after_quantity">=0 and "after_quantity"::bigint-"before_quantity"="quantity_change" and (("type"='increase' and "quantity_change">0) or ("type"='decrease' and "quantity_change"<0)))
);
--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "product_tenant_key" UNIQUE("id","organization_id","store_id");--> statement-breakpoint
ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_product_tenant_fk" FOREIGN KEY ("product_id","organization_id","store_id") REFERENCES "products"("id","organization_id","store_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "auth"."user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "movement_inventory_tenant_fk" FOREIGN KEY ("product_id","organization_id","store_id") REFERENCES "inventory_items"("product_id","organization_id","store_id") ON DELETE RESTRICT;
--> statement-breakpoint
CREATE FUNCTION prevent_movement_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Inventory movements are immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_movement_change BEFORE UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION prevent_movement_change();
