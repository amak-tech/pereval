ALTER TABLE "dedicated_instances" ADD COLUMN "order_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dedicated_instances" ADD COLUMN "bootstrap_secret" text;--> statement-breakpoint
ALTER TABLE "dedicated_instances" ADD COLUMN "host_fingerprint" text;--> statement-breakpoint
ALTER TABLE "dedicated_operations" ADD COLUMN "dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dedicated_orders" ADD COLUMN "ready_at" timestamp with time zone;