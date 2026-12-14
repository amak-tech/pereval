ALTER TABLE "dedicated_instances" ADD COLUMN "provider_hostname" text;--> statement-breakpoint
ALTER TABLE "dedicated_instances" ADD CONSTRAINT "dedicated_instances_provider_hostname_unique" UNIQUE("provider_hostname");
--> statement-breakpoint
UPDATE dedicated_instances SET provider_hostname = 'pereval-ded-' || replace(id::text, '-', '')
WHERE provider_id IS NOT NULL OR order_sent_at IS NOT NULL;
