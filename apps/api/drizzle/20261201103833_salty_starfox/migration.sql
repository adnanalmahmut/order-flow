CREATE TABLE "merchant_applications" (
	"id" uuid PRIMARY KEY,
	"applicant_user_id" text NOT NULL,
	"proposed_store_name" text NOT NULL,
	"business_description" text NOT NULL,
	"contact_phone" text NOT NULL,
	"country_code" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reviewer_user_id" text,
	"reviewed_at" timestamp with time zone,
	"rejection_reason" text,
	"approved_store_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_distinct_reviewer" CHECK ("applicant_user_id" <> "reviewer_user_id"),
	CONSTRAINT "application_review_state" CHECK (
    ("status" = 'pending' and "reviewer_user_id" is null and "reviewed_at" is null and "rejection_reason" is null and "approved_store_id" is null)
    or ("status" = 'approved' and "reviewer_user_id" is not null and "reviewed_at" is not null and "rejection_reason" is null and "approved_store_id" is not null)
    or ("status" = 'rejected' and "reviewer_user_id" is not null and "reviewed_at" is not null and "rejection_reason" is not null and length(trim("rejection_reason")) between 5 and 1000 and "approved_store_id" is null))
);
--> statement-breakpoint
CREATE TABLE "stores" (
	"id" uuid PRIMARY KEY,
	"organization_id" text NOT NULL UNIQUE,
	"owner_user_id" text NOT NULL UNIQUE,
	"owner_role" text DEFAULT 'owner' NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL UNIQUE,
	"description" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "store_id_owner_unique" UNIQUE("id","owner_user_id"),
	CONSTRAINT "store_owner_role" CHECK ("owner_role" = 'owner'),
	CONSTRAINT "store_currency_usd" CHECK ("currency" = 'USD'),
	CONSTRAINT "store_status" CHECK ("status" in ('draft','active','suspended'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "member_organization_user_role_uidx" ON "auth"."member" ("organization_id","user_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "application_open_applicant" ON "merchant_applications" ("applicant_user_id") WHERE "status" in ('pending','approved');--> statement-breakpoint
ALTER TABLE "merchant_applications" ADD CONSTRAINT "merchant_applications_applicant_user_id_user_id_fkey" FOREIGN KEY ("applicant_user_id") REFERENCES "auth"."user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "merchant_applications" ADD CONSTRAINT "merchant_applications_reviewer_user_id_user_id_fkey" FOREIGN KEY ("reviewer_user_id") REFERENCES "auth"."user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "merchant_applications" ADD CONSTRAINT "application_store_owner_fk" FOREIGN KEY ("approved_store_id","applicant_user_id") REFERENCES "stores"("id","owner_user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "auth"."user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "store_owner_membership_fk" FOREIGN KEY ("organization_id","owner_user_id","owner_role") REFERENCES "auth"."member"("organization_id","user_id","role") ON DELETE RESTRICT ON UPDATE RESTRICT;
--> statement-breakpoint
CREATE FUNCTION protect_store_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (OLD.id, OLD.slug, OLD.owner_user_id, OLD.organization_id) IS DISTINCT FROM (NEW.id, NEW.slug, NEW.owner_user_id, NEW.organization_id) THEN
    RAISE EXCEPTION 'Store identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER protect_store_identity BEFORE UPDATE OR DELETE ON stores FOR EACH ROW EXECUTE FUNCTION protect_store_identity();
--> statement-breakpoint
CREATE FUNCTION protect_application_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'pending' OR NEW.status = 'pending' OR
     (OLD.id, OLD.applicant_user_id, OLD.proposed_store_name, OLD.business_description, OLD.contact_phone, OLD.country_code, OLD.created_at)
     IS DISTINCT FROM
     (NEW.id, NEW.applicant_user_id, NEW.proposed_store_name, NEW.business_description, NEW.contact_phone, NEW.country_code, NEW.created_at) THEN
    RAISE EXCEPTION 'Submitted application is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER protect_application_history BEFORE UPDATE OR DELETE ON merchant_applications FOR EACH ROW EXECUTE FUNCTION protect_application_history();
--> statement-breakpoint
CREATE FUNCTION check_merchant_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF 'owner' = ANY(regexp_split_to_array(trim(NEW.role), '\s*,\s*')) AND EXISTS (
    SELECT 1 FROM stores WHERE organization_id = NEW.organization_id AND owner_user_id <> NEW.user_id
  ) THEN
    RAISE EXCEPTION 'Merchant organization already has an owner' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER check_merchant_owner BEFORE INSERT OR UPDATE OF organization_id, user_id, role ON auth.member FOR EACH ROW EXECUTE FUNCTION check_merchant_owner();
