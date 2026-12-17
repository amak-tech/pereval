ALTER TABLE "dedicated_operations" ADD COLUMN "previous_instance_id" text;--> statement-breakpoint
ALTER TABLE "dedicated_operations" ADD COLUMN "target_location" text;--> statement-breakpoint
ALTER TABLE "dedicated_operations" ADD COLUMN "consecutive_errors" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "dedicated_operations" ADD CONSTRAINT "dedicated_operations_previous_instance_id_dedicated_instances_id_fk" FOREIGN KEY ("previous_instance_id") REFERENCES "public"."dedicated_instances"("id") ON DELETE no action ON UPDATE no action;