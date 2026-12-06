CREATE TABLE "shops" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"gadget_id" text,
	"shopify_id" text,
	"myshopify_domain" text NOT NULL,
	"domain" text,
	"access_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token" text,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"state" text DEFAULT 'installed' NOT NULL,
	"uninstalled_at" timestamp with time zone,
	"name" text,
	"email" text,
	"shop_owner" text,
	"plan_name" text,
	"plan_display_name" text,
	"primary_locale" text,
	"iana_timezone" text,
	"currency" text,
	"shopify_created_at" timestamp with time zone,
	"shopify_updated_at" timestamp with time zone,
	"settings" jsonb,
	"test_shop" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" text PRIMARY KEY NOT NULL,
	"topic" text NOT NULL,
	"shop_domain" text,
	"status" text DEFAULT 'processing' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "shops_myshopify_domain_idx" ON "shops" USING btree ("myshopify_domain");--> statement-breakpoint
CREATE INDEX "webhook_events_received_idx" ON "webhook_events" USING btree ("received_at");