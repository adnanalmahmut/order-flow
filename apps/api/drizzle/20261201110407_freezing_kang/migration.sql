CREATE TABLE "categories" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL UNIQUE,
	"status" text DEFAULT 'active' NOT NULL,
	CONSTRAINT "category_status" CHECK ("status" in ('active','archived'))
);
--> statement-breakpoint
CREATE TABLE "product_images" (
	"product_id" uuid,
	"position" integer,
	"url" text NOT NULL,
	"alt" text,
	CONSTRAINT "product_images_pkey" PRIMARY KEY("product_id","position"),
	CONSTRAINT "product_image_position" CHECK ("position" between 0 and 7)
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" uuid PRIMARY KEY,
	"organization_id" text NOT NULL,
	"store_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	"sku" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text NOT NULL,
	"price_minor" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_store_sku" UNIQUE("store_id","sku"),
	CONSTRAINT "product_store_slug" UNIQUE("store_id","slug"),
	CONSTRAINT "product_price_positive" CHECK ("price_minor">0),
	CONSTRAINT "product_usd" CHECK ("currency"='USD'),
	CONSTRAINT "product_status" CHECK ("status" in ('draft','active','archived'))
);
--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "store_id_organization_unique" UNIQUE("id","organization_id");--> statement-breakpoint
CREATE INDEX "product_store_page" ON "products" ("store_id","id");--> statement-breakpoint
CREATE INDEX "product_category_page" ON "products" ("category_id","id");--> statement-breakpoint
CREATE INDEX "product_search" ON "products" USING gin (to_tsvector('simple', "name" || ' ' || "description"));--> statement-breakpoint
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_product_id_products_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_category_id_categories_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "product_store_organization_fk" FOREIGN KEY ("store_id","organization_id") REFERENCES "stores"("id","organization_id") ON DELETE RESTRICT;
--> statement-breakpoint
CREATE FUNCTION protect_product_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status = 'archived'
    OR (OLD.store_id, OLD.organization_id, OLD.id) IS DISTINCT FROM (NEW.store_id, NEW.organization_id, NEW.id)
    OR (OLD.status = 'active' AND NEW.status = 'draft') THEN
    RAISE EXCEPTION 'Product history is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER protect_product_history BEFORE UPDATE OR DELETE ON products FOR EACH ROW EXECUTE FUNCTION protect_product_history();
