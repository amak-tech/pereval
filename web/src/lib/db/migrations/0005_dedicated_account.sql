ALTER TABLE "dedicated_ip_bindings" ADD COLUMN "push_hash" text;--> statement-breakpoint
ALTER TABLE "dedicated_ip_bindings" ADD COLUMN "resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dedicated_servers" ADD COLUMN "last_resync_at" timestamp with time zone;
--> statement-breakpoint
CREATE TRIGGER dedicated_profile_dirty AFTER INSERT OR UPDATE OF token_hash,previous_hash,previous_until,revoked_at OR DELETE
ON dedicated_profiles FOR EACH ROW EXECUTE FUNCTION dedicated_config_dirty();
