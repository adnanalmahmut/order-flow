ALTER TABLE "carts" ADD COLUMN "revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "cart_revision_bounds" CHECK ("revision" >= 0);
--> statement-breakpoint
UPDATE "carts" SET "revision" = 1 WHERE EXISTS (SELECT 1 FROM "cart_items" WHERE "cart_items"."cart_id" = "carts"."id") AND "revision" = 0;